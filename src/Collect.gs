/**
 * Collect.gs (WS-D): 30-minute telemetry collector.
 *
 * Entry point `collect()` runs under the script lock, isolates failures per
 * car, upserts Status and the last SCHEDULE.COLLECT_HOURS_BACK completed hours
 * into History, runs checkTroubleCodes_ and rebuildDaily_, and records run
 * outcomes via noteRunOutcome_.
 *
 * Private helpers use the `col` prefix to avoid global scope collisions.
 */

/** Format DTC string/array into comma-separated codes (or null when empty). */
function colFormatCode_(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.length ? value.join(', ') : null;
  var s = String(value).trim();
  if (!s) return null;
  try {
    var parsed = JSON.parse(s);
    if (Array.isArray(parsed)) return parsed.length ? parsed.join(', ') : null;
  } catch (e) { /* keep text */ }
  return s;
}

/** Format placard psi: "37" when front equals rear, else "32 F / 30 R". */
function colFormatPlacard_(car) {
  var p = car && car.placardPsi ? car.placardPsi : {};
  if (!isNum_(p.front) && !isNum_(p.rear)) return '';
  if (Number(p.front) === Number(p.rear)) return String(p.front);
  return String(p.front) + ' F / ' + String(p.rear) + ' R';
}

/**
 * PURE. Build a Status row object (US units) from latest_() output and extras ({ flags, now }).
 */
function statusRow_(car, latest, extras) {
  extras = extras || {};
  var now = extras.now ? new Date(extras.now) : new Date();
  var vals = (latest && latest.values) ? latest.values : {};
  var val = function (sig) {
    var item = vals[sig];
    return item ? item.value : null;
  };

  var lastSeen = (latest && latest.lastSeen) ? new Date(latest.lastSeen) : null;
  var dataAgeH = lastSeen && !isNaN(lastSeen.getTime())
    ? round_((now.getTime() - lastSeen.getTime()) / 3600000, DP.h)
    : null;

  var fuelRaw = val(SIGNALS.fuel);
  var fuelPct = round_(fuelRaw, DP.pct);
  var fuelGal = (isNum_(fuelRaw) && isNum_(car.tankGal))
    ? round_((Number(fuelRaw) / 100) * Number(car.tankGal), DP.gal)
    : null;

  var ignRaw = val(SIGNALS.ign);
  var dtcItem = vals[SIGNALS.dtc];
  var dtcCode = dtcItem ? colFormatCode_(dtcItem.value) : null;
  var dtcTime = (dtcItem && dtcItem.timestamp && dtcCode !== null) ? new Date(dtcItem.timestamp) : null;
  var dtcActive = null;
  if (dtcTime && !isNaN(dtcTime.getTime())) {
    var dtcAgeH = (now.getTime() - dtcTime.getTime()) / 3600000;
    dtcActive = dtcAgeH < THRESHOLDS.DTC_ACTIVE_HOURS ? 'Y' : 'N';
  }

  var flagsStr = Array.isArray(extras.flags) ? extras.flags.join('; ') : (extras.flags || '');

  return {
    'Car': car.name,
    'Token ID': car.tokenId,
    'Last seen': lastSeen,
    'Data age (h)': dataAgeH,
    'Ignition': isNum_(ignRaw) ? Number(ignRaw) : null,
    'Odometer (mi)': round_(kmToMi(val(SIGNALS.odo)), DP.mi),
    'Fuel %': fuelPct,
    'Fuel (est gal)': fuelGal,
    '12V (V)': round_(val(SIGNALS.batt), DP.v),
    'Coolant (°F)': round_(cToF(val(SIGNALS.ect)), DP.f),
    'Outside (°F)': round_(ambToF_(car, val(SIGNALS.amb)), DP.f),
    'Tire FL (psi)': round_(kpaToPsi(val(SIGNALS.tireFL)), DP.psi),
    'Tire FR (psi)': round_(kpaToPsi(val(SIGNALS.tireFR)), DP.psi),
    'Tire RL (psi)': round_(kpaToPsi(val(SIGNALS.tireRL)), DP.psi),
    'Tire RR (psi)': round_(kpaToPsi(val(SIGNALS.tireRR)), DP.psi),
    'Placard (psi)': colFormatPlacard_(car),
    'Last DTC': dtcCode,
    'DTC time': dtcTime,
    'DTC active?': dtcActive,
    'MIL distance (mi)': round_(kmToMi(val(SIGNALS.mil)), DP.mi),
    'Flags': flagsStr,
    'Updated at': now,
  };
}

/**
 * Build the `series_` field list for History columns supported by `available`.
 */
