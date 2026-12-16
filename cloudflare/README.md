# Cloudflare Worker: calendar data at the edge

`bjjcal.app` is proxied through Cloudflare, and the Worker in `src/` is
routed at `bjjcal.app/*`. It does two jobs:

1. **Serves all calendar data**, generated from the Smoothcomp listing by
   the Worker itself and refreshed twice a day by its own cron. Nothing is
   scraped by GitHub Actions or deployed to Pages.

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
          KV "dataset:v1:state" (data version + slugs)
              │ ──unknown slug──▶ 404
              ▼
          KV stored render for this version? ──yes──▶ cache 1h, respond
              │ no
              ▼
          render from KV "dataset:v1", store the render, cache 1h, respond
          (KV empty, first deploy only: fetch Smoothcomp now, then the same)
```

- **Edge cache** (Cache API): responses, per URL, per Cloudflare data
  center. Query strings are ignored, so cache-busting parameters from
  calendar apps don't bypass it. Responses carry `ETag`/`Last-Modified`,
  so polling clients get `304`s.
- **KV** (`DATA` binding), shared by every data center:
  - `dataset:v1`: the last good dataset (the parsed listing, grouped by
    country, about 200 KB). Only a refresh that fetched *and* parsed
    successfully replaces it, so if Smoothcomp is down or changes its page
    layout, the site keeps serving the last good data (and logs the
    failure) instead of erroring.
  - `dataset:v1:state`: that dataset's `fetchedAt` and slugs, so a request
    can find its stored render without parsing the dataset.
  - `render:v1:<fetchedAt>:<kind>[:<slug>]`: each file, rendered by the
    first request that needed it after a refresh. Every other data center
    reads it instead of rendering again. Kept 3 days, then expired by KV.
- **Upstream**: one fetch of `smoothcomp.com/en/events/upcoming` per
  refresh, covering every country.

The only case that returns an error (`503`, `Retry-After: 300`) is KV
being empty *and* Smoothcomp being unreachable, which can only happen
before the first successful fetch.

## How the data is refreshed

An hourly Cron Trigger (`wrangler.toml`) runs `refreshIfDue`, which
fetches Smoothcomp only when the stored data predates the latest 06:00 or
18:00 UTC. So the listing is parsed twice a day, a failed attempt is
retried the next hour, and the runs in between only read one KV key. A
refresh writes `dataset:v1`, then `dataset:v1:state`; the next request for
each file renders and stores it for the new version.

If the data is ever more than 24 hours old (the cron has stopped
running), requests also start a background refresh, at most once an hour
per isolate, and responses are edge-cached for 5 minutes instead of an
hour, so a recovery shows up quickly.

**Changing what gets parsed or filtered?** Bump `DATASET_VERSION` in
`src/worker.js`. The cron also refreshes data built under an older
version, whatever the time, so the change goes live at the first hourly
run after the deploy rather than at the next 06:00 or 18:00 UTC. Edge-
cached responses can take up to another hour to expire; purge the cache
to see it at once.

Slugs, event UIDs and feed contents are what the old Python generator
produced (checked against its output on the live listing), so existing
subscriptions carry on unchanged. The bytes match too, with one exception.
Where an escape like `\,` falls exactly on the 75-octet fold, Python's
`icalendar` splits it across the fold and this Worker keeps it whole. Both
are valid RFC 5545 and unfold to the same text. `test/ical.test.js` pins
the output.

One deliberate difference: listings spanning more than 14 days
(`MAX_EVENT_DAYS` in `src/smoothcomp.js`) are dropped. Smoothcomp lists
season and lifetime passes, plus its own test event, as month- or
year-long "events", which sorted to the top of their country's list and
blocked out whole months in subscribers' calendars. Real competitions and
camps run 1-5 days.

## Deploying

Merging to `main` is the deploy. The **Worker** workflow
(`.github/workflows/worker.yml`) runs the tests on every pull request and
push that touches `cloudflare/`. On `main`, a deploy job follows once they
pass. Each Worker version is tagged with its commit's short SHA and
subject, so the dashboard and `npx wrangler@4 versions list` show which
commit is live. To redeploy `main` by hand, after a failed deploy for
example, open the workflow in the Actions tab and choose **Run workflow**.

The deploy job needs the `CLOUDFLARE_API_TOKEN` repository secret, a
Cloudflare API token limited to this account and the `bjjcal.app` zone.
Without it the job fails with an error naming the secret. To rotate it,
create a new token (My Profile → API Tokens), replace the secret (GitHub:
Settings → Secrets and variables → Actions), then delete the old token.

Deploying from a machine still works, with an authenticated wrangler
session (`npx wrangler login`, or such a token in `CLOUDFLARE_API_TOKEN`):

```
cd cloudflare
npm test
npx wrangler@4 deploy
```

Deploying also registers the hourly cron. The KV namespace was created by
the first deploy, and its id is pinned in `wrangler.toml` so every deploy
uses the same data. `npx wrangler@4 deploy --dry-run` bundles without
publishing.

**Rolling back**: `npx wrangler@4 rollback` restores the previous Worker
version. GitHub Pages stopped hosting the data files at the cutover
(2026-12-15), so only roll back to a version deployed on or after that
date. Older versions pass data URLs through to Pages, which now 404s them.
The next merge to `main` deploys again, so revert the bad commit too.

## Checking on it

```
# Data age: generated_at should be under about 13 hours old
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
lines start with `Refreshed:`, `Refresh from upstream failed:`,
`No data to serve:` or `Could not store render`. A failed cron run also
shows as an error under the Worker's **Cron Events**.

