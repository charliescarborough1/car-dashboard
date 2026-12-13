'use strict';
// WS-E: trouble codes. Pure analyzeWindow_ tests load Config.gs + Trouble.gs in a bare VM;
// the pipeline tests (seed, new code, analyzeMoment) use the shared harness.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'src');

function bareVm() {
  const ctx = vm.createContext({ console });
  vm.runInContext(
    'const LOCAL_CONFIG = ' + JSON.stringify({
      clientId: '0x1111111111111111111111111111111111111111',
      vehicles: { fusion: { tokenId: 1001, label: 'Primary Demo' }, hrv: { tokenId: 1002, label: 'Secondary Demo' } },
      seedLastDtcTs: { 1001: '2026-04-15T14:20:00Z' },
      p2196Note: 'Synthetic test diagnostic note.',
    }) + ';',
    ctx
  );
  for (const f of ['Config.gs', 'Trouble.gs']) {
    vm.runInContext(fs.readFileSync(path.join(SRC, f), 'utf8'), ctx, { filename: f });
  }
  return (expr) => vm.runInContext(expr, ctx);
}

// Synthetic trouble-code event fixture matching analyzeWindow_ output shape.
const STORED = {
  code: '["P0420"]', reported_at: '2026-04-15T14:20:00Z', engine_run_min: 18.5, ambient_f: 59,
  coolant_f: 194, fuel_pct: 74, minutes_since_fillup: 18,
  highway_before: [
    { min_before: 11, mph: 65, rpm: 2050, throttle_pct: 28 },
    { min_before: 8, mph: 67, rpm: 2140, throttle_pct: 31 },
    { min_before: 4, mph: 63, rpm: 1980, throttle_pct: 24 },
  ],
};

/**
 * 30-second AVG buckets from center-120 min to center+5 min, aligned to `from` like DIMO.
 * Synthetic conditions: parked with 41.5 % fuel, fill-up to 74.4 % 18 min before the code,
 * engine started 18.5 min before, three highway buckets at 11, 7.5 (rounds half-to-even -> 8) and 4 min.
 */
function syntheticDtcWindow() {
  const center = Date.parse(STORED.reported_at);
  const rows = [];
  for (let k = 0; k <= 250; k++) {
    const age = 120 - k * 0.5;                       // minutes before the code (negative = after)
    const ts = new Date(center - age * 60000);
    const running = age <= 18.5;
    const r = { ts, amb: 15, fuel: age > 18 ? 41.5 : 74.4, speed: 0, rpm: running ? 750 : 0, tps: 0, ect: null, rt: null };
    if (running) {
      r.rt = Math.round((18.5 - age) * 60);
      r.ect = Math.min(90, 22 + (18.5 - age) * 6);
      r.speed = age < 20 ? 80 : 40;
      r.rpm = 1800; r.tps = 15;
    }
    if (age === 25) { r.speed = 108; }                 // highway, but outside the 20-min lookback
    if (age === 11) Object.assign(r, { speed: 104.607, rpm: 2050, tps: 28 });  // 65 mph
    if (age === 7.5) Object.assign(r, { speed: 107.826, rpm: 2140, tps: 31 }); // 67 mph, age 7.5 -> 8
    if (age === 4) Object.assign(r, { speed: 101.389, rpm: 1980, tps: 24 });   // 63 mph
    if (age === 0) Object.assign(r, { rt: 1110, ect: 90, fuel: 74.4 });
    if (age < 0) Object.assign(r, { speed: 130, fuel: 10 });   // after the code: must be ignored
    rows.push(r);
  }
  return rows;
}

test('analyzeWindow_ summarizes synthetic trouble-code window accurately', () => {
  const ev = bareVm();
  const ctx = ev('this');
  ctx.__rows = syntheticDtcWindow();
  const out = ev('analyzeWindow_(__rows, new Date("2026-04-15T14:20:00Z"), \'["P0420"]\')');
  const plain = JSON.parse(JSON.stringify(out));
  const { max_mph_20min, ...rest } = plain;
  assert.deepEqual(rest, STORED);
  assert.equal(max_mph_20min, 67);
});

