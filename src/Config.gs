/**
 * Config.gs: constants, vehicle list, thresholds, sheet schemas, unit helpers.
 * Owned by the orchestrator. Every other file reads from here; nothing here
 * calls another file at load time.
 *
 * Read-only project: no DIMO command endpoints, no location signals or
 * privileges. The API key lives only in the Script Property DIMO_API_KEY.
 */

const APP = {
  SHEET_NAME: 'Car Dashboard',
  TZ: 'America/New_York',
  LOG_MAX_ROWS: 2000,
  LOCK_WAIT_MS: 1000,              // default tryLock wait (backfillStep: it simply runs next time)
  ENTRY_LOCK_WAIT_MS: 240000,      // collect / dailyHealth / buildDashboard / analyzeMoment wait out a backfill slice
  FAILURE_EMAIL_AFTER: 3,          // consecutive failed runs before the daily failure email
  STALE_HOURS: 48,                 // dashboard stale-data warning
};

const PLACEHOLDER_CLIENT_ID_ = '0x0000000000000000000000000000000000000000';

/** Returns LOCAL_CONFIG (from gitignored src/Local.gs or test harness), or null when absent. */
function localCfg_() {
  return typeof LOCAL_CONFIG !== 'undefined' && LOCAL_CONFIG ? LOCAL_CONFIG : null;
}

function localVehicleField_(key, field, fallback) {
  const cfg = localCfg_();
  const v = cfg && cfg.vehicles && cfg.vehicles[key];
  return (v && v[field] !== undefined && v[field] !== null && v[field] !== '') ? v[field] : fallback;
}

/** True when Local.gs (or test config) provides non-placeholder client and vehicle IDs. */
function isLocalConfigured_() {
  if (!DIMO.CLIENT_ID || DIMO.CLIENT_ID === PLACEHOLDER_CLIENT_ID_ ||
      !/^0x[0-9a-fA-F]{40}$/.test(DIMO.CLIENT_ID)) {
    return false;
  }
  return VEHICLES.every(function (v) {
    return typeof v.tokenId === 'number' && isFinite(v.tokenId) && v.tokenId > 0;
  });
}

/**
 * placardPsi is per axle because the HR-V door sticker differs front and rear.
 * Row 1 = front axle, row 2 = rear axle in DIMO signal names.
 * colour is the car's hue on every chart.
 * Real tokenId and label values come from gitignored src/Local.gs when present.
 */
const VEHICLES = [
  {
    key: 'fusion', name: 'Fusion',
    get label() { return localVehicleField_('fusion', 'label', 'Primary Vehicle (configure in Local.gs)'); },
    get tokenId() { return Number(localVehicleField_('fusion', 'tokenId', 0)); },
    placardPsi: { front: 37, rear: 37 }, tankGal: 16.5, tankGalEstimate: true,
    color: '#2563EB',
  },
  {
    key: 'hrv', name: 'HR-V',
    get label() { return localVehicleField_('hrv', 'label', 'Secondary Vehicle (configure in Local.gs)'); },
    get tokenId() { return Number(localVehicleField_('hrv', 'tokenId', 0)); },
    placardPsi: { front: 32, rear: 30 }, tankGal: 13.2, tankGalEstimate: true,
    color: '#EA580C',
    // Some OBD dongles report exteriorAirTemperature in °F although DIMO labels it °C;
    // ambientToF reads this flag so Fahrenheit-reporting vehicles are not converted twice.
    ambientUnit: 'F',
  },
];

const DIMO = {
  get CLIENT_ID() {
    const cfg = localCfg_();
    return (cfg && cfg.clientId) ? String(cfg.clientId) : PLACEHOLDER_CLIENT_ID_;
  },
  DOMAIN: 'http://localhost:3000',
  AUTH_URL: 'https://auth.dimo.zone',
  EXCHANGE_URL: 'https://token-exchange-api.dimo.zone/v1/tokens/exchange',
  TELEMETRY_URL: 'https://telemetry-api.dimo.zone/query',
  IDENTITY_URL: 'https://identity-api.dimo.zone/query',
  NFT_ADDRESS: '0xbA5738a18d83D41847dfFbDC6101d37C69c9B0cF',
  PRIVILEGES: [1],                 // 1 = all-time, NON-location data. Never add location privileges.
  DEV_JWT_REFRESH_MARGIN_S: 600,   // refresh the developer JWT 10 min before exp
  VEHICLE_JWT_CACHE_S: 480,        // vehicle JWT lives ~10 min; cache 8
  MAX_RETRIES: 3,                  // on HTTP 429 / 5xx
};

