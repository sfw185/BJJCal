import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DATASET_VERSION } from '../src/worker.js';

/**
 * Minimal stand-ins for the Workers runtime: KV, the edge cache, and the
 * upstream fetch. Each test imports a fresh copy of the Worker so its
 * per-isolate retry timers start clean (a fresh copy also stands in for
 * another data center).
 */

const HOUR = 60 * 60 * 1000;
const DATASET_KEY = 'dataset:v1';
const STATE_KEY = 'dataset:v1:state';
const PAGE = `<div :category-groups="{&quot;1&quot;:[{&quot;id&quot;:3,&quot;name&quot;:&quot;Brazilian Jiu-Jitsu&quot;}]}"></div>
<script>
var events = [{"id":7,"url":"https://smoothcomp.com/en/event/7","title":"Gold Coast Open","categoryGroups":["3"],"startdate":"2027-03-01","enddate":"2027-03-02","location_city":"Gold Coast","location_country":"AU","location_country_human":"Australia"}]
</script>`;

let kv;
let kvOptions;
let kvGets;
let edge;
let upstream;
let upstreamCalls;
let waits;
let workerCount = 0;

beforeEach(() => {
  kv = new Map();
  kvOptions = new Map();
  kvGets = [];
  edge = new Map();
  upstream = () => new Response(PAGE);
  upstreamCalls = 0;
  waits = [];
  globalThis.caches = {
    default: {
      async match(request) {
        const hit = edge.get(new URL(request.url).href);
        return hit ? hit.clone() : undefined;
      },
      async put(url, response) {
        edge.set(url, response);
      },
    },
  };
  globalThis.fetch = async (input) => {
    upstreamCalls++;
    return upstream(input);
  };
});

const env = () => ({
  DATA: {
    async get(key, options) {
      kvGets.push(key);
      const type = typeof options === 'string' ? options : options?.type;
      const value = kv.get(key);
      if (value === undefined) return null;
      return type === 'json' ? JSON.parse(value) : value;
    },
    async put(key, value, options) {
      kv.set(key, value);
      kvOptions.set(key, options);
    },
  },
});

async function freshModule() {
  return import(`../src/worker.js?instance=${workerCount++}`);
}

async function freshWorker() {
  return (await freshModule()).default;
}

async function get(worker, path, init) {
  const ctx = { waitUntil: (p) => waits.push(p) };
  const response = await worker.fetch(new Request(`https://bjjcal.app${path}`, init), env(), ctx);
  await Promise.all(waits);
  return response;
}

/**
 * Store a one-country dataset fetched at `fetchedAt`, with its state key
 * unless told otherwise. `version: null` stores it without a version, as
 * data from before DATASET_VERSION existed.
 */
function store({ fetchedAt, name = 'Stored Event', state = true, stateFetchedAt = fetchedAt, version = DATASET_VERSION }) {
  const iso = new Date(fetchedAt).toISOString();
  const versioned = version === null ? {} : { version };
  kv.set(DATASET_KEY, JSON.stringify({
    ...versioned,
    fetchedAt: iso,
    totalEvents: 1,
    countries: [{
      name: 'Australia', slug: 'australia', code: 'AU',
      events: [{ id: '1', name, url: 'https://smoothcomp.com/en/event/1', start: '2027-01-01', end: '2027-01-01', city: '', country: 'Australia' }],
    }],
  }));
  if (state) {
    kv.set(STATE_KEY, JSON.stringify({ ...versioned, fetchedAt: new Date(stateFetchedAt).toISOString(), slugs: ['australia'] }));
  }
  return iso;
}

const renderKeys = () => [...kv.keys()].filter((key) => key.startsWith('render:'));

test('first request fetches upstream, stores dataset, state and render, and caches the response', async () => {
  const worker = await freshWorker();
  const res = await get(worker, '/calendars/australia.ics');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'text/calendar; charset=utf-8');
  assert.match(await res.text(), /SUMMARY:Gold Coast Open/);
  assert.equal(upstreamCalls, 1);
  const dataset = JSON.parse(kv.get(DATASET_KEY));
  assert.equal(dataset.totalEvents, 1);
  assert.deepEqual(JSON.parse(kv.get(STATE_KEY)), {
    version: DATASET_VERSION, fetchedAt: dataset.fetchedAt, slugs: ['australia'],
  });
  assert.deepEqual(renderKeys(), [`render:v1:${dataset.fetchedAt}:calendar:australia`]);
  assert.ok(kvOptions.get(renderKeys()[0]).expirationTtl > 0, 'stored renders expire');
  assert.ok(edge.has('https://bjjcal.app/calendars/australia.ics'));

  // A cache-busting query string still hits the edge cache.
  const again = await get(worker, '/calendars/australia.ics?t=123');
  assert.equal(again.status, 200);
  assert.equal(upstreamCalls, 1);
});

