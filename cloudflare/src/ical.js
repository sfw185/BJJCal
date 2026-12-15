/**
 * iCalendar feed for one country.
 *
 * Mirrors what the Python `icalendar` library produced for the old static
 * feeds, property order, escaping and line folding included, so the switch
 * is invisible to calendar apps. UIDs in particular must not change, or
 * subscribers would see every event duplicated.
 */

const SPORT = 'Brazilian Jiu-Jitsu';
const TTL = 'PT360M'; // suggested client refresh interval

/**
 * @param {{name: string, events: Array<{id: string, name: string, url: string,
 *   start: string|null, end: string|null, city: string, country: string}>}} country
 * @param {string} fetchedAt ISO timestamp, used as every event's DTSTAMP
 */
export function renderCalendar(country, fetchedAt) {
  const dtstamp = icalDateTime(fetchedAt);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//BJJ Calendar//bjjcalendar//',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    // Written raw, unescaped: icalendar treats this X- property as an
    // unknown type and never escaped it. Names can't contain newlines
    // (whitespace is collapsed when parsing), so the line stays valid.
    `X-WR-CALNAME:BJJ Calendar - ${country.name}`,
    `REFRESH-INTERVAL;VALUE=DURATION:${TTL}`,
    `X-PUBLISHED-TTL:${TTL}`,
    'X-WR-TIMEZONE:UTC',
  ];

  for (const event of country.events) {
    if (!event.start) continue;
    const location = [event.city, event.country].filter(Boolean).join(', ');
    lines.push(
      'BEGIN:VEVENT',
      `SUMMARY:${escapeText(event.name)}`,
      `DTSTART;VALUE=DATE:${icalDate(event.start)}`,
      // All-day DTEND is exclusive: the day after the last day.
      `DTEND;VALUE=DATE:${icalDate(nextDay(event.end ?? event.start))}`,
      `DTSTAMP:${dtstamp}`,
      `UID:${escapeText(`${event.id}@smoothcomp.com`)}`,
      `CATEGORIES:${escapeText(SPORT)}`,
      `DESCRIPTION:${escapeText(`Sport: ${SPORT}\nDetails: ${event.url}`)}`,
      ...(location ? [`LOCATION:${escapeText(location)}`] : []),
      `URL:${event.url}`,
      'END:VEVENT'
    );
  }

  lines.push('END:VCALENDAR');
  return lines.map((line) => fold(line)).join('\r\n') + '\r\n';
}

const NEEDS_ESCAPE = /[\\;,\r\n]/;

/** RFC 5545 TEXT escaping, in the same order the icalendar library applies it. */
export function escapeText(text) {
  if (!NEEDS_ESCAPE.test(text)) return text;
  return text
    .replaceAll('\\N', '\n')
    .replaceAll('\\', '\\\\')
    .replaceAll(';', '\\;')
    .replaceAll(',', '\\,')
    .replaceAll('\r\n', '\\n')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\n');
}

/**
 * Fold a content line so no physical line exceeds 75 octets, as the
 * icalendar library does: break before the character that would bring the
 * line to 75 bytes, never inside a UTF-8 sequence, and never directly
 * after a backslash (so an escape like \, stays on one line).
 */
export function fold(line, limit = 75) {
  // Short ASCII lines, nearly all of them, can't reach the limit in bytes.
  if (line.length < limit && !NON_ASCII.test(line)) return line;
  const out = [];
  let current = [];
  let bytes = 0;
  for (const char of line) {
    const size = utf8Length(char);
    if (current.length && bytes + size >= limit) {
      const last = current[current.length - 1];
      if (current.length > 1 && (last === '\\' || last === '^')) {
        current.pop();
        out.push(current.join(''));
        current = [last];
        bytes = utf8Length(last);
      } else {
        out.push(current.join(''));
        current = [];
        bytes = 0;
      }
    }
    current.push(char);
    bytes += size;
  }
  if (current.length) out.push(current.join(''));
  return out.join('\r\n ');
}

const NON_ASCII = /[^\x00-\x7f]/;

function utf8Length(char) {
  const cp = char.codePointAt(0);
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
}

/** 2026-01-31 -> 20260131 */
function icalDate(iso) {
  return iso.replaceAll('-', '');
}

function nextDay(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** ISO timestamp -> 20261215T083811Z */
function icalDateTime(iso) {
  return new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
}
