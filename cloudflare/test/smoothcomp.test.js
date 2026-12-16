import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseListing, ScrapeError } from '../src/smoothcomp.js';
import { buildDataset, slugify, renderMetadata, renderEventList } from '../src/dataset.js';

/** A minimal listing page in the shape smoothcomp.com serves. */
function listing(events, categories = { 1: [{ id: 3, name: 'Brazilian Jiu-Jitsu' }, { id: 9, name: 'Judo' }] }) {
  const attr = JSON.stringify(categories).replaceAll('"', '&quot;');
  return `<html><div :category-groups="${attr}"></div>
<script>
    var events = ${JSON.stringify(events)}
    var other = [];
</script></html>`;
}

function raw(overrides) {
  return {
    id: 1, url: 'https://smoothcomp.com/en/event/1', title: 'Open', categoryGroups: ['3'],
    startdate: '2027-03-01', enddate: '2027-03-01',
    location_city: 'Brisbane', location_country: 'AU', location_country_human: 'Australia',
    ...overrides,
  };
}

test('keeps only Jiu-Jitsu events, sorted by start date with undated last', () => {
  const events = parseListing(listing([
    raw({ id: 1, startdate: '2027-05-01', enddate: '2027-05-01' }),
    raw({ id: 2, categoryGroups: ['9'] }), // Judo only
    raw({ id: 3, startdate: null, enddate: null }),
    raw({ id: 4, startdate: '2027-04-01', enddate: '2027-04-02', categoryGroups: ['9', '3'] }),
    raw({ id: 5, url: '' }), // unusable
  ]));
  assert.deepEqual(events.map((e) => e.id), ['4', '1', '3']);
});

test('cleans names, cities, countries and dates like the original scraper', () => {
  const cases = [
    ['63762 Grossostheim', 'Grossostheim'],
    ['A-2344 Maria Enzersdorf', 'Maria Enzersdorf'],
    ['Narre Warren VIC 3805', 'Narre Warren'],
    ['Brasilia-DF', 'Brasilia'],
    ['Fortaleza - CE', 'Fortaleza'],
    ['Florianopolis/SC', 'Florianopolis'],
    ['Brisbane, Queensland', 'Brisbane'],
    ['  São   Paulo ,SP', 'São Paulo'],
    ['12345', ''],
    [null, ''],
  ];
  const events = parseListing(listing(cases.map(([city], i) => raw({ id: i, location_city: city }))));
  assert.deepEqual(events.map((e) => e.city), cases.map(([, city]) => city));

  const [e] = parseListing(listing([raw({
    title: '  Spring   Open , 2027 ', location_country: 'gb-sct', location_country_human: 'Scotland',
    startdate: '2027-06-10', enddate: '2027-06-09', // backwards range upstream
  })]));
  assert.equal(e.name, 'Spring Open, 2027');
  assert.equal(e.code, 'GB');
  assert.equal(e.country, 'Scotland');
  assert.equal(e.end, '2027-06-10');

  const [bad] = parseListing(listing([raw({ title: '', startdate: '2027-02-30', enddate: '20270301' })]));
  assert.equal(bad.name, 'Unknown Event');
  assert.equal(bad.start, null);
  assert.equal(bad.end, null);
});

test('drops passes and other listings that span weeks', () => {
  const events = parseListing(listing([
    raw({ id: 1, title: 'Lifetime Pass (Team)', startdate: '2026-12-01', enddate: '2026-12-31' }),
    raw({ id: 2, title: '2027 BJJ Tour Season Pass', startdate: '2027-01-01', enddate: '2027-12-31' }),
    raw({ id: 3, title: 'Two-week camp', startdate: '2027-07-01', enddate: '2027-07-14' }),
    raw({ id: 4, title: 'Too long', startdate: '2027-07-01', enddate: '2027-07-15' }),
    raw({ id: 5, title: 'Kids camp', startdate: '2027-06-21', enddate: '2027-06-25' }),
    raw({ id: 6, title: 'Typo range', startdate: '2027-08-10', enddate: '2026-08-10' }), // clamped to 1 day
    raw({ id: 7, title: 'Undated', startdate: null, enddate: null }),
  ]));
  assert.deepEqual(events.map((e) => e.name), ['Kids camp', 'Two-week camp', 'Typo range', 'Undated']);
});

test('fails loudly when the page layout changes', () => {
  assert.throws(() => parseListing('<html>redesigned</html>'), ScrapeError);
  assert.throws(() => parseListing(listing([], { 1: [{ id: 9, name: 'Judo' }] })), /no Jiu-Jitsu/);
  assert.throws(() => parseListing(listing([]).replace('var events', 'let events')), /var events/);
});

test('groups by country code and names each country by its most common name', () => {
  const events = parseListing(listing([
    raw({ id: 1, location_country: 'GB-ENG', location_country_human: 'England' }),
    raw({ id: 2, location_country: 'GB', location_country_human: 'United Kingdom' }),
    raw({ id: 3, location_country: 'GB-SCT', location_country_human: 'United Kingdom' }),
    raw({ id: 4, location_country: 'TR', location_country_human: 'Türkiye' }),
    raw({ id: 5, location_country: '', location_country_human: 'Nowhere' }),
  ]));
  const dataset = buildDataset(events, '2026-12-15T06:00:00.000Z');
  assert.equal(dataset.totalEvents, 5);
  assert.deepEqual(
    dataset.countries.map(({ name, slug, code, events }) => [name, slug, code, events.length]),
    [['United Kingdom', 'united-kingdom', 'GB', 3], ['Türkiye', 'türkiye', 'TR', 1]]
  );

  assert.deepEqual(JSON.parse(renderMetadata(dataset)), {
    generated_at: '2026-12-15T06:00:00.000Z',
    total_events: 5,
    countries: [
      { name: 'United Kingdom', slug: 'united-kingdom', count: 3, code: 'GB' },
      { name: 'Türkiye', slug: 'türkiye', count: 1, code: 'TR' },
    ],
  });
  assert.deepEqual(Object.keys(JSON.parse(renderEventList(dataset.countries[0]))[0]),
    ['id', 'name', 'url', 'start_date', 'end_date', 'city']);
});

test('slugify keeps Unicode letters and hyphenates whitespace', () => {
  assert.equal(slugify('United States'), 'united-states');
  assert.equal(slugify("Côte d'Ivoire"), 'côte-divoire');
  assert.equal(slugify('Korea, Republic of'), 'korea-republic-of');
  assert.equal(slugify('  Bosnia -- Herzegovina '), 'bosnia-herzegovina');
});
