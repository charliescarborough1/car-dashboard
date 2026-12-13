'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createEnv } = require('./harness');

const now = '2026-12-13T15:00:00Z';
const hour = 3600000;
const files = ['Config', 'Sheets', 'WebApp'].map((name) => path.join(__dirname, '../src', name + '.gs'));
const iso = (hoursAgo) => new Date(Date.parse(now) - hoursAgo * hour);
const makeEnv = (opts = {}) => createEnv({ now, files, datasets: {}, ...opts });

function sampleRows(env) {
  env.call('ensureTabs_');
  env.call('appendRows_', 'Status', [
    { Car: 'Fusion', 'Token ID': 1001, 'Last seen': iso(1), 'Updated at': iso(0), 'Fuel %': 0,
      'Fuel (est gal)': 0, '12V (V)': 12.44, 'Coolant (°F)': 184, 'Outside (°F)': 40, 'Odometer (mi)': 1844,
      'Tire FL (psi)': 36, 'Tire FR (psi)': 37, 'Tire RR (psi)': 35,
      'Last DTC': 'P2196', 'DTC active?': 'Y',
      Flags: 'Diagnostic trouble code reported in the last 48h: P2196.; 12V battery averaged 12.2 V' },
    { Car: 'HR-V', 'Last seen': iso(60), 'Updated at': iso(2), 'Fuel %': 42, Flags: 'No data for 60 h; readings may be stale.' },
  ]);
  env.call('appendRows_', 'Daily', [
    { Date: iso(10), Car: 'Fusion', 'Miles driven': 33, 'Est MPG': 31, '12V avg (V)': 12.33, 'Coolant peak (°F)': 188 },
    { Date: iso(20 * 24), Car: 'HR-V', 'Miles driven': 3.3 },
    { Date: iso(60 * 24), Car: 'Fusion', 'Miles driven': 7 },
    { Date: iso(120 * 24), Car: 'Fusion', 'Miles driven': 12 },
  ]);
  env.call('appendRows_', 'History', [
    { Hour: iso(2), Car: 'Fusion', 'Fuel % (last)': 0, 'Tire FL (psi)': 36 },
    { Hour: iso(20 * 24), Car: 'HR-V', 'Fuel % (last)': 42 },
    { Hour: iso(60 * 24), Car: 'Fusion', 'Fuel % (last)': 21 },
    { Hour: iso(120 * 24), Car: 'HR-V', 'Fuel % (last)': 72 },
  ]);
  env.call('appendRows_', 'Trouble codes', [
    { Car: 'Fusion', 'Reported at': iso(10), Code: 'P2196', Source: 'live', 'Engine run (min)': 18,
      'Outside (°F)': 40, 'Coolant (°F)': 180, 'Fuel %': 0, 'Min since fill-up': 20, 'Highway before': '3 min before: 60 mph' },
    { Car: 'HR-V', 'Reported at': iso(8 * 24), Code: 'P0171', Source: 'manual' },
  ]);
  env.call('appendRows_', 'Health log', [
    { Car: 'Fusion', Date: iso(14), '12V 24h avg': 12.33, Flags: 'Tire FL lower than placard' },
    { Car: 'HR-V', Date: iso(27 * 24), 'Coolant 24h max (°F)': 179 },
  ]);
  env.call('appendRows_', 'Log', [
    { Car: 'Fusion', Time: iso(1), Function: 'collect', Result: 'ok' },
    { Car: 'HR-V', Time: iso(2), Function: 'collect', Result: 'error', Message: 'Sample error' },
  ]);
}