test('analyzeWindow_ returns null with no data at or before the moment', () => {
  const ev = bareVm();
  ev('this').__rows = [{ ts: new Date('2026-04-15T14:30:00Z'), speed: 50 }];
  assert.equal(ev('analyzeWindow_(__rows, new Date("2026-04-15T14:20:00Z"), "x")'), null);
  assert.equal(ev('analyzeWindow_([], new Date("2026-04-15T14:20:00Z"), "x")'), null);
});

test('analyzeWindow_ tolerates missing signals (thin car)', () => {
  const ev = bareVm();
  ev('this').__rows = [
    { ts: new Date('2026-04-15T14:11:00Z'), speed: 50, fuel: 40 },
    { ts: new Date('2026-04-15T14:16:00Z'), speed: 105, fuel: 40 },
  ];
  const out = JSON.parse(JSON.stringify(ev('analyzeWindow_(__rows, new Date("2026-04-15T14:20:00Z"), "x")')));
  assert.equal(out.engine_run_min, null);
  assert.equal(out.coolant_f, null);
  assert.equal(out.fuel_pct, 40);
  assert.equal(out.minutes_since_fillup, null);
  assert.deepEqual(out.highway_before, [{ min_before: 4, mph: 65, rpm: null, throttle_pct: null }]);
});

test('pyRound_ matches Python round() half-to-even', () => {
  const ev = bareVm();
  assert.equal(ev('pyRound_(6.5, 0)'), 6);
  assert.equal(ev('pyRound_(7.5, 0)'), 8);
  assert.equal(ev('pyRound_(-2.5, 0)'), -2);
  assert.equal(ev('pyRound_(23.75, 1)'), 23.8);
  assert.equal(ev('pyRound_(null, 0)'), null);
});

test('formatCode_ and eventToRow_ shape', () => {
  const ev = bareVm();
  assert.equal(ev('formatCode_(\'["P2196"]\')'), 'P2196');
  assert.equal(ev('formatCode_(\'["P2196","P0420"]\')'), 'P2196, P0420');
  assert.equal(ev('formatCode_("(manual)")'), '(manual)');
  ev('this').__ev = STORED;
  const row = ev('eventToRow_(VEHICLES[0], __ev, "migrated", "")');
  assert.equal(row['Car'], 'Fusion');
  assert.equal(row['Code'], 'P0420');
  assert.equal(row['Reported at'].toISOString(), '2026-04-15T14:20:00.000Z');
  assert.equal(row['Max mph in 20 min before'], 67);
  assert.equal(row['Highway before'],
    '11 min before: 65 mph, 2050 rpm, 28% throttle; 8 min before: 67 mph, 2140 rpm, 31% throttle; ' +
    '4 min before: 63 mph, 1980 rpm, 24% throttle');
  const headers = ev('TABS.TROUBLE.headers');
  assert.deepEqual(Object.keys(row).sort(), [...headers].sort());
});

// ---- Harness-based tests (need tests/harness and the Wave 2 files) ----------------------

function harnessReady() {
  try {
    require.resolve('./harness');
    for (const f of ['Sheets.gs', 'Auth.gs', 'Dimo.gs', 'Crypto.gs']) {
      if (!fs.existsSync(path.join(SRC, f))) return false;
    }
    return true;
  } catch (e) { return false; }
}

const randomKey = () => require('crypto').randomBytes(32).toString('hex');

function troubleEnv(extraProps) {
  const { createEnv } = require('./harness');
  const files = ['Crypto.gs', 'Config.gs', 'Auth.gs', 'Dimo.gs', 'Sheets.gs', 'Trouble.gs']
    .map((f) => path.join(SRC, f));
  const env = createEnv({
    now: '2026-12-13T15:00:00Z',
    properties: Object.assign({ DIMO_API_KEY: randomKey() }, extraProps || {}),
    files,
  });
  env.call('ensureTabs_');
  return env;
}

