'use strict';
/**
 * DIMO simulator behind the UrlFetchApp fake. Answers auth, token exchange,
 * telemetry GraphQL and identity GraphQL from per-vehicle datasets.
 *
 * Telemetry semantics:
 *   - samples newer than the fake clock are invisible (moving env.now reveals them)
 *   - signals(): buckets of `interval` starting at `from`, over [from, to); only
 *     buckets where at least one requested signal has data are returned
 *   - a signal that is not in the dataset's `available` list -> {errors:[...]} with HTTP 200
 *   - a missing/expired/wrong-vehicle JWT -> {errors:[...]} with HTTP 200 (CONTRACT §6);
 *     set opts.dimo.jwtFailure = '401' (or env.dimo.jwtFailure) for an HTTP 401 instead
 */
const gql = require('./graphql');

const DEFAULTS = {
  clientId: '0x1111111111111111111111111111111111111111',
  domain: 'http://localhost:3000',
  nftAddress: '0xbA5738a18d83D41847dfFbDC6101d37C69c9B0cF',
  grantee: '0x1111111111111111111111111111111111111111',
  permissions: '0xc',
  devJwtTtlSec: 3600,
  vehicleJwtTtlSec: 600,
  challengeTtlSec: 300,
};

const IDENTITY_DEFAULTS = {
  1001: { make: 'Ford', model: 'Fusion', year: 2017 },
  1002: { make: 'Honda', model: 'HR-V', year: 2021 },
};

const FLOAT_AGGS = ['AVG', 'MED', 'MAX', 'MIN', 'RAND', 'FIRST', 'LAST'];
const STRING_AGGS = ['RAND', 'UNIQUE', 'TOP', 'FIRST', 'LAST'];
const KNOWN_STRING_SIGNALS = ['obdDTCList', 'obdFuelTypeName', 'powertrainType', 'vinVC', 'obdVIN'];

const COMMAND_PATH_RE = /\/(commands?|control|actions?)(\/|\?|$)|\/((doors?\/)?(un)?lock|frunk|trunk|horn|lights|ignition|charge\/(start|stop)|engine\/(start|stop)|remote-start)(\/|\?|$)/i;
const DIMO_HOST_RE = /\.dimo\.(zone|org|co)$/i;

function isoSec(ms) { return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z'); }
const b64url = (s) => Buffer.from(s).toString('base64url');

function parseInterval(s) {
  const str = String(s || '');
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g;
  const unit = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
  let total = 0;
  let consumed = 0;
  let m;
  while ((m = re.exec(str))) { total += Number(m[1]) * unit[m[2]]; consumed += m[0].length; }
  if (!str || consumed !== str.length || total <= 0) return null;
  return total;
}

function lowerBound(arr, ms) { // first index with arr[i].ms >= ms
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid].ms < ms) lo = mid + 1; else hi = mid; }
  return lo;
}

