/**
 * Groups parsed events into the per-country dataset the Worker stores and
 * serves from, and renders the JSON files the front end reads.
 *
 * Slugs and grouping are ported from the original Python generator and
 * must not drift: a slug is the subscription URL people already have in
 * their calendar apps (calendars/<slug>.ics).
 */

/**
 * @param {ReturnType<import('./smoothcomp.js').parseListing>} events
 *   sorted by start date
 * @param {string} fetchedAt ISO timestamp of the upstream fetch
 */
export function buildDataset(events, fetchedAt) {
  // Group by ISO country code, not the human-readable name: source data
  // splinters some countries by region (UK events carry "United Kingdom",
  // "England", "Scotland", "Wales", or "Northern Ireland" for the same GB
  // code), which would otherwise produce duplicate calendars.
  const byCode = new Map();
  for (const event of events) {
    const code = event.code ?? 'UNKNOWN';
    if (!byCode.has(code)) byCode.set(code, []);
    byCode.get(code).push(event);
  }

  // Most events first; stable sort keeps first-seen order on ties.
  const codes = [...byCode.keys()]
    .sort((a, b) => byCode.get(b).length - byCode.get(a).length)
    .filter((code) => code !== 'UNKNOWN');

  return {
    fetchedAt,
    totalEvents: events.length,
    countries: codes.map((code) => {
      const countryEvents = byCode.get(code);
      const name = displayName(countryEvents);
      return {
        name,
        slug: slugify(name),
        code,
        events: countryEvents.map(({ id, name, url, start, end, city, country }) => ({
          id, name, url, start, end, city, country,
        })),
      };
    }),
  };
}

/** Most common human-readable name among a code's events (first seen wins ties). */
function displayName(events) {
  const counts = new Map();
  for (const { country } of events) {
    if (country) counts.set(country, (counts.get(country) ?? 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [name, count] of counts) {
    if (count > bestCount) {
      best = name;
      bestCount = count;
    }
  }
  return best ?? 'Unknown';
}

/** URL-safe slug: lowercase, drop punctuation, hyphenate whitespace. */
export function slugify(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}_\s-]/gu, '')
    .replace(/[-\s]+/gu, '-');
}

/**
 * Country lookup by slug. If two countries ever share a slug the later one
 * wins, matching the old generator, where the later file overwrote the
 * earlier one.
 */
export function countriesBySlug(dataset) {
  return new Map(dataset.countries.map((c) => [c.slug, c]));
}

/** metadata.json: the country list that populates the dropdown. */
export function renderMetadata(dataset) {
  return JSON.stringify({
    generated_at: dataset.fetchedAt,
    total_events: dataset.totalEvents,
    countries: dataset.countries.map(({ name, slug, events, code }) => ({
      name, slug, count: events.length, code,
    })),
  }, null, 2);
}

/** events/<slug>.json: the upcoming-events preview list for one country. */
export function renderEventList(country) {
  return JSON.stringify(
    country.events.map(({ id, name, url, start, end, city }) => ({
      id, name, url, start_date: start, end_date: end, city: city || '',
    })),
    null,
    2
  );
}
