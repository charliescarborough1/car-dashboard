/**
 * Derive.gs (WS-F): Daily summary derivation, fill-up detection, and MPG estimates.
 *
 * Rebuilds a car's Daily rows (last SCHEDULE.DAILY_REBUILD_DAYS) from History.
 * Dates are local in APP.TZ (America/New_York).
 *
 * Private helpers use the `drv` prefix to avoid global scope collisions.
 */

/** Normalize a Date or ISO string into a Date, or null. */
function drvAsDate_(v) {
  if (v === null || v === undefined || v === '') return null;
  if (Object.prototype.toString.call(v) === '[object Date]') {
    return isNaN(v.getTime()) ? null : new Date(v.getTime());
  }
  var d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
}

/** Local yyyy-MM-dd in APP.TZ for a Date. */
function drvLocalYmd_(date) {
  if (typeof hlLocalYmd_ === 'function') return hlLocalYmd_(date);
  if (typeof Utilities !== 'undefined' && Utilities && Utilities.formatDate) {
    return Utilities.formatDate(new Date(date), APP.TZ, 'yyyy-MM-dd');
  }
  var parts = new Intl.DateTimeFormat('en-US', {
    timeZone: APP.TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(date));
  var m = {};
  parts.forEach(function (p) { m[p.type] = p.value; });
  return m.year + '-' + m.month + '-' + m.day;
}

/** Local midnight Date in APP.TZ for a Date. */
function drvLocalMidnight_(date) {
  if (typeof hlLocalMidnight_ === 'function') return hlLocalMidnight_(date);
  var d = new Date(date);
  var ymd = drvLocalYmd_(d);
  var tzOff = function (x) {
    if (typeof Utilities !== 'undefined' && Utilities && Utilities.formatDate) {
      return Utilities.formatDate(new Date(x), APP.TZ, 'XXX');
    }
    var parts = new Intl.DateTimeFormat('en-US', {
      timeZone: APP.TZ, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    }).formatToParts(new Date(x));
    var p = {};
    parts.forEach(function (item) { p[item.type] = Number(item.value); });
    var asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
    var offMin = Math.round((asUtc - new Date(x).getTime()) / 60000);
    var sign = offMin < 0 ? '-' : '+';
    var abs = Math.abs(offMin);
    return sign + String(Math.floor(abs / 60)).padStart(2, '0') + ':' + String(abs % 60).padStart(2, '0');
  };
  var off1 = tzOff(d);
  var cand = new Date(ymd + 'T00:00:00' + off1);
  var off2 = tzOff(cand);
  return off2 === off1 ? cand : new Date(ymd + 'T00:00:00' + off2);
}

/** Resolve tankGal from an explicit number or the row's Car name via VEHICLES. */
function drvResolveTankGal_(row, tankGalOpt) {
  if (isNum_(tankGalOpt)) return Number(tankGalOpt);
  if (row && row['Car']) {
    var v = VEHICLES.filter(function (x) { return x.name === row['Car'] || x.key === row['Car']; })[0];
    if (v && isNum_(v.tankGal)) return Number(v.tankGal);
  }
  return null;
}

/**
 * PURE. Detect fill-ups in ascending hourly rows.
 * A fill-up is a rise of >= THRESHOLDS.FILLUP_RISE_PCT points in fuel % between
 * consecutive data hours with fuel readings.
 * -> [{ index, hour: Date, fromPct, toPct, gallons }]
 */
function detectFillups_(hourRows, tankGalOpt) {
  var rows = hourRows || [];
  var out = [];
  var prevFuel = null;

  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (!r) continue;
    var rawFuel = r['Fuel % (last)'] !== undefined ? r['Fuel % (last)'] :
      (r.fuelPct !== undefined ? r.fuelPct : r.fuel);
    if (!isNum_(rawFuel)) continue;
    var curFuel = Number(rawFuel);
    if (prevFuel !== null && (curFuel - prevFuel) >= THRESHOLDS.FILLUP_RISE_PCT) {
      var gal = drvResolveTankGal_(r, tankGalOpt);
      var hourDate = drvAsDate_(r['Hour'] !== undefined ? r['Hour'] : (r.hour !== undefined ? r.hour : r.ts));
      out.push({
        index: i,
        hour: hourDate,
        fromPct: prevFuel,
        toPct: curFuel,
        gallons: gal !== null ? round_(((curFuel - prevFuel) / 100) * gal, DP.gal) : null,
      });
    }
    prevFuel = curFuel;
  }
  return out;
}