/** Short alias -> DIMO signal name. Queries are always filtered by availableSignals. */
const SIGNALS = {
  speed: 'speed',                                          // km/h
  rpm: 'powertrainCombustionEngineSpeed',                  // rpm
  tps: 'powertrainCombustionEngineTPS',                    // %
  ect: 'powertrainCombustionEngineECT',                    // °C
  amb: 'exteriorAirTemperature',                           // °C
  fuel: 'powertrainFuelSystemRelativeLevel',               // %
  odo: 'powertrainTransmissionTravelledDistance',          // km
  batt: 'lowVoltageBatteryCurrentVoltage',                 // V
  ign: 'isIgnitionOn',                                     // 0/1
  rt: 'obdRunTime',                                        // s
  dtc: 'obdDTCList',                                       // string (JSON array)
  mil: 'obdDistanceWithMIL',                               // km
  dtcCount: 'obdStatusDTCCount',                           // count
  plugged: 'obdIsPluggedIn',                               // 0/1
  tireFL: 'chassisAxleRow1WheelLeftTirePressure',          // kPa
  tireFR: 'chassisAxleRow1WheelRightTirePressure',         // kPa
  tireRL: 'chassisAxleRow2WheelLeftTirePressure',          // kPa
  tireRR: 'chassisAxleRow2WheelRightTirePressure',         // kPa
  fuelType: 'obdFuelTypeName',                             // string
  powertrainType: 'powertrainType',                        // string
};

/** Signals whose values are strings: aggregate with FIRST/LAST/TOP/RAND/UNIQUE only. */
const STRING_SIGNALS = ['obdDTCList', 'obdFuelTypeName', 'powertrainType'];

const THRESHOLDS = {
  NO_DATA_HOURS: 48,
  DTC_ACTIVE_HOURS: 48,            // a DTC older than this is history, not an active fault
  MIL_DISTANCE_KM: 0,              // flag when obdDistanceWithMIL > this
  BATTERY_NOW_MIN_V: 12.0,
  BATTERY_AVG24_MIN_V: 12.3,
  COOLANT_NOW_MAX_C: 108,          // 226 °F
  COOLANT_24H_PEAK_MIN_C: 80,      // 176 °F; never reaching it = short trips or stuck-open thermostat
  TIRE_MIN_KPA: 210,               // ~30 psi
  TIRE_SPREAD_MAX_KPA: 35,         // ~5 psi across the four wheels
  TIRE_BELOW_PLACARD_PSI: 4,       // per wheel, against that wheel's axle placard
  FUEL_MIN_PCT: 15,
  FILLUP_RISE_PCT: 5,              // fuel % rise between consecutive samples/hours = fill-up
};

const WATCH = {
  WINDOW_BEFORE_MIN: 120,
  WINDOW_AFTER_MIN: 5,
  INTERVAL: '30s',
  HIGHWAY_LOOKBACK_MIN: 20,
  HIGHWAY_MIN_KMH: 100,
};

const BACKFILL = {
  CHUNK_DAYS: 7,
  INTERVAL: '1h',
  HARD_STOP_ISO: '2025-01-01T00:00:00Z',
  EMPTY_CHUNKS_TO_STOP: 2,         // then probe further back (PROBE_DAYS windows, daily) before stopping
  PROBE_DAYS: 30,
  MAX_RUNTIME_MS: 3.5 * 60 * 1000, // < ENTRY_LOCK_WAIT_MS, so other entry points can wait it out (plan said 4.5)
};

