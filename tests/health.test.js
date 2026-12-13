'use strict';
// WS-F: Health checks and dailyHealth() (src/Health.gs).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createEnv, randomTestKey } = require('./harness');

const ROOT = path.join(__dirname, '..');
const FILES = [
  'Crypto.gs', 'Config.gs', 'Auth.gs', 'Sheets.gs', 'Dimo.gs', 'Health.gs',
].map((f) => path.join(ROOT, 'src', f));

function makeEnv(opts) {
  return createEnv(Object.assign({
    now: '2026-12-13T15:00:00Z',
    properties: { DIMO_API_KEY: randomTestKey() },
    files: FILES,
  }, opts || {}));
}

test('healthFlags_: exercises every Config threshold including per-axle tire placard', () => {
  const env = makeEnv();
  const nowIso = '2026-12-13T15:00:00Z';

  // Clean healthy readings for HR-V (placard 32 F / 30 R):
  // 27.5 psi front is > 4 psi below 32 (flag!); 27.5 psi rear is only 2.5 psi below 30 (no placard flag!)
  const okFlags = env.eval(`healthFlags_(VEHICLES[1], {
    lastSeen: new Date('${nowIso}'),
    values: {
      obdDTCList: { value: '["P0171"]', timestamp: new Date('2026-12-10T10:00:00Z') }, // >48h old
      obdDistanceWithMIL: { value: 0 },
      lowVoltageBatteryCurrentVoltage: { value: 12.1 },
      powertrainCombustionEngineECT: { value: 92 },
      powertrainFuelSystemRelativeLevel: { value: 50 },
      chassisAxleRow1WheelLeftTirePressure: { value: 221 },  // 32.1 psi
      chassisAxleRow1WheelRightTirePressure: { value: 221 }, // 32.1 psi
      chassisAxleRow2WheelLeftTirePressure: { value: 210 },  // 30.5 psi (>= 210 kPa min, spread 11 <= 35)
      chassisAxleRow2WheelRightTirePressure: { value: 210 }
    }
  }, { battAvg: 12.5, ectMax: 85 }, new Date('${nowIso}'))`);
  assert.deepEqual(okFlags, []);

  // Per-axle placard boundary: 27.5 psi = ~189.6 kPa would also trip TIRE_MIN_KPA, so use Fusion (placard 37 psi):
  // 32.0 psi = 220.6 kPa (>= 210 kPa min!) is > 4 psi below 37 psi placard!
  const fusionPlacardFlags = env.eval(`healthFlags_(VEHICLES[0], {
    lastSeen: new Date('${nowIso}'),
    values: {
      chassisAxleRow1WheelLeftTirePressure: { value: 220.6 }, // 32.0 psi (5 psi below 37)
      chassisAxleRow1WheelRightTirePressure: { value: 245 }   // 35.5 psi (spread 24.4 <= 35)
    }
  }, null, new Date('${nowIso}'))`);
  assert.equal(fusionPlacardFlags.length, 1);
  assert.match(fusionPlacardFlags[0], /FL.*32 psi.*37 psi placard/);

  // HR-V rear vs front differential placard: 27.5 psi = 189.6 kPa is 4.5 below front(32) and 2.5 below rear(30)
  const hrvAxleFlags = env.eval(`healthFlags_(VEHICLES[1], {
    lastSeen: new Date('${nowIso}'),
    values: {
      chassisAxleRow1WheelLeftTirePressure: { value: 189.6 },  // 27.5 psi -> >4 below front 32
      chassisAxleRow2WheelLeftTirePressure: { value: 189.6 }   // 27.5 psi -> only 2.5 below rear 30!
    }
  }, null, new Date('${nowIso}'))`);
  // Should trigger TIRE_MIN_KPA (189.6 < 210) AND placard ONLY for FL (not RL!)
  assert.ok(hrvAxleFlags.some((f) => /Lowest tire pressure/.test(f)));
  assert.ok(hrvAxleFlags.some((f) => /Tire FL /.test(f)));
  assert.ok(!hrvAxleFlags.some((f) => /Tire RL /.test(f)), 'RL at 27.5 psi is within 4 psi of 30 psi rear placard');

  // All remaining thresholds triggered together:
  const allFlags = env.eval(`healthFlags_(VEHICLES[0], {
    lastSeen: new Date('2026-12-10T10:00:00Z'), // > 48h stale
    values: {
      obdDTCList: { value: '["P0420"]', timestamp: new Date('2026-12-13T10:00:00Z') }, // < 48h
      obdDistanceWithMIL: { value: 12 },          // > 0
      lowVoltageBatteryCurrentVoltage: { value: 11.8 }, // < 12.0
      powertrainCombustionEngineECT: { value: 112 },    // > 108
      powertrainFuelSystemRelativeLevel: { value: 12 }, // < 15
      chassisAxleRow1WheelLeftTirePressure: { value: 205 }, // < 210 & < 33 psi
      chassisAxleRow1WheelRightTirePressure: { value: 255 } // spread 50 > 35
    }
  }, { battAvg: 12.1, ectMax: 75 }, new Date('${nowIso}'))`);

  assert.ok(allFlags.some((f) => /No data for/.test(f)));
  assert.ok(allFlags.some((f) => /P0420/.test(f)));
  assert.ok(allFlags.some((f) => /Check-engine light/.test(f)));
  assert.ok(allFlags.some((f) => /11\.8 V now/.test(f)));
  assert.ok(allFlags.some((f) => /averaged 12\.1 V/.test(f)));
  assert.ok(allFlags.some((f) => /234 °F is high/.test(f)));
  assert.ok(allFlags.some((f) => /167 °F never passed 176 °F/.test(f)));
  assert.ok(allFlags.some((f) => /Lowest tire pressure/.test(f)));
  assert.ok(allFlags.some((f) => /differ by/.test(f)));
  assert.ok(allFlags.some((f) => /Tire FL/.test(f)));
  assert.ok(allFlags.some((f) => /Fuel level at 12%/.test(f)));
});

