/**
 * Smoothcomp listing parser.
 *
 * All data comes from the events array embedded in the upcoming-events
 * listing page. Individual event pages sit behind a Cloudflare challenge
 * and cannot be fetched, but the listing already carries everything the
 * calendar needs.
 *
 * Ported from the original Python scraper. Event IDs, country codes and
 * display names must come out identical, because they determine calendar
 * UIDs and subscription URLs that people already have in their calendar
 * apps.
 */

export const LISTING_URL = 'https://smoothcomp.com/en/events/upcoming';
export const USER_AGENT = 'SmoothcompCalendar/1.0';

/**
 * Longest listing we treat as an actual event. Smoothcomp also lists
 * things that aren't events, such as season and lifetime passes ("Lifetime
 * Pass (Team)", "2027 BJJ Tour Season Pass") and test events, as
 * month- or year-long date ranges. Those sorted to the top of their
 * country's list and blocked out whole months in subscribers' calendars.
 * Real competitions and camps in the listing run 1-5 days, and the
 * non-events 28+ days, so 14 leaves a wide margin on both sides.
 */
export const MAX_EVENT_DAYS = 14;

/** Raised when the listing page cannot be parsed (layout changed). */
export class ScrapeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ScrapeError';
  }
}

/**
 * Parse the listing page HTML into BJJ events, sorted by start date
 * (events without a start date last).
 *
 * @param {string} html
 * @returns {Array<{id: string, name: string, url: string, start: string|null,
 *   end: string|null, city: string, country: string, code: string|null}>}
 */
export function parseListing(html) {
  const bjjIds = bjjCategoryIds(html);
  const all = rawEvents(html);
  const bjj = all.filter((e) =>
    (e.categoryGroups ?? []).some((cg) => bjjIds.has(cg))
  );
  const events = bjj
    .map(eventFromListing)
    .filter((e) => e && durationDays(e) <= MAX_EVENT_DAYS);
  // Array.prototype.sort is stable, so events on the same day keep their
  // listing order, as Python's sort did.
  events.sort((a, b) => {
    if (a.start === b.start) return 0;
    if (a.start === null) return 1;
    if (b.start === null) return -1;
    return a.start < b.start ? -1 : 1;
  });
  return events;
}

/** Days an event spans, inclusive (1 for a single day or no dates). */
function durationDays({ start, end }) {
  if (!start || !end) return 1;
  return (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1;
}

/**
 * Jiu-Jitsu category IDs, from the page's category mapping.
 * Format: :category-groups="{...html-encoded JSON...}"
 */
function bjjCategoryIds(html) {
  const match = html.match(/:category-groups="(.*?)"/);
  if (!match) {
    throw new ScrapeError('could not find :category-groups mapping on listing page');
  }
  const groups = JSON.parse(unescapeHtml(match[1]));
  const ids = new Set();
  for (const categories of Object.values(groups)) {
    for (const cat of categories) {
      if ((cat.name ?? '').includes('Jiu-Jitsu')) ids.add(String(cat.id));
    }
  }
  if (!ids.size) {
    throw new ScrapeError('no Jiu-Jitsu category IDs found in category mapping');
  }
  return ids;
}

/** The `var events = [...]` array from the listing page. */
function rawEvents(html) {
  const match = html.match(/var events = (\[.*?\])\s*\n/s);
  if (!match) {
    throw new ScrapeError('could not find `var events` array on listing page');
  }
  return JSON.parse(match[1]);
}

const NAMED_ENTITIES = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'", nbsp: ' ' };

/**
 * Decode HTML character references in an attribute value. The category
 * mapping only uses &quot; today; numeric references and the common named
 * ones are handled too. Anything else is left as-is.
 */
function unescapeHtml(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref) => {
    if (ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X'
        ? parseInt(ref.slice(2), 16)
        : parseInt(ref.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
  });
}

/** Trim and collapse the ragged whitespace found in source data. */
function clean(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s+([,.])/g, '$1');
}

/**
 * A YYYY-MM-DD string if `value` is a real calendar date, else null.
 * Accepts YYYY-MM-DD and the compact YYYYMMDD, like Python's
 * date.fromisoformat (the listing uses the former).
 */
function parseDate(value) {
  const match = typeof value === 'string' && value.match(/^(\d{4})-?(\d{2})-?(\d{2})$/);
  if (!match || (value.length !== 8 && value.length !== 10)) return null;
  const [y, m, d] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
    ? `${match[1]}-${match[2]}-${match[3]}`
    : null;
}

/**
 * Reduce location_city to just the city name.
 *
 * Source data appends a region using whichever separator that country's
 * convention favors, so strip whatever follows the first one: comma
 * ("Brisbane, Queensland"), slash ("Florianopolis/SC"), or " - "
 * ("Fortaleza - CE"), or a bare hyphen directly against a 2-letter state
 * code with no space ("Brasilia-DF"). German and Austrian listings prefix
 * a postal code instead, with no separator at all ("63762 Grossostheim",
 * "A-2344 Maria Enzersdorf"); Australian ones suffix a state code and
 * postcode ("Narre Warren VIC 3805"). A few records jam an entire street
 * address in here (e.g. "205 Wolf street Pearcy, AR 71964 United States")
 * - those aren't safely recoverable without guessing at which fragment is
 * the real city, so they're left as-is rather than risking a wrong guess
 * elsewhere.
 */
function extractCity(value) {
  let text = clean(value);
  for (const sep of [',', '/', ' - ']) text = text.split(sep)[0];
  text = text.trim();
  text = text.replace(/^[A-Za-z]{0,3}-?\d{3,6}\s+/, ''); // leading postal code
  text = text.replace(/\s+[A-Za-z]{2,3}\s+\d{3,6}$/, ''); // trailing state + postcode
  text = text.replace(/\s*-[A-Z]{2}$/, ''); // trailing bare-hyphen state code
  return /^\d+$/.test(text) ? '' : text;
}

/** One entry of the listing's events array, or null if unusable. */
function eventFromListing(data) {
  const { url, id } = data;
  if (!url || id === null || id === undefined) return null;

  // Codes are ISO 3166-1 alpha-2, except UK sub-regions (e.g. GB-SCT)
  // which collapse to GB so they match Cloudflare's cf.country field.
  const code = clean(data.location_country).toUpperCase().split('-')[0] || null;

  const start = parseDate(data.startdate);
  let end = parseDate(data.enddate);
  // Source data occasionally has end before start (an organizer typo
  // upstream), or no end at all; clamp so neither the preview list nor the
  // calendar ever shows a backwards range.
  if (start && (!end || end < start)) end = start;
  if (!start) end = null;

  return {
    id: String(id),
    name: clean(data.title) || 'Unknown Event',
    url,
    start,
    end,
    city: extractCity(data.location_city),
    country: clean(data.location_country_human),
    code,
  };
}