function historyFields_(available) {
  var all = [
    { alias: 'odoLast', signal: SIGNALS.odo, agg: 'LAST' },
    { alias: 'fuelLast', signal: SIGNALS.fuel, agg: 'LAST' },
    { alias: 'fuelMin', signal: SIGNALS.fuel, agg: 'MIN' },
    { alias: 'speedMax', signal: SIGNALS.speed, agg: 'MAX' },
    { alias: 'speedAvg', signal: SIGNALS.speed, agg: 'AVG' },
    { alias: 'rpmMax', signal: SIGNALS.rpm, agg: 'MAX' },
    { alias: 'tpsMax', signal: SIGNALS.tps, agg: 'MAX' },
    { alias: 'ectMax', signal: SIGNALS.ect, agg: 'MAX' },
    { alias: 'ectAvg', signal: SIGNALS.ect, agg: 'AVG' },
    { alias: 'ambAvg', signal: SIGNALS.amb, agg: 'AVG' },
    { alias: 'battAvg', signal: SIGNALS.batt, agg: 'AVG' },
    { alias: 'battMin', signal: SIGNALS.batt, agg: 'MIN' },
    { alias: 'tireFL', signal: SIGNALS.tireFL, agg: 'AVG' },
    { alias: 'tireFR', signal: SIGNALS.tireFR, agg: 'AVG' },
    { alias: 'tireRL', signal: SIGNALS.tireRL, agg: 'AVG' },
    { alias: 'tireRR', signal: SIGNALS.tireRR, agg: 'AVG' },
    { alias: 'ignAvg', signal: SIGNALS.ign, agg: 'AVG' },
    { alias: 'rtMax', signal: SIGNALS.rt, agg: 'MAX' },
  ];
  if (!available) return all;
  var set = {};
  available.forEach(function (s) { set[s] = true; });
  return all.filter(function (f) { return !!set[f.signal]; });
}

/**
 * PURE. Convert ascending `series_` rows into History row objects (US units).
 * `Hour` is a UTC hour-start Date. `Miles this hour` is the odometer delta
 * from the previous data hour (`prevOdoMi` seeds the first row; null -> blank).
 */
function seriesToHistoryRows_(car, rows, prevOdoMi) {
  var lastOdo = isNum_(prevOdoMi) ? Number(prevOdoMi) : null;
  var out = [];

  (rows || []).forEach(function (r) {
    if (!r || !r.ts) return;
    var ts = new Date(r.ts);
    if (isNaN(ts.getTime())) return;
    var hour = new Date(Date.UTC(ts.getUTCFullYear(), ts.getUTCMonth(), ts.getUTCDate(), ts.getUTCHours(), 0, 0, 0));

    var odoMi = round_(kmToMi(r.odoLast), DP.mi);
    var milesThisHour = null;
    if (odoMi !== null && lastOdo !== null) {
      milesThisHour = Math.max(0, round_(odoMi - lastOdo, DP.mi));
    }
    if (odoMi !== null) lastOdo = odoMi;

    out.push({
      'Hour': hour,
      'Car': car.name,
      'Odometer (mi)': odoMi,
      'Miles this hour': milesThisHour,
      'Fuel % (last)': round_(r.fuelLast, DP.pct),
      'Fuel % (min)': round_(r.fuelMin, DP.pct),
      'Speed max (mph)': round_(kmhToMph(r.speedMax), DP.mph),
      'Speed avg (mph)': round_(kmhToMph(r.speedAvg), DP.mph),
      'RPM max': round_(r.rpmMax, 0),
      'Throttle max %': round_(r.tpsMax, DP.pct),
      'Coolant max (°F)': round_(cToF(r.ectMax), DP.f),
      'Coolant avg (°F)': round_(cToF(r.ectAvg), DP.f),
      'Outside avg (°F)': round_(ambToF_(car, r.ambAvg), DP.f),
      '12V avg (V)': round_(r.battAvg, DP.v),
      '12V min (V)': round_(r.battMin, DP.v),
      'Tire FL (psi)': round_(kpaToPsi(r.tireFL), DP.psi),
      'Tire FR (psi)': round_(kpaToPsi(r.tireFR), DP.psi),
      'Tire RL (psi)': round_(kpaToPsi(r.tireRL), DP.psi),
      'Tire RR (psi)': round_(kpaToPsi(r.tireRR), DP.psi),
      'Ignition-on fraction': round_(r.ignAvg, 2),
      'Run time max (min)': isNum_(r.rtMax) ? round_(Number(r.rtMax) / 60, DP.min) : null,
    });
  });

  return out;
}

