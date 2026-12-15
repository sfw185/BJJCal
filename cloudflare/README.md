# Cloudflare Worker: calendar data at the edge

`bjjcal.app` is proxied through Cloudflare, and the Worker in `src/` is
routed at `bjjcal.app/*`. It does two jobs:

1. **Serves all calendar data**, generated on demand from the Smoothcomp
   listing. There is no scheduled scrape or deploy.

   | Path | What |
   |---|---|
   | `/metadata.json` | Country list for the dropdown |
   | `/calendars/<slug>.ics` | Subscribable feed per country |
   | `/events/<slug>.json` | Upcoming-events preview per country |

2. **Injects the visitor's country** into the homepage
   (`window.__CF_COUNTRY__`) so the dropdown can pre-select it.

Everything else (`/`, `/icons/...`) is passed through to the GitHub Pages
origin, which now only hosts `static/` and redeploys only when those files
change (`.github/workflows/deploy-pages.yml`).

## How a data request is answered

```
request ─▶ edge cache hit? ──yes──▶ respond
              │ no
              ▼
          KV "dataset:v1" ──fresh (< 6h)──▶ render, cache 1h, respond
              │ stale                 │
              │                       └─ empty (first deploy only):
              ▼                          fetch Smoothcomp now, store, respond
          render from stale data, cache 5 min, respond,
          and refresh from Smoothcomp in the background
```

- **Edge cache** (Cache API): rendered responses, per URL, per Cloudflare
  data center. Query strings are ignored, so cache-busting parameters from
  calendar apps don't bypass it. Responses carry `ETag`/`Last-Modified`,
  so polling clients get `304`s.
- **KV** (`DATA` binding): the last good dataset (the parsed listing,
  grouped by country, about 200 KB), shared by every data center. It is
  only replaced by a refresh that fetched *and* parsed successfully, so if
  Smoothcomp is down or changes its page layout, the site keeps serving
  the last good data (and logs the failure) instead of erroring.
- **Upstream**: one fetch of `smoothcomp.com/en/events/upcoming` per
  refresh, covering every country. Retries back off for 5 minutes after a
  failure.

The only case that returns an error (`503`, `Retry-After: 300`) is KV
being empty *and* Smoothcomp being unreachable, which can only happen
before the first successful fetch.

Slugs, event UIDs and the `.ics` output are byte-for-byte what the old
Python generator produced (checked against its output on the live
listing), so existing subscriptions carry on unchanged. `test/ical.test.js`
pins that output.

## Deploying

Requires an authenticated wrangler session (`npx wrangler login`, or a
`CLOUDFLARE_API_TOKEN` scoped to Workers, Workers KV and the `bjjcal.app`
zone).

```
cd cloudflare
npm test
npx wrangler@4 deploy
```

The first deploy creates the KV namespace automatically (wrangler 4
provisions bindings that have no `id`). `npx wrangler@4 deploy --dry-run`
bundles without publishing.

### First cutover from GitHub Pages data files

Do these in order. Until step 3, GitHub Pages still holds the old
generated files, so rolling back the Worker is enough to undo everything.

1. **Deploy the Worker** from this branch (above).
2. **Warm it and verify** (the first request fetches Smoothcomp, a few
   seconds):
   ```
   curl -s https://bjjcal.app/metadata.json | head -5
   curl -sI https://bjjcal.app/calendars/australia.ics
   ```
   Expect `200`, `content-type: text/calendar; charset=utf-8`, and today's
   `generated_at`. A `503` means the Worker could not fetch Smoothcomp:
   check the logs (below). If Smoothcomp refuses requests from Cloudflare,
   roll back with `npx wrangler@4 rollback` and stop here.
3. **Merge**. The Pages workflow redeploys `static/` without the old data
   files, and the schedule is gone.

## Checking on it

```
# Data age: generated_at should never be much more than 6h old
curl -s https://bjjcal.app/metadata.json | grep generated_at

# Second request should report cf-cache-status: HIT
curl -sI https://bjjcal.app/calendars/australia.ics | grep -iE 'cf-cache-status|etag'

# Country injection on the homepage
curl -s https://bjjcal.app/ | grep -oE '<script>window\.__CF_COUNTRY__=[^<]*</script>'
```

The page's "Updated ..." line shows the same `generated_at`, so stale data
is visible to anyone looking at the site.

Logs (refresh successes and failures) are in the dashboard under the
Worker's **Observability** tab, or live via `npx wrangler@4 tail`. Log
lines start with `Refreshed:`, `Refresh from upstream failed:` or
`No data to serve:`.

**Force a refresh now**: delete the stored dataset, then purge the edge
cache (Caching → Configuration → Purge Everything) so the next request
reaches the Worker and refetches:

```
npx wrangler@4 kv key delete dataset:v1 --binding DATA --remote
```

## CPU budget

A refresh (parsing the ~1 MB listing page) takes roughly 6-15 ms of CPU;
every other request takes 1-2 ms. Workers Paid allows 30 s per request.
On Workers Free (10 ms) refreshes could intermittently be cut off.
Visitors would still get the last good data, but it would stop updating:
if `generated_at` stops advancing and the logs show exceeded-CPU errors,
that's why.

## Local development

```
npm test                       # unit tests, no dependencies
npx wrangler@4 dev             # local Worker, fetches the real listing
npx wrangler@4 dev --var UPSTREAM_URL:http://127.0.0.1:9000/listing.html
                               # ...or a saved copy served locally
```

`UPSTREAM_URL` only exists for local testing; production uses the real
listing URL.

---

## Rebuilding the zone from scratch

These are already done, kept in case the zone or Worker ever needs to be
rebuilt.

**1. Proxy the domain (orange-cloud it).** DNS tab → find the `bjjcal.app`
(and `www`, if used) records → click the grey cloud icon to turn it
orange (Proxied). **Do this only after** setting SSL/TLS mode to "Full" or
"Full (strict)" (SSL/TLS tab → Overview) - GitHub Pages already serves
valid HTTPS and force-redirects HTTP → HTTPS, so leaving the mode on
"Flexible" makes Cloudflare talk HTTP to GitHub's origin, which redirects
back to HTTPS, producing an infinite redirect loop that takes the site
down. This is the single most common way this kind of setup breaks.

**2. Deploy the Worker** with `npx wrangler@4 deploy` as above. It
creates the Worker, its route (`bjjcal.app/*`, from `wrangler.toml`) and
its KV namespace.

---

## Caching static icons at Cloudflare's edge

`static/icons/chevron-down.svg` (the select-dropdown arrow) is a small,
effectively-immutable file, but GitHub Pages sends the same
`Cache-Control: max-age=600` (10 minutes) on it as it does on `index.html`
- there's no way to configure GitHub Pages to treat it differently, since
it's static hosting with no per-path config.

Since the domain is proxied, a **Cache Rule** lets Cloudflare override
that at the edge for just this path:

**Rules → Overview → Create rule → Cache Rule**

- Rule name: `Cache static icons`
- When incoming requests match: `starts_with(http.request.uri.path, "/icons/")`
- Then:
  - Eligible for cache: **Eligible**
  - Edge Cache TTL: **1 month** (or longer - it only matters until the file
    changes)
  - Browser Cache TTL: **1 month**

The Worker passes `/icons/` requests straight through, so the rule
applies to them as before.

**Trade-off:** because there's no content hash in the filename (no build
step generates one), if `chevron-down.svg` is ever edited, browsers and
Cloudflare's edge will keep serving the old bytes for up to a month unless
you either purge the cache for that path (Caching → Configuration → Purge
Cache → Custom Purge → enter the URL) or rename the file so its URL
changes.
