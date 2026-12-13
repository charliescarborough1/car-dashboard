'use strict';
/**
 * Deterministic telemetry datasets for the DIMO simulator (seeded PRNG, no I/O).
 * Shape: {available: string[], samples: [{ts: ISO, <signal>: value}]}, raw DIMO units.
 *
 * Primary 1001: every plan §3.3 signal. Latest values follow the shape of
 *   tests/fixtures/sample-snapshot.json: driving-only signals (tires, ECT, RPM,
 *   TPS, fuel, ambient) carry the last drive's timestamp, heartbeat signals the
 *   last parked check-in, obdDTCList is the sticky '["P2196"]' at
 *   2026-04-15T14:20:00Z. Synthetic odometer ends at 84520 km.
 * Secondary 1002: thinner set (no tires, no obdDistanceWithMIL, no obdRunTime, no
 *   obdDTCList), different routine, and a Sunday-morning drive inside the last two
 *   hours before the 15:00Z test clock.
 *
 * Driving: one sample a minute. Parked: one heartbeat every 30 minutes.
 * Range: 2026-09-01T00:00Z .. 2026-12-13T14:30Z. No location signals, ever.
 */

const FUSION_TOKEN = 1001;
const HRV_TOKEN = 1002;
const START_MS = Date.UTC(2026, 8, 1);
const END_MS = Date.parse('2026-12-13T14:30:00Z');
const DTC_TS = '2026-04-15T14:20:00Z';

const S = {
  speed: 'speed',
  rpm: 'powertrainCombustionEngineSpeed',
  tps: 'powertrainCombustionEngineTPS',
  ect: 'powertrainCombustionEngineECT',
  amb: 'exteriorAirTemperature',
  fuel: 'powertrainFuelSystemRelativeLevel',
  odo: 'powertrainTransmissionTravelledDistance',
  batt: 'lowVoltageBatteryCurrentVoltage',
  ign: 'isIgnitionOn',
  rt: 'obdRunTime',
  dtc: 'obdDTCList',
  mil: 'obdDistanceWithMIL',
  dtcCount: 'obdStatusDTCCount',
  plugged: 'obdIsPluggedIn',
  tireFL: 'chassisAxleRow1WheelLeftTirePressure',
  tireFR: 'chassisAxleRow1WheelRightTirePressure',
  tireRL: 'chassisAxleRow2WheelLeftTirePressure',
  tireRR: 'chassisAxleRow2WheelRightTirePressure',
  fuelType: 'obdFuelTypeName',
  powertrainType: 'powertrainType',
};

const FUSION_AVAILABLE = [
  S.tireFL, S.tireFR, S.tireRL, S.tireRR, S.amb, S.ign, S.batt, S.dtc, S.mil, S.fuelType, S.plugged, S.rt,
  S.dtcCount, S.ect, S.rpm, S.tps, S.fuel, S.odo, S.powertrainType, S.speed,
];
const HRV_AVAILABLE = [
  S.amb, S.ign, S.batt, S.fuelType, S.plugged, S.dtcCount, S.ect, S.rpm, S.tps, S.fuel, S.odo, S.powertrainType, S.speed,
];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const q255 = (pct) => (Math.round(Math.max(0, Math.min(100, pct)) * 2.55) / 255) * 100; // DIMO's 1/255 steps
const r3 = (x) => Math.round(x * 1000) / 1000;
const r6 = (x) => Math.round(x * 1e6) / 1e6;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/** America/New_York offset in hours for Sep..Dec 2026 (DST ends 2026-11-01 06:00Z). */
const nyOffsetH = (ms) => (ms < Date.UTC(2026, 10, 1, 6) ? -4 : -5);

/**
 * Generic generator. profile = {
 *   seed, available, odoEnd, fuelStart, hwKmh, ectTarget, tires: {FL,FR,RL,RR}|null,
 *   fuelPerKm: {city, hwy}, plan(dayInfo, rng) -> [{localMin, segments:[{kind, min}]}]
 * }
 */
