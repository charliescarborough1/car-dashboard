'use strict';
// WS-B: self-tests for the Apps Script harness (tests/harness) using tests/harness/selftest/*.gs.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const { createEnv, randomTestKey, defaultFiles } = require('./harness');
const { makeDataset, defaultDatasets, FUSION_AVAILABLE } = require('./fixtures/datasets');

const ST = path.join(__dirname, 'harness', 'selftest');
const SELFTEST = fs.readdirSync(ST).filter((f) => f.endsWith('.gs')).sort().map((f) => path.join(ST, f));
const NOW = '2026-12-13T15:00:00Z';
const TELEMETRY = 'https://telemetry-api.dimo.zone/query';

function env(extra) {
  return createEnv(Object.assign({
    now: NOW, properties: { DIMO_API_KEY: randomTestKey() }, files: SELFTEST, userEmail: 'owner@example.com',
  }, extra || {}));
}

// ---------------------------------------------------------------- loading & globals

test('globals: const/let/class/function are shared across files; state persists between calls', () => {
  const e = env();
  assert.equal(e.call('readAnswer'), 42);
  assert.equal(e.call('readAnswer'), 43, 'let counter_ in another file keeps its value');
  assert.equal(e.call('makeWidget', 3), 6, 'class from another file');
  assert.equal(e.eval('SELF.answer'), 41);
  assert.equal(e.eval('counter_'), 2);
  assert.equal(e.eval('typeof Widget'), 'function');
  // Lexical globals are not properties of the global object, but call/eval still reach them.
  assert.equal(e.eval('globalThis.SELF'), undefined);
});

test('globals: reverse load order still works when top level only declares', () => {
  const e = env({ loadOrder: 'reverse' });
  assert.equal(e.call('readAnswer'), 42);
});

test('sandbox: no require/process/crypto/TextEncoder/fetch; console and Logger are captured', () => {
  const e = env();
  assert.deepEqual(e.call('sandboxProbe'), {
    require: 'undefined', process: 'undefined', crypto: 'undefined', TextEncoder: 'undefined',
    fetch: 'undefined', setTimeout: 'undefined', console: 'object', Logger: 'object',
  });
  assert.equal(e.call('logSomething'), 'n=5');
  assert.deepEqual(e.logs.map((l) => [l.source, l.message]), [['console', "hello { a: 1 }"], ['Logger', 'n=5']]);
});

test('call() converts arguments into the VM realm and results back to host objects', () => {
  const e = env();
  const out = e.call('echo', { list: [1, 2], when: new Date('2026-01-01T00:00:00Z') });
  assert.deepEqual(out, { isArray: true, isArrayInstance: true, isDate: true, ms: Date.parse('2026-01-01T00:00:00Z') });
  assert.throws(() => e.call('noSuchFunction'), /no global function named "noSuchFunction"/);
});

test('default file list: Crypto.gs first, then src/*.gs alphabetically', () => {
  const names = defaultFiles().map((f) => path.basename(f));
  const rest = names.filter((n) => n !== 'Crypto.gs');
  if (names.includes('Crypto.gs')) assert.equal(names[0], 'Crypto.gs');
  assert.deepEqual(rest, [...rest].sort((a, b) => a.localeCompare(b)));
  assert.ok(names.includes('Config.gs'));
});

test('Config.gs loads beside other files and its lexical constants are reachable', () => {
  const e = env({ files: [path.join(__dirname, '..', 'src', 'Config.gs')].concat(SELFTEST) });
  assert.equal(e.eval('VEHICLES[0].tokenId'), 1001);
  assert.deepEqual(e.eval('TABS.LOG.headers'), ['Time', 'Function', 'Car', 'Result', 'Message']);
  assert.equal(e.eval('new DimoError("x", 401) instanceof Error'), true);
});

// ---------------------------------------------------------------- clock

