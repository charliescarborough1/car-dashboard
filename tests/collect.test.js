'use strict';
// WS-D: 30-minute collector (src/Collect.gs).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createEnv, randomTestKey } = require('./harness');
const { makeDataset } = require('./fixtures/datasets');

const ROOT = path.join(__dirname, '..');
const FILES = [
  'Crypto.gs', 'Config.gs', 'Auth.gs', 'Sheets.gs', 'Dimo.gs',
  'Health.gs', 'Derive.gs', 'Trouble.gs', 'Collect.gs',
].map((f) => path.join(ROOT, 'src', f));

function makeEnv(opts) {
  return createEnv(Object.assign({
    now: '2026-12-13T15:00:00Z',
    properties: {
      DIMO_API_KEY: randomTestKey(),
      LAST_DTC_TS_1001: '2026-04-15T14:20:00Z',
      ALERT_EMAILS: 'owner@example.com',
    },
    files: FILES,
  }, opts || {}));
}

test('statusRow_: US-unit conversions, placard formatting, fuel est gal, and DTC active?', () => {
  const env = makeEnv();
  const row = env.eval(`statusRow_(VEHICLES[0], {
    lastSeen: new Date('2026-12-13T14:30:00Z'),
    values: {
      isIgnitionOn: { value: 1, timestamp: new Date('2026-12-13T14:30:00Z') },
      powertrainTransmissionTravelledDistance: { value: 100, timestamp: new Date('2026-12-13T14:30:00Z') },
      powertrainFuelSystemRelativeLevel: { value: 50, timestamp: new Date('2026-12-13T14:30:00Z') },
      lowVoltageBatteryCurrentVoltage: { value: 14.126, timestamp: new Date('2026-12-13T14:30:00Z') },
      powertrainCombustionEngineECT: { value: 90, timestamp: new Date('2026-12-13T14:30:00Z') },
      exteriorAirTemperature: { value: 0, timestamp: new Date('2026-12-13T14:30:00Z') },
      chassisAxleRow1WheelLeftTirePressure: { value: 255.1, timestamp: new Date('2026-12-13T14:30:00Z') },
      obdDTCList: { value: '["P2196"]', timestamp: new Date('2026-12-13T10:00:00Z') },
      obdDistanceWithMIL: { value: 10, timestamp: new Date('2026-12-13T14:30:00Z') }
    }
  }, { flags: ['Flag A'], now: new Date('2026-12-13T15:00:00Z') })`);

  assert.equal(row['Car'], 'Fusion');
  assert.equal(row['Token ID'], 1001);
  assert.equal(row['Data age (h)'], 0.5);
  assert.equal(row['Ignition'], 1);
  assert.equal(row['Odometer (mi)'], 62.1);
  assert.equal(row['Fuel %'], 50);
  assert.equal(row['Fuel (est gal)'], 8.3); // 50% * 16.5 = 8.25 -> 8.3
  assert.equal(row['12V (V)'], 14.13);
  assert.equal(row['Coolant (°F)'], 194);
  assert.equal(row['Outside (°F)'], 32);
  assert.equal(row['Tire FL (psi)'], 37);
  assert.equal(row['Tire FR (psi)'], null);
  assert.equal(row['Placard (psi)'], '37');
  assert.equal(row['Last DTC'], 'P2196');
  assert.equal(row['DTC active?'], 'Y');
  assert.equal(row['MIL distance (mi)'], 6.2);
  assert.equal(row['Flags'], 'Flag A');

  // HR-V placard formatting and stale DTC (> 48h -> N)
  const hrvRow = env.eval(`statusRow_(VEHICLES[1], {
    lastSeen: new Date('2026-12-13T14:30:00Z'),
    values: {
      obdDTCList: { value: '["P0171"]', timestamp: new Date('2026-12-10T10:00:00Z') }
    }
  }, { now: new Date('2026-12-13T15:00:00Z') })`);
  assert.equal(hrvRow['Placard (psi)'], '32 F / 30 R');
  assert.equal(hrvRow['DTC active?'], 'N');
});