const SCHEDULE = {
  COLLECT_EVERY_MIN: 30,
  HEALTH_HOUR: 9,                  // local (APP.TZ)
  BACKFILL_EVERY_MIN: 5,
  COLLECT_HOURS_BACK: 2,           // completed hours re-upserted on every collect()
  COLLECT_CATCHUP_MAX_HOURS: 168,  // after skipped/failed collects, re-fetch back to the last good hour (cap 7 days)
  DAILY_REBUILD_DAYS: 400,
  SIGNALS_REFRESH_HOURS: 24,       // availableSignals cache age in the Signals tab
};

/** Script Property names. DIMO_API_KEY is entered by the owner and never logged. */
const PROP = {
  API_KEY: 'DIMO_API_KEY',
  DEV_JWT: 'DEV_JWT',
  DEV_JWT_EXP: 'DEV_JWT_EXP',               // epoch seconds
  ALERT_EMAILS: 'ALERT_EMAILS',             // comma-separated; default = effective user's email
  lastDtcTs: function (tokenId) { return 'LAST_DTC_TS_' + tokenId; },
  backfillCursor: function (tokenId) { return 'BACKFILL_CURSOR_' + tokenId; },
  SHEET_ID: 'CAR_DASHBOARD_SHEET_ID',       // the bound spreadsheet's ID, for web-app runs (ss_())
  BACKFILL_DONE: 'BACKFILL_DONE',           // 'true' once every car is finished
  FAIL_STREAK: 'FAIL_STREAK',               // prefix: FAIL_STREAK_<fn> = consecutive failed runs of that entry point
  lastCollectHour: function (tokenId) { return 'LAST_COLLECT_HOUR_' + tokenId; }, // ISO start of the newest hour written
  FAIL_EMAIL_DATE: 'FAIL_EMAIL_DATE',       // yyyy-MM-dd of the last failure email
};

/** Seeds so pre-existing sticky DTCs never fire a "new code" email (configured in Local.gs). */
const SEED_LAST_DTC_TS = new Proxy({}, {
  ownKeys: function () {
    const cfg = localCfg_();
    return cfg && cfg.seedLastDtcTs ? Object.keys(cfg.seedLastDtcTs) : [];
  },
  getOwnPropertyDescriptor: function (_, prop) {
    const cfg = localCfg_();
    const map = cfg && cfg.seedLastDtcTs;
    if (map && Object.prototype.hasOwnProperty.call(map, prop)) {
      return { enumerable: true, configurable: true, value: map[prop] };
    }
    return undefined;
  },
  get: function (_, prop) {
    const cfg = localCfg_();
    const map = cfg && cfg.seedLastDtcTs;
    return (map && Object.prototype.hasOwnProperty.call(map, prop)) ? map[prop] : undefined;
  },
});

Object.defineProperty(this, 'P2196_NOTE', {
  configurable: true,
  enumerable: true,
  get: function () {
    const cfg = localCfg_();
    return (cfg && typeof cfg.p2196Note === 'string')
      ? cfg.p2196Note
      : 'Vehicle-specific diagnostic context can be configured in Local.gs.';
  },
});

/**
 * Tab schemas. Header text is the contract: rows are objects keyed by these
 * exact strings. `key` = columns that identify a row for upsertRows_.
 * Timestamp columns hold real Date values displayed in APP.TZ.
 */
