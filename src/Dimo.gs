/**
 * Dimo.gs (WS-D): DIMO Telemetry and Identity GraphQL client.
 *
 * Read-only queries only. Every telemetry query filters requested signals by
 * availableSignals (cached daily in the Signals tab via signalsFor_).
 * Never logs or echoes JWTs or Authorization headers.
 *
 * Private helpers use the `dimo` prefix to avoid global scope collisions.
 */

/** Safe GraphQL field/signal identifier check. */
var DIMO_IDENT_RE_ = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Format GraphQL errors array into a concise scrubbed message. */
function dimoErrMsg_(errors) {
  var parts = (errors || []).map(function (e) {
    return e && e.message ? String(e.message) : JSON.stringify(e);
  });
  return authScrub_(parts.join('; ')) || 'unknown GraphQL error';
}

/** True when a GraphQL errors entry indicates an expired/invalid/unauthorized vehicle JWT. */
function dimoIsAuthErrors_(errors) {
  return (errors || []).some(function (e) {
    var msg = e && e.message ? String(e.message) : '';
    return /unauthorized|token|expired/i.test(msg);
  });
}

/**
 * Execute a GraphQL query against DIMO Telemetry API with the vehicle JWT.
 * Throws DimoError when `errors` is present (even on HTTP 200).
 * On HTTP 401 or a GraphQL auth error (message mentioning unauthorized/token/expired),
 * invalidates the cached vehicle JWT and retries once.
 */
function gql_(tokenId, query, variables) {
  var id = Number(tokenId);
  var body = JSON.stringify({ query: String(query), variables: variables || {} });
  var retried = false;

  for (;;) {
    var jwt = getVehicleJwt_(id);
    var res;
    try {
      res = httpJson_(DIMO.TELEMETRY_URL, {
        method: 'post',
        contentType: 'application/json',
        headers: { Authorization: 'Bearer ' + jwt },
        payload: body,
      });
    } catch (e) {
      if (e instanceof DimoError && e.status === 401 && !retried) {
        retried = true;
        invalidateVehicleJwt_(id);
        continue;
      }
      throw e;
    }

    if (res && res.errors && res.errors.length) {
      if (!retried && dimoIsAuthErrors_(res.errors)) {
        retried = true;
        invalidateVehicleJwt_(id);
        continue;
      }
      throw new DimoError(
        'DIMO Telemetry error for vehicle ' + id + ': ' + dimoErrMsg_(res.errors),
        200,
        authScrub_(JSON.stringify(res.errors))
      );
    }
    if (!res || !res.data) {
      throw new DimoError('DIMO Telemetry returned no data for vehicle ' + id, 200, null);
    }
    return res.data;
  }
}

/**
 * Execute a public GraphQL query against the DIMO Identity API (no auth).
 */
function identityGql_(query, variables) {
  var res = httpJson_(DIMO.IDENTITY_URL, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ query: String(query), variables: variables || {} }),
  });
  if (res && res.errors && res.errors.length) {
    throw new DimoError(
      'DIMO Identity error: ' + dimoErrMsg_(res.errors),
      200,
      authScrub_(JSON.stringify(res.errors))
    );
  }
  if (!res || !res.data) {
    throw new DimoError('DIMO Identity returned no data', 200, null);
  }
  return res.data;
}

/** False for any location signal: this project never requests location data. */
function dimoAllowedSignal_(name) {
  return !/^currentLoc/.test(String(name));   // DIMO's position family: currentLoc*
}

/** Live call returning sorted signal names supported by this vehicle. */
function availableSignals_(tokenId) {
  var id = Number(tokenId);
  var data = gql_(id, 'query ($id: Int!) { availableSignals(tokenId: $id) }', { id: id });
  var list = data && Array.isArray(data.availableSignals) ? data.availableSignals.slice() : [];
  // DIMO lists location signals even when only non-location data is shared. They are never
  // queried; drop them here so nothing downstream (or the Signals tab) ever sees them.
  return list.filter(dimoAllowedSignal_).sort();
}

/** Parse timestamp from a sheet cell (Date or ISO string) to epoch ms, or NaN. */
function dimoToMs_(v) {
  if (v === null || v === undefined || v === '') return NaN;
  if (Object.prototype.toString.call(v) === '[object Date]') return v.getTime();
  return Date.parse(String(v));
}

/**
 * Available signals for `car`, served from the Signals tab when checked within
 * SCHEDULE.SIGNALS_REFRESH_HOURS, otherwise refreshed from DIMO and persisted.
 */
