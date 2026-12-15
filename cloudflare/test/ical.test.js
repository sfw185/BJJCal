import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderCalendar, escapeText, fold } from '../src/ical.js';

// Expected output was produced by the original Python generator (icalendar
// 7.3.3) for the same events, with DTSTAMP pinned. Calendar apps already
// hold feeds in this exact shape, so any drift here is a regression.
const EXPECTED = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//BJJ Calendar//bjjcalendar//',
  'CALSCALE:GREGORIAN',
  'METHOD:PUBLISH',
  'X-WR-CALNAME:BJJ Calendar - Korea, Republic of',
  'REFRESH-INTERVAL;VALUE=DURATION:PT360M',
  'X-PUBLISHED-TTL:PT360M',
  'X-WR-TIMEZONE:UTC',
  'BEGIN:VEVENT',
  'SUMMARY:Campeonato Brasileiro de Jiu-Jitsu — Edição Especial São Paul',
  ' o 🥋 Kids & Adults\\, Gi\\; No-Gi',
  'DTSTART;VALUE=DATE:20270130',
  'DTEND;VALUE=DATE:20270201',
  'DTSTAMP:20260102T030405Z',
  'UID:101@smoothcomp.com',
  'CATEGORIES:Brazilian Jiu-Jitsu',
  'DESCRIPTION:Sport: Brazilian Jiu-Jitsu\\nDetails: https://smoothcomp.com/en',
  ' /event/101',
  'LOCATION:São Paulo\\, Brazil',
  'URL:https://smoothcomp.com/en/event/101',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'SUMMARY:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  ' \\,x',
  'DTSTART;VALUE=DATE:20270228',
  'DTEND;VALUE=DATE:20270301',
  'DTSTAMP:20260102T030405Z',
  'UID:102@smoothcomp.com',
  'CATEGORIES:Brazilian Jiu-Jitsu',
  'DESCRIPTION:Sport: Brazilian Jiu-Jitsu\\nDetails: https://smoothcomp.com/en',
  ' /event/102?a=1\\,2',
  'LOCATION:Korea\\, Republic of',
  'URL:https://smoothcomp.com/en/event/102?a=1,2',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'SUMMARY:No location',
  'DTSTART;VALUE=DATE:20280228',
  'DTEND;VALUE=DATE:20280229',
  'DTSTAMP:20260102T030405Z',
  'UID:103@smoothcomp.com',
  'CATEGORIES:Brazilian Jiu-Jitsu',
  'DESCRIPTION:Sport: Brazilian Jiu-Jitsu\\nDetails: https://smoothcomp.com/en',
  ' /event/103',
  'URL:https://smoothcomp.com/en/event/103',
  'END:VEVENT',
  'END:VCALENDAR',
  '',
].join('\r\n');

test('renders byte-identical to the original Python feeds', () => {
  const country = {
    name: 'Korea, Republic of',
    events: [
      {
        id: '101',
        name: 'Campeonato Brasileiro de Jiu-Jitsu — Edição Especial São Paulo 🥋 Kids & Adults, Gi; No-Gi',
        url: 'https://smoothcomp.com/en/event/101',
        start: '2027-01-30', end: '2027-01-31', city: 'São Paulo', country: 'Brazil',
      },
      {
        // Escaped comma lands exactly on the fold: the backslash must move
        // to the next line with it.
        id: '102', name: `${'A'.repeat(65)},x`,
        url: 'https://smoothcomp.com/en/event/102?a=1,2',
        start: '2027-02-28', end: '2027-02-28', city: '', country: 'Korea, Republic of',
      },
      {
        // Leap day; no city or country, so no LOCATION line.
        id: '103', name: 'No location', url: 'https://smoothcomp.com/en/event/103',
        start: '2028-02-28', end: '2028-02-28', city: '', country: '',
      },
      {
        // No start date: listed in the preview, left out of the feed.
        id: '104', name: 'No start date', url: 'https://smoothcomp.com/en/event/104',
        start: null, end: null, city: 'X', country: 'Y',
      },
    ],
  };
  assert.equal(renderCalendar(country, '2026-01-02T03:04:05.678Z'), EXPECTED);
});

test('escapes TEXT values in icalendar order', () => {
  assert.equal(escapeText('a\\b;c,d\r\ne\nf\rg'), 'a\\\\b\\;c\\,d\\ne\\nf\\ng');
  assert.equal(escapeText('literal \\N'), 'literal \\n');
});

test('folds by UTF-8 bytes without splitting characters', () => {
  const line = `X:${'é'.repeat(40)}`; // 2 + 80 bytes
  const parts = fold(line).split('\r\n ');
  assert.equal(parts.join(''), line);
  for (const part of parts) assert.ok(new TextEncoder().encode(part).length < 75);
  assert.equal(fold('short'), 'short');
});
