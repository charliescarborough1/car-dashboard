/**
 * Health.gs (WS-F): daily vehicle health checks and pure threshold evaluation.
 *
 * Ports fusion-dimo-monitor/dimo_health.py and adds per-axle placard checks
 * using each vehicle's `placardPsi: { front, rear }` from Config.gs.
 *
 * Private helpers use the `hl` prefix to avoid global scope collisions.
 */

/** Local yyyy-MM-dd string in APP.TZ for a Date (pure, works with or without Utilities). */
function hlLocalYmd_(date) {
  var d = new Date(date);
  if (typeof Utilities !== 'undefined' && Utilities && Utilities.formatDate) {
    return Utilities.formatDate(d, APP.TZ, 'yyyy-MM-dd');
  }
  var parts = new Intl.DateTimeFormat('en-US', {
    timeZone: APP.TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d);
  var m = {};
  parts.forEach(function (p) { m[p.type] = p.value; });
  return m.year + '-' + m.month + '-' + m.day;
}

/** Local timezone offset string (+HH:MM / -HH:MM) in APP.TZ at `date`. */
function hlTzOffsetIso_(date) {
  var d = new Date(date);
  if (typeof Utilities !== 'undefined' && Utilities && Utilities.formatDate) {
    return Utilities.formatDate(d, APP.TZ, 'XXX');
  }
  var parts = new Intl.DateTimeFormat('en-US', {
    timeZone: APP.TZ, hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(d);
  var p = {};
  parts.forEach(function (x) { p[x.type] = Number(x.value); });
  var asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
  var offMin = Math.round((asUtc - d.getTime()) / 60000);
  var sign = offMin < 0 ? '-' : '+';
  var abs = Math.abs(offMin);
  var hh = String(Math.floor(abs / 60)).padStart(2, '0');
  var mm = String(abs % 60).padStart(2, '0');
  return sign + hh + ':' + mm;
}

/** Date representing 00:00:00 local time in APP.TZ on the local day of `date` (handles DST transitions). */
function hlLocalMidnight_(date) {
  var d = new Date(date);
  var ymd = hlLocalYmd_(d);
  var off1 = hlTzOffsetIso_(d);
  var cand = new Date(ymd + 'T00:00:00' + off1);
  var off2 = hlTzOffsetIso_(cand);
  return off2 === off1 ? cand : new Date(ymd + 'T00:00:00' + off2);
}

/** Extract readable DTC string, or '' when empty/absent. */
function hlFormatDtc_(value) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.join(', ');
  var s = String(value).trim();
  if (!s) return '';
  try {
    var parsed = JSON.parse(s);
    if (Array.isArray(parsed)) return parsed.join(', ');
  } catch (e) { /* keep raw text */ }
  return s;
}

/**
 * 24-hour stats from `series_` at 1h intervals ending at `now`.
 * -> { battAvg: number|null, ectMax: number|null } (raw DIMO units: V, °C).
 */
function stats24h_(car, now) {
  var end = now ? new Date(now) : new Date();
  var start = new Date(end.getTime() - 24 * 3600000);
  var avail = signalsFor_(car);
  var availSet = {};
  avail.forEach(function (s) { availSet[s] = true; });

  var fields = [];
  if (availSet[SIGNALS.batt]) fields.push({ alias: 'battAvg', signal: SIGNALS.batt, agg: 'AVG' });
  if (availSet[SIGNALS.ect]) fields.push({ alias: 'ectMax', signal: SIGNALS.ect, agg: 'MAX' });
  if (!fields.length) return { battAvg: null, ectMax: null };

  var rows = series_(car.tokenId, start.toISOString(), end.toISOString(), '1h', fields);
  var batts = [];
  var ects = [];
  rows.forEach(function (r) {
    if (isNum_(r.battAvg)) batts.push(Number(r.battAvg));
    if (isNum_(r.ectMax)) ects.push(Number(r.ectMax));
  });

  var battAvg = batts.length ? batts.reduce(function (a, b) { return a + b; }, 0) / batts.length : null;
  var ectMax = ects.length ? Math.max.apply(null, ects) : null;
  return { battAvg: battAvg, ectMax: ectMax };
}

/**
 * PURE. Evaluate every health threshold in Config.gs + per-axle tire placard.
 * Returns an array of human-readable flag strings (US units).
 */
function healthFlags_(car, latest, stats24h, now) {
  var flags = [];
  var nowDate = now ? new Date(now) : new Date();
  var nowMs = nowDate.getTime();
  var values = (latest && latest.values) ? latest.values : {};
  var val = function (sig) {
    var item = values[sig];
    return item ? item.value : null;
  };

  // 1. Stale / missing data (> 48 h)
  if (latest && latest.lastSeen !== undefined) {
    if (!latest.lastSeen) {
      flags.push('No data available from DIMO.');
    } else {
      var seenMs = new Date(latest.lastSeen).getTime();
      if (isFinite(seenMs)) {
        var ageH = (nowMs - seenMs) / 3600000;
        if (ageH > THRESHOLDS.NO_DATA_HOURS) {
          flags.push('No data for ' + round_(ageH, DP.h) + ' h; readings may be stale.');
        }
      }
    }
  }

  // 2. Recent trouble code (< 48 h)
  var dtcItem = values[SIGNALS.dtc];
  if (dtcItem && dtcItem.timestamp) {
    var dtcText = hlFormatDtc_(dtcItem.value);
    if (dtcText) {
      var dtcAgeH = (nowMs - new Date(dtcItem.timestamp).getTime()) / 3600000;
      if (isFinite(dtcAgeH) && dtcAgeH < THRESHOLDS.DTC_ACTIVE_HOURS) {
        flags.push('Diagnostic trouble code reported in the last 48h: ' + dtcText + '.');
      }
    }
  }

  // 3. Check-engine light distance (> 0 km)
  var mil = val(SIGNALS.mil);
  if (isNum_(mil) && Number(mil) > THRESHOLDS.MIL_DISTANCE_KM) {
    flags.push('Check-engine light has been on for ' + round_(kmToMi(mil), DP.mi) + ' mi.');
  }

  // 4. 12V battery current (< 12.0 V)
  var batt = val(SIGNALS.batt);
  if (isNum_(batt) && Number(batt) < THRESHOLDS.BATTERY_NOW_MIN_V) {
    flags.push('12V battery reads ' + round_(batt, DP.v) + ' V now (below ' +
      THRESHOLDS.BATTERY_NOW_MIN_V.toFixed(1) + ' V).');
  }

  // 5. 12V battery 24h average (< 12.3 V)
  var battAvg = stats24h && isNum_(stats24h.battAvg) ? Number(stats24h.battAvg) : null;
  if (battAvg !== null && battAvg < THRESHOLDS.BATTERY_AVG24_MIN_V) {
    flags.push('12V battery averaged ' + round_(battAvg, DP.v) + ' V over 24h (below ' +
      THRESHOLDS.BATTERY_AVG24_MIN_V.toFixed(1) + ' V).');
  }

  // 6. Coolant current (> 108 °C)
  var ect = val(SIGNALS.ect);
  if (isNum_(ect) && Number(ect) > THRESHOLDS.COOLANT_NOW_MAX_C) {
    flags.push('Coolant temp ' + round_(cToF(ect), DP.f) + ' °F is high (above ' +
      round_(cToF(THRESHOLDS.COOLANT_NOW_MAX_C), DP.f) + ' °F).');
  }

  // 7. Coolant 24h peak (< 80 °C)
  var ectMax = stats24h && isNum_(stats24h.ectMax) ? Number(stats24h.ectMax) : null;
  if (ectMax !== null && ectMax < THRESHOLDS.COOLANT_24H_PEAK_MIN_C) {
    flags.push('Coolant 24h peak ' + round_(cToF(ectMax), DP.f) + ' °F never passed ' +
      round_(cToF(THRESHOLDS.COOLANT_24H_PEAK_MIN_C), DP.f) + ' °F (short trips or thermostat).');
  }

  // 8. Tires: min < 210 kPa, spread > 35 kPa, and per-wheel > 4 psi below axle placard
  var placard = (car && car.placardPsi) || {};
  var wheels = [
    { label: 'FL', sig: SIGNALS.tireFL, targetPsi: placard.front },
    { label: 'FR', sig: SIGNALS.tireFR, targetPsi: placard.front },
    { label: 'RL', sig: SIGNALS.tireRL, targetPsi: placard.rear },
    { label: 'RR', sig: SIGNALS.tireRR, targetPsi: placard.rear },
  ];
  var tireReadings = [];
  wheels.forEach(function (w) {
    var kpa = val(w.sig);
    if (isNum_(kpa)) {
      tireReadings.push({ label: w.label, kpa: Number(kpa), psi: kpaToPsi(kpa), targetPsi: w.targetPsi });
    }
  });
  if (tireReadings.length) {
    var kpas = tireReadings.map(function (t) { return t.kpa; });
    var loKpa = Math.min.apply(null, kpas);
    var hiKpa = Math.max.apply(null, kpas);
    if (loKpa < THRESHOLDS.TIRE_MIN_KPA) {
      flags.push('Lowest tire pressure ' + round_(kpaToPsi(loKpa), DP.psi) + ' psi (below ' +
        round_(kpaToPsi(THRESHOLDS.TIRE_MIN_KPA), DP.psi) + ' psi).');
    }
    if (hiKpa - loKpa > THRESHOLDS.TIRE_SPREAD_MAX_KPA) {
      flags.push('Tire pressures differ by ' + round_(kpaToPsi(hiKpa - loKpa), DP.psi) + ' psi across wheels.');
    }
    tireReadings.forEach(function (t) {
      if (isNum_(t.targetPsi) && (Number(t.targetPsi) - t.psi) > THRESHOLDS.TIRE_BELOW_PLACARD_PSI) {
        flags.push('Tire ' + t.label + ' at ' + round_(t.psi, DP.psi) + ' psi (more than ' +
          THRESHOLDS.TIRE_BELOW_PLACARD_PSI + ' psi below ' + t.targetPsi + ' psi placard).');
      }
    });
  }

  // 9. Fuel level (< 15 %)
  var fuel = val(SIGNALS.fuel);
  if (isNum_(fuel) && Number(fuel) < THRESHOLDS.FUEL_MIN_PCT) {
    flags.push('Fuel level at ' + round_(fuel, DP.pct) + '% (below ' + THRESHOLDS.FUEL_MIN_PCT + '%).');
  }

  return flags;
}

/**
 * ENTRY (daily trigger). Evaluates health for every car and upserts into
 * Health log on ['Car', 'Date', 'Source'] with Source = 'live'.
 */
function dailyHealth() {
  return withScriptLock_('dailyHealth', function () {
    ensureTabs_();
    var allOk = true;
    var lastErr = null;
    var wantSignals = [
      SIGNALS.dtc, SIGNALS.mil, SIGNALS.batt, SIGNALS.ect, SIGNALS.fuel, SIGNALS.odo,
      SIGNALS.tireFL, SIGNALS.tireFR, SIGNALS.tireRL, SIGNALS.tireRR,
    ];

    VEHICLES.forEach(function (car) {
      try {
        var now = new Date();
        var latest = latest_(car.tokenId, wantSignals);
        var stats = stats24h_(car, now);
        var flags = healthFlags_(car, latest, stats, now);

        var vals = latest.values || {};
        var tireVals = [SIGNALS.tireFL, SIGNALS.tireFR, SIGNALS.tireRL, SIGNALS.tireRR]
          .map(function (s) { return vals[s] ? vals[s].value : null; })
          .filter(isNum_)
          .map(Number);
        var minTirePsi = tireVals.length ? round_(kpaToPsi(Math.min.apply(null, tireVals)), DP.psi) : null;
        var fuelPct = vals[SIGNALS.fuel] ? round_(vals[SIGNALS.fuel].value, DP.pct) : null;
        var odoMi = vals[SIGNALS.odo] ? round_(kmToMi(vals[SIGNALS.odo].value), DP.mi) : null;

        var row = {
          'Date': hlLocalMidnight_(now),
          'Car': car.name,
          'Checked at': now,
          'Last seen': latest.lastSeen,
          'Flags': flags.join('; '),
          '12V 24h avg': round_(stats.battAvg, DP.v),
          'Coolant 24h max (°F)': round_(cToF(stats.ectMax), DP.f),
          'Min tire (psi)': minTirePsi,
          'Fuel %': fuelPct,
          'Odometer (mi)': odoMi,
          'Source': 'live',
        };
        upsertRows_(TABS.HEALTH.name, TABS.HEALTH.key, [row]);
        logRun_('dailyHealth', car.key, true, flags.length ? flags.length + ' flag(s): ' + flags.join('; ') : 'ok');
      } catch (e) {
        allOk = false;
        lastErr = e;
        logRun_('dailyHealth', car.key, false, e);
      }
    });

    noteRunOutcome_('dailyHealth', allOk, lastErr);
    return allOk;
  }, APP.ENTRY_LOCK_WAIT_MS);
}
