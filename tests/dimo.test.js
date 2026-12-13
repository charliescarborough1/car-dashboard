'use strict';
// WS-D: DIMO Telemetry and Identity client (src/Dimo.gs).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createEnv, randomTestKey } = require('./harness');
const { makeDataset } = require('./fixtures/datasets');

const ROOT = path.join(__dirname, '..');
const FILES = [
  'Crypto.gs', 'Config.gs', 'Auth.gs', 'Sheets.gs', 'Dimo.gs',
].map((f) => path.join(ROOT, 'src', f));

function makeEnv(opts) {
  return createEnv(Object.assign({
    now: '2026-12-13T15:00:00Z',
    properties: { DIMO_API_KEY: randomTestKey() },
    files: FILES,
  }, opts || {}));
}

test('gql_: queries telemetry with vehicle JWT and returns data', () => {
  const env = makeEnv();
  const data = env.call('gql_', 1001, 'query ($id: Int!) { availableSignals(tokenId: $id) }', { id: 1001 });
  assert.ok(Array.isArray(data.availableSignals));
  assert.ok(data.availableSignals.includes('speed'));
  assert.deepEqual(env.violations, []);
});

test('gql_: throws DimoError when GraphQL errors are present (HTTP 200)', () => {
  const env = makeEnv();
  assert.throws(
    () => env.call('gql_', 1001, '{ signalsLatest(tokenId: 1001) { noSuchSignal { value } } }'),
    (err) => err.name === 'DimoError' && err.status === 200 && /noSuchSignal/i.test(err.message)
  );
  // No JWT leaked into error body or message.
  const tok = env.dimo.tokens().vehicle[0].token;
  assert.ok(!JSON.stringify(env.logs).includes(tok));
});

test('gql_: on HTTP 401 (jwtFailure=401) or expired cached JWT, invalidates vehicle JWT and retries once', () => {
  const env = makeEnv();
  env.dimo.jwtFailure = '401';
  const expiredJwt = env.dimo.issueVehicleJwt(1001, { ttlSec: -10 });
  env.eval(`CacheService.getScriptCache().put('VJWT_1001', ${JSON.stringify(expiredJwt)}, 480)`);

  const data = env.call('gql_', 1001, 'query ($id: Int!) { availableSignals(tokenId: $id) }', { id: 1001 });
  assert.ok(data.availableSignals.includes('speed'));

  const exchanges = env.requests('/v1/tokens/exchange');
  assert.equal(exchanges.length, 1, 'invalidated expired JWT and exchanged a fresh one');
  assert.notEqual(env.call('getVehicleJwt_', 1001), expiredJwt);
  assert.deepEqual(env.violations, []);
});

test('gql_: a second HTTP 401 after retry throws DimoError (no infinite loop, no JWT leak)', () => {
  const env = makeEnv();
  env.failNext('telemetry-api.dimo.zone', 401, 2);
  let thrown = null;
  assert.throws(
    () => env.call('gql_', 1001, 'query ($id: Int!) { availableSignals(tokenId: $id) }', { id: 1001 }),
    (err) => { thrown = err; return err.name === 'DimoError' && err.status === 401; }
  );
  assert.equal(env.requests('telemetry-api.dimo.zone').length, 2);
  const tok = env.dimo.tokens().vehicle[0].token;
  assert.ok(!String(thrown.message).includes(tok));
  assert.ok(!String(thrown.body).includes(tok));
});

test('gql_: on HTTP 200 GraphQL auth error (default jwtFailure=errors), invalidates vehicle JWT and retries once', () => {
  const env = makeEnv();
  const expiredJwt = env.dimo.issueVehicleJwt(1001, { ttlSec: -10 });
  env.eval(`CacheService.getScriptCache().put('VJWT_1001', ${JSON.stringify(expiredJwt)}, 480)`);

  const data = env.call('gql_', 1001, 'query ($id: Int!) { availableSignals(tokenId: $id) }', { id: 1001 });
  assert.ok(data.availableSignals.includes('speed'));
  assert.equal(env.requests('telemetry-api.dimo.zone').length, 2);
  assert.equal(env.requests('/v1/tokens/exchange').length, 1);
  assert.notEqual(env.call('getVehicleJwt_', 1001), expiredJwt);
  assert.deepEqual(env.violations, []);
});

test('gql_: a second HTTP 200 GraphQL auth error after retry throws DimoError without JWT', () => {
  const env = makeEnv();
  const expiredJwt = env.dimo.issueVehicleJwt(1001, { ttlSec: -10 });
  env.http.route('telemetry-api.dimo.zone', () => ({
    code: 200,
    body: { errors: [{ message: 'Unauthorized: expired token ' + expiredJwt }] },
  }));

  let thrown = null;
  assert.throws(
    () => env.call('gql_', 1001, 'query ($id: Int!) { availableSignals(tokenId: $id) }', { id: 1001 }),
    (err) => { thrown = err; return err.name === 'DimoError' && err.status === 200; }
  );
  assert.equal(env.requests('telemetry-api.dimo.zone').length, 2);
  assert.ok(!String(thrown.message).includes(expiredJwt));
  assert.ok(!String(thrown.body).includes(expiredJwt));
});