/** Find the most recent History odometer (mi) for `carName` strictly before `beforeMs`. */
function colPrevOdoMi_(carName, beforeMs) {
  var rows = readRows_(TABS.HISTORY.name);
  var bestMs = -Infinity;
  var bestOdo = null;
  rows.forEach(function (r) {
    if (r['Car'] !== carName || !isNum_(r['Odometer (mi)'])) return;
    var hr = r['Hour'];
    var ms = Object.prototype.toString.call(hr) === '[object Date]' ? hr.getTime() : Date.parse(String(hr));
    if (isFinite(ms) && ms < beforeMs && ms > bestMs) {
      bestMs = ms;
      bestOdo = Number(r['Odometer (mi)']);
    }
  });
  return bestOdo;
}

/** Update Last value and Last timestamp in Signals tab from latest_, preserving Checked at. */
function colUpdateSignals_(car, avail, latest) {
  var vals = (latest && latest.values) ? latest.values : {};
  var existing = readRows_(TABS.SIGNALS.name);
  var checkedBySig = {};
  existing.forEach(function (r) {
    if (r['Car'] === car.name && r['Signal']) {
      checkedBySig[String(r['Signal'])] = r['Checked at'] === '' ? null : r['Checked at'];
    }
  });

  var updates = [];
  (avail || []).forEach(function (sig) {
    var entry = vals[sig];
    if (!entry) return;
    updates.push({
      'Car': car.name,
      'Token ID': car.tokenId,
      'Signal': sig,
      'Last value': entry.value,
      'Last timestamp': entry.timestamp || null,
      'Checked at': checkedBySig[sig] !== undefined ? checkedBySig[sig] : null,
    });
  });

  if (updates.length) upsertRows_(TABS.SIGNALS.name, TABS.SIGNALS.key, updates);
}

/** Collect telemetry for a single car: Status, last 2 completed hours in History, DTC check, Daily rebuild. */
function collectCar_(car) {
  var now = new Date();
  var avail = signalsFor_(car);
  var allSignals = Object.keys(SIGNALS).map(function (k) { return SIGNALS[k]; });
  var latest = latest_(car.tokenId, allSignals);
  colUpdateSignals_(car, avail, latest);

  var stats = typeof stats24h_ === 'function' ? stats24h_(car, now) : { battAvg: null, ectMax: null };
  var flags = typeof healthFlags_ === 'function' ? healthFlags_(car, latest, stats, now) : [];
  var status = statusRow_(car, latest, { flags: flags, now: now });
  upsertRows_(TABS.STATUS.name, TABS.STATUS.key, [status]);

  // Last SCHEDULE.COLLECT_HOURS_BACK completed UTC hours, reaching further back (up to
  // SCHEDULE.COLLECT_CATCHUP_MAX_HOURS) when earlier collects were skipped or failed, so
  // History never keeps a gap.
  var curHourMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), 0, 0, 0);
  var fromMs = curHourMs - SCHEDULE.COLLECT_HOURS_BACK * 3600000;
  var props = PropertiesService.getScriptProperties();
  var markKey = PROP.lastCollectHour(car.tokenId);
  var lastMs = Date.parse(props.getProperty(markKey) || '');
  if (isFinite(lastMs) && lastMs < fromMs) {
    fromMs = Math.max(lastMs, curHourMs - SCHEDULE.COLLECT_CATCHUP_MAX_HOURS * 3600000);
  }
  var fields = historyFields_(avail);
  if (fields.length) {
    var sRows = series_(car.tokenId, new Date(fromMs).toISOString(), new Date(curHourMs).toISOString(), '1h', fields);
    if (sRows.length) {
      var prevOdo = colPrevOdoMi_(car.name, fromMs);
      var hRows = seriesToHistoryRows_(car, sRows, prevOdo);
      if (hRows.length) upsertRows_(TABS.HISTORY.name, TABS.HISTORY.key, hRows);
    }
    props.setProperty(markKey, new Date(curHourMs - 3600000).toISOString());
  }

  checkTroubleCodes_(car, latest);
  rebuildDaily_(car);
}

/**
 * ENTRY (30-min trigger). Collects all vehicles with script lock and per-car
 * error isolation.
 */
function collect() {
  return withScriptLock_('collect', function () {
    ensureTabs_();
    var allOk = true;
    var lastErr = null;

    VEHICLES.forEach(function (car) {
      try {
        collectCar_(car);
        logRun_('collect', car.key, true, 'ok');
      } catch (e) {
        allOk = false;
        lastErr = e;
        logRun_('collect', car.key, false, e);
      }
    });

    noteRunOutcome_('collect', allOk, lastErr);
    return allOk;
  }, APP.ENTRY_LOCK_WAIT_MS);
}