test('fake clock: Date, new Date(), Date.now() follow env.now; advance/setNow/Utilities.sleep move it', () => {
  const e = env();
  let c = e.call('clockInfo');
  assert.equal(c.iso, '2026-12-13T15:00:00.000Z');
  assert.equal(c.now, Date.parse(NOW));
  assert.equal(c.isDate, true);
  assert.equal(c.fnForm, 'string');
  assert.equal(c.explicit, Date.parse('2026-01-02T03:04:05Z'));
  e.advance(90 * 1000);
  assert.equal(e.call('clockInfo').iso, '2026-12-13T15:01:30.000Z');
  e.setNow('2026-12-14T09:00:00Z');
  assert.equal(e.call('clockInfo').now, Date.parse('2026-12-14T09:00:00Z'));
  assert.equal(e.call('sleepFor', 2500), Date.parse('2026-12-14T09:00:02.500Z'));
  assert.deepEqual(e.sleeps, [2500]);
  assert.equal(e.now.toISOString(), '2026-12-14T09:00:02.500Z');
});

test('fake clock: an execution that runs past 6 minutes is killed', () => {
  const e = env();
  e.eval('function longRun() { for (var i = 0; i < 10; i++) Utilities.sleep(60000); return "done"; }');
  assert.throws(() => e.call('longRun'), /Exceeded maximum execution time/);
  assert.equal(e.timeouts.length, 1);
});

// ---------------------------------------------------------------- sheets

test('sheets: values, Dates, formulas and numeric strings round-trip like Sheets', () => {
  const e = env();
  const r = e.call('sheetRoundTrip');
  assert.deepEqual(r, {
    isDate: true, sameTime: true, formulaCellValue: '', formula: '=C2*2', token: 1001, isArray: true,
    lastRow: 2, lastCol: 5, a1: 'A2:E2', display: '2026-12-13 09:00', frozen: 1,
  });
  const v = e.sheet('Data');
  assert.deepEqual(v.headers(), ['Hour', 'Car', 'Odo', 'Calc', 'Token']);
  const rows = v.rows();
  assert.equal(rows.length, 1);
  assert.ok(rows[0].Hour instanceof Date, 'host Date in rows()');
  assert.equal(rows[0].Hour.toISOString(), '2026-12-13T14:00:00.000Z');
  assert.equal(rows[0].Calc, '');
  assert.deepEqual(v.formulas(), [{ a1: 'D2', formula: '=C2*2' }]);
  assert.equal(v.numberFormat('A2'), 'yyyy-mm-dd hh:mm');
  assert.equal(v.frozenRows(), 1);
});

test('sheets: setValues dimension mismatches throw the real messages (as VM Errors)', () => {
  const e = env();
  assert.throws(() => e.call('setValuesWrongRows'),
    /The number of rows in the data does not match the number of rows in the range\. The data has 1 but the range has 2\./);
  assert.throws(() => e.call('setValuesWrongCols'),
    /The number of columns in the data does not match the number of columns in the range\. The data has 2 but the range has 3\./);
  assert.equal(e.call('vmSeesErrorClass'), true);
});

test('sheets: ranges past getMaxRows() throw until the sheet is grown', () => {
  const e = env();
  assert.throws(() => e.call('writePastMaxRows'), /outside the dimensions of the sheet/);
  assert.deepEqual(e.call('growAndWrite'), { max: 1005, last: 1005 });
  assert.throws(() => e.eval('SpreadsheetApp.getActive().getSheets()[0].deleteRows(1, 1005)'), /not possible to delete all non-frozen rows/);
});

test('sheets: tab order, deleteSheet, Ui alerts/menus and toasts are recorded', () => {
  const e = env();
  assert.deepEqual(e.call('tabsAndUi'), ['B@1', 'A@2']);
  assert.deepEqual(e.sheetNames(), ['B', 'A']);
  assert.deepEqual(e.ui.alerts, [{ title: 'Setup', message: 'All done', buttons: 'OK' }]);
  assert.deepEqual(e.menus(), [{ caption: 'Car Dashboard', items: [
    { caption: 'Run collect now', functionName: 'collect' }, { separator: true }, { caption: 'Setup', functionName: 'setup' }] }]);
  assert.deepEqual(e.toasts, [{ message: 'hi', title: 'Car Dashboard', timeoutSec: 5 }]);
});

test('fakes: unimplemented methods throw "Fake <Service>.<method> not implemented"', () => {
  const e = env();
  assert.throws(() => e.call('useMissingMethod'), /Fake Sheet\.createDeveloperMetadataFinder not implemented/);
  assert.throws(() => e.eval('Charts.ChartType.LINEE'), /Fake Charts\.ChartType\.LINEE not implemented/);
  assert.throws(() => e.eval('GmailApp.sendEmail("a", "b", "c")'), /Fake GmailApp\.sendEmail not implemented/);
});