test('identityGql_: calls public Identity API without Authorization header and throws on errors', () => {
  const env = makeEnv();
  const data = env.call('identityGql_', '{ vehicle(tokenId: 1002) { definition { make model year } } }');
  assert.deepEqual(data.vehicle.definition, { make: 'Honda', model: 'HR-V', year: 2021 });

  const req = env.requests('identity-api.dimo.zone')[0];
  assert.equal(req.headers.Authorization, undefined);

  assert.throws(
    () => env.call('identityGql_', '{ vehicle(tokenId: 999999999) { tokenId } }'),
    (err) => err.name === 'DimoError' && err.status === 200
  );
});

test('signalsFor_: caches availableSignals in Signals tab and refreshes after 24 h', () => {
  const env = makeEnv();
  env.call('ensureTabs_');

  const first = env.eval('signalsFor_(VEHICLES[1])');
  assert.ok(first.includes('speed'));
  assert.ok(!first.includes('chassisAxleRow1WheelLeftTirePressure'));

  const rows = env.sheet('Signals').rows();
  assert.equal(rows.length, first.length);
  assert.equal(rows[0]['Car'], 'HR-V');
  assert.equal(rows[0]['Token ID'], 1002);
  assert.ok(rows[0]['Checked at'] instanceof Date);

  const telCountAfterFirst = env.requests('telemetry-api.dimo.zone').length;

  // Within 24 h: served from Signals tab with zero telemetry queries.
  env.advance(23 * 3600 * 1000);
  const second = env.eval('signalsFor_(VEHICLES[1])');
  assert.deepEqual(second, first);
  assert.equal(env.requests('telemetry-api.dimo.zone').length, telCountAfterFirst);

  // After 24 h: refreshes from DIMO and updates Checked at.
  env.advance(2 * 3600 * 1000);
  const third = env.eval('signalsFor_(VEHICLES[1])');
  assert.deepEqual(third, first);
  assert.equal(env.requests('telemetry-api.dimo.zone').length, telCountAfterFirst + 1);
  const refreshedAt = env.sheet('Signals').rows()[0]['Checked at'].getTime();
  assert.equal(refreshedAt, env.nowMs());
});

test('latest_: filters requested signals by availableSignals and returns Date objects', () => {
  const env = makeEnv();
  env.call('ensureTabs_');

  // HR-V lacks tire pressures and MIL, but requesting all signals succeeds via filtering.
  const out = env.eval('latest_(1002, Object.keys(SIGNALS).map(function (k) { return SIGNALS[k]; }))');
  assert.ok(out.lastSeen instanceof Date);
  assert.ok(out.values.speed && typeof out.values.speed.value === 'number');
  assert.ok(out.values.speed.timestamp instanceof Date);
  assert.equal(out.values.chassisAxleRow1WheelLeftTirePressure, undefined);
  assert.equal(out.values.obdDistanceWithMIL, undefined);
  assert.deepEqual(env.violations, []);
});

test('series_: filters fields by availableSignals, returns ascending {ts: Date, alias: value}', () => {
  const ds = makeDataset({
    available: ['speed', 'powertrainFuelSystemRelativeLevel'],
    samples: [
      { ts: '2026-12-13T10:10:00Z', speed: 60, powertrainFuelSystemRelativeLevel: 50 },
      { ts: '2026-12-13T11:20:00Z', speed: 80 },
    ],
  });
  const env = makeEnv({ datasets: { 1001: ds } });
  env.call('ensureTabs_');

  const rows = env.eval(`series_(1001, '2026-12-13T10:00:00Z', '2026-12-13T12:00:00Z', '1h', [
    { alias: 'speedMax', signal: 'speed', agg: 'MAX' },
    { alias: 'fuelLast', signal: 'powertrainFuelSystemRelativeLevel', agg: 'LAST' },
    { alias: 'tireFL', signal: 'chassisAxleRow1WheelLeftTirePressure', agg: 'AVG' }
  ])`);

  assert.equal(rows.length, 2);
  assert.ok(rows[0].ts instanceof Date);
  assert.equal(rows[0].ts.toISOString(), '2026-12-13T10:00:00.000Z');
  assert.equal(rows[0].speedMax, 60);
  assert.equal(rows[0].fuelLast, 50);
  assert.equal('tireFL' in rows[0], false, 'unavailable signal filtered out');

  assert.equal(rows[1].ts.toISOString(), '2026-12-13T11:00:00.000Z');
  assert.equal(rows[1].speedMax, 80);
  assert.equal(rows[1].fuelLast, null);

  // When no requested fields are available, returns [] without querying.
  const beforeReqs = env.requests('telemetry-api.dimo.zone').length;
  const empty = env.eval(`series_(1001, '2026-12-13T10:00:00Z', '2026-12-13T12:00:00Z', '1h', [
    { alias: 'tireFL', signal: 'chassisAxleRow1WheelLeftTirePressure', agg: 'AVG' }
  ])`);
  assert.deepEqual(empty, []);
  assert.equal(env.requests('telemetry-api.dimo.zone').length, beforeReqs);
});