function signalsFor_(car) {
  var target = (typeof car === 'object' && car !== null) ? car : vehicleByToken_(car);
  if (!target) return availableSignals_(car);

  var maxAgeMs = SCHEDULE.SIGNALS_REFRESH_HOURS * 3600000;
  var existingRows = readRows_(TABS.SIGNALS.name).filter(function (r) {
    return r['Car'] === target.name || String(r['Token ID']) === String(target.tokenId);
  });

  var newestMs = -Infinity;
  var prevBySignal = {};
  existingRows.forEach(function (r) {
    var sig = String(r['Signal'] || '');
    if (sig) {
      prevBySignal[sig] = {
        val: r['Last value'] === '' ? null : r['Last value'],
        ts: r['Last timestamp'] === '' ? null : r['Last timestamp'],
      };
    }
    var ms = dimoToMs_(r['Checked at']);
    if (isFinite(ms) && ms > newestMs) newestMs = ms;
  });

  if (existingRows.length && isFinite(newestMs) && (Date.now() - newestMs) < maxAgeMs) {
    return existingRows.map(function (r) { return String(r['Signal']); }).filter(Boolean)
      .filter(dimoAllowedSignal_).sort();
  }

  var sigs = availableSignals_(target.tokenId);
  var now = new Date();
  if (sigs.length) {
    var upsertList = sigs.map(function (sig) {
      var prev = prevBySignal[sig];
      return {
        'Car': target.name,
        'Token ID': target.tokenId,
        'Signal': sig,
        'Last value': prev ? prev.val : null,
        'Last timestamp': prev ? prev.ts : null,
        'Checked at': now,
      };
    });
    upsertRows_(TABS.SIGNALS.name, TABS.SIGNALS.key, upsertList);
  }
  return sigs;
}

/** Available signals for a tokenId, using the Signals tab cache for known vehicles. */
function dimoAvailableForToken_(tokenId) {
  var car = vehicleByToken_(tokenId);
  return car ? signalsFor_(car) : availableSignals_(tokenId);
}

/**
 * Latest telemetry values for `tokenId`, filtered by availableSignals.
 * -> { lastSeen: Date|null, values: { [signal]: { value, timestamp: Date|null } } }
 */
function latest_(tokenId, signalNames) {
  var id = Number(tokenId);
  var avail = dimoAvailableForToken_(id);
  var availSet = {};
  avail.forEach(function (s) { availSet[s] = true; });

  var requested = (signalNames || []).filter(function (s) {
    return DIMO_IDENT_RE_.test(String(s)) && availSet[s];
  });
  // De-duplicate requested signals.
  var seen = {};
  var sigs = [];
  requested.forEach(function (s) {
    if (!seen[s]) { seen[s] = true; sigs.push(s); }
  });

  var selection = ['lastSeen'].concat(sigs.map(function (s) {
    return s + ' { timestamp value }';
  }));
  var query = 'query ($id: Int!) { signalsLatest(tokenId: $id) { ' + selection.join(' ') + ' } }';
  var data = gql_(id, query, { id: id });
  var sl = data && data.signalsLatest ? data.signalsLatest : {};

  var lastSeen = sl.lastSeen ? new Date(sl.lastSeen) : null;
  if (lastSeen && isNaN(lastSeen.getTime())) lastSeen = null;

  var values = {};
  sigs.forEach(function (s) {
    var entry = sl[s];
    if (!entry || entry.value === null || entry.value === undefined) return;
    var ts = entry.timestamp ? new Date(entry.timestamp) : null;
    if (ts && isNaN(ts.getTime())) ts = null;
    values[s] = { value: entry.value, timestamp: ts };
  });

  return { lastSeen: lastSeen, values: values };
}

/**
 * Time series query for `tokenId` over [fromIso, toIso) at `interval`.
 * fields = [{ alias, signal, agg }], filtered by availableSignals.
 * -> [{ ts: Date, <alias>: number|string|null }], ascending by ts.
 */
function series_(tokenId, fromIso, toIso, interval, fields) {
  var id = Number(tokenId);
  var avail = dimoAvailableForToken_(id);
  var availSet = {};
  avail.forEach(function (s) { availSet[s] = true; });

  var validFields = (fields || []).filter(function (f) {
    return f && availSet[f.signal] &&
      DIMO_IDENT_RE_.test(String(f.alias)) &&
      DIMO_IDENT_RE_.test(String(f.signal)) &&
      DIMO_IDENT_RE_.test(String(f.agg));
  });
  if (!validFields.length) return [];

  var fromStr = Object.prototype.toString.call(fromIso) === '[object Date]' ? fromIso.toISOString() : String(fromIso);
  var toStr = Object.prototype.toString.call(toIso) === '[object Date]' ? toIso.toISOString() : String(toIso);

  var fieldLines = validFields.map(function (f) {
    return f.alias + ': ' + f.signal + '(agg: ' + f.agg + ')';
  });
  var query = 'query ($id: Int!, $from: Time!, $to: Time!, $interval: String!) { ' +
    'signals(tokenId: $id, from: $from, to: $to, interval: $interval) { timestamp ' +
    fieldLines.join(' ') + ' } }';

  var data = gql_(id, query, {
    id: id,
    from: fromStr,
    to: toStr,
    interval: String(interval),
  });
  var raw = data && Array.isArray(data.signals) ? data.signals : [];

  var out = [];
  raw.forEach(function (r) {
    if (!r || !r.timestamp) return;
    var ts = new Date(r.timestamp);
    if (isNaN(ts.getTime())) return;
    var row = { ts: ts };
    validFields.forEach(function (f) {
      var v = r[f.alias];
      row[f.alias] = v === undefined ? null : v;
    });
    out.push(row);
  });

  out.sort(function (a, b) { return a.ts.getTime() - b.ts.getTime(); });
  return out;
}