/**
 * PURE. Aggregate a car's History rows into Daily rows (sorted ascending by Date).
 * MPG is estimated per fill-up-to-fill-up span (miles in span / gallons added
 * at the closing fill-up); spans without a prior+next fill-up are skipped.
 */
function dailyRowsFromHistory_(car, historyRows) {
  var sorted = (historyRows || []).filter(function (r) {
    return r && drvAsDate_(r['Hour']) !== null;
  }).slice().sort(function (a, b) {
    return drvAsDate_(a['Hour']).getTime() - drvAsDate_(b['Hour']).getTime();
  });
  if (!sorted.length) return [];

  var tankGal = isNum_(car && car.tankGal) ? Number(car.tankGal) : null;
  var fillups = detectFillups_(sorted, tankGal);
  var fillupByIdx = {};
  fillups.forEach(function (f) { fillupByIdx[f.index] = f; });

  // Compute fill-up-to-fill-up MPG spans (between fillup k-1 and fillup k, attributed to fillup k's day).
  var spanByDay = {};
  for (var k = 1; k < fillups.length; k++) {
    var prevF = fillups[k - 1];
    var curF = fillups[k];
    if (!curF.hour || !isNum_(curF.gallons) || curF.gallons <= 0) continue;

    var odoStart = sorted[prevF.index]['Odometer (mi)'];
    var odoEnd = sorted[curF.index]['Odometer (mi)'];
    var spanMiles = null;
    if (isNum_(odoStart) && isNum_(odoEnd) && Number(odoEnd) >= Number(odoStart)) {
      spanMiles = Number(odoEnd) - Number(odoStart);
    } else {
      var sumM = 0;
      var anyM = false;
      for (var j = prevF.index + 1; j <= curF.index; j++) {
        if (isNum_(sorted[j]['Miles this hour'])) {
          sumM += Number(sorted[j]['Miles this hour']);
          anyM = true;
        }
      }
      if (anyM) spanMiles = sumM;
    }

    if (spanMiles !== null && spanMiles > 0) {
      var ymdSpan = drvLocalYmd_(curF.hour);
      if (!spanByDay[ymdSpan]) spanByDay[ymdSpan] = { miles: 0, gal: 0 };
      spanByDay[ymdSpan].miles += spanMiles;
      spanByDay[ymdSpan].gal += Number(curF.gallons);
    }
  }

  var days = {};
  var dayOrder = [];
  var prevFuel = null;
  var prevOdo = null;

  for (var i = 0; i < sorted.length; i++) {
    var r = sorted[i];
    var hr = drvAsDate_(r['Hour']);
    var ymd = drvLocalYmd_(hr);
    if (!days[ymd]) {
      days[ymd] = {
        date: drvLocalMidnight_(hr),
        milesSum: 0,
        hasMiles: false,
        fillupCount: 0,
        fillupGalSum: 0,
        hasFillupGal: false,
        fuelDropPctSum: 0,
        hasFuelDrop: false,
        coolantMax: null,
        battSum: 0,
        battCount: 0,
        minTire: null,
        maxSpeed: null,
      };
      dayOrder.push(ymd);
    }
    var d = days[ymd];

    var curOdo = isNum_(r['Odometer (mi)']) ? Number(r['Odometer (mi)']) : null;
    var hourMiles = null;
    if (curOdo !== null && prevOdo !== null) {
      hourMiles = Math.max(0, round_(curOdo - prevOdo, DP.mi));
    } else if (isNum_(r['Miles this hour'])) {
      hourMiles = Number(r['Miles this hour']);
    }
    if (curOdo !== null) prevOdo = curOdo;

    if (hourMiles !== null) {
      d.milesSum += hourMiles;
      d.hasMiles = true;
    }

    var f = fillupByIdx[i];
    if (f) {
      d.fillupCount += 1;
      if (isNum_(f.gallons)) {
        d.fillupGalSum += Number(f.gallons);
        d.hasFillupGal = true;
      }
    }

    if (isNum_(r['Fuel % (last)'])) {
      var curFuel = Number(r['Fuel % (last)']);
      if (prevFuel !== null && !f) {
        d.fuelDropPctSum += (prevFuel - curFuel);
        d.hasFuelDrop = true;
      }
      prevFuel = curFuel;
    }

    if (isNum_(r['Coolant max (°F)'])) {
      var c = Number(r['Coolant max (°F)']);
      if (d.coolantMax === null || c > d.coolantMax) d.coolantMax = c;
    }

    if (isNum_(r['12V avg (V)'])) {
      d.battSum += Number(r['12V avg (V)']);
      d.battCount += 1;
    }

    ['Tire FL (psi)', 'Tire FR (psi)', 'Tire RL (psi)', 'Tire RR (psi)'].forEach(function (col) {
      if (isNum_(r[col])) {
        var psi = Number(r[col]);
        if (d.minTire === null || psi < d.minTire) d.minTire = psi;
      }
    });

    if (isNum_(r['Speed max (mph)'])) {
      var spd = Number(r['Speed max (mph)']);
      if (d.maxSpeed === null || spd > d.maxSpeed) d.maxSpeed = spd;
    }
  }

  dayOrder.sort();
  return dayOrder.map(function (ymd) {
    var d = days[ymd];
    var sp = spanByDay[ymd];
    var estMpg = (sp && sp.gal > 0 && sp.miles > 0) ? round_(sp.miles / sp.gal, DP.mpg) : null;
    var fuelUsedGal = (d.hasFuelDrop && tankGal !== null)
      ? round_(Math.max(0, (d.fuelDropPctSum / 100) * tankGal), DP.gal)
      : null;

    return {
      'Date': d.date,
      'Car': car.name,
      'Miles driven': d.hasMiles ? round_(d.milesSum, DP.mi) : null,
      'Fill-up detected': d.fillupCount > 0 ? 'Y' : 'N',
      'Fill-up gallons (est)': d.hasFillupGal ? round_(d.fillupGalSum, DP.gal) : null,
      'Fuel used (est gal)': fuelUsedGal,
      'Est MPG': estMpg,
      'Coolant peak (°F)': d.coolantMax !== null ? round_(d.coolantMax, DP.f) : null,
      '12V avg (V)': d.battCount > 0 ? round_(d.battSum / d.battCount, DP.v) : null,
      'Min tire (psi)': d.minTire !== null ? round_(d.minTire, DP.psi) : null,
      'Max speed (mph)': d.maxSpeed !== null ? round_(d.maxSpeed, DP.mph) : null,
    };
  });
}

/**
 * Rebuild `car`'s Daily rows for the last SCHEDULE.DAILY_REBUILD_DAYS from History.
 */
function rebuildDaily_(car) {
  var cutoffMs = Date.now() - SCHEDULE.DAILY_REBUILD_DAYS * 86400000;
  var historyRows = readRows_(TABS.HISTORY.name).filter(function (r) {
    if (r['Car'] !== car.name) return false;
    var hr = drvAsDate_(r['Hour']);
    return hr !== null && hr.getTime() >= cutoffMs;
  });
  var dailyRows = dailyRowsFromHistory_(car, historyRows);
  if (!dailyRows.length) return { inserted: 0, updated: 0 };
  return upsertRows_(TABS.DAILY.name, TABS.DAILY.key, dailyRows);
}
