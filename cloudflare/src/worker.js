/**
 * bjjcal.app edge Worker.
 *
 * Serves the calendar data directly from Cloudflare, generated on demand
 * from the Smoothcomp listing, so there is no scheduled scrape or deploy:
 *
 *   /metadata.json          country list for the dropdown
 *   /calendars/<slug>.ics   subscribable iCalendar feed per country
 *   /events/<slug>.json     upcoming-events preview per country
 *
 * Three layers keep this fast and resilient:
 *
 * 1. Edge cache (Cache API): each rendered response is cached per URL in
 *    the visitor's Cloudflare data center, so most requests never touch
 *    anything else.
 * 2. Last good dataset (KV): the parsed listing, grouped by country, is
 *    stored globally. Past REFRESH_AFTER_MS it is still served while a
 *    background refresh runs, and it stays in place if Smoothcomp is down
 *    or its page stops parsing, so an upstream failure means older data,
 *    never an outage.
 * 3. Upstream (Smoothcomp): fetched only to refresh the dataset, or on
 *    the very first request after KV is empty.
 *
 * Everything else (/, icons, ...) passes through to the GitHub Pages
 * origin. The homepage additionally gets the visitor's country injected so
 * the dropdown can pre-select it.
 */

import { LISTING_URL, USER_AGENT, ScrapeError, parseListing } from './smoothcomp.js';
import { buildDataset, countriesBySlug, renderMetadata, renderEventList } from './dataset.js';
import { renderCalendar } from './ical.js';

const DATASET_KEY = 'dataset:v1';
const FORMAT_VERSION = 1; // bump to invalidate client ETags after an output change

const REFRESH_AFTER_MS = 6 * 60 * 60 * 1000; // matches the feeds' REFRESH-INTERVAL
const REFRESH_THROTTLE_MS = 5 * 60 * 1000; // min gap between upstream attempts, and after a failure
const UPSTREAM_TIMEOUT_MS = 30 * 1000;

const EDGE_TTL = 60 * 60; // seconds a fresh response stays in the edge cache
const STALE_EDGE_TTL = 5 * 60; // ...when rendered from stale data mid-refresh
const NOT_FOUND_EDGE_TTL = 5 * 60;
const BROWSER_TTL = 10 * 60; // what GitHub Pages used to send

const HOMEPAGE_PATHS = new Set(['/', '/index.html']);

// Per-isolate throttles for upstream fetches. Deliberately plain numbers,
// not shared promises: Workers can't safely await I/O started by another
// request.
let lastRefreshAttempt = 0;
let lastRefreshFailure = 0;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const route = matchDataRoute(url.pathname);
    if (route) return serveData(request, url, route, env, ctx);
    if (HOMEPAGE_PATHS.has(url.pathname)) return serveHomepage(request);
    return fetch(request);
  },
};

/** Which data file a path asks for, or null for anything else. */
export function matchDataRoute(pathname) {
  if (pathname === '/metadata.json') return { kind: 'metadata' };
  const match = pathname.match(/^\/(calendars|events)\/([^/]+)\.(ics|json)$/);
  if (!match) return null;
  const [, dir, encodedSlug, ext] = match;
  if ((dir === 'calendars') !== (ext === 'ics')) return null;
  let slug;
  try {
    slug = decodeURIComponent(encodedSlug); // e.g. t%C3%BCrkiye
  } catch {
    return null;
  }
  return { kind: dir === 'calendars' ? 'calendar' : 'events', slug };
}

async function serveData(request, url, route, env, ctx) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed\n', {
      status: 405,
      headers: { Allow: 'GET, HEAD' },
    });
  }

  // Key on the path alone, so cache-busting query strings that calendar
  // apps append can't bypass the edge cache. Passing the request headers
  // lets match() answer If-None-Match / If-Modified-Since with a 304.
  const cacheUrl = url.origin + url.pathname;
  const cache = caches.default;
  let response = await cache.match(new Request(cacheUrl, { headers: request.headers }));

  if (!response) {
    let data;
    try {
      data = await loadDataset(env, ctx);
    } catch (err) {
      console.error(`No data to serve: ${err.message}`);
      return new Response('Calendar data is temporarily unavailable. Try again shortly.\n', {
        status: 503,
        headers: { 'Retry-After': '300', 'Cache-Control': 'no-store' },
      });
    }
    response = render(route, data.dataset, data.stale);
    ctx.waitUntil(
      cache.put(cacheUrl, response.clone())
        .catch((err) => console.error(`Edge cache write failed: ${err.message}`))
    );
    response = conditional(request, response);
  }

  return request.method === 'HEAD' ? new Response(null, response) : response;
}

