/**
 * bjjcal.app edge Worker.
 *
 * Serves the calendar data directly from Cloudflare, generated from the
 * Smoothcomp listing, with no GitHub Actions scrape or Pages deploy:
 *
 *   /metadata.json          country list for the dropdown
 *   /calendars/<slug>.ics   subscribable iCalendar feed per country
 *   /events/<slug>.json     upcoming-events preview per country
 *
 * The work is arranged for the Workers Free plan, whose 10 ms CPU limit
 * Cloudflare lets a Worker exceed only infrequently. Parsing the listing
 * and rendering the largest feed each take tens of ms, so each happens
 * twice a day, never once per request:
 *
 * 1. Edge cache (Cache API): each response is cached per URL in the
 *    visitor's Cloudflare data center, so most requests do nothing else.
 * 2. Stored renders (KV): each file is rendered once per dataset version
 *    and stored, so other data centers read it (about 1 ms of CPU)
 *    instead of rendering it again.
 * 3. Last good dataset (KV): the parsed listing, grouped by country. The
 *    hourly cron refreshes it after each of REFRESH_HOURS_UTC, and a
 *    failed refresh leaves it in place, so Smoothcomp being down or
 *    changing its layout means older data, never an outage.
 * 4. Upstream (Smoothcomp): fetched by the cron, by the very first
 *    request after KV is empty, or by requests if the cron has fallen
 *    OVERDUE_MS behind.
 *
 * Everything else (/, icons, ...) passes through to the GitHub Pages
 * origin. The homepage additionally gets the visitor's country injected so
 * the dropdown can pre-select it.
 */

import { LISTING_URL, USER_AGENT, ScrapeError, parseListing } from './smoothcomp.js';
import { buildDataset, countriesBySlug, renderMetadata, renderEventList } from './dataset.js';
import { renderCalendar } from './ical.js';

const DATASET_KEY = 'dataset:v1';
const STATE_KEY = 'dataset:v1:state'; // { version, fetchedAt, slugs }, so requests can find stored renders without parsing the dataset
const FORMAT_VERSION = 1; // bump after an output change: invalidates client ETags and stored renders
// Bump when parsing rules change: the next hourly cron run then refreshes
// data built under the old rules instead of waiting for the next of
// REFRESH_HOURS_UTC. Data stored without a version is 1.
// 2: drops season/lifetime passes and other weeks-long listings (MAX_EVENT_DAYS).
export const DATASET_VERSION = 2;

const HOUR_MS = 60 * 60 * 1000;
const REFRESH_HOURS_UTC = [6, 18]; // data is refreshed once after each of these, so every 12 hours
const OVERDUE_MS = 24 * HOUR_MS; // data this old means the cron isn't refreshing, so requests try too
const OVERDUE_RETRY_MS = HOUR_MS; // per-isolate gap between those request-driven tries
const FAILURE_BACKOFF_MS = 5 * 60 * 1000; // no upstream attempts this soon after a failed one
const UPSTREAM_TIMEOUT_MS = 30 * 1000;
const RENDER_KV_TTL = 3 * 24 * 60 * 60; // seconds a stored render is kept, past its dataset's day

const EDGE_TTL = 60 * 60; // seconds a response stays in the edge cache
const STALE_EDGE_TTL = 5 * 60; // ...when the data is overdue, so a recovery shows up quickly
const NOT_FOUND_EDGE_TTL = 5 * 60;
const BROWSER_TTL = 10 * 60; // what GitHub Pages used to send

const CONTENT_TYPES = {
  metadata: 'application/json; charset=utf-8',
  calendar: 'text/calendar; charset=utf-8',
  events: 'application/json; charset=utf-8',
};

const HOMEPAGE_PATHS = new Set(['/', '/index.html']);

/** Per-isolate retry timers: plain numbers, since Workers can't await I/O that another request started. */
let lastOverdueAttempt = 0;
let lastRefreshFailure = 0;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const route = matchDataRoute(url.pathname);
    if (route) return serveData(request, url, route, env, ctx);
    if (HOMEPAGE_PATHS.has(url.pathname)) return serveHomepage(request);
    return fetch(request);
  },

  async scheduled(controller, env) {
    await refreshIfDue(env, controller.scheduledTime);
  },
};

/**
 * Cron entry point, run hourly. Refreshes from Smoothcomp only once the
 * stored data predates the latest of REFRESH_HOURS_UTC, or was built under
 * older parsing rules (DATASET_VERSION), so the listing is parsed twice a
 * day and a failed refresh is retried an hour later. Returns whether it
 * refreshed.
 */
export async function refreshIfDue(env, now = Date.now()) {
  const due = latestScheduledRefresh(now);
  const current = (data) => data.version === DATASET_VERSION && Date.parse(data.fetchedAt) >= due;
  const state = await env.DATA.get(STATE_KEY, { type: 'json' });
  if (state && current(state)) return false;
  if (!state) {
    const stored = await env.DATA.get(DATASET_KEY, { type: 'json' });
    if (stored && current(stored)) {
      await env.DATA.put(STATE_KEY, JSON.stringify(stateOf(stored))); // dataset from before the state key existed
      return false;
    }
  }
  await refreshDataset(env);
  return true;
}