const TABS = {
  STATUS: {
    name: 'Status', key: ['Car'],
    headers: ['Car', 'Token ID', 'Last seen', 'Data age (h)', 'Ignition', 'Odometer (mi)', 'Fuel %',
      'Fuel (est gal)', '12V (V)', 'Coolant (°F)', 'Outside (°F)', 'Tire FL (psi)', 'Tire FR (psi)',
      'Tire RL (psi)', 'Tire RR (psi)', 'Placard (psi)', 'Last DTC', 'DTC time', 'DTC active?',
      'MIL distance (mi)', 'Flags', 'Updated at'],
  },
  HISTORY: {
    name: 'History', key: ['Car', 'Hour'],
    headers: ['Hour', 'Car', 'Odometer (mi)', 'Miles this hour', 'Fuel % (last)', 'Fuel % (min)',
      'Speed max (mph)', 'Speed avg (mph)', 'RPM max', 'Throttle max %', 'Coolant max (°F)',
      'Coolant avg (°F)', 'Outside avg (°F)', '12V avg (V)', '12V min (V)', 'Tire FL (psi)',
      'Tire FR (psi)', 'Tire RL (psi)', 'Tire RR (psi)', 'Ignition-on fraction', 'Run time max (min)'],
  },
  DAILY: {
    name: 'Daily', key: ['Car', 'Date'],
    headers: ['Date', 'Car', 'Miles driven', 'Fill-up detected', 'Fill-up gallons (est)',
      'Fuel used (est gal)', 'Est MPG', 'Coolant peak (°F)', '12V avg (V)', 'Min tire (psi)',
      'Max speed (mph)'],
  },
  TROUBLE: {
    name: 'Trouble codes', key: ['Car', 'Code', 'Reported at', 'Source'],
    headers: ['Car', 'Code', 'Reported at', 'Engine run (min)', 'Outside (°F)', 'Coolant (°F)', 'Fuel %',
      'Min since fill-up', 'Highway before', 'Max mph in 20 min before', 'Source', 'Notes'],
  },
  HEALTH: {
    // dailyHealth upserts on ['Car','Date','Source']; the migration appends (63 snapshots, some share a date).
    name: 'Health log', key: ['Car', 'Date', 'Source'],
    headers: ['Date', 'Car', 'Checked at', 'Last seen', 'Flags', '12V 24h avg', 'Coolant 24h max (°F)',
      'Min tire (psi)', 'Fuel %', 'Odometer (mi)', 'Source'],
  },
  SIGNALS: {
    name: 'Signals', key: ['Car', 'Signal'],
    headers: ['Car', 'Token ID', 'Signal', 'Last value', 'Last timestamp', 'Checked at'],
  },
  LOG: {
    name: 'Log', key: null,
    headers: ['Time', 'Function', 'Car', 'Result', 'Message'],
  },
  DASHBOARD: { name: 'Dashboard', key: null, headers: null },
};

/** Tab order in the spreadsheet. */
const TAB_ORDER = ['DASHBOARD', 'STATUS', 'HISTORY', 'DAILY', 'TROUBLE', 'HEALTH', 'SIGNALS', 'LOG'];

/** Thrown by Auth.gs and Dimo.gs. Never put a JWT or the API key in message or body. */
class DimoError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'DimoError';
    this.status = status === undefined ? null : status;
    this.body = body === undefined ? null : body;
  }
}

// ---- Units: all return null for null/undefined/'' input ----------------------

function isNum_(x) { return x !== null && x !== undefined && x !== '' && !isNaN(Number(x)); }
function kmhToMph(x) { return isNum_(x) ? Number(x) * 0.621371 : null; }
function kmToMi(x) { return isNum_(x) ? Number(x) * 0.621371 : null; }
function cToF(x) { return isNum_(x) ? Number(x) * 9 / 5 + 32 : null; }
/** Outside temperature in °F for this car (most report °C; see VEHICLES[].ambientUnit). */
function ambToF_(car, x) {
  if (!isNum_(x)) return null;
  return car && car.ambientUnit === 'F' ? Number(x) : cToF(x);
}
function kpaToPsi(x) { return isNum_(x) ? Number(x) * 0.145038 : null; }
function round_(x, dp) {
  if (!isNum_(x)) return null;
  const f = Math.pow(10, dp || 0);
  return Math.round(Number(x) * f) / f;
}

/** Display precision used by every writer, so the Sheet is consistent. */
const DP = { psi: 1, f: 0, mph: 0, mi: 1, v: 2, pct: 0, gal: 1, min: 1, h: 1, mpg: 1 };

function vehicleByKey_(key) {
  const v = VEHICLES.filter(function (x) { return x.key === key; })[0];
  if (!v) throw new Error('Unknown car key: ' + key);
  return v;
}

function vehicleByToken_(tokenId) {
  return VEHICLES.filter(function (x) { return String(x.tokenId) === String(tokenId); })[0] || null;
}