function generate(profile) {
  const rng = mulberry32(profile.seed);
  const gauss = () => { let s = 0; for (let i = 0; i < 4; i++) s += rng(); return (s - 2) * 1.732; }; // ~N(0,1)
  const has = new Set(profile.available);
  const u = (a, b) => a + (b - a) * rng();

  // ---- plan the drives
  const drives = [];
  const days = Math.ceil((END_MS - START_MS) / 864e5) + 1;
  const dayAmbOffset = [];
  for (let d = 0; d < days; d++) {
    const midnightUtc = Date.UTC(2026, 8, 1 + d);
    const off = nyOffsetH(midnightUtc + 12 * 3600e3);
    const localMidnight = midnightUtc - off * 3600e3;
    const weekday = new Date(midnightUtc).getUTCDay();
    dayAmbOffset.push(gauss() * 2.5);
    for (const p of profile.plan({ d, weekday, date: iso(midnightUtc).slice(0, 10) }, rng, u)) {
      const startMs = localMidnight + p.localMin * 60000 + Math.floor(rng() * 60) * 1000;
      const minutes = p.segments.reduce((a, s) => a + s.min, 0);
      if (startMs + minutes * 60000 + 60000 > END_MS) continue;
      if (drives.length && startMs < drives[drives.length - 1].endMs + 20 * 60000) continue;
      drives.push({ startMs, endMs: startMs + (minutes - 1) * 60000, segments: p.segments });
    }
  }

  const ambient = (ms) => {
    const t = (ms - START_MS) / (END_MS - START_MS);
    const d = Math.floor((ms - START_MS) / 864e5);
    const localH = ((ms / 3600e3 + nyOffsetH(ms)) % 24 + 24) % 24;
    const mean = 22 - 19 * t;
    return Math.round(mean + 5 * Math.cos(((localH - 15) / 24) * 2 * Math.PI) + (dayAmbOffset[d] || 0));
  };

  // ---- simulate
  const samples = [];
  let odoKm = 0;
  let fuel = profile.fuelStart;
  let lastRun = 0;
  let lastEct = null;
  let lastDriveEnd = null;
  let restV = 12.72;
  let fillups = 0;
  let refillAt = u(18, 28);

  const heartbeat = (ms) => {
    const s = { ts: iso(ms) };
    if (has.has(S.ign)) s[S.ign] = 0;
    if (has.has(S.batt)) {
      const hrs = lastDriveEnd === null ? 12 : (ms - lastDriveEnd) / 3600e3;
      s[S.batt] = r3(clamp(12.55 + (restV - 12.55) * Math.exp(-hrs / 10) + gauss() * 0.012, 12.5, 12.85));
    }
    if (has.has(S.odo)) s[S.odo] = odoKm; // made absolute (integer km) after the run
    if (has.has(S.speed)) s[S.speed] = 0;
    if (has.has(S.plugged)) s[S.plugged] = 1;
    if (has.has(S.dtcCount)) s[S.dtcCount] = 0;
    if (has.has(S.mil)) s[S.mil] = 0;
    if (has.has(S.rt)) s[S.rt] = lastRun;
    if (has.has(S.fuelType)) s[S.fuelType] = 'GASOLINE';
    if (has.has(S.powertrainType)) s[S.powertrainType] = 'COMBUSTION';
    return s;
  };

  const parkedUntil = (fromMs, untilMs) => {
    for (let t = fromMs; t < untilMs; t += 30 * 60000) {
      samples.push(heartbeat(t + Math.floor(rng() * 40) * 1000));
    }
  };

  let cursor = START_MS;
  for (const dv of drives) {
    parkedUntil(cursor, dv.startMs - 60000);

    if (fuel < refillAt) { fuel = u(92, 99); fillups++; refillAt = u(18, 28); }
    const amb0 = ambient(dv.startMs);
    const hoursOff = lastDriveEnd === null ? 24 : (dv.startMs - lastDriveEnd) / 3600e3;
    const ect0 = lastEct === null ? amb0 : amb0 + (lastEct - amb0) * Math.exp(-hoursOff / 1.5);
    const runOffset = Math.floor(rng() * 50);
    const kinds = [];
    for (const seg of dv.segments) for (let i = 0; i < seg.min; i++) kinds.push(seg.kind);
    const hw = profile.hwKmh + gauss() * 2;
    let volts = u(14.3, 14.7);
    const phase = rng() * 6;
    for (let m = 0; m < kinds.length; m++) {
      const ms = dv.startMs + m * 60000;
      const kind = kinds[m];
      let speed;
      if (m === 0) speed = Math.round(u(5, 25));
      else if (m === kinds.length - 1) speed = Math.round(u(0, 15));
      else if (kind === 'hwy') speed = Math.round(hw + gauss() * 3);
      else speed = rng() < 0.15 ? 0 : Math.round(clamp(45 + 15 * Math.sin(m * 0.9 + phase) + gauss() * 6, 0, 72));
      const km = speed / 60;
      odoKm += km;
      fuel -= km * (kind === 'hwy' ? profile.fuelPerKm.hwy : profile.fuelPerKm.city) + 0.004;
      fuel = Math.max(fuel, 2);
      let rpm;
      if (speed === 0) rpm = 700 + rng() * 100;
      else if (kind === 'hwy' && speed > 80) rpm = speed * 19.5 + gauss() * 40;
      else rpm = Math.max(680, 800 + speed * 17 + gauss() * 100);
      const tpsPct = speed === 0 ? u(14, 18) : kind === 'hwy' ? u(18, 30) : u(16, 32);
      const ect = Math.round(clamp(ect0 + (profile.ectTarget - ect0) * (1 - Math.exp(-(m + 1) / 5)) + gauss() * 0.8, -30, 110));
      volts = clamp(volts + gauss() * 0.05, 13.9, 14.85);
      const amb = ambient(ms);

      const s = { ts: iso(ms) };
      if (has.has(S.speed)) s[S.speed] = speed;
      if (has.has(S.rpm)) s[S.rpm] = Math.round(rpm * 4) / 4;
      if (has.has(S.tps)) s[S.tps] = q255(tpsPct);
      if (has.has(S.ect)) s[S.ect] = ect;
      if (has.has(S.amb)) s[S.amb] = amb;
      if (has.has(S.fuel)) s[S.fuel] = q255(fuel);
      if (has.has(S.odo)) s[S.odo] = odoKm;
      if (has.has(S.batt)) s[S.batt] = r3(volts);
      if (has.has(S.ign)) s[S.ign] = 1;
      if (has.has(S.rt)) s[S.rt] = m * 60 + runOffset;
      if (has.has(S.mil)) s[S.mil] = 0;
      if (has.has(S.dtcCount)) s[S.dtcCount] = 0;
      if (has.has(S.plugged)) s[S.plugged] = 1;
      if (has.has(S.fuelType)) s[S.fuelType] = 'GASOLINE';
      if (has.has(S.powertrainType)) s[S.powertrainType] = 'COMBUSTION';
      if (profile.tires) {
        const warm = Math.min(6, m * 0.4);
        const tempAdj = (amb - 15) * 0.25;
        for (const [wheel, sig] of [['FL', S.tireFL], ['FR', S.tireFR], ['RL', S.tireRL], ['RR', S.tireRR]]) {
          if (has.has(sig)) s[sig] = r6(clamp(profile.tires[wheel] + tempAdj + warm + gauss() * 0.8, 238, 290));
        }
      }
      samples.push(s);
      lastEct = ect;
      lastRun = m * 60 + runOffset;
    }
    lastDriveEnd = dv.endMs;
    restV = u(12.68, 12.8);
    // engine-off check-in a few seconds after the last driving sample
    samples.push(heartbeat(dv.endMs + (15 + Math.floor(rng() * 25)) * 1000));
    cursor = dv.endMs + 30 * 60000;
  }
  parkedUntil(cursor, END_MS + 1);

  // Absolute, integer odometer that ends exactly at profile.odoEnd.
  const offset = profile.odoEnd + 0.5 - odoKm;
  for (const s of samples) if (S.odo in s) s[S.odo] = Math.floor(offset + s[S.odo]);

  return { available: profile.available.slice(), samples, meta: { fillups, drives: drives.length, km: Math.round(odoKm) } };
}

