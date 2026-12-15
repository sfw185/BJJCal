import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Minimal stand-ins for the Workers runtime: KV, the edge cache, and the
// upstream fetch. Each test imports a fresh copy of the Worker so its
// per-isolate retry throttles start clean.

const HOUR = 60 * 60 * 1000;
const PAGE = `<div :category-groups="{&quot;1&quot;:[{&quot;id&quot;:3,&quot;name&quot;:&quot;Brazilian Jiu-Jitsu&quot;}]}"></div>
<script>
var events = [{"id":7,"url":"https://smoothcomp.com/en/event/7","title":"Gold Coast Open","categoryGroups":["3"],"startdate":"2027-03-01","enddate":"2027-03-02","location_city":"Gold Coast","location_country":"AU","location_country_human":"Australia"}]
</script>`;

let kv;
let edge;
let upstream;
let upstreamCalls;
let waits;
let workerCount = 0;

beforeEach(() => {
  kv = new Map();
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
    async get(key, { type }) {
      const value = kv.get(key);
      return value && type === 'json' ? JSON.parse(value) : value ?? null;
    },
    async put(key, value) {
      kv.set(key, value);
    },
  },
});

async function freshWorker() {
  return (await import(`../src/worker.js?instance=${workerCount++}`)).default;
}

async function get(worker, path, init) {
  const ctx = { waitUntil: (p) => waits.push(p) };
  const response = await worker.fetch(new Request(`https://bjjcal.app${path}`, init), env(), ctx);
  await Promise.all(waits);
  return response;
}

function storeDataset(ageMs) {
  kv.set('dataset:v1', JSON.stringify({
    fetchedAt: new Date(Date.now() - ageMs).toISOString(),
    totalEvents: 1,
    countries: [{
      name: 'Australia', slug: 'australia', code: 'AU',
      events: [{ id: '1', name: 'Stored Event', url: 'https://smoothcomp.com/en/event/1', start: '2027-01-01', end: '2027-01-01', city: '', country: 'Australia' }],
    }],
  }));
}

test('first request fetches upstream, stores the dataset and caches the response', async () => {
  const worker = await freshWorker();
  const res = await get(worker, '/calendars/australia.ics');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'text/calendar; charset=utf-8');
  assert.match(await res.text(), /SUMMARY:Gold Coast Open/);
  assert.equal(upstreamCalls, 1);
  assert.equal(JSON.parse(kv.get('dataset:v1')).totalEvents, 1);
  assert.ok(edge.has('https://bjjcal.app/calendars/australia.ics'));

  // A cache-busting query string still hits the edge cache.
  const again = await get(worker, '/calendars/australia.ics?t=123');
  assert.equal(again.status, 200);
  assert.equal(upstreamCalls, 1);
});

test('fresh stored data is served without touching upstream', async () => {
  storeDataset(HOUR);
  const res = await get(await freshWorker(), '/events/australia.json');
  assert.equal(res.status, 200);
  assert.equal((await res.json())[0].name, 'Stored Event');
  assert.match(res.headers.get('Cache-Control'), /s-maxage=3600/);
  assert.equal(upstreamCalls, 0);
});

test('stale data is served immediately and refreshed in the background', async () => {
  storeDataset(7 * HOUR);
  const res = await get(await freshWorker(), '/events/australia.json');
  assert.equal((await res.json())[0].name, 'Stored Event');
  assert.match(res.headers.get('Cache-Control'), /s-maxage=300/);
  assert.equal(upstreamCalls, 1);
  assert.match(kv.get('dataset:v1'), /Gold Coast Open/);
});

test('upstream failure keeps serving the last good data', async () => {
  storeDataset(7 * HOUR);
  upstream = () => new Response('<html>redesigned</html>');
  const worker = await freshWorker();
  const res = await get(worker, '/metadata.json');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).countries[0].slug, 'australia');
  assert.match(kv.get('dataset:v1'), /Stored Event/);

  upstream = () => new Response('down', { status: 502 });
  edge.clear();
  const again = await get(worker, '/metadata.json');
  assert.equal(again.status, 200);
  assert.equal(upstreamCalls, 1, 'no retry inside the cooldown');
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

test('unknown slugs 404, bad methods 405, HEAD has no body', async () => {
  storeDataset(HOUR);
  const worker = await freshWorker();
  assert.equal((await get(worker, '/calendars/atlantis.ics')).status, 404);
  assert.equal((await get(worker, '/metadata.json', { method: 'POST' })).status, 405);
  const head = await get(worker, '/calendars/australia.ics', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});

test('matching If-None-Match gets a 304', async () => {
  storeDataset(HOUR);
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