test('charts: builder calls are recorded and exposed by env.charts()', () => {
  const e = env();
  assert.deepEqual(e.call('buildCharts'), { charts: 1, rules: 1, title: 'Speed (mph)' });
  const charts = e.charts('Dashboard');
  assert.equal(charts.length, 1);
  const c = charts[0];
  assert.equal(c.type, 'LINE');
  assert.deepEqual(c.ranges, ['A1:B3']);
  assert.deepEqual(c.sheetRanges, ['History!A1:B3']);
  assert.deepEqual(c.options, { title: 'Speed (mph)', series: { 0: { color: '#2563EB' } } });
  assert.deepEqual(c.position, { anchorRow: 2, anchorColumn: 1, offsetX: 0, offsetY: 0 });
  assert.equal(c.numHeaders, 1);
  assert.equal(c.mergeStrategy, 'MERGE_COLUMNS');
  const rules = e.sheet('History').conditionalFormats();
  assert.equal(rules[0].criteria, 'NUMBER_LESS_THAN');
  assert.deepEqual(rules[0].values, [30]);
  assert.deepEqual(rules[0].ranges, ['B2:B1000']);
});

// ---------------------------------------------------------------- services

test('triggers: create, list, delete, validation and the 20-trigger limit', () => {
  const e = env();
  assert.deepEqual(e.call('installTriggers'), [['tick', true, 'string'], ['daily', true, 'string']]);
  const t = e.triggers().map(({ id, ...rest }) => rest);
  assert.deepEqual(t, [
    { handler: 'tick', type: 'CLOCK', everyMinutes: 30 },
    { handler: 'daily', type: 'CLOCK', atHour: 9, nearMinute: 0, everyDays: 1, timezone: 'America/New_York' },
  ]);
  assert.equal(e.call('installTriggers').length, 2, 're-install replaces, not duplicates');
  assert.throws(() => e.call('badMinutes'), /Must be 1, 5, 10, 15 or 30/);
  e.call('addHourlyTriggers', 18);
  assert.equal(e.triggers().length, 20);
  assert.throws(() => e.call('addHourlyTriggers', 1), /too many triggers/);
  assert.equal(e.fire('tick'), 'tick:' + e.triggers()[0].id);
});

test('locks: tryLock succeeds when free, skips while another run holds it, and frees at exit', () => {
  const e = env();
  assert.equal(e.call('guarded'), 'ran');
  const release = e.holdLock();
  const t0 = e.nowMs();
  assert.equal(e.call('guarded'), 'skipped');
  assert.equal(e.nowMs() - t0, 1000, 'tryLock(1000) waited on the fake clock');
  release();
  assert.equal(e.call('guarded'), 'ran');
  assert.equal(e.call('forgetToRelease'), true);
  assert.equal(e.lockHolder(), null, 'released when the execution ended');
  assert.ok(e.lockEvents.some((x) => x.event === 'released-at-exit'));
});