test('getDashboardData returns ISO timestamps, stable series and the selected range and car', () => {
  const env = makeEnv();
  sampleRows(env);
  const expectedLengths = { 7: 1, 30: 2, 90: 3, all: 4 };
  for (const [range, expected] of Object.entries(expectedLengths)) {
    const data = env.call('getDashboardData', { range, car: 'all' });
    assert.equal(data.meta.range, range);
    assert.equal(data.history.length, expected);
    assert.equal(data.daily.length, expected);
    assert.equal(data.history.at(-1)[0], iso(2).toISOString());
    assert.deepEqual(data.history.at(-1), [iso(2).toISOString(), 'fusion', 0, 36, null, null, null]);
    assert.deepEqual(data.daily.at(-1), [iso(10).toISOString(), 'fusion', 33, 12.33, 188, 31]);
    assert.deepEqual(data.meta.references, { volts: 12.3, coolant: 176, tireDrop: 4 });
    assert.equal(data.meta.staleHours, 48);
    assert.equal(data.meta.updatedAt, now.replace('Z', '.000Z'));
    assert.deepEqual(data.vehicles.map((car) => car.placard), [{ front: 37, rear: 37 }, { front: 32, rear: 30 }]);
    assert.equal(data.status[0].fuel, 0);
    assert.equal(data.status[0].active, true);
    assert.deepEqual(data.status[0].flags.map((flag) => flag.severity), ['critical', 'advisory']);
    assert.equal(data.status[1].flags.length, 1);
    assert.equal(data.trouble[0].fuel, 0);
    assert.equal(data.trouble[0].highway, '3 min before: 60 mph');
    assert.equal(data.lastRun.result, 'ok');
  }

  for (const car of ['fusion', 'hrv']) {
    const selected = env.call('getDashboardData', { range: 'all', car });
    assert.deepEqual(selected.vehicles.map((row) => row.key), [car]);
    for (const field of ['history', 'daily']) assert.ok(selected[field].every((row) => row[1] === car));
    for (const field of ['status', 'trouble', 'health']) assert.ok(selected[field].every((row) => row.car === car));
    assert.equal(Boolean(selected.p2196Note), car === 'fusion');
  }
  const hrv = env.call('getDashboardData', { range: 'all', car: 'hrv' });
  assert.deepEqual(hrv.status[0].tires, [null, null, null, null]);
  assert.equal(hrv.errors[0].car, 'HR-V');
  assert.equal(hrv.lastRun.result, 'error');
  const fallback = env.call('getDashboardData', { range: '500', car: 'unknown' });
  assert.equal(fallback.meta.range, '30');
  assert.equal(fallback.meta.car, 'all');
});

test('getDashboardData downsamples History per car and keeps the recent hours intact', () => {
  const env = makeEnv();
  env.call('ensureTabs_');
  const rows = ['Fusion', 'HR-V'].flatMap((car) => Array.from({ length: 2000 }, (_, i) => ({
    Hour: iso(2001 - i), Car: car, 'Fuel % (last)': i % 100, 'Tire FL (psi)': car === 'Fusion' ? 32 + i % 2 : null,
  })));
  env.call('appendRows_', 'History', rows);
  const all = env.call('getDashboardData', { range: 'all' });
  assert.ok(all.meta.historyBucketHours >= 2);
  for (const car of ['fusion', 'hrv']) {
    const history = all.history.filter((row) => row[1] === car);
    assert.ok(history.length > 0 && history.length <= 750);
    assert.equal(history.at(-1)[0], iso(2).toISOString());
    assert.equal(history.at(-1)[2], 99);
    assert.ok(history.every((row) => car === 'hrv' ? row[3] === null : row[3] >= 32 && row[3] <= 33));
  }
  assert.ok(Buffer.byteLength(JSON.stringify(all)) < 500000);
  const recent = env.call('getDashboardData', { range: 7, car: 'fusion' });
  assert.equal(recent.history.length, 167);
  assert.equal(recent.meta.historyBucketHours, 1);
});