test('seriesToHistoryRows_: converts US units, UTC hour-start Date, and computes Miles this hour', () => {
  const env = makeEnv();
  const rows = env.eval(`seriesToHistoryRows_(VEHICLES[0], [
    {
      ts: new Date('2026-12-13T13:15:00Z'),
      odoLast: 100, fuelLast: 60, fuelMin: 58, speedMax: 100, speedAvg: 80,
      rpmMax: 2500.4, tpsMax: 42.3, ectMax: 100, ectAvg: 90, ambAvg: 10,
      battAvg: 14.123, battMin: 13.8, tireFL: 255.1, ignAvg: 0.754, rtMax: 1200
    },
    {
      ts: new Date('2026-12-13T14:00:00Z'),
      odoLast: 116.093, fuelLast: 55
    }
  ], 50.0)`);

  assert.equal(rows.length, 2);
  assert.equal(rows[0]['Hour'].toISOString(), '2026-12-13T13:00:00.000Z');
  assert.equal(rows[0]['Odometer (mi)'], 62.1);
  assert.equal(rows[0]['Miles this hour'], 12.1); // 62.1 - 50.0
  assert.equal(rows[0]['Speed max (mph)'], 62);
  assert.equal(rows[0]['Speed avg (mph)'], 50);
  assert.equal(rows[0]['RPM max'], 2500);
  assert.equal(rows[0]['Throttle max %'], 42);
  assert.equal(rows[0]['Coolant max (°F)'], 212);
  assert.equal(rows[0]['Coolant avg (°F)'], 194);
  assert.equal(rows[0]['Outside avg (°F)'], 50);
  assert.equal(rows[0]['12V avg (V)'], 14.12);
  assert.equal(rows[0]['12V min (V)'], 13.8);
  assert.equal(rows[0]['Tire FL (psi)'], 37);
  assert.equal(rows[0]['Ignition-on fraction'], 0.75);
  assert.equal(rows[0]['Run time max (min)'], 20); // 1200 s / 60

  // Second hour delta from 62.1 mi -> 72.1 mi (116.093 km * 0.621371 = 72.136 -> 72.1)
  assert.equal(rows[1]['Odometer (mi)'], 72.1);
  assert.equal(rows[1]['Miles this hour'], 10);

  // Without prevOdoMi, first row's Miles this hour is null
  const noSeed = env.eval(`seriesToHistoryRows_(VEHICLES[0], [
    { ts: new Date('2026-12-13T13:00:00Z'), odoLast: 100 },
    { ts: new Date('2026-12-13T14:00:00Z'), odoLast: 116.093 }
  ], null)`);
  assert.equal(noSeed[0]['Miles this hour'], null);
  assert.equal(noSeed[1]['Miles this hour'], 10);
});

test('collect(): fills Status, History (last 2 completed hours), Daily, and deduplicates on re-run', () => {
  const env = makeEnv();
  const ok = env.call('collect');
  assert.equal(ok, true);

  const statusRows = env.sheet('Status').rows();
  assert.equal(statusRows.length, 2);
  const fusionStatus = statusRows.find((r) => r['Car'] === 'Fusion');
  const hrvStatus = statusRows.find((r) => r['Car'] === 'HR-V');

  assert.equal(String(fusionStatus['Placard (psi)']), '37');
  assert.equal(fusionStatus['Odometer (mi)'], 52518.3); // 84520 * 0.621371 = 52518.28
  assert.equal(fusionStatus['Last DTC'], 'P2196');
  assert.equal(fusionStatus['DTC active?'], 'N');

  assert.equal(hrvStatus['Placard (psi)'], '32 F / 30 R');
  assert.equal(hrvStatus['Tire FL (psi)'], '');
  assert.equal(hrvStatus['MIL distance (mi)'], '');
  assert.equal(hrvStatus['Last DTC'], '');
  assert.equal(hrvStatus['DTC active?'], '');

  const histRows = env.sheet('History').rows();
  // At 15:00Z, last 2 completed hours are 13:00Z and 14:00Z for each car = 4 rows.
  assert.equal(histRows.length, 4);
  const hrv14 = histRows.find((r) => r['Car'] === 'HR-V' && r['Hour'].toISOString() === '2026-12-13T14:00:00.000Z');
  assert.ok(hrv14, 'HR-V 14:00Z hour present');
  assert.equal(hrv14['Tire FL (psi)'], '', 'thin car leaves tire columns blank');
  assert.equal(hrv14['Run time max (min)'], '', 'thin car leaves run time blank');

  // Daily rebuilt
  assert.ok(env.sheet('Daily').rows().length >= 2);
  // Seeded P2196 did not send an email
  assert.equal(env.mail.length, 0);

  // Re-running collect() in the same hour produces NO duplicate History rows!
  env.advance(10 * 60 * 1000); // 15:10Z (still same hour)
  env.call('collect');
  assert.equal(env.sheet('History').rows().length, 4);
  assert.equal(env.sheet('Status').rows().length, 2);
  assert.deepEqual(env.violations, []);
});