test('dailyHealth(): flags default fixtures accurately and upserts Health log with Source=live', () => {
  const env = makeEnv();
  // Seed a migrated row on the same date to verify upsert key ['Car','Date','Source'] keeps it separate.
  env.call('ensureTabs_');
  env.eval(`appendRows_('Health log', [{
    'Date': new Date('2026-12-13T05:00:00Z'),
    'Car': 'Fusion',
    'Checked at': new Date('2026-12-13T05:09:00Z'),
    'Flags': 'migrated test',
    'Source': 'migrated'
  }])`);

  const ok = env.call('dailyHealth');
  assert.equal(ok, true);

  const rows = env.sheet('Health log').rows();
  assert.equal(rows.length, 3); // 1 migrated + 2 live
  const fusion = rows.find((r) => r['Car'] === 'Fusion' && r['Source'] === 'live');
  const hrv = rows.find((r) => r['Car'] === 'HR-V' && r['Source'] === 'live');

  assert.equal(fusion['Date'].toISOString(), '2026-12-13T05:00:00.000Z');
  assert.ok(fusion['Checked at'] instanceof Date);
  assert.ok(fusion['Last seen'] instanceof Date);
  assert.equal(fusion['Odometer (mi)'], 52518.3);
  // Fusion default dataset has ~38 kPa spread between FL and RL/RR,
  // and no active DTC (2026-04-15), MIL=0, healthy battery/coolant.
  assert.match(fusion['Flags'], /Tire pressures differ by/);
  assert.doesNotMatch(fusion['Flags'], /trouble code|Check-engine|12V battery/i);

  assert.equal(hrv['Date'].toISOString(), '2026-12-13T05:00:00.000Z');
  assert.equal(hrv['Min tire (psi)'], '');
  assert.equal(hrv['Flags'], '');

  // Re-running dailyHealth() updates the live rows without duplicating them.
  env.advance(60 * 60 * 1000);
  env.call('dailyHealth');
  assert.equal(env.sheet('Health log').rows().length, 3);
  assert.deepEqual(env.violations, []);
});

test('dailyHealth(): isolates per-car errors', () => {
  const env = makeEnv();
  env.dimo.setUnavailable(1002, true);
  const ok = env.call('dailyHealth');
  assert.equal(ok, false);

  const rows = env.sheet('Health log').rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]['Car'], 'Fusion');
  assert.ok(env.sheet('Log').rows().some((r) => r['Car'] === 'HR-V' && r['Result'] === 'error'));
});