test('getDashboardData projects allowlisted fields and redacts secret-like text', () => {
  const secret = 'fixture-secret-from-properties';
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.fixture-signature';
  const env = makeEnv({ properties: { DIMO_API_KEY: secret, DEV_JWT: jwt, UNRELATED_SECRET: 'hidden-property' } });
  env.call('ensureTabs_');
  env.eval("sheet_('Status').getRange('W1').setValue('Unrelated user column')");
  env.call('appendRows_', 'Status', [{ Car: 'Fusion', 'Unrelated user column': 'private-row-value',
    'Last DTC': secret, Flags: 'Token ' + jwt }]);
  env.call('appendRows_', 'Log', [{ Time: iso(1), Result: 'error',
    Message: 'Authorization: Bearer throwaway-bearer and ' + secret }]);
  const output = JSON.stringify(env.call('getDashboardData'));
  for (const value of [secret, jwt, 'hidden-property', 'private-row-value', 'throwaway-bearer', 'DIMO_API_KEY', 'tokenId']) {
    assert.ok(!output.includes(value), 'dashboard must omit private values and columns');
  }
  assert.match(output, /\[redacted\]/);
  assert.equal(env.fetchLog.length, 0);
  assert.equal(env.mail.length, 0);
});

test('getDashboardData handles empty tabs and a failure uses a safe public message', () => {
  const env = makeEnv();
  const data = env.call('getDashboardData');
  for (const field of ['status', 'daily', 'history', 'trouble', 'health', 'errors']) assert.deepEqual(data[field], []);
  assert.equal(data.lastRun, null);
  assert.equal(data.meta.updatedAt, null);
  assert.equal(data.vehicles.length, 2);
  const failing = makeEnv({ files: files.concat({ name: 'broken.gs', code: "readRows_ = () => { throw new Error('private details'); };" }) });
  assert.throws(() => failing.call('getDashboardData'), /^Error: Could not read the Dashboard spreadsheet\./);
});

test('doGet returns the HtmlService page with title, viewport, and default framing', () => {
  const env = makeEnv({ files: files.concat({ name: 'html-test.gs', code: `
    const HtmlService = {
      createTemplateFromFile(name) {
        return { evaluate() {
          return {
            name, meta: {},
            setTitle(title) { this.title = title; return this; },
            addMetaTag(name, value) { this.meta[name] = value; return this; },
            setXFrameOptionsMode() { throw new Error('Unexpected framing override'); },
          };
        } };
      },
    };
  ` }) });
  const page = env.call('doGet');
  assert.equal(page.name, 'Index');
  assert.equal(page.title, 'Car Dashboard');
  assert.equal(page.meta.viewport, 'width=device-width, initial-scale=1');
});

test('web actions delegate to existing entry points and handle invalid input and server errors', () => {
  const env = makeEnv({ files: files.concat({ name: 'actions-test.gs', code: `
    let collectResult = true;
    let collected = 0;
    let analyzed;
    function collect() { collected++; return collectResult; }
    function analyzeMoment(car, at) { analyzed = [car, at]; return { code: 'P2196' }; }
  ` }) });
  assert.equal(env.call('refreshNow').ok, true);
  assert.equal(env.eval('collected'), 1);
  env.eval('collectResult = false');
  assert.equal(env.call('refreshNow').ok, false);
  env.eval('collectResult = null');
  assert.match(env.call('refreshNow').message, /busy/);
  assert.equal(env.call('analyzeMomentFromUi', 'all', '2026-12-01T00:00:00Z').ok, false);
  assert.equal(env.call('analyzeMomentFromUi', 'hrv', '2026-12-14T23:00:00Z').ok, false);
  assert.equal(env.call('analyzeMomentFromUi', 'hrv', '2026-12-12').ok, false);
  assert.equal(env.eval('analyzed'), undefined);
  assert.equal(env.call('analyzeMomentFromUi', 'fusion', '2026-12-01T00:00:00Z').ok, true);
  assert.deepEqual(env.eval('analyzed'), ['fusion', '2026-12-01T00:00:00.000Z']);
  env.eval("analyzeMoment = () => { throw new Error('private details'); };");
  assert.deepEqual(env.call('analyzeMomentFromUi', 'fusion', '2026-12-01T00:00:00Z'), {
    ok: false, message: 'Analysis failed. See recent runs or try another time.',
  });
});
