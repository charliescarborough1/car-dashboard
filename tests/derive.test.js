'use strict';
// WS-F: Daily derivation, fill-up detection, and MPG estimates (src/Derive.gs).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createEnv, randomTestKey } = require('./harness');

const ROOT = path.join(__dirname, '..');
const FILES = [
  'Crypto.gs', 'Config.gs', 'Sheets.gs', 'Derive.gs',
].map((f) => path.join(ROOT, 'src', f));

function makeEnv(opts) {
  return createEnv(Object.assign({
    now: '2026-12-13T15:00:00Z',
    properties: { DIMO_API_KEY: randomTestKey() },
    files: FILES,
  }, opts || {}));
}

test('detectFillups_: detects >= 5 point fuel rise and computes gallons', () => {
  const env = makeEnv();
  const fillups = env.eval(`detectFillups_([
    { 'Hour': new Date('2026-12-10T12:00:00Z'), 'Car': 'Fusion', 'Fuel % (last)': 40 },
    { 'Hour': new Date('2026-12-10T13:00:00Z'), 'Car': 'Fusion', 'Fuel % (last)': 43 }, // +3: ignore
    { 'Hour': new Date('2026-12-10T14:00:00Z'), 'Car': 'Fusion', 'Fuel % (last)': '' }, // blank: skip
    { 'Hour': new Date('2026-12-10T15:00:00Z'), 'Car': 'Fusion', 'Fuel % (last)': 30 },
    { 'Hour': new Date('2026-12-10T16:00:00Z'), 'Car': 'Fusion', 'Fuel % (last)': 90 }  // +60: fillup!
  ])`);

  assert.equal(fillups.length, 1);
  assert.equal(fillups[0].index, 4);
  assert.equal(fillups[0].hour.toISOString(), '2026-12-10T16:00:00.000Z');
  assert.equal(fillups[0].fromPct, 30);
  assert.equal(fillups[0].toPct, 90);
  assert.equal(fillups[0].gallons, 9.9); // 60% * 16.5 = 9.9
});

test('dailyRowsFromHistory_: America/New_York local dates, fill-up-to-fill-up MPG, and DST', () => {
  const env = makeEnv();
  const rows = env.eval(`dailyRowsFromHistory_(VEHICLES[0], [
    // 2026-12-10 EST: first fill-up (30 -> 90, +9.9 gal). No prior fill-up -> Est MPG blank!
    { 'Hour': new Date('2026-12-10T15:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 1000, 'Miles this hour': 0, 'Fuel % (last)': 30, '12V avg (V)': 12.6 },
    { 'Hour': new Date('2026-12-10T16:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 1005, 'Miles this hour': 5, 'Fuel % (last)': 90, 'Coolant max (°F)': 190, 'Speed max (mph)': 55, 'Tire FL (psi)': 36.5 },
    // 2026-12-11 EST: driving, no fill-up (04:00Z is 23:00 EST on Dec 10; 05:00Z is 00:00 EST on Dec 11)
    { 'Hour': new Date('2026-12-11T04:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 1015, 'Miles this hour': 10, 'Fuel % (last)': 87 },
    { 'Hour': new Date('2026-12-11T15:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 1115, 'Miles this hour': 100, 'Fuel % (last)': 62, 'Coolant max (°F)': 198, 'Speed max (mph)': 72 },
    // 2026-12-12 EST: more driving + second fill-up (40 -> 90, +50% = 8.3 gal). Span miles: 1205 - 1005 = 200 mi -> 200 / 8.3 = 24.1 MPG!
    { 'Hour': new Date('2026-12-12T15:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 1205, 'Miles this hour': 90, 'Fuel % (last)': 40 },
    { 'Hour': new Date('2026-12-12T16:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 1205, 'Miles this hour': 0, 'Fuel % (last)': 90 },
    // 2026-12-13 EST: open span after last fill-up -> Est MPG blank
    { 'Hour': new Date('2026-12-13T15:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 1230, 'Miles this hour': 25, 'Fuel % (last)': 84 }
  ])`);

  assert.equal(rows.length, 4);
  assert.equal(rows[0]['Date'].toISOString(), '2026-12-10T05:00:00.000Z');
  assert.equal(rows[0]['Miles driven'], 15); // 5 + 10 (04:00Z belongs to Dec 10 EST!)
  assert.equal(rows[0]['Fill-up detected'], 'Y');
  assert.equal(rows[0]['Fill-up gallons (est)'], 9.9);
  assert.equal(rows[0]['Est MPG'], null, 'first fill-up has no prior fill-up span');
  assert.equal(rows[0]['Min tire (psi)'], 36.5);

  assert.equal(rows[1]['Date'].toISOString(), '2026-12-11T05:00:00.000Z');
  assert.equal(rows[1]['Miles driven'], 100);
  assert.equal(rows[1]['Fill-up detected'], 'N');
  assert.equal(rows[1]['Fill-up gallons (est)'], null);
  assert.equal(rows[1]['Fuel used (est gal)'], 4.1); // (87 - 62) = 25% * 16.5 = 4.125 -> 4.1
  assert.equal(rows[1]['Est MPG'], null);
  assert.equal(rows[1]['Coolant peak (°F)'], 198);
  assert.equal(rows[1]['Max speed (mph)'], 72);

  assert.equal(rows[2]['Date'].toISOString(), '2026-12-12T05:00:00.000Z');
  assert.equal(rows[2]['Fill-up detected'], 'Y');
  assert.equal(rows[2]['Fill-up gallons (est)'], 8.3); // 50% * 16.5 = 8.25 -> 8.3
  assert.equal(rows[2]['Est MPG'], 24.1); // 200 / 8.3 = 24.096 -> 24.1

  assert.equal(rows[3]['Date'].toISOString(), '2026-12-13T05:00:00.000Z');
  assert.equal(rows[3]['Est MPG'], null);

  // DST transition day 2026-11-01 (EDT -> EST at 06:00Z): local midnight is 04:00Z
  const dstRows = env.eval(`dailyRowsFromHistory_(VEHICLES[1], [
    { 'Hour': new Date('2026-11-01T14:00:00Z'), 'Car': 'HR-V', 'Odometer (mi)': 500, 'Miles this hour': 12 }
  ])`);
  assert.equal(dstRows[0]['Date'].toISOString(), '2026-11-01T04:00:00.000Z');
  assert.equal(dstRows[0]['Min tire (psi)'], null);
});