**Force a refresh now**: delete both data keys, then purge the edge cache
(Caching → Configuration → Purge Everything), so the next request reaches
the Worker and refetches. Deleting only the state key is not enough: it
is rebuilt from the dataset.

```
npx wrangler@4 kv key delete dataset:v1:state --binding DATA --remote
npx wrangler@4 kv key delete dataset:v1 --binding DATA --remote
```

## CPU budget (Workers Free)

The account is on Workers Free, which allows 10 ms of CPU per request or
cron run. Cloudflare tolerates a Worker exceeding that infrequently, but
one that does so consistently gets cut off (error 1102). That is why the
costly work happens about twice a day and everything else is cheap.
Measured in production on 2026-12-15:

| Work | CPU | How often |
|---|---|---|
| Edge-cache hit | 0-1 ms | most requests |
| Edge miss served from a stored render, or a 404 | 1 ms | per data center, at most hourly per file |
| Rendering and storing a file | 2-4 ms; the US feed 17 ms | once per file per refresh |
| Refresh (fetching and parsing the listing) | 26 ms | twice a day |
| Cron run with nothing to do | about 1 ms (one small KV read, like a 404) | 22 times a day |

If one of the expensive steps is cut off, nothing is lost: an unstored
render is retried by the next request for that file, and a failed refresh
by the next hourly run, with the last good data served meanwhile. If
`generated_at` stops advancing and the logs show `exceededCpu`, that's
why, and Workers Paid ($5/month, 30 s per request) removes the limit.

KV usage stays well inside Free's daily limits: about 250 writes (two
refreshes, each writing the dataset, the state and up to 123 renders)
of 1,000, and reads only on edge-cache misses.

## Local development

```
npm test                       # unit tests, no dependencies
npx wrangler@4 dev             # local Worker, fetches the real listing
npx wrangler@4 dev --var UPSTREAM_URL:http://127.0.0.1:9000/listing.html
                               # ...or a saved copy served locally
```

`UPSTREAM_URL` only exists for local testing; production uses the real
listing URL. To run the cron locally, start `wrangler dev` with
`--test-scheduled` and request
`http://localhost:8787/__scheduled?cron=0+*+*+*+*`.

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
its cron. On a different account, first remove the KV namespace `id` from
`wrangler.toml` so the deploy creates a new namespace, then pin the new id.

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

---

## Compressing the calendar feeds

Cloudflare compresses JSON and HTML by default but not `text/calendar`,
so a **Compression Rule** (set up 2026-12-15) turns it on for the feeds.
That shrinks the US feed from 194 KB to about 17 KB on every poll.

**Rules → Overview → Create rule → Compression Rule**

- Rule name: `Compress calendar feeds`
- When incoming requests match: **Custom filter expression**:
  `(http.response.content_type.media_type eq "text/calendar")`
- Compression options: **Enable Brotli and Gzip Compression**

Compressed responses carry weak ETags (`W/"..."`). The edge cache and the
Worker both still answer those with `304`. A client that accepts only
Zstandard gets the feed uncompressed.

To check it: `curl -sI -H 'Accept-Encoding: gzip'
https://bjjcal.app/calendars/australia.ics | grep -i content-encoding`
should print `content-encoding: gzip`.