test('properties, cache (expiry on the fake clock), mail (both forms), utilities, session', () => {
  const e = env({ properties: { DIMO_API_KEY: 'k' } });
  assert.deepEqual(e.call('propsAndCache'), { a: '1', missing: null, keys: ['A', 'B', 'DIMO_API_KEY'], cached: 'v', all: { x: '1', y: '2' } });
  assert.deepEqual(e.props(), { DIMO_API_KEY: 'k', A: '1', B: 'two' });
  assert.deepEqual(e.cache(), { k: 'v', x: '1', y: '2' });
  e.advance(61 * 1000);
  assert.equal(e.call('cacheGet', 'k'), null);
  assert.equal(e.call('cacheGet', 'x'), '1');

  assert.equal(e.call('sendBoth'), 98);
  assert.deepEqual(e.mail.map(({ sentAt, ...m }) => m), [
    { to: 'a@example.com', subject: 'Object form', body: 'b1', htmlBody: '<b>b1</b>', name: 'Car Dashboard' },
    { to: 'b@example.com', subject: 'Positional', body: 'b2', name: 'Car Dashboard' },
  ]);

  const u = e.call('utilities');
  assert.equal(u.b64, Buffer.from('héllo').toString('base64'));
  assert.equal(u.b64ws, '-_8=');
  assert.deepEqual(u.decoded, [-1]);
  assert.deepEqual(u.decodedWs, [-5, -1]);
  assert.deepEqual(u.blob, [97, 98, 99]);
  assert.equal(u.blobStr, 'hi');
  assert.equal(u.sha256, 32);
  assert.equal(u.sha256first, -70); // sha256('abc') starts with 0xba
  assert.equal(u.fmt, '2026-12-13 10:04:05 Sun AM local');
  assert.equal(u.fmtSummer, '2026-07-04 12:00 -0400');
  assert.equal(u.fmtUtc, '2026-12-13T15:04:05Z');
  assert.match(u.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(u.tz, 'America/New_York');
  assert.equal(u.me, 'owner@example.com');
});

// ---------------------------------------------------------------- DIMO simulator

const T = (s) => '2026-12-13T10:' + s + 'Z';
function tinyDataset() {
  return makeDataset({
    available: ['speed', 'obdFuelTypeName', 'powertrainFuelSystemRelativeLevel'],
    samples: [
      { ts: T('00:05'), speed: 10, obdFuelTypeName: 'GASOLINE' },
      { ts: T('00:35'), speed: 30, obdFuelTypeName: 'GASOLINE' },
      { ts: T('00:50'), speed: 20, obdFuelTypeName: 'E85' },
      { ts: T('01:10'), speed: 50, powertrainFuelSystemRelativeLevel: 40 },
      { ts: T('03:00'), speed: 70 },
      { ts: T('04:30'), speed: 99 }, // in the future relative to the clock below
    ],
  });
}

test('dimo: auth -> exchange -> signals with aliases, variables and correct aggregation', () => {
  const e = env({ now: '2026-12-13T10:04:00Z', datasets: { 1001: tinyDataset() } });
  const q = `query Q($id: Int!, $from: Time!, $to: Time!) {
    signals(tokenId: $id, from: $from, to: $to, interval: "1m") {
      timestamp
      avg: speed(agg: AVG) max: speed(agg: MAX) min: speed(agg: MIN)
      first: speed(agg: FIRST) last: speed(agg: LAST) med: speed(agg: MED)
      fuelType: obdFuelTypeName(agg: TOP)
      fuel: powertrainFuelSystemRelativeLevel(agg: LAST)
    } }`;
  const r = e.call('gql', 1001, q, { id: 1001, from: T('00:00'), to: T('05:00') });
  assert.equal(r.code, 200);
  assert.deepEqual(r.body, { data: { signals: [
    { timestamp: T('00:00'), avg: 20, max: 30, min: 10, first: 10, last: 20, med: 20, fuelType: 'GASOLINE', fuel: null },
    { timestamp: T('01:00'), avg: 50, max: 50, min: 50, first: 50, last: 50, med: 50, fuelType: null, fuel: 40 },
    { timestamp: T('03:00'), avg: 70, max: 70, min: 70, first: 70, last: 70, med: 70, fuelType: null, fuel: null },
  ] } }, 'empty 10:02 bucket omitted; 10:04:30 sample is after the clock');

  // 30s buckets start at `from`, not at the epoch.
  const r30 = e.call('gql', 1001, `{ signals(tokenId: 1001, from: "${T('00:20')}", to: "${T('01:20')}", interval: "30s") { timestamp s: speed(agg: AVG) } }`);
  assert.deepEqual(r30.body.data.signals, [{ timestamp: T('00:20'), s: 30 }, { timestamp: T('00:50'), s: 35 }]);

  const latest = e.call('gql', 1001, '{ signalsLatest(tokenId: 1001) { lastSeen fuel: powertrainFuelSystemRelativeLevel { timestamp value } speed { value timestamp } } }');
  assert.deepEqual(latest.body.data.signalsLatest, {
    lastSeen: T('03:00'),
    fuel: { timestamp: T('01:10'), value: 40 },
    speed: { value: 70, timestamp: T('03:00') },
  });
  const avail = e.call('gql', 1001, '{ availableSignals(tokenId: 1001) }');
  assert.deepEqual(avail.body.data.availableSignals, ['speed', 'obdFuelTypeName', 'powertrainFuelSystemRelativeLevel']);

  // Wire format recorded in fetchLog: object payloads are form-encoded, both forms kept.
  const gen = e.requests('generate_challenge')[0];
  assert.equal(gen.contentType, 'application/x-www-form-urlencoded');
  assert.equal(gen.payload, 'client_id=0x1111111111111111111111111111111111111111&domain=http%3A%2F%2Flocalhost%3A3000' +
    '&scope=openid+email&response_type=code&address=0x1111111111111111111111111111111111111111');
  assert.equal(gen.payloadObject.scope, 'openid email');
  const ex = e.requests('/v1/tokens/exchange')[0];
  assert.deepEqual(ex.json, { nftContractAddress: '0xbA5738a18d83D41847dfFbDC6101d37C69c9B0cF', privileges: [1], tokenId: 1001 });
  assert.match(ex.response.body, /"token":"eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+"/);
  assert.deepEqual(e.violations, []);
});

test('dimo: tokens are JWT-shaped with real exp; expired or wrong-car vehicle JWTs get errors', () => {
  const e = env();
  const jwt = e.call('vehicleJwt', 1001);
  const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
  assert.equal(claims.exp, Date.parse(NOW) / 1000 + 600);
  assert.equal(claims.token_id, 1001);
  const dev = e.dimo.tokens().dev[0];
  assert.equal(dev.exp, Date.parse(NOW) / 1000 + 3600);

  const wrongCar = e.call('gqlWith', jwt, '{ availableSignals(tokenId: 1002) }');
  assert.equal(wrongCar.code, 200);
  assert.match(wrongCar.body.errors[0].message, /unauthorized/);
  e.advance(601 * 1000);
  const expired = e.call('gqlWith', jwt, '{ availableSignals(tokenId: 1001) }');
  assert.equal(expired.code, 200);
  assert.match(expired.body.errors[0].message, /expired/);
  e.dimo.jwtFailure = '401';
  assert.equal(e.call('gqlWith', jwt, '{ availableSignals(tokenId: 1001) }').code, 401);
});

test('dimo: an unknown signal returns an errors array with HTTP 200', () => {
  const e = env();
  const r = e.call('gql', 1002, '{ signalsLatest(tokenId: 1002) { lastSeen chassisAxleRow1WheelLeftTirePressure { value timestamp } } }');
  assert.equal(r.code, 200);
  assert.equal(r.body.data, null);
  assert.equal(r.body.errors.length, 1);
  assert.match(r.body.errors[0].message, /unknown signal "chassisAxleRow1WheelLeftTirePressure"/);
  const bad = e.call('gql', 1001, '{ signals(tokenId: 1001, from: "2026-12-13T00:00:00Z", to: "2026-12-13T01:00:00Z", interval: "1h") { timestamp d: obdDTCList(agg: AVG) } }');
  assert.match(bad.body.errors[0].message, /invalid aggregation AVG for string signal/);
});

test('dimo: exchange body shape is enforced; privileges other than [1] are a violation (403)', () => {
  const e = env();
  const r = e.call('exchange', 1001, [1, 4]);
  assert.equal(r.code, 403);
  assert.equal(e.violations.length, 1);
  assert.match(e.violations[0].reason, /privileges other than \[1\]/);
  assert.deepEqual(e.violations[0].privileges, [1, 4]);
});

test('dimo: identity answers definition and SACD permissions', () => {
  const e = env();
  assert.deepEqual(e.call('identity', 1001).body.data.vehicle, {
    definition: { make: 'Ford', model: 'Fusion', year: 2017 },
    sacds: { nodes: [{ grantee: '0x1111111111111111111111111111111111111111', permissions: '0xc' }] },
  });
  assert.deepEqual(e.call('identity', 1002).body.data.vehicle.definition, { make: 'Honda', model: 'HR-V', year: 2021 });
  e.dimo.setShared(1002, false);
  assert.deepEqual(e.call('identity', 1002).body.data.vehicle.sacds.nodes, []);
  assert.equal(e.call('exchange', 1002).code, 403);
  assert.deepEqual(e.violations, [], 'a refused exchange is not a violation');
});

test('http: failNext injects failures; without muteHttpExceptions they throw; setUnavailable hits one car only', () => {
  const e = env();
  e.http.failNext('telemetry-api', 503, 2);
  const q = '{ availableSignals(tokenId: 1001) }';
  assert.equal(e.call('gql', 1001, q).code, 503);
  assert.throws(() => e.call('strictTelemetry', 1001), /Request failed for https:\/\/telemetry-api\.dimo\.zone returned code 503/);
  assert.equal(e.call('gql', 1001, q).code, 200);
  assert.deepEqual(e.http.pendingFailures(), []);

  e.dimo.setUnavailable(1002, true);
  assert.equal(e.call('gql', 1002, '{ availableSignals(tokenId: 1002) }').code, 500);
  assert.equal(e.call('gql', 1001, q).code, 200, 'the other car still answers');
  e.dimo.setUnavailable(1002, false);
  assert.equal(e.call('gql', 1002, '{ availableSignals(tokenId: 1002) }').code, 200);

  const undo = e.http.route((req) => req.url.startsWith(TELEMETRY), () => ({ code: 429, body: { message: 'slow down' } }));
  assert.equal(e.call('gql', 1001, q).code, 429);
  undo();
  assert.equal(e.call('gql', 1001, q).code, 200);
});

test('violations: location queries and command endpoints are recorded and answered 404', () => {
  const e = env();
  const r = e.call('gql', 1001, '{ signalsLatest(tokenId: 1001) { currentLocationLatitude { value } } }');
  assert.equal(r.code, 404);
  assert.equal(e.call('commandAttempt'), 404);
  assert.deepEqual(e.violations.map((v) => v.reason), ['location data requested', 'command/control endpoint']);
});

// ---------------------------------------------------------------- default datasets

test('default datasets: deterministic, fast, primary latest matches snapshot shape, secondary is thinner', () => {
  const t0 = process.hrtime.bigint();
  const a = defaultDatasets();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 1000, 'generation took ' + ms + ' ms');
  assert.deepEqual(defaultDatasets()[1001].samples.slice(0, 50), a[1001].samples.slice(0, 50), 'deterministic');

  const e = env();
  const snap = require('./fixtures/sample-snapshot.json');
  const latest = e.dimo.latest(1001);
  assert.deepEqual(Object.keys(latest.values).sort(), Object.keys(snap.latest).sort());
  for (const k of Object.keys(snap.latest)) assert.equal(typeof latest.values[k].value, typeof snap.latest[k], k);
  assert.deepEqual(latest.values.obdDTCList, { timestamp: '2026-04-15T14:20:00Z', value: '["P2196"]' });
  assert.equal(latest.values.powertrainTransmissionTravelledDistance.value, 84520);
  assert.ok(latest.values.chassisAxleRow1WheelLeftTirePressure.timestamp < latest.lastSeen, 'tires carry the last drive time');
  assert.deepEqual([...a[1001].available].sort(), [...FUSION_AVAILABLE].sort());

  const hrv = a[1002];
  for (const s of ['chassisAxleRow1WheelLeftTirePressure', 'obdDistanceWithMIL', 'obdRunTime', 'obdDTCList']) {
    assert.ok(!hrv.available.includes(s), s);
  }
  for (const ds of Object.values(a)) {
    assert.ok(!ds.available.some((s) => /location/i.test(s)));
    assert.ok(ds.samples.some((s) => s.ts.startsWith('2026-09-01')));
    // at least two fill-ups of 30+ points
    let prev = null;
    let fills = 0;
    for (const s of ds.samples) {
      const f = s.powertrainFuelSystemRelativeLevel;
      if (f === undefined) continue;
      if (prev !== null && f - prev >= 30) fills++;
      prev = f;
    }
    assert.ok(fills >= 2, 'fill-ups: ' + fills);
  }
  // Both cars have data in the last two completed hours before the test clock; the HR-V was driving.
  const hrvRows = e.dimo.series(1002, '2026-12-13T13:00:00Z', '2026-12-13T15:00:00Z', '1h', [{ alias: 'speed', signal: 'speed', agg: 'MAX' }]);
  assert.equal(hrvRows.length, 2);
  assert.ok(hrvRows[0].speed > 0);
});