test('stored data is served without touching upstream, and the render is stored', async () => {
  const fetchedAt = store({ fetchedAt: Date.now() - HOUR });
  const res = await get(await freshWorker(), '/events/australia.json');
  assert.equal(res.status, 200);
  assert.equal((await res.json())[0].name, 'Stored Event');
  assert.match(res.headers.get('Cache-Control'), /s-maxage=3600/);
  assert.equal(upstreamCalls, 0);
  assert.deepEqual(renderKeys(), [`render:v1:${fetchedAt}:events:australia`]);
});

test('another data center serves the stored render without reading the dataset', async () => {
  store({ fetchedAt: Date.now() - HOUR });
  const first = await get(await freshWorker(), '/calendars/australia.ics');
  const body = await first.text();

  edge.clear();
  kvGets = [];
  const second = await get(await freshWorker(), '/calendars/australia.ics');
  assert.equal(await second.text(), body);
  assert.equal(second.headers.get('ETag'), first.headers.get('ETag'));
  assert.ok(!kvGets.includes(DATASET_KEY), `read ${kvGets.join(', ')}`);
});

test('a new dataset version is rendered afresh', async () => {
  store({ fetchedAt: Date.now() - 2 * HOUR });
  await get(await freshWorker(), '/events/australia.json');
  store({ fetchedAt: Date.now() - HOUR, name: 'Newer Event' });
  edge.clear();
  const res = await get(await freshWorker(), '/events/australia.json');
  assert.equal((await res.json())[0].name, 'Newer Event');
  assert.equal(renderKeys().length, 2);
});

test('requests leave refreshing to the cron while the data is not overdue', async () => {
  store({ fetchedAt: Date.now() - 20 * HOUR });
  const res = await get(await freshWorker(), '/metadata.json');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('Cache-Control'), /s-maxage=3600/);
  assert.equal(upstreamCalls, 0);
});

test('overdue data is served and refreshed in the background, at most hourly per isolate', async () => {
  store({ fetchedAt: Date.now() - 30 * HOUR });
  const worker = await freshWorker();
  const res = await get(worker, '/events/australia.json');
  assert.equal((await res.json())[0].name, 'Stored Event');
  assert.match(res.headers.get('Cache-Control'), /s-maxage=300/);
  assert.equal(upstreamCalls, 1);
  assert.match(kv.get(DATASET_KEY), /Gold Coast Open/);

  store({ fetchedAt: Date.now() - 30 * HOUR });
  edge.clear();
  await get(worker, '/events/australia.json');
  assert.equal(upstreamCalls, 1, 'no second request-driven refresh within the hour');
});

test('without a state key the dataset stands in for it', async () => {
  store({ fetchedAt: Date.now() - HOUR, state: false });
  const res = await get(await freshWorker(), '/calendars/australia.ics');
  assert.equal(res.status, 200);
  assert.equal(upstreamCalls, 0);
  assert.equal(renderKeys().length, 1);
});

test('a render of an older dataset is served but not stored under a newer state', async () => {
  const older = store({ fetchedAt: Date.now() - 2 * HOUR, stateFetchedAt: Date.now() - HOUR });
  const res = await get(await freshWorker(), '/calendars/australia.ics');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('ETag'), `"1-${Date.parse(older)}"`);
  assert.deepEqual(renderKeys(), []);
});

test('upstream failure on the first request keeps backing off', async () => {
  upstream = () => new Response('<html>redesigned</html>');
  const worker = await freshWorker();
  assert.equal((await get(worker, '/metadata.json')).status, 503);
  assert.equal(kv.get(DATASET_KEY), undefined, 'nothing unparseable is stored');
});

test('nothing stored and upstream down returns 503, then backs off', async () => {
  upstream = () => { throw new TypeError('Network connection lost.'); };
  const worker = await freshWorker();
  const res = await get(worker, '/metadata.json');
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('Retry-After'), '300');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  await get(worker, '/metadata.json');
  assert.equal(upstreamCalls, 1);
});