function createSimulator(h) {
  const cfg = Object.assign({}, DEFAULTS, h.opts.dimo || {});
  const rng = h.makeRng(h.seed ^ 0xd1a0);
  const datasets = new Map();
  const indexes = new WeakMap();
  const unavailable = new Set();
  const unshared = new Set();
  const identityOverrides = new Map();
  const challenges = new Map();
  const devTokens = new Map();
  const vehicleTokens = new Map();
  const queries = [];
  const state = { jwtFailure: cfg.jwtFailure === '401' ? '401' : 'errors' };

  const nowMs = () => h.clock.ms;
  const nowSec = () => Math.floor(h.clock.ms / 1000);
  const randHex = (n) => { let s = ''; for (let i = 0; i < n; i++) s += Math.floor(rng() * 16).toString(16); return s; };
  const randBytes = (n) => Buffer.from(Array.from({ length: n }, () => Math.floor(rng() * 256)));
  const jwt = (claims) => b64url(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: 'dimo-sim' })) + '.' +
    b64url(JSON.stringify(claims)) + '.' + randBytes(64).toString('base64url');
  const json = (code, body) => ({ code, body });
  const bad = (msg) => json(400, { code: 400, message: msg });

  // ------------------------------------------------------------ datasets
  function setDataset(tokenId, ds) { datasets.set(String(tokenId), ds); }
  function dataset(tokenId) { return datasets.get(String(tokenId)) || null; }

  function indexOf(ds) {
    let ix = indexes.get(ds);
    const fp = ds.samples.length + ':' + ds.available.length;
    if (ix && ix.fp === fp) return ix;
    const rows = ds.samples.map((s) => ({ ms: Date.parse(s.ts), s })).sort((a, b) => a.ms - b.ms);
    const bySignal = new Map();
    const isString = new Map();
    for (const row of rows) {
      for (const k of Object.keys(row.s)) {
        if (k === 'ts') continue;
        const v = row.s[k];
        if (v === null || v === undefined) continue;
        let list = bySignal.get(k);
        if (!list) { list = []; bySignal.set(k, list); }
        list.push(row);
        if (typeof v === 'string') isString.set(k, true);
      }
    }
    ix = { fp, rows, bySignal, isString };
    indexes.set(ds, ix);
    return ix;
  }

  const stringSignal = (ix, sig) => ix.isString.get(sig) === true || KNOWN_STRING_SIGNALS.includes(sig);

  /** {lastSeen, values:{sig:{timestamp, value}}} as the simulator sees it at the current clock. */
  function latest(tokenId, signals) {
    const ds = dataset(tokenId);
    if (!ds) return { lastSeen: null, values: {} };
    const ix = indexOf(ds);
    const cut = nowMs();
    const end = lowerBound(ix.rows, cut + 1);
    const lastSeen = end > 0 ? isoSec(ix.rows[end - 1].ms) : null;
    const values = {};
    for (const sig of signals || ds.available) {
      const list = ix.bySignal.get(sig) || [];
      const i = lowerBound(list, cut + 1) - 1;
      values[sig] = i >= 0 ? { timestamp: isoSec(list[i].ms), value: list[i].s[sig] } : null;
    }
    return { lastSeen, values };
  }

  function aggregate(values, agg, bucketIndex) {
    if (!values.length) return null;
    switch (agg) {
      case 'AVG': return values.reduce((a, b) => a + b, 0) / values.length;
      case 'MIN': return Math.min(...values);
      case 'MAX': return Math.max(...values);
      case 'MED': {
        const s = values.slice().sort((a, b) => a - b);
        const m = s.length >> 1;
        return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
      }
      case 'FIRST': return values[0];
      case 'LAST': return values[values.length - 1];
      case 'RAND': return values[bucketIndex % values.length];
      case 'TOP': {
        const counts = new Map();
        for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
        let best = null;
        let n = -1;
        for (const [v, c] of counts) if (c > n || (c === n && v > best)) { best = v; n = c; }
        return best;
      }
      case 'UNIQUE': return [...new Set(values)].join(',');
      default: return null;
    }
  }

  /** fields: [{alias, signal, agg}] -> [{timestamp, <alias>: value}] */
  function series(tokenId, fromIso, toIso, interval, fields) {
    const ds = dataset(tokenId);
    const w = typeof interval === 'number' ? interval : parseInterval(interval);
    const from = Date.parse(fromIso);
    const to = Math.min(Date.parse(toIso), nowMs() + 1);
    if (!ds || !(to > from)) return [];
    const ix = indexOf(ds);
    const buckets = new Map();
    for (let i = lowerBound(ix.rows, from); i < ix.rows.length && ix.rows[i].ms < to; i++) {
      const row = ix.rows[i];
      const k = Math.floor((row.ms - from) / w);
      let b = buckets.get(k);
      if (!b) { b = []; buckets.set(k, b); }
      b.push(row.s);
    }
    const out = [];
    for (const k of [...buckets.keys()].sort((a, b) => a - b)) {
      const samples = buckets.get(k);
      const o = { timestamp: isoSec(from + k * w) };
      let any = fields.length === 0;
      for (const f of fields) {
        const vals = [];
        for (const s of samples) { const v = s[f.signal]; if (v !== null && v !== undefined) vals.push(v); }
        const v = aggregate(vals, f.agg, k);
        if (v !== null) any = true;
        o[f.alias] = v;
      }
      if (any) out.push(o);
    }
    return out;
  }

  // ------------------------------------------------------------ identity
  function identityRecord(tokenId) {
    const id = Number(tokenId);
    const base = IDENTITY_DEFAULTS[id] || (dataset(id) ? { make: 'Test', model: 'Vehicle', year: 2020 } : null);
    const over = identityOverrides.get(id) || {};
    if (!base && !identityOverrides.has(id)) return null;
    const def = Object.assign({}, base, over.definition || {});
    const nodes = unshared.has(id) ? [] : (over.sacds || [{ grantee: cfg.grantee, permissions: cfg.permissions }]);
    return {
      tokenId: id,
      id: 'V_' + Buffer.from('vehicle:' + id).toString('base64url'),
      name: over.name || 'Simulated ' + def.model,
      mintedAt: '2024-03-01T12:00:00Z',
      owner: '0x' + '0'.repeat(39) + '1',
      definition: { id: (def.make + '_' + def.model + '_' + def.year).toLowerCase().replace(/[^a-z0-9_]/g, '-'), make: def.make, model: def.model, year: def.year },
      manufacturer: { tokenId: 1, name: def.make },
      sacds: () => ({
        totalCount: nodes.length,
        pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
        nodes: nodes.map((n) => Object.assign({ source: 'sim', createdAt: '2024-03-02T12:00:00Z', expiresAt: '2030-01-01T00:00:00Z', template: null }, n)),
      }),
    };
  }

  function resolveObject(obj, selection, variables, path, errors) {
    const out = {};
    for (const f of selection) {
      if (!gql.included(f, variables)) continue;
      const key = f.alias || f.name;
      if (f.name === '__typename') { out[key] = obj.__typename || 'Object'; continue; }
      if (!(f.name in obj)) { errors.push({ message: 'Cannot query field "' + f.name + '".', path: path.concat(key) }); continue; }
      let v = obj[f.name];
      if (typeof v === 'function') v = v(gql.argsOf(f, variables));
      out[key] = resolveValue(v, f, variables, path.concat(key), errors);
    }
    return out;
  }
  function resolveValue(v, f, variables, path, errors) {
    if (v === null || v === undefined) return null;
    if (Array.isArray(v)) return v.map((x, i) => resolveValue(x, f, variables, path.concat(i), errors));
    if (typeof v === 'object') {
      if (!f.selection) { errors.push({ message: 'Field "' + f.name + '" must have a selection of subfields.', path }); return null; }
      return resolveObject(v, f.selection, variables, path, errors);
    }
    if (f.selection) { errors.push({ message: 'Field "' + f.name + '" must not have a selection since it has no subfields.', path }); return null; }
    return v;
  }

  function identity(req) {
    const body = req.json;
    if (!body || typeof body.query !== 'string') return bad('expected a JSON body with a "query" string');
    let prep;
    try { prep = gql.prepare(body.query, body.variables, body.operationName); } catch (e) {
      return json(200, { errors: [{ message: e.message }], data: null });
    }
    queries.push({ api: 'identity', query: body.query, variables: body.variables || {}, at: h.isoNow() });
    const errors = [];
    const root = {
      __typename: 'Query',
      vehicle: (args) => {
        if (args.tokenId === undefined || args.tokenId === null) { errors.push({ message: 'argument "tokenId" is required' }); return null; }
        const rec = identityRecord(args.tokenId);
        if (!rec) errors.push({ message: 'No vehicle with token ID ' + args.tokenId + '.', path: ['vehicle'] });
        return rec;
      },
    };
    const data = resolveObject(root, prep.op.selection, prep.variables, [], errors);
    return json(200, errors.length ? { errors, data: null } : { data });
  }

  // ------------------------------------------------------------ telemetry
  function telemetry(req) {
    const body = req.json;
    if (!body || typeof body.query !== 'string') return bad('expected a JSON body with a "query" string');
    const unauth = (msg) => (state.jwtFailure === '401'
      ? json(401, { code: 401, message: msg })
      : json(200, { errors: [{ message: msg, extensions: { code: 'UNAUTHORIZED' } }], data: null }));

    let prep;
    try { prep = gql.prepare(body.query, body.variables, body.operationName); } catch (e) {
      return json(200, { errors: [{ message: e.message, extensions: { code: 'GRAPHQL_PARSE_FAILED' } }], data: null });
    }
    const top = prep.op.selection.filter((f) => gql.included(f, prep.variables));
    const tokenIds = [...new Set(top.filter((f) => f.name !== '__typename').map((f) => gql.argsOf(f, prep.variables).tokenId))];
    queries.push({
      api: 'telemetry', tokenIds, query: body.query, variables: body.variables || {}, at: h.isoNow(),
      fields: top.map((f) => ({ name: f.name, alias: f.alias, args: gql.argsOf(f, prep.variables), selection: (f.selection || []).map((s) => ({ alias: s.alias, name: s.name, args: gql.argsOf(s, prep.variables) })) })),
    });

    for (const t of tokenIds) if (unavailable.has(Number(t))) return json(500, { code: 500, message: 'telemetry backend unavailable' });

    const auth = req.header('Authorization');
    const m = /^Bearer\s+(\S+)$/.exec(auth || '');
    if (!m) return unauth('unauthorized: missing bearer token');
    const tok = vehicleTokens.get(m[1]);
    if (!tok) return unauth('unauthorized: invalid token');
    if (tok.exp <= nowSec()) return unauth('unauthorized: token is expired');

    const errors = [];
    const data = {};
    for (const f of top) {
      const key = f.alias || f.name;
      if (f.name === '__typename') { data[key] = 'Query'; continue; }
      const args = gql.argsOf(f, prep.variables);
      if (args.tokenId === undefined || args.tokenId === null) { errors.push({ message: 'argument "tokenId" is required', path: [key] }); continue; }
      if (!Number.isInteger(args.tokenId)) { errors.push({ message: 'tokenId must be an Int', path: [key] }); continue; }
      if (args.tokenId !== tok.tokenId) { errors.push({ message: 'unauthorized: token is for vehicle ' + tok.tokenId + ', not ' + args.tokenId, path: [key], extensions: { code: 'UNAUTHORIZED' } }); continue; }
      const ds = dataset(args.tokenId) || { available: [], samples: [] };
      const ix = indexOf(ds);
      const checkSignal = (s, path) => {
        if (!ds.available.includes(s.name)) {
          errors.push({ message: 'unknown signal "' + s.name + '": not in availableSignals for vehicle ' + args.tokenId, path, extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } });
          return false;
        }
        return true;
      };

      if (f.name === 'availableSignals') {
        if (f.selection) { errors.push({ message: 'availableSignals has no subfields', path: [key] }); continue; }
        data[key] = ds.available.slice();
      } else if (f.name === 'signalsLatest') {
        if (!f.selection) { errors.push({ message: 'signalsLatest must have a selection of subfields', path: [key] }); continue; }
        const wanted = f.selection.filter((s) => gql.included(s, prep.variables) && s.name !== 'lastSeen' && s.name !== '__typename');
        if (!wanted.every((s) => checkSignal(s, [key, s.alias || s.name]))) continue;
        const lt = latest(args.tokenId, wanted.map((s) => s.name));
        const out = {};
        for (const s of f.selection) {
          if (!gql.included(s, prep.variables)) continue;
          const k = s.alias || s.name;
          if (s.name === '__typename') { out[k] = 'SignalCollection'; continue; }
          if (s.name === 'lastSeen') { out[k] = lt.lastSeen; continue; }
          if (!s.selection) { errors.push({ message: 'Field "' + s.name + '" must have a selection of subfields.', path: [key, k] }); continue; }
          const v = lt.values[s.name];
          if (!v) { out[k] = null; continue; }
          const o = {};
          for (const sub of s.selection) {
            const sk = sub.alias || sub.name;
            if (sub.name === 'timestamp') o[sk] = v.timestamp;
            else if (sub.name === 'value') o[sk] = v.value;
            else if (sub.name === 'source') o[sk] = 'dimo-sim';
            else if (sub.name === '__typename') o[sk] = stringSignal(ix, s.name) ? 'SignalString' : 'SignalFloat';
            else errors.push({ message: 'Cannot query field "' + sub.name + '" on a signal.', path: [key, k, sk] });
          }
          out[k] = o;
        }
        data[key] = out;
      } else if (f.name === 'signals') {
        if (!f.selection) { errors.push({ message: 'signals must have a selection of subfields', path: [key] }); continue; }
        const w = parseInterval(args.interval);
        if (!w) { errors.push({ message: 'invalid interval "' + args.interval + '"', path: [key] }); continue; }
        const from = Date.parse(args.from);
        const to = Date.parse(args.to);
        if (!(from >= 0) || !(to >= 0)) { errors.push({ message: 'from and to must be RFC 3339 times', path: [key] }); continue; }
        if (!(to > from)) { errors.push({ message: 'from must be before to', path: [key] }); continue; }
        const fields = [];
        let tsKeys = [];
        let ok = true;
        for (const s of f.selection) {
          if (!gql.included(s, prep.variables)) continue;
          const k = s.alias || s.name;
          if (s.name === 'timestamp') { tsKeys.push(k); continue; }
          if (s.name === '__typename') continue;
          if (!checkSignal(s, [key, k])) { ok = false; continue; }
          if (s.selection) { errors.push({ message: 'Field "' + s.name + '" must not have a selection since it has no subfields.', path: [key, k] }); ok = false; continue; }
          const agg = gql.argsOf(s, prep.variables).agg;
          const allowed = stringSignal(ix, s.name) ? STRING_AGGS : FLOAT_AGGS;
          if (agg === undefined) { errors.push({ message: 'argument "agg" of field "' + s.name + '" is required', path: [key, k] }); ok = false; continue; }
          if (!allowed.includes(agg)) { errors.push({ message: 'invalid aggregation ' + agg + ' for ' + (allowed === STRING_AGGS ? 'string' : 'float') + ' signal "' + s.name + '"', path: [key, k] }); ok = false; continue; }
          fields.push({ alias: k, signal: s.name, agg });
        }
        if (!ok) continue;
        const rows = series(args.tokenId, args.from, args.to, w, fields);
        data[key] = rows.map((r) => {
          const o = {};
          for (const s of f.selection) {
            if (!gql.included(s, prep.variables)) continue;
            const k = s.alias || s.name;
            if (s.name === '__typename') o[k] = 'SignalAggregations';
            else if (tsKeys.includes(k)) o[k] = r.timestamp;
            else o[k] = r[k];
          }
          return o;
        });
      } else {
        errors.push({ message: 'Cannot query field "' + f.name + '" on type "Query".', path: [key], extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } });
      }
    }
    return json(200, errors.length ? { errors, data: null } : { data });
  }

  // ------------------------------------------------------------ auth + exchange
  function generateChallenge(req) {
    if (!/x-www-form-urlencoded/i.test(req.contentType || '')) return bad('content type must be application/x-www-form-urlencoded');
    const f = req.form || {};
    const missing = ['client_id', 'domain', 'scope', 'response_type', 'address'].filter((k) => !(k in f));
    if (missing.length) return bad('missing field(s): ' + missing.join(', '));
    if (f.client_id.toLowerCase() !== cfg.clientId.toLowerCase()) return bad('unknown client_id');
    if (f.domain !== cfg.domain) return bad('domain is not registered for this client_id');
    if (f.scope !== 'openid email') return bad('scope must be "openid email"');
    if (f.response_type !== 'code') return bad('response_type must be "code"');
    if (!/^0x[0-9a-fA-F]{40}$/.test(f.address) || f.address.toLowerCase() !== f.client_id.toLowerCase()) return bad('address must be the client_id');
    const state = 'st_' + randHex(24);
    const challenge = f.domain.replace(/^https?:\/\//, '') + ' wants you to sign in with your Ethereum account:\n' + f.address +
      '\n\nSign in to DIMO (simulated)\n\nURI: ' + f.domain + '\nVersion: 1\nChain ID: 137\nNonce: ' + randHex(16) +
      '\nIssued At: ' + isoSec(nowMs());
    challenges.set(state, { challenge, clientId: f.client_id, domain: f.domain, address: f.address, exp: nowSec() + cfg.challengeTtlSec, used: false });
    return json(200, { challenge, state });
  }

  function submitChallenge(req) {
    if (!/x-www-form-urlencoded/i.test(req.contentType || '')) return bad('content type must be application/x-www-form-urlencoded');
    const f = req.form || {};
    const missing = ['client_id', 'domain', 'state', 'signature', 'grant_type'].filter((k) => !(k in f));
    if (missing.length) return bad('missing field(s): ' + missing.join(', '));
    const ch = challenges.get(f.state);
    if (!ch) return bad('unknown state');
    if (ch.used) return bad('state already used');
    if (ch.exp <= nowSec()) return bad('challenge expired');
    if (f.client_id.toLowerCase() !== ch.clientId.toLowerCase() || f.domain !== ch.domain) return bad('client_id/domain do not match the challenge');
    if (!/^0x[0-9a-f]{130}$/i.test(f.signature)) return bad('signature must be 0x + 130 hex characters');
    if (f.grant_type !== 'authorization_code') return bad('grant_type must be authorization_code');
    if (typeof cfg.verifySignature === 'function' && !cfg.verifySignature(ch.challenge, f.signature, ch.address)) return bad('signature does not match address');
    ch.used = true;
    const token = issueDevJwt({ clientId: f.client_id });
    return json(200, { access_token: token, token_type: 'Bearer', expires_in: cfg.devJwtTtlSec });
  }

  function issueDevJwt(o) {
    const opts = o || {};
    const iat = nowSec();
    const exp = iat + (opts.ttlSec === undefined ? cfg.devJwtTtlSec : opts.ttlSec);
    const token = jwt({ iss: 'https://auth.dimo.zone', sub: opts.clientId || cfg.clientId, aud: 'dimo.zone', iat, exp, ethereum_address: opts.clientId || cfg.clientId });
    devTokens.set(token, { exp });
    return token;
  }

  function issueVehicleJwt(tokenId, o) {
    const opts = o || {};
    const iat = nowSec();
    const exp = iat + (opts.ttlSec === undefined ? cfg.vehicleJwtTtlSec : opts.ttlSec);
    const token = jwt({
      iss: 'https://token-exchange-api.dimo.zone', aud: ['dimo.zone'], sub: cfg.nftAddress + '_' + tokenId,
      contract_address: cfg.nftAddress, token_id: Number(tokenId), privilege_ids: [1], iat, exp,
    });
    vehicleTokens.set(token, { tokenId: Number(tokenId), exp });
    return token;
  }

  function exchange(req) {
    const m = /^Bearer\s+(\S+)$/.exec(req.header('Authorization') || '');
    const dev = m && devTokens.get(m[1]);
    if (!dev) return json(401, { code: 401, message: 'invalid or missing developer token' });
    if (dev.exp <= nowSec()) return json(401, { code: 401, message: 'developer token is expired' });
    if (!/application\/json/i.test(req.contentType || '')) return bad('content type must be application/json');
    const b = req.json;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return bad('body must be a JSON object');
    const keys = Object.keys(b).sort().join(',');
    if (keys !== 'nftContractAddress,privileges,tokenId') return bad('body must be exactly {nftContractAddress, privileges, tokenId}; got {' + Object.keys(b).join(', ') + '}');
    if (typeof b.nftContractAddress !== 'string' || b.nftContractAddress.toLowerCase() !== cfg.nftAddress.toLowerCase()) return bad('unknown nftContractAddress');
    if (typeof b.tokenId !== 'number' || !Number.isInteger(b.tokenId)) return bad('tokenId must be an integer number');
    if (!Array.isArray(b.privileges) || !b.privileges.every((p) => Number.isInteger(p))) return bad('privileges must be an array of integers');
    if (b.privileges.length !== 1 || b.privileges[0] !== 1) {
      h.violations.push({ at: h.isoNow(), reason: 'privileges other than [1] requested', url: req.url, method: req.method, privileges: b.privileges.slice(), tokenId: b.tokenId });
      return json(403, { code: 403, message: 'requested privileges are not allowed' });
    }
    if (!identityRecord(b.tokenId)) return json(404, { code: 404, message: 'vehicle ' + b.tokenId + ' not found' });
    if (unshared.has(b.tokenId)) return json(403, { code: 403, message: 'developer license does not have privilege 1 on vehicle ' + b.tokenId });
    return json(200, { token: issueVehicleJwt(b.tokenId) });
  }

  // ------------------------------------------------------------ routing
  function screen(req) {
    const hay = req.url + '\n' + (req.payload || '');
    if (/location/i.test(hay)) return { reason: 'location data requested' };
    let path = '';
    try { path = new URL(req.url).pathname; } catch (e) { path = req.url; }
    if (COMMAND_PATH_RE.test(path)) return { reason: 'command/control endpoint' };
    const q = req.json && typeof req.json.query === 'string' ? req.json.query : '';
    if (/(^|[\s{}])(mutation|subscription)\b/.test(q)) return { reason: 'GraphQL mutation/subscription' };
    return null;
  }

  function handle(req) {
    let u;
    try { u = new URL(req.url); } catch (e) { return null; }
    if (!DIMO_HOST_RE.test(u.hostname)) return null;
    const path = u.pathname.replace(/\/+$/, '');
    const route = u.hostname + path;
    const table = {
      'auth.dimo.zone/auth/web3/generate_challenge': generateChallenge,
      'auth.dimo.zone/auth/web3/submit_challenge': submitChallenge,
      'token-exchange-api.dimo.zone/v1/tokens/exchange': exchange,
      'telemetry-api.dimo.zone/query': telemetry,
      'identity-api.dimo.zone/query': identity,
    };
    const fn = table[route];
    if (!fn) return null;
    if (req.method !== 'POST') return json(405, { code: 405, message: 'method not allowed' });
    return fn(req);
  }

  const api = {
    config: Object.freeze(Object.assign({}, cfg)),
    get jwtFailure() { return state.jwtFailure; },
    set jwtFailure(v) { state.jwtFailure = v === '401' ? '401' : 'errors'; },
    dataset,
    setDataset,
    setUnavailable(tokenId, on) { if (on === false) unavailable.delete(Number(tokenId)); else unavailable.add(Number(tokenId)); },
    setShared(tokenId, on) { if (on === false) unshared.add(Number(tokenId)); else unshared.delete(Number(tokenId)); },
    /** patch: {definition:{make, model, year}, sacds:[{grantee, permissions}], name} */
    setIdentity(tokenId, patch) { identityOverrides.set(Number(tokenId), patch || {}); },
    issueDevJwt,
    issueVehicleJwt,
    tokens() {
      return {
        dev: [...devTokens].map(([token, t]) => ({ token, exp: t.exp })),
        vehicle: [...vehicleTokens].map(([token, t]) => ({ token, tokenId: t.tokenId, exp: t.exp })),
      };
    },
    queries,
    latest,
    series(tokenId, fromIso, toIso, interval, fields) { return series(tokenId, fromIso, toIso, interval, fields); },
    parseInterval,
  };

  return { screen, handle, api, setDataset };
}

module.exports = { createSimulator, parseInterval, DEFAULTS };