test('collect(): hours with no data are not written', () => {
  const ds1 = makeDataset({
    available: ['speed', 'powertrainTransmissionTravelledDistance'],
    samples: [{ ts: '2026-12-13T13:15:00Z', speed: 50, powertrainTransmissionTravelledDistance: 1000 }],
  });
  const ds2 = makeDataset({
    available: ['speed'],
    samples: [{ ts: '2026-12-13T14:20:00Z', speed: 40 }],
  });
  const env = makeEnv({ datasets: { 1001: ds1, 1002: ds2 } });
  env.call('collect');

  const hist = env.sheet('History').rows();
  assert.equal(hist.length, 2);
  assert.equal(hist.find((r) => r['Car'] === 'Fusion')['Hour'].toISOString(), '2026-12-13T13:00:00.000Z');
  assert.equal(hist.find((r) => r['Car'] === 'HR-V')['Hour'].toISOString(), '2026-12-13T14:00:00.000Z');
});

test('collect(): when one car fails (setUnavailable), the other still updates', () => {
  const env = makeEnv();
  env.dimo.setUnavailable(1001, true);
  const ok = env.call('collect');
  assert.equal(ok, false);

  const statusRows = env.sheet('Status').rows();
  assert.equal(statusRows.length, 1);
  assert.equal(statusRows[0]['Car'], 'HR-V');

  const histRows = env.sheet('History').rows();
  assert.equal(histRows.length, 2);
  assert.ok(histRows.every((r) => r['Car'] === 'HR-V'));

  const logRows = env.sheet('Log').rows();
  assert.ok(logRows.some((r) => r['Car'] === 'Fusion' && r['Result'] === 'error'));
  assert.ok(logRows.some((r) => r['Car'] === 'HR-V' && r['Result'] === 'ok'));
  assert.equal(env.props().FAIL_STREAK_collect, '1');
  assert.deepEqual(env.violations, []);
});

test('collect(): updates Signals Last value and Last timestamp without resetting Checked at', () => {
  const env = makeEnv();
  env.call('collect');

  const sigRows1 = env.sheet('Signals').rows().filter((r) => r['Car'] === 'Fusion');
  const odo1 = sigRows1.find((r) => r['Signal'] === 'powertrainTransmissionTravelledDistance');
  assert.equal(odo1['Last value'], 84520);
  assert.ok(odo1['Last timestamp'] instanceof Date);
  assert.ok(odo1['Checked at'] instanceof Date);
  const checkedAtMs = odo1['Checked at'].getTime();

  const availCalls1 = env.requests('telemetry-api.dimo.zone')
    .filter((r) => r.json && /availableSignals/.test(r.json.query)).length;

  // Advance 1h (< 24h) and re-run collect(): Checked at must stay unchanged, no availableSignals refresh.
  env.advance(3600 * 1000);
  env.call('collect');

  const availCalls2 = env.requests('telemetry-api.dimo.zone')
    .filter((r) => r.json && /availableSignals/.test(r.json.query)).length;
  assert.equal(availCalls2, availCalls1, 'availableSignals not re-queried within 24 h');

  const sigRows2 = env.sheet('Signals').rows().filter((r) => r['Car'] === 'Fusion');
  const odo2 = sigRows2.find((r) => r['Signal'] === 'powertrainTransmissionTravelledDistance');
  assert.equal(odo2['Checked at'].getTime(), checkedAtMs, 'Checked at preserved across collect()');
  assert.equal(odo2['Last value'], 84520);
});