/**
 * The stored dataset, refreshing it in the background once it is older
 * than REFRESH_AFTER_MS. Only goes to Smoothcomp in the foreground when
 * nothing has been stored yet.
 */
async function loadDataset(env, ctx) {
  if (!env.DATA) throw new Error('KV binding DATA is not configured (see wrangler.toml)');
  const stored = await env.DATA.get(DATASET_KEY, { type: 'json', cacheTtl: 300 });
  if (!stored) {
    return { dataset: await refreshDataset(env), stale: false };
  }

  const age = Date.now() - Date.parse(stored.fetchedAt);
  if (age < REFRESH_AFTER_MS) return { dataset: stored, stale: false };

  if (Date.now() - lastRefreshAttempt > REFRESH_THROTTLE_MS) {
    ctx.waitUntil(refreshDataset(env).catch(() => {})); // already logged
  }
  return { dataset: stored, stale: true };
}

/** Fetch and parse the listing, then store it as the new last good dataset. */
async function refreshDataset(env) {
  if (Date.now() - lastRefreshFailure < REFRESH_THROTTLE_MS) {
    throw new Error('upstream refresh failed recently; not retrying yet');
  }
  lastRefreshAttempt = Date.now();

  let dataset;
  try {
    const listingUrl = env.UPSTREAM_URL || LISTING_URL;
    const res = await fetch(listingUrl, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (res.status !== 200) {
      throw new ScrapeError(`${listingUrl} returned HTTP ${res.status}`);
    }
    const events = parseListing(await res.text());
    // Never replace good data with an empty calendar.
    if (!events.length) throw new ScrapeError('listing parsed but contained no BJJ events');
    dataset = buildDataset(events, new Date().toISOString());
  } catch (err) {
    lastRefreshFailure = Date.now();
    console.error(`Refresh from upstream failed: ${err.name}: ${err.message}`);
    throw err;
  }

  try {
    await env.DATA.put(DATASET_KEY, JSON.stringify(dataset));
  } catch (err) {
    // e.g. another data center wrote the same key this second. The data
    // is still good, so serve it either way.
    console.error(`Refreshed but could not store dataset: ${err.message}`);
  }
  console.log(`Refreshed: ${dataset.totalEvents} events in ${dataset.countries.length} countries`);
  return dataset;
}

function render(route, dataset, stale) {
  const ttl = stale ? STALE_EDGE_TTL : EDGE_TTL;
  const fetched = new Date(dataset.fetchedAt);
  const headers = {
    'Cache-Control': `public, max-age=${BROWSER_TTL}, s-maxage=${ttl}`,
    ETag: `"${FORMAT_VERSION}-${fetched.getTime()}"`,
    'Last-Modified': fetched.toUTCString(),
    'Access-Control-Allow-Origin': '*', // GitHub Pages allowed cross-origin reads
  };

  if (route.kind === 'metadata') {
    return new Response(renderMetadata(dataset), {
      headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  const country = countriesBySlug(dataset).get(route.slug);
  if (!country) {
    return new Response('Not Found\n', {
      status: 404,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': `public, max-age=60, s-maxage=${NOT_FOUND_EDGE_TTL}`,
      },
    });
  }

  if (route.kind === 'calendar') {
    return new Response(renderCalendar(country, dataset.fetchedAt), {
      headers: { ...headers, 'Content-Type': 'text/calendar; charset=utf-8' },
    });
  }
  return new Response(renderEventList(country), {
    headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/** 304 for a client that already has this version (edge-cache misses only; match() handles hits). */
function conditional(request, response) {
  const etag = response.headers.get('ETag');
  if (response.status !== 200 || !etag) return response;
  const ifNoneMatch = request.headers.get('If-None-Match');
  const matches = ifNoneMatch
    && ifNoneMatch.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag);
  if (!matches) return response;
  const headers = new Headers(response.headers);
  headers.delete('Content-Type');
  return new Response(null, { status: 304, headers });
}

/**
 * The homepage, from the GitHub Pages origin, with the visitor's
 * edge-detected country injected so the dropdown can auto-select it
 * without a client-side geolocation call.
 */
async function serveHomepage(request) {
  const response = await fetch(request);
  if (request.method !== 'GET') return response;
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('text/html')) return response;

  // ISO 3166-1 alpha-2 (e.g. "US"), or "T1" for Tor, or "XX" if
  // undetermined. The front end only acts on it if it matches a known
  // country code, so unrecognized values are a silent no-op.
  const country = request.cf?.country || '';

  return new HTMLRewriter()
    .on('head', {
      element(element) {
        element.append(
          `<script>window.__CF_COUNTRY__=${JSON.stringify(country)};</script>`,
          { html: true }
        );
      },
    })
    .transform(response);
}
