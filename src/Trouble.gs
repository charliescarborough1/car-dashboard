/**
 * Trouble.gs: trouble-code watcher (port of fusion-dimo-monitor/dimo_watch.py).
 *
 * DIMO's obdDTCList is sticky: it keeps the last code it ever saw. A code is a
 * NEW event when its timestamp differs from the one stored for the car in
 * Script Properties (LAST_DTC_TS_<tokenId>). Read-only, no location signals.
 */

/** Aliases used by analyzeWindow_ (same set as dimo_watch.py SIGNALS, `spd` renamed `speed`). */
function watchFields_(available) {
  const aliases = ['speed', 'rpm', 'tps', 'ect', 'amb', 'fuel', 'rt'];
  return aliases
    .map(function (a) { return { alias: a, signal: SIGNALS[a], agg: 'AVG' }; })
    .filter(function (f) { return !available || available.indexOf(f.signal) !== -1; });
}

/** Python 3 round(): round half to even, so values match the stored Python events. */
function pyRound_(x, nd) {
  if (!isNum_(x)) return null;
  const f = Math.pow(10, nd || 0);
  const y = Number(x) * f;
  if (Math.abs(y - Math.trunc(y)) === 0.5) {
    const fl = Math.floor(y);
    return (fl % 2 === 0 ? fl : fl + 1) / f;
  }
  return Math.round(y) / f;
}

/** 'YYYY-MM-DDTHH:MM:SSZ' (no milliseconds), like dimo_watch.iso(). */
function isoZ_(d) {
  return new Date(d).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function rowTime_(r) {
  return r.ts instanceof Date ? r.ts : new Date(r.ts || r.timestamp);
}

/**
 * PURE. Summarize conditions around `centerDate`.
 * rows: series_ output [{ts: Date, speed, rpm, tps, ect, amb, fuel, rt}] ascending, raw DIMO units.
 * Returns the dimo_watch.analyze() shape (plus max_mph_20min), or null when no row is at/before center.
 */
function analyzeWindow_(rows, centerDate, code, car) {
  const center = new Date(centerDate);
  const cms = center.getTime();
  const before = (rows || [])
    .filter(function (r) { return rowTime_(r).getTime() <= cms; })
    .sort(function (a, b) { return rowTime_(a) - rowTime_(b); });
  if (!before.length) return null;

  const at = before[before.length - 1];
  const has = function (r, k) { return r[k] !== null && r[k] !== undefined && r[k] !== ''; };
  const out = {
    code: code,
    reported_at: isoZ_(center),
    engine_run_min: has(at, 'rt') ? pyRound_(at.rt / 60, 1) : null,
    ambient_f: has(at, 'amb') ? pyRound_(ambToF_(car, at.amb), 0) : null,
    coolant_f: has(at, 'ect') ? pyRound_(cToF(at.ect), 0) : null,
    fuel_pct: has(at, 'fuel') ? pyRound_(at.fuel, 0) : null,
    minutes_since_fillup: null,
    highway_before: [],
    max_mph_20min: null,
  };

  // Fill-up: the first bucket whose fuel level rises FILLUP_RISE_PCT+ points over the previous reading.
  let prev = null;
  for (let i = 0; i < before.length; i++) {
    const r = before[i];
    if (!has(r, 'fuel')) continue;
    if (prev !== null && Number(r.fuel) - prev >= THRESHOLDS.FILLUP_RISE_PCT) {
      out.minutes_since_fillup = pyRound_((cms - rowTime_(r).getTime()) / 60000, 0);
      break;
    }
    prev = Number(r.fuel);
  }

  // Highway stretches (and the top speed) in the 20 minutes before the code.
  let maxKmh = null;
  before.forEach(function (r) {
    const age = (cms - rowTime_(r).getTime()) / 60000;
    if (age > WATCH.HIGHWAY_LOOKBACK_MIN) return;
    const spd = has(r, 'speed') ? Number(r.speed) : null;
    if (spd !== null && (maxKmh === null || spd > maxKmh)) maxKmh = spd;
    if ((spd || 0) >= WATCH.HIGHWAY_MIN_KMH) {
      out.highway_before.push({
        min_before: pyRound_(age, 0),
        mph: pyRound_(kmhToMph(spd), 0),
        rpm: has(r, 'rpm') ? pyRound_(r.rpm, 0) : null,
        throttle_pct: has(r, 'tps') ? pyRound_(r.tps, 0) : null,
      });
    }
  });
  out.max_mph_20min = maxKmh === null ? null : pyRound_(kmhToMph(maxKmh), 0);
  return out;
}

/** '["P2196","P0420"]' -> 'P2196, P0420'. Falls back to the raw text. */
function formatCode_(value) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.join(', ');
  const s = String(value).trim();
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed)) return parsed.join(', ');
  } catch (e) { /* not JSON: keep text */ }
  return s;
}