test('rebuildDaily_: filters to last 400 days and upserts Daily without duplicates', () => {
  const env = makeEnv({ now: '2026-12-13T15:00:00Z' });
  env.call('ensureTabs_');
  env.eval(`appendRows_('History', [
    { 'Hour': new Date('2025-01-05T15:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 100, 'Miles this hour': 10 }, // >400 days old
    { 'Hour': new Date('2026-12-12T15:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 200, 'Miles this hour': 20 }
  ])`);

  env.eval('rebuildDaily_(VEHICLES[0])');
  let daily = env.sheet('Daily').rows();
  assert.equal(daily.length, 1);
  assert.equal(daily[0]['Date'].toISOString(), '2026-12-12T05:00:00.000Z');

  // Updating History and rebuilding updates Daily in place
  env.eval(`upsertRows_('History', TABS.HISTORY.key, [
    { 'Hour': new Date('2026-12-12T16:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 215, 'Miles this hour': 15 }
  ])`);
  env.eval('rebuildDaily_(VEHICLES[0])');
  daily = env.sheet('Daily').rows();
  assert.equal(daily.length, 1);
  assert.equal(daily[0]['Miles driven'], 35);
});

test('dailyRowsFromHistory_: computes per-hour miles from consecutive odometers when Miles this hour is blank', () => {
  const env = makeEnv();
  const rows = env.eval(`dailyRowsFromHistory_(VEHICLES[0], [
    { 'Hour': new Date('2026-12-10T15:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 1000, 'Miles this hour': null },
    { 'Hour': new Date('2026-12-10T16:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 1012.5, 'Miles this hour': null }, // chunk boundary blank!
    { 'Hour': new Date('2026-12-11T15:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 1040.2, 'Miles this hour': null },
    { 'Hour': new Date('2026-12-11T16:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': null, 'Miles this hour': 3.3 }       // fallback to Miles this hour
  ])`);

  assert.equal(rows.length, 2);
  assert.equal(rows[0]['Miles driven'], 12.5);
  assert.equal(rows[1]['Miles driven'], 31.0); // (1040.2 - 1012.5) + 3.3 = 27.7 + 3.3 = 31.0
});
