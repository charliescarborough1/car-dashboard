'use strict';
// End-to-end: setup → collect → dailyHealth → backfillStep (until done) → buildDashboard,
// all against the harness fakes and the default datasets. Owned by the orchestrator.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createEnv, randomTestKey } = require('./harness');

const KEY = randomTestKey();

function allSheetText(env) {
  return env.sheetNames().map((name) => JSON.stringify(env.sheet(name).values())).join('\n');
}

test('full pipeline against the fakes', () => {
  const env = createEnv({ now: '2026-12-13T15:10:00Z', properties: { DIMO_API_KEY: KEY } });

  // 1. setup
  const res = env.call('setup');
  assert.equal(res.ok, true, res.message);
  const names = env.sheetNames();
  for (const tab of ['Dashboard', 'Status', 'History', 'Daily', 'Trouble codes', 'Health log', 'Signals', 'Log']) {
    assert.ok(names.includes(tab), 'missing tab ' + tab);
  }
  const status = env.sheet('Status').rows();
  assert.deepEqual(status.map((r) => r['Car']).sort(), ['Fusion', 'HR-V']);
  const fusion = status.find((r) => r['Car'] === 'Fusion');
  assert.equal(String(fusion['Placard (psi)']), '37'); // Sheets stores numeric text as a number
  assert.equal(status.find((r) => r['Car'] === 'HR-V')['Placard (psi)'], '32 F / 30 R');
  assert.equal(fusion['Last DTC'], 'P2196');
  assert.equal(fusion['DTC active?'], 'N');
  const handlers = env.triggers().map((t) => t.handler).sort();
  assert.deepEqual(handlers, ['backfillStep', 'collect', 'dailyHealth']);
  assert.equal(env.mail.length, 0, 'the seeded P2196 must not alert');

  // 2. collect twice in the same hour: no duplicate Car+Hour keys
  env.advance(10 * 60000);
  env.call('collect');
  const hist = env.sheet('History').rows();
  const keys = hist.map((r) => r['Car'] + '|' + new Date(r['Hour']).toISOString());
  assert.equal(new Set(keys).size, keys.length, 'duplicate History keys after a second collect');

  // 3. daily health
  env.call('dailyHealth');
  const health = env.sheet('Health log').rows().filter((r) => r['Source'] === 'live');
  assert.equal(health.length, 2);

  // 4. backfill until done, 5 minutes apart like the trigger
  let guard = 0;
  while (env.props().BACKFILL_DONE !== 'true' && guard++ < 50) {
    env.advance(5 * 60000);
    env.call('backfillStep');
  }
  assert.equal(env.props().BACKFILL_DONE, 'true', 'backfill never finished');
  assert.ok(!env.triggers().some((t) => t.handler === 'backfillStep'), 'backfill trigger not removed');
  const hist2 = env.sheet('History').rows();
  const keys2 = hist2.map((r) => r['Car'] + '|' + new Date(r['Hour']).toISOString());
  assert.equal(new Set(keys2).size, keys2.length, 'duplicate History keys after backfill');
  const earliestFusion = Math.min(...hist2.filter((r) => r['Car'] === 'Fusion').map((r) => new Date(r['Hour']).getTime()));
  assert.ok(earliestFusion <= Date.parse('2026-09-02T00:00:00Z'), 'History should reach back to the dataset start');
  assert.ok(env.sheet('Daily').rows().length > 100, 'Daily should be rebuilt from the backfilled History');

  // 5. synthetic migrated rows: idempotent upsert on Health log and Trouble codes, no email
  const migratedEvent = {
    code: '["P0420"]', reported_at: '2026-04-15T14:20:00Z', engine_run_min: 18.5,
    ambient_f: 59, coolant_f: 194, fuel_pct: 74, minutes_since_fillup: 18,
    highway_before: [{ min_before: 8, mph: 67, rpm: 2140, throttle_pct: 31 }],
  };
  env.eval(`(function () {
    var car = vehicleByKey_('fusion');
    upsertRows_(TABS.HEALTH.name, TABS.HEALTH.key, [{
      'Date': new Date('2026-10-01T04:00:00Z'), 'Car': car.name, 'Checked at': new Date('2026-10-01T12:00:00Z'),
      'Last seen': new Date('2026-10-01T11:30:00Z'), 'Flags': 'OK', '12V 24h avg': 13.8,
      'Coolant 24h max (°F)': 188, 'Min tire (psi)': 36.2, 'Fuel %': 55, 'Odometer (mi)': 51200, 'Source': 'migrated'
    }]);
    upsertRows_(TABS.TROUBLE.name, TABS.TROUBLE.key, [eventToRow_(car, ${JSON.stringify(migratedEvent)}, 'migrated', 'Synthetic migration')]);
  })()`);
  const migrated = env.sheet('Health log').rows().filter((r) => r['Source'] === 'migrated');
  assert.equal(migrated.length, 1);
  const trouble = env.sheet('Trouble codes').rows().filter((r) => r['Source'] === 'migrated');
  assert.equal(trouble.length, 1);
  assert.equal(trouble[0]['Code'], 'P0420');
  assert.equal(trouble[0]['Engine run (min)'], 18.5);
  assert.equal(trouble[0]['Min since fill-up'], 18);
  assert.equal(env.mail.length, 0);

  // 6. dashboard: built twice, same chart count
  env.call('buildDashboard');
  const n = env.charts('Dashboard').length;
  assert.ok(n >= 7, 'expected 6 charts + the trouble-code chart, got ' + n);
  env.call('buildDashboard');
  assert.equal(env.charts('Dashboard').length, n);

  // 7. hard rules
  assert.deepEqual(env.violations, []);
  const text = allSheetText(env) + JSON.stringify(env.mail) + JSON.stringify(env.logs || []);
  assert.ok(!text.includes(KEY), 'API key leaked into the Sheet, mail or logs');
  assert.doesNotMatch(text, /eyJ[\w-]+\.[\w-]+\.[\w-]+/, 'a JWT leaked into the Sheet, mail or logs');
  const errors = env.sheet('Log').rows().filter((r) => r['Result'] === 'error');
  assert.deepEqual(errors.map((r) => r['Function'] + ': ' + r['Message']), []);
});