test('seeded DTC timestamp does not alert', { skip: !harnessReady() && 'harness or Wave 2 files not ready' }, () => {
  const env = troubleEnv({ LAST_DTC_TS_1001: '2026-04-15T14:20:00Z' });
  env.eval('this.__latest = latest_(1001, ["obdDTCList"])');
  const out = env.eval('checkTroubleCodes_(VEHICLES[0], this.__latest)');
  assert.equal(out, null);
  assert.equal(env.mail.length, 0);
  assert.equal(env.sheet('Trouble codes').rows().length, 0);
});

test('a simulated new code sends exactly one email with subject, body and vehicle context',
  { skip: !harnessReady() && 'harness or Wave 2 files not ready' }, () => {
    const env = troubleEnv({ LAST_DTC_TS_1001: '2026-04-15T14:20:00Z' });
    const ts = '2026-12-13T14:20:00Z';
    env.eval(`this.__latest = { lastSeen: new Date("${ts}"), values: { obdDTCList: { value: '["P0420"]', timestamp: new Date("${ts}") } } }`);
    const ev = env.eval('checkTroubleCodes_(VEHICLES[0], this.__latest)');
    assert.ok(ev);
    assert.equal(env.mail.length, 1);
    const m = env.mail[0];
    assert.equal(m.subject, '[Car Dashboard] New trouble code on Fusion: P0420');
    assert.match(m.body, /Code P0420 reported 2026-12-13T14:20:00Z/);
    assert.match(m.body, /Synthetic test diagnostic note/);
    assert.match(m.body, /Sheet: /);
    assert.doesNotMatch(m.body, /eyJ[\w-]+\.[\w-]+\./);
    assert.equal(env.props().LAST_DTC_TS_1001, ts);
    const rows = env.sheet('Trouble codes').rows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]['Source'], 'live');
    // Same timestamp again: no second email, no second row.
    env.eval('checkTroubleCodes_(VEHICLES[0], this.__latest)');
    assert.equal(env.mail.length, 1);
    assert.equal(env.sheet('Trouble codes').rows().length, 1);
    assert.deepEqual(env.violations, []);
  });

test('first sight of an old sticky code records silently (HR-V style)',
  { skip: !harnessReady() && 'harness or Wave 2 files not ready' }, () => {
    const env = troubleEnv();
    env.eval('this.__latest = { lastSeen: new Date(), values: { obdDTCList: { value: \'["P0171"]\', timestamp: new Date("2026-08-01T10:00:00Z") } } }');
    env.eval('checkTroubleCodes_(VEHICLES[1], this.__latest)');
    assert.equal(env.mail.length, 0);
    const rows = env.sheet('Trouble codes').rows();
    assert.equal(rows.length, 1);
    assert.match(rows[0]['Notes'], /no alert sent/);
  });

test('analyzeMoment writes a manual row and sends no email',
  { skip: !harnessReady() && 'harness or Wave 2 files not ready' }, () => {
    const env = troubleEnv({ LAST_DTC_TS_1001: '2026-04-15T14:20:00Z' });
    const ev = env.call('analyzeMoment', 'fusion', '2026-12-12T21:00:00Z');
    const rows = env.sheet('Trouble codes').rows();
    if (ev) {
      assert.equal(rows.length, 1);
      assert.equal(rows[0]['Source'], 'manual');
      assert.equal(rows[0]['Code'], '(manual)');
    }
    assert.equal(env.mail.length, 0);
    assert.equal(env.props().LAST_DTC_TS_1001, '2026-04-15T14:20:00Z');
  });

test('an empty trouble-code list with a new timestamp sends nothing and writes no row',
  { skip: !harnessReady() && 'harness or Wave 2 files not ready' }, () => {
    const env = troubleEnv({ LAST_DTC_TS_1001: '2026-04-15T14:20:00Z' });
    const ts = '2026-12-13T14:20:00Z';
    env.eval(`this.__latest = { lastSeen: new Date("${ts}"), values: { obdDTCList: { value: '[]', timestamp: new Date("${ts}") } } }`);
    assert.equal(env.eval('checkTroubleCodes_(VEHICLES[0], this.__latest)'), null);
    assert.equal(env.mail.length, 0);
    assert.equal(env.sheet('Trouble codes').rows().length, 0);
    assert.equal(env.props().LAST_DTC_TS_1001, ts);
  });