function seg(kind, min) { return { kind, min: Math.max(1, Math.round(min)) }; }

function fusionPlan(day, rng, u) {
  const out = [];
  if (day.weekday >= 1 && day.weekday <= 5) {
    if (rng() < 0.92) out.push({ localMin: 7 * 60 + 25 + u(0, 20), segments: [seg('city', u(5, 8)), seg('hwy', u(12, 16)), seg('city', u(4, 7))] });
    if (rng() < 0.92) out.push({ localMin: 16 * 60 + 50 + u(0, 40), segments: [seg('city', u(4, 7)), seg('hwy', u(12, 16)), seg('city', u(5, 8))] });
  } else if (day.weekday === 6) {
    if (rng() < 0.55) {
      const start = 10 * 60 + u(0, 120);
      out.push({ localMin: start, segments: [seg('city', 6), seg('hwy', u(55, 75)), seg('city', 8)] });
      out.push({ localMin: start + u(180, 300), segments: [seg('city', 8), seg('hwy', u(55, 75)), seg('city', 6)] });
    }
  } else if (rng() < 0.6) {
    out.push({ localMin: 11 * 60 + u(0, 180), segments: [seg('city', u(10, 18))] });
  }
  return out;
}

function hrvPlan(day, rng, u) {
  const out = [];
  if (day.weekday >= 1 && day.weekday <= 5) {
    if (rng() < 0.45) out.push({ localMin: 11 * 60 + 15 + u(0, 60), segments: [seg('city', u(10, 20))] });
    if (rng() < 0.3) out.push({ localMin: 15 * 60 + 30 + u(0, 90), segments: [seg('city', u(8, 15))] });
  } else if (day.weekday === 6) {
    if (rng() < 0.7) {
      const start = 9 * 60 + 30 + u(0, 90);
      out.push({ localMin: start, segments: [seg('city', 8), seg('hwy', u(15, 25)), seg('city', 8)] });
      out.push({ localMin: start + u(120, 240), segments: [seg('city', 8), seg('hwy', u(15, 25)), seg('city', 8)] });
    }
  } else {
    // Sunday: always out around 08:35 local, back around 10:15.
    out.push({ localMin: 8 * 60 + 35 + u(0, 5), segments: [seg('city', u(13, 16))] });
    out.push({ localMin: 10 * 60 + 15 + u(0, 10), segments: [seg('city', u(13, 16))] });
  }
  return out;
}