/** The most recent of REFRESH_HOURS_UTC at or before `now`, as a timestamp. */
export function latestScheduledRefresh(now) {
  const date = new Date(now);
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const today = REFRESH_HOURS_UTC.map((hour) => midnight + hour * HOUR_MS).filter((t) => t <= now);
  return today.length ? Math.max(...today) : midnight - (24 - Math.max(...REFRESH_HOURS_UTC)) * HOUR_MS;
}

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

  // Path only, so calendar apps' cache-busting query strings can't bypass the edge cache.
  const cacheUrl = url.origin + url.pathname;
  const cache = caches.default;
  // The request's headers let match() answer If-None-Match / If-Modified-Since with a 304.
  let response = await cache.match(new Request(cacheUrl, { headers: request.headers }));

  if (!response) {
    try {
      response = await respondFromStore(route, env, ctx);
    } catch (err) {
      console.error(`No data to serve: ${err.message}`);
      return new Response('Calendar data is temporarily unavailable. Try again shortly.\n', {
        status: 503,
        headers: { 'Retry-After': '300', 'Cache-Control': 'no-store' },
      });
    }
    ctx.waitUntil(
      cache.put(cacheUrl, response.clone())
        .catch((err) => console.error(`Edge cache write failed: ${err.message}`))
    );
    response = conditional(request, response);
  }

  return request.method === 'HEAD' ? new Response(null, response) : response;
}

/**
 * A data response built from KV: the stored render for the current
 * dataset version if there is one, else rendered now and stored, so each
 * file is rendered about once per refresh rather than once per data
 * center per hour.
 */
async function respondFromStore(route, env, ctx) {
  const state = await loadState(env, ctx);
  if (route.kind !== 'metadata' && !state.slugs.includes(route.slug)) return notFound();

  const key = renderKey(state.fetchedAt, route);
  let body = await env.DATA.get(key);
  let fetchedAt = state.fetchedAt;
  if (body === null) {
    const dataset = state.dataset
      ?? (await env.DATA.get(DATASET_KEY, { type: 'json', cacheTtl: 300 }))
      ?? (await refreshDataset(env));
    body = renderBody(route, dataset);
    if (body === null) return notFound();
    fetchedAt = dataset.fetchedAt;
    // A data center can briefly see the new state before the new dataset: store only renders that match their key.
    if (fetchedAt === state.fetchedAt) {
      ctx.waitUntil(
        env.DATA.put(key, body, { expirationTtl: RENDER_KV_TTL })
          .catch((err) => console.error(`Could not store render ${key}: ${err.message}`))
      );
    }
  }
  return dataResponse(route, body, fetchedAt, state.overdue);
}

/**
 * The current dataset's version and slugs, and whether it is overdue
 * (which also starts a background refresh, in case the cron has stopped).
 * Before the cron first writes the state key, it is derived from the
 * dataset, and with nothing stored at all, fetched from upstream.
 */
async function loadState(env, ctx) {
  if (!env.DATA) throw new Error('KV binding DATA is not configured (see wrangler.toml)');
  let state = await env.DATA.get(STATE_KEY, { type: 'json', cacheTtl: 300 });
  if (!state) {
    const dataset = (await env.DATA.get(DATASET_KEY, { type: 'json', cacheTtl: 300 }))
      ?? (await refreshDataset(env));
    state = { ...stateOf(dataset), dataset };
  }

  const overdue = Date.now() - Date.parse(state.fetchedAt) > OVERDUE_MS;
  if (overdue && Date.now() - lastOverdueAttempt > OVERDUE_RETRY_MS) {
    lastOverdueAttempt = Date.now();
    ctx.waitUntil(refreshDataset(env).catch(() => {})); // already logged
  }
  return { ...state, overdue };
}

function stateOf(dataset) {
  return { version: dataset.version, fetchedAt: dataset.fetchedAt, slugs: dataset.countries.map((c) => c.slug) };
}

function renderKey(fetchedAt, route) {
  return `render:v${FORMAT_VERSION}:${fetchedAt}:${route.kind}${route.slug ? `:${route.slug}` : ''}`;
}

/** Fetch and parse the listing, then store it as the new last good dataset. */
async function refreshDataset(env) {
  if (Date.now() - lastRefreshFailure < FAILURE_BACKOFF_MS) {
    throw new Error('upstream refresh failed recently; not retrying yet');
  }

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
    dataset = { version: DATASET_VERSION, ...buildDataset(events, new Date().toISOString()) };
  } catch (err) {
    lastRefreshFailure = Date.now();
    console.error(`Refresh from upstream failed: ${err.name}: ${err.message}`);
    throw err;
  }

  try {
    await env.DATA.put(DATASET_KEY, JSON.stringify(dataset));
    await env.DATA.put(STATE_KEY, JSON.stringify(stateOf(dataset))); // after the dataset it describes
  } catch (err) {
    console.error(`Refreshed but could not store dataset: ${err.message}`); // still good data, so serve it
  }
  console.log(`Refreshed: ${dataset.totalEvents} events in ${dataset.countries.length} countries`);
  return dataset;
}

/** The body for a data route, or null if the dataset has no such country. */
function renderBody(route, dataset) {
  if (route.kind === 'metadata') return renderMetadata(dataset);
  const country = countriesBySlug(dataset).get(route.slug);
  if (!country) return null;
  return route.kind === 'calendar' ? renderCalendar(country, dataset.fetchedAt) : renderEventList(country);
}

function dataResponse(route, body, fetchedAt, overdue) {
  const fetched = new Date(fetchedAt);
  return new Response(body, {
    headers: {
      'Content-Type': CONTENT_TYPES[route.kind],
      'Cache-Control': `public, max-age=${BROWSER_TTL}, s-maxage=${overdue ? STALE_EDGE_TTL : EDGE_TTL}`,
      ETag: `"${FORMAT_VERSION}-${fetched.getTime()}"`,
      'Last-Modified': fetched.toUTCString(),
      'Access-Control-Allow-Origin': '*', // GitHub Pages allowed cross-origin reads
    },
  });
}

function notFound() {
  return new Response('Not Found\n', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': `public, max-age=60, s-maxage=${NOT_FOUND_EDGE_TTL}`,
    },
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