/** Pulls the window around `center` for this car and analyzes it. */
function analyzeAt_(car, center, code) {
  const from = isoZ_(center.getTime() - WATCH.WINDOW_BEFORE_MIN * 60000);
  const to = isoZ_(center.getTime() + WATCH.WINDOW_AFTER_MIN * 60000);
  const fields = watchFields_(signalsFor_(car));
  if (!fields.length) return null;
  const rows = series_(car.tokenId, from, to, WATCH.INTERVAL, fields);
  return analyzeWindow_(rows, center, code, car);
}

function emptyEvent_(code, center) {
  return {
    code: code, reported_at: isoZ_(center), engine_run_min: null, ambient_f: null, coolant_f: null,
    fuel_pct: null, minutes_since_fillup: null, highway_before: [], max_mph_20min: null,
  };
}

function highwayText_(hwy) {
  if (!hwy || !hwy.length) return 'none';
  return hwy.map(function (h) {
    return h.min_before + ' min before: ' + h.mph + ' mph, ' +
      (h.rpm === null ? '?' : h.rpm) + ' rpm, ' + (h.throttle_pct === null ? '?' : h.throttle_pct) + '% throttle';
  }).join('; ');
}

/** PURE -> Trouble codes row. `event.code` may be the raw DTC JSON; it is shown as plain codes. */
function eventToRow_(car, event, source, notes) {
  let maxMph = event.max_mph_20min;
  if ((maxMph === null || maxMph === undefined) && event.highway_before && event.highway_before.length) {
    maxMph = Math.max.apply(null, event.highway_before.map(function (h) { return h.mph; }));
  }
  return {
    'Car': car.name,
    'Code': formatCode_(event.code),
    'Reported at': new Date(event.reported_at),
    'Engine run (min)': event.engine_run_min,
    'Outside (°F)': event.ambient_f,
    'Coolant (°F)': event.coolant_f,
    'Fuel %': event.fuel_pct,
    'Min since fill-up': event.minutes_since_fillup,
    'Highway before': highwayText_(event.highway_before),
    'Max mph in 20 min before': maxMph === undefined ? null : maxMph,
    'Source': source,
    'Notes': notes || '',
  };
}

function alertEmails_() {
  const raw = PropertiesService.getScriptProperties().getProperty(PROP.ALERT_EMAILS);
  let list = raw ? raw.split(',') : [];
  list = list.map(function (s) { return s.trim(); }).filter(function (s) { return s; });
  if (!list.length) {
    const me = Session.getEffectiveUser().getEmail();
    if (me) list = [me];
  }
  return list;
}

function eventSummaryText_(event) {
  const v = function (x, unit) { return x === null || x === undefined ? 'unknown' : x + unit; };
  const lines = [
    'Code ' + formatCode_(event.code) + ' reported ' + event.reported_at + ' (UTC)',
    'Engine had been running ' + v(event.engine_run_min, ' min') + ' | outside ' + v(event.ambient_f, ' °F') +
      ' | coolant ' + v(event.coolant_f, ' °F') + ' | fuel ' + v(event.fuel_pct, ' %'),
    'Fill-up: ' + (event.minutes_since_fillup === null || event.minutes_since_fillup === undefined
      ? 'none in the 2 hours before' : 'about ' + event.minutes_since_fillup + ' min before the code'),
  ];
  if (event.highway_before && event.highway_before.length) {
    lines.push('Highway in the 20 min before:');
    event.highway_before.forEach(function (h) {
      lines.push('  ' + h.min_before + ' min before: ' + h.mph + ' mph, ' + h.rpm + ' rpm, throttle ' + h.throttle_pct + '%');
    });
  } else {
    lines.push('No highway driving in the 20 min before.');
  }
  return lines.join('\n');
}

function sendAlert_(car, event) {
  const to = alertEmails_();
  if (!to.length) throw new Error('No alert email address: set the ALERT_EMAILS Script Property.');
  const parts = [
    'New trouble code on the ' + car.label + ' (DIMO token ' + car.tokenId + ').',
    '',
    eventSummaryText_(event),
  ];
  if (car.key === 'fusion') parts.push('', 'Context:', P2196_NOTE);
  parts.push('', 'Sheet: ' + ss_().getUrl(),
    '', 'DIMO keeps the last code it saw; this one is new because its timestamp changed.');
  MailApp.sendEmail({
    to: to.join(','),
    subject: '[Car Dashboard] New trouble code on ' + car.name + ': ' + formatCode_(event.code),
    body: parts.join('\n'),
    name: 'Car Dashboard',
  });
}

/**
 * Called by collectCar_ with latest_() output. Returns the new event or null.
 * First observation for a car (no stored timestamp) records the code silently
 * when it is older than THRESHOLDS.DTC_ACTIVE_HOURS (sticky history, not a fault).
 */
