/**
 * Backfill.gs (WS-F): resumable historical telemetry backfill.
 *
 * Walks backward per car in 7-day chunks of 1h data until BACKFILL.EMPTY_CHUNKS_TO_STOP
 * consecutive empty chunks or BACKFILL.HARD_STOP_ISO (2025-01-01T00:00:00Z).
 * Persists cursor to Script Properties after each chunk, stops cleanly at
 * BACKFILL.MAX_RUNTIME_MS (4.5 min), and deletes its own trigger once every car finishes.
 *
 * Private helpers use the `bf` prefix to avoid global scope collisions.
 */

/** Delete all triggers targeting backfillStep. */
function bfDeleteTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'backfillStep') ScriptApp.deleteTrigger(t);
  });
}

/**
 * Reset per-car cursors, mark BACKFILL_DONE='false', and ensure the 5-min
 * backfillStep trigger is installed (at most once).
 */
function startBackfill_() {
  var props = PropertiesService.getScriptProperties();
  VEHICLES.forEach(function (car) {
    props.deleteProperty(PROP.backfillCursor(car.tokenId));
  });
  props.setProperty(PROP.BACKFILL_DONE, 'false');

  var exists = ScriptApp.getProjectTriggers().some(function (t) {
    return t.getHandlerFunction() === 'backfillStep';
  });
  if (!exists) {
    ScriptApp.newTrigger('backfillStep')
      .timeBased()
      .everyMinutes(SCHEDULE.BACKFILL_EVERY_MIN)
      .create();
  }
}