function fusionDataset() {
  const ds = generate({
    seed: FUSION_TOKEN, available: FUSION_AVAILABLE, odoEnd: 84520, fuelStart: 58, hwKmh: 110, ectTarget: 85,
    tires: { FL: 242, FR: 278, RL: 280, RR: 279 }, fuelPerKm: { city: 0.157, hwy: 0.114 }, plan: fusionPlan,
  });
  ds.samples.unshift({ ts: DTC_TS, [S.dtc]: '["P2196"]' }); // sticky DTC: DIMO keeps the last code it saw
  return ds;
}

function hrvDataset() {
  return generate({
    seed: HRV_TOKEN, available: HRV_AVAILABLE, odoEnd: 41280, fuelStart: 66, hwKmh: 100, ectTarget: 88,
    tires: null, fuelPerKm: { city: 0.157, hwy: 0.138 }, plan: hrvPlan,
  });
}

let memo = null;
/** -> {1001: primary, 1002: secondary}. Generated once per process; every call returns a fresh deep copy (tests may mutate it). */
function defaultDatasets() {
  if (!memo) memo = { [FUSION_TOKEN]: fusionDataset(), [HRV_TOKEN]: hrvDataset() };
  return structuredClone(memo);
}

/**
 * Custom fixture helper. samples: [{ts: ISO|Date|ms, <signal>: value}] (any order).
 * available defaults to every signal named in the samples.
 */
function makeDataset({ available, samples } = {}) {
  const toIso = (t) => (typeof t === 'string' ? iso(Date.parse(t)) : iso(t instanceof Date ? t.getTime() : Number(t)));
  const list = (samples || []).map((s) => Object.assign({}, s, { ts: toIso(s.ts) }))
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const avail = available ? available.slice() : [...new Set(list.flatMap((s) => Object.keys(s).filter((k) => k !== 'ts')))];
  if (avail.some((k) => /location/i.test(k))) throw new Error('makeDataset: location signals are not allowed');
  return { available: avail, samples: list };
}

module.exports = {
  defaultDatasets, makeDataset, fusionDataset, hrvDataset,
  FUSION_TOKEN, HRV_TOKEN, FUSION_AVAILABLE, HRV_AVAILABLE, SIGNAL_NAMES: S, START_ISO: iso(START_MS), END_ISO: iso(END_MS), DTC_TS,
};