function checkTroubleCodes_(car, latest) {
  const item = latest && latest.values ? latest.values[SIGNALS.dtc] : null;
  if (!item || !item.timestamp || item.value === null || item.value === undefined || item.value === '') return null;
  const center = new Date(item.timestamp);
  const tsIso = isoZ_(center);
  const props = PropertiesService.getScriptProperties();
  const key = PROP.lastDtcTs(car.tokenId);
  const last = props.getProperty(key);
  if (last && new Date(last).getTime() === center.getTime()) return null;

  // An empty list ('[]') with a new timestamp means the codes cleared: remember the
  // timestamp so the next real code is detected, but write no row and send no email.
  if (formatCode_(item.value) === '') {
    props.setProperty(key, tsIso);
    logRun_('checkTroubleCodes_', car.key, true, 'Trouble-code list is empty as of ' + tsIso);
    return null;
  }

  const ageH = (Date.now() - center.getTime()) / 3600000;
  const firstSight = !last;
  const silent = firstSight && ageH > THRESHOLDS.DTC_ACTIVE_HOURS;

  let event = null;
  try {
    event = analyzeAt_(car, center, item.value);
  } catch (e) {
    logRun_('checkTroubleCodes_', car.key, false, 'Window fetch failed, recording the code without conditions: ' + e.message);
  }
  if (!event) event = emptyEvent_(item.value, center);

  const notes = silent ? 'First seen by the dashboard; older than ' + THRESHOLDS.DTC_ACTIVE_HOURS + ' h, no alert sent' : '';
  upsertRows_(TABS.TROUBLE.name, TABS.TROUBLE.key, [eventToRow_(car, event, 'live', notes)]);
  props.setProperty(key, tsIso);   // stored before mailing so a mail failure never re-alerts every run

  if (!silent) {
    try {
      sendAlert_(car, event);
      logRun_('checkTroubleCodes_', car.key, true, 'New trouble code ' + formatCode_(event.code) + ' at ' + tsIso + '; alert sent');
    } catch (e) {
      logRun_('checkTroubleCodes_', car.key, false, 'Alert email failed: ' + e.message);
    }
  } else {
    logRun_('checkTroubleCodes_', car.key, true, 'Recorded old code ' + formatCode_(event.code) + ' at ' + tsIso + ' silently');
  }
  return event;
}

/**
 * ENTRY (manual). Analyze any past moment, e.g. analyzeMoment('fusion', '2026-04-15T14:20:00Z').
 * Writes a 'manual' Trouble codes row; sends no email and does not touch the stored DTC timestamp.
 */
function analyzeMoment(carKey, isoTime) {
  const car = vehicleByKey_(carKey);
  const center = new Date(isoTime);
  if (!isoTime || isNaN(center.getTime())) throw new Error('analyzeMoment: give an ISO time such as 2026-04-15T14:20:00Z');
  return withScriptLock_('analyzeMoment', function () {
    const event = analyzeAt_(car, center, '(manual)');
    if (!event) {
      logRun_('analyzeMoment', car.key, true, 'No data in the window around ' + isoZ_(center));
      return null;
    }
    upsertRows_(TABS.TROUBLE.name, TABS.TROUBLE.key, [eventToRow_(car, event, 'manual', 'analyzeMoment')]);
    logRun_('analyzeMoment', car.key, true, 'Analyzed ' + isoZ_(center));
    return event;
  }, APP.ENTRY_LOCK_WAIT_MS);
}

/**
 * ENTRY (manual, maintenance). Re-runs the window analysis for every 'live' and 'manual'
 * Trouble codes row and rewrites it in place (same Source and Notes). Use after a
 * conversion fix. Migrated rows are left alone. Sends no email.
 */
function reanalyzeTroubleCodes() {
  return withScriptLock_('reanalyzeTroubleCodes', function () {
    const rows = readRows_(TABS.TROUBLE.name).filter(function (r) {
      return r['Source'] === 'live' || r['Source'] === 'manual';
    });
    let n = 0;
    rows.forEach(function (r) {
      const car = VEHICLES.filter(function (v) { return v.name === r['Car']; })[0];
      const center = r['Reported at'] instanceof Date ? r['Reported at'] : new Date(r['Reported at']);
      if (!car || isNaN(center.getTime())) return;
      try {
        const ev = analyzeAt_(car, center, r['Code']);
        if (!ev) return;
        upsertRows_(TABS.TROUBLE.name, TABS.TROUBLE.key, [eventToRow_(car, ev, r['Source'], r['Notes'])]);
        n++;
      } catch (e) {
        logRun_('reanalyzeTroubleCodes', car.key, false, e);
      }
    });
    logRun_('reanalyzeTroubleCodes', null, true, 'Re-analyzed ' + n + ' of ' + rows.length + ' rows');
    return n;
  }, APP.ENTRY_LOCK_WAIT_MS);
}