test('the location rule holds in the source', () => {
  const fs = require('fs');
  const path = require('path');
  const dir = path.join(__dirname, '..', 'src');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.gs') && x !== 'Crypto.gs')) {
    fs.readFileSync(path.join(dir, f), 'utf8').split('\n').forEach((line, i) => {
      const t = line.trim();
      if (/^(\/\/|\*|\/\*)/.test(t)) return;              // whole-line comment
      const code = t.replace(/\/\/.*$/, '');                 // drop a trailing // comment
      assert.doesNotMatch(code, /location/i, `${f}:${i + 1} mentions location outside a comment`);
    });
  }
});

test('collect catches up hours missed while runs were skipped', () => {
  const env = createEnv({ now: '2026-12-12T08:10:00Z', properties: { DIMO_API_KEY: KEY } });
  env.call('ensureTabs_');
  env.call('collect');
  const mark1 = env.props().LAST_COLLECT_HOUR_1001;
  assert.equal(mark1, '2026-12-12T07:00:00.000Z');
  // 30 hours of skipped/failed collects, then one good run.
  env.setNow('2026-12-13T14:10:00Z');
  env.call('collect');
  const hours = env.sheet('History').rows()
    .filter((r) => r['Car'] === 'Fusion')
    .map((r) => new Date(r['Hour']).getTime());
  const wanted = [];
  for (let t = Date.parse('2026-12-12T07:00:00Z'); t <= Date.parse('2026-12-13T13:00:00Z'); t += 3600000) wanted.push(t);
  // Every hour the dataset has data for in the gap must now be in History.
  const series = env.eval(`series_(1001, "2026-12-12T07:00:00Z", "2026-12-13T14:00:00Z", "1h", historyFields_(signalsFor_(VEHICLES[0])))`);
  for (const r of series) assert.ok(hours.includes(new Date(r.ts).getTime()), 'missing hour ' + new Date(r.ts).toISOString());
  assert.ok(series.length > 2, 'the gap should contain several data hours');
  assert.equal(env.props().LAST_COLLECT_HOUR_1001, '2026-12-13T13:00:00.000Z');
});

test('upsert keys tolerate sub-second Date drift from Sheets', () => {
  const env = createEnv({ properties: { DIMO_API_KEY: KEY } });
  env.call('ensureTabs_');
  env.eval(`upsertRows_('History', ['Car','Hour'], [{ 'Hour': new Date(Date.UTC(2026,11,13,10)), 'Car': 'Fusion', 'RPM max': 1 }])`);
  env.eval(`upsertRows_('History', ['Car','Hour'], [{ 'Hour': new Date(Date.UTC(2026,11,13,10) + 1), 'Car': 'Fusion', 'RPM max': 2 }])`);
  const rows = env.sheet('History').rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]['RPM max'], 2);
});

test('dashBuildChart_ drops options Sheets rejects and still builds the chart', () => {
  const env = createEnv({ properties: { DIMO_API_KEY: KEY } });
  env.call('ensureTabs_');
  const result = env.eval(`(function () {
    var calls = 0;
    function fakeBuilder() {
      var opts = {};
      var b = {
        setChartType: function () { return b; }, addRange: function () { return b; },
        setNumHeaders: function () { return b; }, setHiddenDimensionStrategy: function () { return b; },
        setPosition: function () { return b; },
        setOption: function (k, v) { opts[k] = JSON.parse(JSON.stringify(v)); return b; },
        build: function () {
          calls++;
          if (opts.chartArea && 'left' in opts.chartArea) throw new Error('Exception: The chart option is no longer supported: chartArea.left.');
          var s = opts.series || {};
          if (Object.keys(s).some(function (k) { return 'lineDashStyle' in s[k]; })) throw new Error('The chart option is no longer supported: series.lineDashStyle.');
          return { built: true, opts: opts };
        },
      };
      return b;
    }
    var spec = { type: 'LINE', unit: 'psi', title: 'Tires', series: [{ color: '#111' }, { color: '#222', lineDashStyle: [4, 4] }] };
    var out = dashBuildChart_(fakeBuilder, null, spec, 1);
    return { calls: calls, out: out };
  })()`);
  assert.equal(result.out.built, true);
  assert.equal(result.calls, 3);
  assert.equal(result.out.opts.chartArea.top, 45);
  assert.ok(!('left' in result.out.opts.chartArea));
  assert.deepEqual(result.out.opts.series['1'], { color: '#222' });
  const log = env.sheet('Log').rows().map((r) => r['Message']).join('\n');
  assert.match(log, /chartArea\.left, series\.lineDashStyle/);
});