/** Load or initialize a car's backfill cursor. */
function bfLoadCursor_(props, car, defaultToIso) {
  var raw = props.getProperty(PROP.backfillCursor(car.tokenId));
  if (raw) {
    try {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (e) { /* re-initialize corrupt cursor */ }
  }
  return {
    toIso: defaultToIso,
    emptyCount: 0,
    done: false,
    earliestIso: null,
  };
}

/** Find the earliest History row for `carName` at or after `afterMs` with a numeric odometer. */
function bfEarliestLaterRow_(carName, afterMs) {
  var rows = readRows_(TABS.HISTORY.name);
  var bestMs = Infinity;
  var bestRow = null;
  rows.forEach(function (r) {
    if (r['Car'] !== carName || !isNum_(r['Odometer (mi)'])) return;
    var hr = r['Hour'];
    var ms = Object.prototype.toString.call(hr) === '[object Date]' ? hr.getTime() : Date.parse(String(hr));
    if (isFinite(ms) && ms >= afterMs && ms < bestMs) {
      bestMs = ms;
      bestRow = r;
    }
  });
  return bestRow;
}

/**
 * Probes backward from `beforeMs` to the hard stop in BACKFILL.PROBE_DAYS windows at a
 * daily interval, using one signal. Returns the ISO end of the newest older day with
 * data (where the hourly walk should resume), or null when nothing older exists.
 */
function bfProbeOlder_(car, fields, hardStopMs, beforeMs) {
  if (!fields || !fields.length) return null;
  var probe = fields.filter(function (f) { return f.alias === 'odoLast'; })[0] || fields[0];
  var windowMs = BACKFILL.PROBE_DAYS * 86400000;
  for (var to = beforeMs; to > hardStopMs; to -= windowMs) {
    var from = Math.max(hardStopMs, to - windowMs);
    var rows = series_(car.tokenId, new Date(from).toISOString(), new Date(to).toISOString(), '24h', [probe]);
    if (rows.length) {
      var lastMs = rows[rows.length - 1].ts.getTime();
      var resumeMs = Math.min(beforeMs, lastMs + 86400000);
      logRun_('backfillStep', car.key, true, 'Gap in data before ' + new Date(beforeMs).toISOString() +
        '; older data found, resuming from ' + new Date(resumeMs).toISOString());
      return new Date(resumeMs).toISOString();
    }
  }
  return null;
}

/** ENTRY (manual): walk the whole history again (idempotent upserts), e.g. after a conversion fix. */
function restartBackfill() {
  startBackfill_();
  logRun_('restartBackfill', null, true, 'Backfill restarted; it runs every ' + SCHEDULE.BACKFILL_EVERY_MIN +
    ' min until done (see the Log).');
  return 'Backfill restarted.';
}

/** Fetch and upsert one 7-day chunk for `car`, mutating `cursor`. */
function bfProcessChunk_(car, cursor, hardStopMs) {
  var toMs = Date.parse(cursor.toIso);
  if (!isFinite(toMs) || toMs <= hardStopMs) {
    cursor.done = true;
    return;
  }

  var chunkMs = BACKFILL.CHUNK_DAYS * 86400000;
  var fromMs = Math.max(hardStopMs, toMs - chunkMs);
  var avail = signalsFor_(car);
  var fields = historyFields_(avail);

  var sRows = fields.length
    ? series_(car.tokenId, new Date(fromMs).toISOString(), new Date(toMs).toISOString(), BACKFILL.INTERVAL, fields)
    : [];

  if (!sRows.length) {
    cursor.emptyCount = (cursor.emptyCount || 0) + 1;
    cursor.toIso = new Date(fromMs).toISOString();
    if (cursor.emptyCount >= BACKFILL.EMPTY_CHUNKS_TO_STOP || fromMs <= hardStopMs) {
      // Before giving up, look further back at a coarse interval: a car parked (or a
      // dongle unplugged) for a few weeks must not cut its history short.
      var resumeIso = fromMs > hardStopMs ? bfProbeOlder_(car, fields, hardStopMs, fromMs) : null;
      if (resumeIso) {
        cursor.toIso = resumeIso;
        cursor.emptyCount = 0;
      } else {
        cursor.done = true;
      }
    }
    return;
  }

  cursor.emptyCount = 0;
  var firstIso = sRows[0].ts.toISOString();
  if (!cursor.earliestIso || Date.parse(firstIso) < Date.parse(cursor.earliestIso)) {
    cursor.earliestIso = firstIso;
  }

  var hRows = seriesToHistoryRows_(car, sRows, null);

  // Stitch the boundary: recompute the later chunk's first hour using this chunk's last odometer.
  var chunkLastOdo = null;
  for (var i = hRows.length - 1; i >= 0; i--) {
    if (isNum_(hRows[i]['Odometer (mi)'])) {
      chunkLastOdo = Number(hRows[i]['Odometer (mi)']);
      break;
    }
  }
  if (chunkLastOdo !== null) {
    var laterFirst = bfEarliestLaterRow_(car.name, toMs);
    if (laterFirst) {
      var boundaryMiles = Math.max(0, round_(Number(laterFirst['Odometer (mi)']) - chunkLastOdo, DP.mi));
      if (laterFirst['Miles this hour'] !== boundaryMiles) {
        laterFirst['Miles this hour'] = boundaryMiles;
        hRows.push(laterFirst);
      }
    }
  }

  if (hRows.length) upsertRows_(TABS.HISTORY.name, TABS.HISTORY.key, hRows);

  cursor.toIso = new Date(fromMs).toISOString();
  if (fromMs <= hardStopMs) cursor.done = true;
}

/**
 * ENTRY (5-min trigger). Walks backward across all cars within the 4.5-min
 * budget, saving cursors after every chunk.
 */
function backfillStep() {
  return withScriptLock_('backfillStep', function () {
    var props = PropertiesService.getScriptProperties();
    if (props.getProperty(PROP.BACKFILL_DONE) === 'true') {
      bfDeleteTriggers_();
      noteRunOutcome_('backfillStep', true, 'already done');
      return true;
    }

    ensureTabs_();
    var startMs = Date.now();
    var now = new Date(startMs);
    var defaultToIso = new Date(Date.UTC(
      now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), 0, 0, 0
    )).toISOString();
    var hardStopMs = Date.parse(BACKFILL.HARD_STOP_ISO);

    var cursors = {};
    VEHICLES.forEach(function (car) {
      cursors[car.tokenId] = bfLoadCursor_(props, car, defaultToIso);
    });

    var allOk = true;
    var lastErr = null;
    var failedThisRun = {};

    while (Date.now() - startMs < BACKFILL.MAX_RUNTIME_MS) {
      var progressed = false;
      for (var i = 0; i < VEHICLES.length; i++) {
        if (Date.now() - startMs >= BACKFILL.MAX_RUNTIME_MS) break;
        var car = VEHICLES[i];
        var cursor = cursors[car.tokenId];
        if (cursor.done || failedThisRun[car.tokenId]) continue;

        progressed = true;
        try {
          bfProcessChunk_(car, cursor, hardStopMs);
          props.setProperty(PROP.backfillCursor(car.tokenId), JSON.stringify(cursor));
        } catch (e) {
          allOk = false;
          lastErr = e;
          failedThisRun[car.tokenId] = true;
          logRun_('backfillStep', car.key, false, e);
        }
      }
      if (!progressed) break;
    }

    var allDone = VEHICLES.every(function (car) { return !!cursors[car.tokenId].done; });
    if (allDone) {
      props.setProperty(PROP.BACKFILL_DONE, 'true');
      bfDeleteTriggers_();
      VEHICLES.forEach(function (car) {
        try {
          rebuildDaily_(car);
        } catch (e) {
          allOk = false;
          lastErr = e;
          logRun_('backfillStep', car.key, false, e);
        }
        var earliest = cursors[car.tokenId].earliestIso;
        logRun_('backfillStep', car.key, true, 'Backfill complete; earliest data: ' + (earliest || 'none'));
      });
    } else if (Date.now() - startMs >= BACKFILL.MAX_RUNTIME_MS) {
      logRun_('backfillStep', null, true, 'Paused at 4.5-min time budget; will resume on next trigger.');
    }

    noteRunOutcome_('backfillStep', allOk, lastErr);
    return allDone;
  });
}