test('unknown slugs 404 without reading the dataset, bad methods 405, HEAD has no body', async () => {
  store({ fetchedAt: Date.now() - HOUR });
  const worker = await freshWorker();
  assert.equal((await get(worker, '/calendars/atlantis.ics')).status, 404);
  assert.ok(!kvGets.includes(DATASET_KEY));
  assert.equal((await get(worker, '/metadata.json', { method: 'POST' })).status, 405);
  const head = await get(worker, '/calendars/australia.ics', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});

test('matching If-None-Match gets a 304', async () => {
  store({ fetchedAt: Date.now() - HOUR });
  const worker = await freshWorker();
  const first = await get(worker, '/events/australia.json');
  edge.clear();
  const res = await get(worker, '/events/australia.json', {
    headers: { 'If-None-Match': first.headers.get('ETag') },
  });
  assert.equal(res.status, 304);
});

test('other paths pass through to the origin untouched', async () => {
  upstream = (req) => new Response(`origin:${new URL(req.url).pathname}`);
  const res = await get(await freshWorker(), '/icons/chevron-down.svg');
  assert.equal(await res.text(), 'origin:/icons/chevron-down.svg');
});

test('route matching decodes slugs and rejects mismatched extensions', async () => {
  const { matchDataRoute } = await import('../src/worker.js');
  assert.deepEqual(matchDataRoute('/calendars/t%C3%BCrkiye.ics'), { kind: 'calendar', slug: 'türkiye' });
  assert.deepEqual(matchDataRoute('/events/japan.json'), { kind: 'events', slug: 'japan' });
  assert.equal(matchDataRoute('/calendars/japan.json'), null);
  assert.equal(matchDataRoute('/calendars/%E0%A4%A.ics'), null);
  assert.equal(matchDataRoute('/'), null);
});

test('scheduled refresh times are 06:00 and 18:00 UTC', async () => {
  const { latestScheduledRefresh } = await freshModule();
  const at = (iso) => new Date(latestScheduledRefresh(Date.parse(iso))).toISOString();
  assert.equal(at('2026-12-15T00:00:00Z'), '2026-12-14T18:00:00.000Z');
  assert.equal(at('2026-12-15T05:59:59Z'), '2026-12-14T18:00:00.000Z');
  assert.equal(at('2026-12-15T06:00:00Z'), '2026-12-15T06:00:00.000Z');
  assert.equal(at('2026-12-15T17:59:59Z'), '2026-12-15T06:00:00.000Z');
  assert.equal(at('2026-12-15T18:00:00Z'), '2026-12-15T18:00:00.000Z');
  assert.equal(at('2027-01-01T03:00:00Z'), '2026-12-31T18:00:00.000Z');
});

test('cron refreshes data from before the latest scheduled time, once', async () => {
  const mod = await freshModule();
  const now = Date.now();
  store({ fetchedAt: mod.latestScheduledRefresh(now) - HOUR });
  assert.equal(await mod.refreshIfDue(env(), now), true);
  assert.equal(upstreamCalls, 1);
  assert.match(kv.get(DATASET_KEY), /Gold Coast Open/);
  assert.equal(JSON.parse(kv.get(STATE_KEY)).fetchedAt, JSON.parse(kv.get(DATASET_KEY)).fetchedAt);

  assert.equal(await mod.refreshIfDue(env(), now), false, 'the next hourly run finds it done');
  assert.equal(upstreamCalls, 1);
});

test('cron leaves data from after the latest scheduled time alone', async () => {
  const mod = await freshModule();
  const now = Date.now();
  store({ fetchedAt: mod.latestScheduledRefresh(now) });
  assert.equal(await mod.refreshIfDue(env(), now), false);
  assert.equal(upstreamCalls, 0);
});

test('cron writes the state key for a current dataset stored without one', async () => {
  const mod = await freshModule();
  const now = Date.now();
  const fetchedAt = store({ fetchedAt: mod.latestScheduledRefresh(now), state: false });
  assert.equal(await mod.refreshIfDue(env(), now), false);
  assert.equal(upstreamCalls, 0);
  assert.deepEqual(JSON.parse(kv.get(STATE_KEY)), { version: DATASET_VERSION, fetchedAt, slugs: ['australia'] });
});

test('data built under older parsing rules is served until the next hourly cron refreshes it', async () => {
  const mod = await freshModule();
  const now = Date.now();
  store({ fetchedAt: mod.latestScheduledRefresh(now), version: null });

  // Requests keep serving it and never parse: the CPU budget is the cron's.
  const res = await get(mod.default, '/events/australia.json');
  assert.equal((await res.json())[0].name, 'Stored Event');
  assert.equal(upstreamCalls, 0);

  assert.equal(await mod.refreshIfDue(env(), now), true, 'refreshed although not time-due');
  assert.equal(JSON.parse(kv.get(STATE_KEY)).version, DATASET_VERSION);
  assert.match(kv.get(DATASET_KEY), /Gold Coast Open/);
  assert.equal(await mod.refreshIfDue(env(), now), false, 'then done until the next scheduled time');

  // Same without a state key, as the dataset stands in for it.
  kv.clear();
  store({ fetchedAt: mod.latestScheduledRefresh(now), version: 1, state: false });
  assert.equal(await (await freshModule()).refreshIfDue(env(), now), true);
});

test('a failed cron refresh keeps the last good data and reports the failure', async () => {
  const mod = await freshModule();
  const now = Date.now();
  store({ fetchedAt: mod.latestScheduledRefresh(now) - HOUR });
  upstream = () => new Response('down', { status: 502 });
  await assert.rejects(mod.refreshIfDue(env(), now), /HTTP 502/);
  assert.match(kv.get(DATASET_KEY), /Stored Event/);
});

test('the scheduled handler runs the refresh check', async () => {
  const mod = await freshModule();
  store({ fetchedAt: mod.latestScheduledRefresh(Date.now()) - HOUR });
  await mod.default.scheduled({ scheduledTime: Date.now() }, env(), { waitUntil() {} });
  assert.equal(upstreamCalls, 1);
});