// ---- Live-run fixes (2026-12-13) ---------------------------------------------------------
const { makeDataset } = require('./fixtures/datasets');

function drive(startIso, hours, extra) {
  const out = [];
  const t0 = Date.parse(startIso);
  for (let m = 0; m < hours * 60; m += 10) {
    out.push(Object.assign({
      ts: new Date(t0 + m * 60000).toISOString(),
      speed: 60, powertrainTransmissionTravelledDistance: 1000 + m, exteriorAirTemperature: 50,
      isIgnitionOn: 1, lowVoltageBatteryCurrentVoltage: 14, powertrainFuelSystemRelativeLevel: 50,
    }, extra || {}));
  }
  return out;
}
const AVAIL = ['speed', 'powertrainTransmissionTravelledDistance', 'exteriorAirTemperature', 'isIgnitionOn',
  'lowVoltageBatteryCurrentVoltage', 'powertrainFuelSystemRelativeLevel'];

test('HR-V outside temperature is taken as °F (its dongle reports °F); Fusion converts from °C', () => {
  const env = createEnv({
    now: '2026-12-13T15:10:00Z', properties: { DIMO_API_KEY: KEY },
    datasets: {
      1001: makeDataset({ available: AVAIL, samples: drive('2026-12-13T12:00:00Z', 2, { exteriorAirTemperature: 7 }) }),
      1002: makeDataset({ available: AVAIL, samples: drive('2026-12-13T12:00:00Z', 2, { exteriorAirTemperature: 53 }) }),
    },
  });
  env.call('ensureTabs_');
  env.call('collect');
  const st = env.sheet('Status').rows();
  assert.equal(st.find((r) => r['Car'] === 'Fusion')['Outside (°F)'], 45);
  assert.equal(st.find((r) => r['Car'] === 'HR-V')['Outside (°F)'], 53);
  const hrvHist = env.sheet('History').rows().filter((r) => r['Car'] === 'HR-V');
  assert.ok(hrvHist.length && hrvHist.every((r) => r['Outside avg (°F)'] === 53));
});

test('backfill probes past a multi-week gap instead of stopping', () => {
  const older = drive('2026-09-10T12:00:00Z', 3);
  const newer = drive('2026-12-10T12:00:00Z', 3);
  const env = createEnv({
    now: '2026-12-13T15:10:00Z', properties: { DIMO_API_KEY: KEY },
    datasets: {
      1001: makeDataset({ available: AVAIL, samples: older.concat(newer) }),
      1002: makeDataset({ available: AVAIL, samples: drive('2026-12-12T12:00:00Z', 1) }),
    },
  });
  env.call('ensureTabs_');
  env.call('startBackfill_');
  for (let i = 0; i < 30 && env.props().BACKFILL_DONE !== 'true'; i++) { env.advance(5 * 60000); env.call('backfillStep'); }
  assert.equal(env.props().BACKFILL_DONE, 'true');
  const fusionHours = env.sheet('History').rows().filter((r) => r['Car'] === 'Fusion').map((r) => new Date(r['Hour']).toISOString());
  assert.ok(fusionHours.includes('2026-09-10T12:00:00.000Z'), 'data older than the 12-week gap was not backfilled');
  assert.ok(fusionHours.includes('2026-12-10T12:00:00.000Z'));
  assert.deepEqual(env.violations, []);
});

test('location signal names never reach the signal list', () => {
  const env = createEnv({ properties: { DIMO_API_KEY: KEY } });
  assert.equal(env.eval('dimoAllowedSignal_("currentLocationCoordinates")'), false);
  assert.equal(env.eval('dimoAllowedSignal_("currentLocationAltitude")'), false);
  assert.equal(env.eval('dimoAllowedSignal_("exteriorAirTemperature")'), true);
});

test('ss_() remembers the Sheet ID and opens by ID when no spreadsheet is active (web app)', () => {
  const env = createEnv({ properties: { DIMO_API_KEY: KEY } });
  const id = env.eval('ss_().getId()');
  assert.equal(env.props().CAR_DASHBOARD_SHEET_ID, id);
  env.eval('this.__real = SpreadsheetApp.getActiveSpreadsheet; SpreadsheetApp.getActiveSpreadsheet = function () { return null; }');
  try {
    assert.equal(env.eval('ss_().getId()'), id);
  } finally {
    env.eval('SpreadsheetApp.getActiveSpreadsheet = this.__real');
  }
});
