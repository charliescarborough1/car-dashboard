'use strict';
/**
 * WS-A auth tests: src/Auth.gs against minimal inline Apps Script fakes.
 *
 * Self-contained on purpose (the shared tests/harness/ is built in parallel):
 * loads src/Config.gs, src/Crypto.gs and src/Auth.gs as classic scripts into one
 * fresh `vm` context with fakes for UrlFetchApp, PropertiesService, CacheService,
 * Utilities, Logger and console. No `crypto`, `TextEncoder` or `require` in the VM.
 *
 * The fake DIMO auth server checks the submitted signature by recovering the
 * signer's address (host-side @noble/secp256k1), so a wrong signature fails.
 * Every key is a fresh random throwaway key.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const nodeCrypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const SRC = (f) => fs.readFileSync(path.join(ROOT, 'src', f), 'utf8');
const T0 = Date.parse('2026-12-13T15:00:00Z');

const CLIENT_ID = '0x1111111111111111111111111111111111111111';
const NFT = '0xbA5738a18d83D41847dfFbDC6101d37C69c9B0cF';
const AUTH = 'https://auth.dimo.zone';
const GEN_URL = AUTH + '/auth/web3/generate_challenge';
const SUBMIT_URL = AUTH + '/auth/web3/submit_challenge';
const EXCHANGE_URL = 'https://token-exchange-api.dimo.zone/v1/tokens/exchange';
const IDENTITY_URL = 'https://identity-api.dimo.zone/query';
const FORM = 'application/x-www-form-urlencoded';

// Exact generate_challenge body: Python urllib.parse.urlencode output, as sent by dimo-python-sdk 1.8.0.
const EXPECTED_GEN_BODY =
  'client_id=0x1111111111111111111111111111111111111111&domain=http%3A%2F%2Flocalhost%3A3000' +
  '&scope=openid+email&response_type=code&address=0x1111111111111111111111111111111111111111';
// A state with reserved characters; expected encoding produced by Python urlencode.
const TRICKY_STATE = 'st/ate+1 =x&y~é!';
const TRICKY_STATE_ENC = 'st%2Fate%2B1+%3Dx%26y~%C3%A9%21';

let secp;
let keccak_256;
test.before(async () => {
  secp = await import('@noble/secp256k1');
  ({ keccak_256 } = await import('@noble/hashes/sha3.js'));
});

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
function makeJwt(claims) {
  return b64url({ alg: 'ES256', typ: 'JWT' }) + '.' + b64url(claims) + '.' +
    nodeCrypto.randomBytes(48).toString('base64url');
}

function randomKeyHex() {
  for (;;) {
    const k = nodeCrypto.randomBytes(32);
    const n = BigInt('0x' + k.toString('hex'));
    if (n > 0n && n < 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n) return k.toString('hex');
  }
}

function addressOfPub(pub65) {
  return '0x' + Buffer.from(keccak_256(pub65.subarray(1)).subarray(12)).toString('hex');
}

/** Recover the signer address from an EIP-191 signature (0x r‖s‖v). */
function recoverPersonal(message, sigHex) {
  const msg = Buffer.from(message, 'utf8');
  const hash = keccak_256(Buffer.concat([Buffer.from('\x19Ethereum Signed Message:\n' + msg.length, 'utf8'), msg]));
  const raw = Buffer.from(sigHex.slice(2), 'hex');
  const v = raw[64];
  const recovered = Buffer.concat([Buffer.from([v - 27]), raw.subarray(0, 64)]);
  return addressOfPub(secp.recoverPublicKey(recovered, hash, { prehash: false, isCompressed: false }));
}

function parseForm(body) {
  return Object.fromEntries(body.split('&').map((kv) => {
    const [k, v] = kv.split('=');
    return [decodeURIComponent(k.replace(/\+/g, ' ')), decodeURIComponent(v.replace(/\+/g, ' '))];
  }));
}

/**
 * Builds a VM with Config.gs + Crypto.gs + Auth.gs and Apps Script fakes.
 * opts.key: hex private key stored in DIMO_API_KEY (null = missing).
 */
function makeEnv(opts = {}) {
  const key = opts.key === undefined ? randomKeyHex() : opts.key;
  let signerAddress = null;
  try {
    signerAddress = addressOfPub(secp.getPublicKey(Buffer.from(key.replace(/^0x/, ''), 'hex'), false));
  } catch (e) { /* missing or deliberately malformed key */ }
  const env = {
    key,
    now: T0,
    props: new Map(key === null ? [] : [['DIMO_API_KEY', key]]),
    cache: new Map(), // key -> {value, expiresAt}
    fetchLog: [],
    sleeps: [],
    logs: [],
    failQueue: [], // {match, code, body, times}
    overrides: [], // {match, fn}
    issuedDevJwts: new Set(),
    revokedDevJwts: new Set(),
    challenges: new Map(), // state -> challenge
    challengeText: 'localhost:3000 wants you to sign in with your Ethereum account:\n' + CLIENT_ID +
      '\n\nNonce: ' + nodeCrypto.randomBytes(6).toString('hex') + '\nIssued: ✓ ünïcode',
    stateValue: TRICKY_STATE,
    sacdNodes: [{ grantee: CLIENT_ID.toLowerCase(), permissions: '0xc' }],
    devJwtTtlS: 3600,
    counts: { gen: 0, submit: 0, exchange: 0, identity: 0 },
  };

  env.failNext = (match, code, times = 1, body) =>
    env.failQueue.push({ match, code, times, body: body === undefined ? JSON.stringify({ message: 'fail ' + code }) : body });
  env.route = (match, fn) => env.overrides.unshift({ match, fn });
  env.calls = (url) => env.fetchLog.filter((r) => r.url === url);

  function server(req) {
    for (const f of env.failQueue) {
      if (f.times > 0 && req.url.includes(f.match)) {
        f.times--;
        return { code: f.code, body: f.body };
      }
    }
    for (const o of env.overrides) if (req.url.includes(o.match)) {
      const r = o.fn(req);
      if (r) return r;
    }
    if (req.url === GEN_URL) {
      env.counts.gen++;
      const f = parseForm(req.payload);
      if (f.client_id !== CLIENT_ID || f.address !== CLIENT_ID || f.scope !== 'openid email') return { code: 400, body: '{"message":"bad form"}' };
      env.challenges.set(env.stateValue, env.challengeText);
      return { code: 200, body: JSON.stringify({ challenge: env.challengeText, state: env.stateValue }) };
    }
    if (req.url === SUBMIT_URL) {
      env.counts.submit++;
      const f = parseForm(req.payload);
      const challenge = env.challenges.get(f.state);
      if (!challenge) return { code: 400, body: '{"message":"unknown state"}' };
      if (recoverPersonal(challenge, f.signature) !== signerAddress) return { code: 401, body: '{"message":"bad signature"}' };
      const nowS = Math.floor(env.now / 1000);
      const jwt = makeJwt({ iss: 'https://auth.dimo.zone', sub: 'test', iat: nowS, exp: nowS + env.devJwtTtlS });
      env.issuedDevJwts.add(jwt);
      return { code: 200, body: JSON.stringify({ access_token: jwt, token_type: 'bearer', expires_in: env.devJwtTtlS }) };
    }
    if (req.url === EXCHANGE_URL) {
      env.counts.exchange++;
      const auth = (req.headers || {}).Authorization || '';
      const dev = auth.replace(/^Bearer /, '');
      if (!env.issuedDevJwts.has(dev) || env.revokedDevJwts.has(dev)) return { code: 401, body: '{"message":"unauthorized"}' };
      const b = JSON.parse(req.payload);
      if (b.nftContractAddress !== NFT || JSON.stringify(b.privileges) !== '[1]' || typeof b.tokenId !== 'number') {
        return { code: 400, body: '{"message":"bad body"}' };
      }
      const nowS = Math.floor(env.now / 1000);
      return { code: 200, body: JSON.stringify({ token: makeJwt({ tokenId: b.tokenId, exp: nowS + 600 }) }) };
    }
    if (req.url === IDENTITY_URL) {
      env.counts.identity++;
      return { code: 200, body: JSON.stringify({ data: { vehicle: { sacds: { nodes: env.sacdNodes } } } }) };
    }
    return { code: 404, body: 'not found' };
  }

  const sandbox = {
    __nowMs: () => env.now,
    UrlFetchApp: {
      fetch(url, params) {
        const p = params || {};
        const req = {
          url, method: (p.method || 'get').toLowerCase(), contentType: p.contentType,
          headers: p.headers ? { ...p.headers } : undefined, payload: p.payload,
          muteHttpExceptions: p.muteHttpExceptions,
        };
        const res = server(req);
        req.response = res;
        env.fetchLog.push(req);
        if (!p.muteHttpExceptions && res.code >= 400) throw new Error('Request failed with code ' + res.code);
        return {
          getResponseCode: () => res.code,
          getContentText: () => res.body,
          getHeaders: () => ({}),
        };
      },
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (env.props.has(k) ? env.props.get(k) : null),
        setProperty(k, v) { env.props.set(k, String(v)); return this; },
        setProperties(o) { for (const k of Object.keys(o)) env.props.set(k, String(o[k])); return this; },
        deleteProperty(k) { env.props.delete(k); return this; },
        getProperties: () => Object.fromEntries(env.props),
      }),
    },
    CacheService: {
      getScriptCache: () => ({
        get(k) {
          const e = env.cache.get(k);
          if (!e) return null;
          if (env.now >= e.expiresAt) { env.cache.delete(k); return null; }
          return e.value;
        },
        put(k, v, ttlS) { env.cache.set(k, { value: String(v), expiresAt: env.now + (ttlS === undefined ? 600 : ttlS) * 1000, ttlS }); },
        remove(k) { env.cache.delete(k); },
      }),
    },
    Utilities: {
      sleep(ms) { env.sleeps.push(ms); env.now += ms; },
    },
    Logger: { log: (...a) => { env.logs.push(a.map(String).join(' ')); } },
    console: {
      log: (...a) => env.logs.push(a.map(String).join(' ')),
      info: (...a) => env.logs.push(a.map(String).join(' ')),
      warn: (...a) => env.logs.push(a.map(String).join(' ')),
      error: (...a) => env.logs.push(a.map(String).join(' ')),
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext('Date.now = function () { return __nowMs(); };', ctx);
  vm.runInContext(
    'const LOCAL_CONFIG = ' + JSON.stringify({
      clientId: CLIENT_ID,
      vehicles: { fusion: { tokenId: 1001, label: 'Primary' }, hrv: { tokenId: 1002, label: 'Secondary' } },
    }) + ';',
    ctx
  );
  for (const f of ['Crypto.gs', 'Config.gs', 'Auth.gs']) {
    new vm.Script(SRC(f), { filename: f }).runInContext(ctx);
  }
  env.ctx = ctx;
  env.eval = (code) => vm.runInContext(code, ctx);
  env.call = (fn, ...args) => {
    ctx.__args = args;
    try { return vm.runInContext(`${fn}.apply(null, __args)`, ctx); } finally { delete ctx.__args; }
  };
  env.catch = (fn, ...args) => {
    try { env.call(fn, ...args); } catch (e) { return e; }
    assert.fail(fn + ' should have thrown');
  };
  return env;
}

/** Asserts no secret (key, any JWT, Bearer header) appears in an error or in logs. */
function assertNoSecrets(env, err) {
  const jwts = [...env.issuedDevJwts];
  const blobs = [];
  if (err) blobs.push(String(err.message), String(err.stack), JSON.stringify(err.body), JSON.stringify({ ...err }));
  blobs.push(...env.logs);
  for (const b of blobs) {
    if (env.key) assert.ok(!b.toLowerCase().includes(env.key.replace(/^0x/, '').toLowerCase()), 'key leaked: ' + b);
    for (const j of jwts) assert.ok(!b.includes(j) && !b.includes(j.split('.')[1]), 'JWT leaked: ' + b);
    assert.ok(!/eyJ[A-Za-z0-9_-]{10,}/.test(b), 'JWT-shaped text leaked: ' + b);
    assert.ok(!/Bearer\s+(?!\[redacted\])\S/i.test(b), 'Authorization leaked: ' + b);
  }
}

// ---------------------------------------------------------------------------------

test('VM has no crypto/TextEncoder/require (Apps Script-like)', () => {
  const env = makeEnv();
  for (const g of ['crypto', 'TextEncoder', 'TextDecoder', 'require', 'Buffer']) {
    assert.equal(env.eval(`typeof ${g}`), 'undefined', g);
  }
});

test('getDevJwt_: generate_challenge sends the exact §3.2 form body', () => {
  const env = makeEnv();
  const jwt = env.call('getDevJwt_');
  assert.ok(env.issuedDevJwts.has(jwt));
  const gen = env.calls(GEN_URL);
  assert.equal(gen.length, 1);
  assert.equal(gen[0].method, 'post');
  assert.equal(gen[0].contentType, FORM);
  assert.equal(typeof gen[0].payload, 'string', 'pre-encoded string payload, sent verbatim');
  assert.equal(gen[0].payload, EXPECTED_GEN_BODY);
  assert.equal(gen[0].headers, undefined, 'no Authorization on auth calls');
  assert.equal(gen[0].muteHttpExceptions, true);
  // Decoded view matches the plan text literally.
  assert.deepEqual(Object.entries(parseForm(gen[0].payload)), [
    ['client_id', CLIENT_ID], ['domain', 'http://localhost:3000'], ['scope', 'openid email'],
    ['response_type', 'code'], ['address', CLIENT_ID],
  ]);
});

test('getDevJwt_: submit_challenge sends the exact §3.2 form body with a valid EIP-191 signature', () => {
  const env = makeEnv();
  env.call('getDevJwt_');
  const sub = env.calls(SUBMIT_URL);
  assert.equal(sub.length, 1);
  assert.equal(sub[0].method, 'post');
  assert.equal(sub[0].contentType, FORM);
  const sig = parseForm(sub[0].payload).signature;
  assert.match(sig, /^0x[0-9a-f]{130}$/);
  assert.equal(sub[0].payload,
    'client_id=0x1111111111111111111111111111111111111111&domain=http%3A%2F%2Flocalhost%3A3000' +
    '&state=' + TRICKY_STATE_ENC + '&signature=' + sig + '&grant_type=authorization_code');
  // The fake server accepted it, i.e. the signature recovers to the key's address.
  assert.equal(sub[0].response.code, 200);
  assert.equal(sig, env.call('DimoCrypto.personalSign', env.challengeText, env.key));
});

test('getDevJwt_: works with a 0x-prefixed key and stores DEV_JWT / DEV_JWT_EXP', () => {
  const env = makeEnv({ key: '0x' + randomKeyHex() });
  const jwt = env.call('getDevJwt_');
  assert.equal(env.props.get('DEV_JWT'), jwt);
  assert.equal(env.props.get('DEV_JWT_EXP'), String(Math.floor(T0 / 1000) + 3600));
});

test('getDevJwt_: cached until exp - 10 min, refreshed after', () => {
  const env = makeEnv();
  const a = env.call('getDevJwt_');
  assert.equal(env.call('getDevJwt_'), a);
  env.now = T0 + (3600 - 601) * 1000; // 10 min + 1 s before exp
  assert.equal(env.call('getDevJwt_'), a);
  assert.equal(env.counts.gen, 1);
  env.now = T0 + (3600 - 600) * 1000; // exactly at exp - margin: refresh
  const b = env.call('getDevJwt_');
  assert.notEqual(b, a);
  assert.equal(env.counts.gen, 2);
  assert.equal(env.counts.submit, 2);
  env.now = T0 + 2 * 3600 * 1000 + 5000; // well past exp of b
  const c = env.call('getDevJwt_');
  assert.notEqual(c, b);
  assert.equal(env.counts.gen, 3);
  assert.equal(env.props.get('DEV_JWT'), c);
});

test('invalidateDevJwt_ clears DEV_JWT and DEV_JWT_EXP', () => {
  const env = makeEnv();
  env.call('getDevJwt_');
  env.call('invalidateDevJwt_');
  assert.equal(env.props.has('DEV_JWT'), false);
  assert.equal(env.props.has('DEV_JWT_EXP'), false);
  env.call('getDevJwt_');
  assert.equal(env.counts.gen, 2);
});

test('getDevJwt_: missing DIMO_API_KEY throws DimoError with a setup hint and makes no request', () => {
  const env = makeEnv({ key: null });
  const err = env.catch('getDevJwt_');
  assert.equal(err.name, 'DimoError');
  assert.match(err.message, /DIMO_API_KEY/);
  assert.match(err.message, /Script Properties/);
  assert.equal(env.fetchLog.length, 0);
});

test('getDevJwt_: malformed key throws without echoing it', () => {
  const env = makeEnv({ key: 'abcd'.repeat(15) }); // 60 hex chars
  const err = env.catch('getDevJwt_');
  assert.equal(err.name, 'DimoError');
  assert.ok(!err.message.includes(env.key));
  assert.equal(env.calls(SUBMIT_URL).length, 0);
});

test('getVehicleJwt_: exchange sends the exact §3.2 JSON with Bearer dev JWT', () => {
  const env = makeEnv();
  const vjwt = env.call('getVehicleJwt_', '1001'); // string in, number on the wire
  assert.ok(vjwt.startsWith('eyJ'));
  const ex = env.calls(EXCHANGE_URL);
  assert.equal(ex.length, 1);
  assert.equal(ex[0].method, 'post');
  assert.equal(ex[0].contentType, 'application/json');
  assert.equal(ex[0].payload, JSON.stringify({ nftContractAddress: NFT, privileges: [1], tokenId: 1001 }));
  assert.equal(ex[0].payload, '{"nftContractAddress":"0xbA5738a18d83D41847dfFbDC6101d37C69c9B0cF","privileges":[1],"tokenId":1001}');
  assert.deepEqual(ex[0].headers, { Authorization: 'Bearer ' + env.props.get('DEV_JWT') });
});

test('getVehicleJwt_: cached under VJWT_<tokenId> for 480 s, then re-exchanged', () => {
  const env = makeEnv();
  const a = env.call('getVehicleJwt_', 1001);
  const entry = env.cache.get('VJWT_1001');
  assert.equal(entry.value, a);
  assert.equal(entry.ttlS, 480);
  env.now += 479 * 1000;
  assert.equal(env.call('getVehicleJwt_', 1001), a);
  assert.equal(env.counts.exchange, 1);
  env.now += 2 * 1000;
  const b = env.call('getVehicleJwt_', 1001);
  assert.notEqual(b, a);
  assert.equal(env.counts.exchange, 2);
  assert.equal(env.counts.gen, 1, 'dev JWT reused from Script Properties');
  // Separate cache per vehicle.
  env.call('getVehicleJwt_', 1002);
  assert.equal(env.counts.exchange, 3);
  assert.ok(env.cache.has('VJWT_1002'));
});

test('invalidateVehicleJwt_ forces a fresh exchange', () => {
  const env = makeEnv();
  env.call('getVehicleJwt_', 1001);
  env.call('invalidateVehicleJwt_', 1001);
  assert.equal(env.cache.has('VJWT_1001'), false);
  env.call('getVehicleJwt_', 1001);
  assert.equal(env.counts.exchange, 2);
});

test('httpJson_: retries 429/5xx up to DIMO.MAX_RETRIES with exponential backoff', () => {
  const env = makeEnv();
  env.call('getDevJwt_');
  env.failNext('/v1/tokens/exchange', 429, 1);
  env.failNext('/v1/tokens/exchange', 500, 1);
  env.failNext('/v1/tokens/exchange', 503, 1);
  const t = env.call('getVehicleJwt_', 1001);
  assert.ok(t);
  const ex = env.calls(EXCHANGE_URL);
  assert.deepEqual(ex.map((r) => r.response.code), [429, 500, 503, 200]);
  assert.deepEqual(env.sleeps, [1000, 2000, 4000]);
});

test('httpJson_: gives up after MAX_RETRIES retries and throws DimoError with the status', () => {
  const env = makeEnv();
  env.call('getDevJwt_');
  env.failNext('/v1/tokens/exchange', 502, 10);
  const err = env.catch('getVehicleJwt_', 1001);
  assert.equal(err.name, 'DimoError');
  assert.equal(err.status, 502);
  assert.equal(env.calls(EXCHANGE_URL).length, 4, '1 attempt + 3 retries');
  assert.deepEqual(env.sleeps, [1000, 2000, 4000]);
  assertNoSecrets(env, err);
});

test('httpJson_: 4xx (other than the auth paths) is not retried; JSON parse and body truncation', () => {
  const env = makeEnv();
  env.route('example.test/404', () => ({ code: 404, body: 'x'.repeat(2000) }));
  let err = env.catch('httpJson_', 'https://example.test/404?q=1', { method: 'get' });
  assert.equal(err.status, 404);
  assert.equal(err.body.length, 500);
  assert.ok(!err.message.includes('?q=1'));
  assert.equal(env.sleeps.length, 0);
  env.route('example.test/ok', () => ({ code: 200, body: '{"a":[1,2]}' }));
  assert.deepEqual(JSON.parse(JSON.stringify(env.call('httpJson_', 'https://example.test/ok', {}))), { a: [1, 2] });
  env.route('example.test/html', () => ({ code: 200, body: '<html>' }));
  err = env.catch('httpJson_', 'https://example.test/html', {});
  assert.equal(err.name, 'DimoError');
  assert.match(err.message, /invalid JSON/);
});

test('getVehicleJwt_: 401 invalidates the dev JWT, re-authenticates and retries once', () => {
  const env = makeEnv();
  const dev1 = env.call('getDevJwt_');
  env.revokedDevJwts.add(dev1); // server now rejects the cached dev JWT with 401
  const t = env.call('getVehicleJwt_', 1001);
  assert.ok(t);
  const ex = env.calls(EXCHANGE_URL);
  assert.equal(ex.length, 2);
  assert.equal(ex[0].response.code, 401);
  assert.equal(ex[1].response.code, 200);
  const dev2 = env.props.get('DEV_JWT');
  assert.notEqual(dev2, dev1);
  assert.equal(ex[1].headers.Authorization, 'Bearer ' + dev2);
  assert.equal(env.counts.gen, 2);
});

test('getVehicleJwt_: a second 401 is thrown (no loop), without secrets', () => {
  const env = makeEnv();
  env.call('getDevJwt_');
  env.failNext('/v1/tokens/exchange', 401, 5, '{"message":"nope","echo":"Bearer eyJhbGciOiJFUzI1NiJ9.eyJleHAiOjF9.c2ln"}');
  const err = env.catch('getVehicleJwt_', 1001);
  assert.equal(err.name, 'DimoError');
  assert.equal(err.status, 401);
  assert.equal(env.calls(EXCHANGE_URL).length, 2);
  assertNoSecrets(env, err);
});

test('getVehicleJwt_: 403 → SACD fallback via Identity; privilege 1 granted ("0xc") → retry succeeds', () => {
  const env = makeEnv();
  env.sacdNodes = [
    { grantee: '0x2222222222222222222222222222222222222222', permissions: '0xffff' },
    { grantee: CLIENT_ID.toUpperCase().replace('0X', '0x'), permissions: '0xc' },
  ];
  env.failNext('/v1/tokens/exchange', 403, 1);
  const t = env.call('getVehicleJwt_', 1002);
  assert.ok(t);
  const id = env.calls(IDENTITY_URL);
  assert.equal(id.length, 1);
  assert.equal(id[0].method, 'post');
  assert.equal(id[0].contentType, 'application/json');
  assert.equal(id[0].headers, undefined, 'Identity is public: no Authorization');
  assert.deepEqual(JSON.parse(id[0].payload),
    { query: '{ vehicle(tokenId: 1002) { sacds(first: 100) { nodes { grantee permissions } } } }' });
  const ex = env.calls(EXCHANGE_URL);
  assert.equal(ex.length, 2);
  for (const r of ex) assert.deepEqual(JSON.parse(r.payload).privileges, [1], 'only privilege 1, ever');
});

test('getVehicleJwt_: 400 + SACD without privilege 1 → "isn\'t shared" DimoError, no retry', () => {
  const env = makeEnv();
  env.sacdNodes = [{ grantee: CLIENT_ID, permissions: '0x30' }]; // privilege 2 only
  env.failNext('/v1/tokens/exchange', 400, 1);
  const err = env.catch('getVehicleJwt_', 1001);
  assert.equal(err.name, 'DimoError');
  assert.match(err.message, /isn't shared/);
  assert.equal(err.status, 400);
  assert.equal(env.calls(EXCHANGE_URL).length, 1);
  assert.equal(env.calls(IDENTITY_URL).length, 1);
  assertNoSecrets(env, err);
});

test('getVehicleJwt_: 403 + SACD for a different grantee only → not shared', () => {
  const env = makeEnv();
  env.sacdNodes = [{ grantee: '0x2222222222222222222222222222222222222222', permissions: '0xc' }];
  env.failNext('/v1/tokens/exchange', 403, 2);
  const err = env.catch('getVehicleJwt_', 1001);
  assert.match(err.message, /isn't shared/);
  assert.equal(env.calls(EXCHANGE_URL).length, 1);
});

test('getVehicleJwt_: repeated 403 after a granted SACD is thrown after one retry', () => {
  const env = makeEnv();
  env.failNext('/v1/tokens/exchange', 403, 5);
  const err = env.catch('getVehicleJwt_', 1001);
  assert.equal(err.status, 403);
  assert.equal(env.calls(EXCHANGE_URL).length, 2);
  assert.equal(env.calls(IDENTITY_URL).length, 1);
});

test('getVehicleJwt_: refuses to request anything but [1] even if Config is changed', () => {
  const env = makeEnv();
  env.eval('DIMO.PRIVILEGES = [1, 4]');
  const err = env.catch('getVehicleJwt_', 1001);
  assert.equal(err.name, 'DimoError');
  assert.equal(env.calls(EXCHANGE_URL).length, 0);
});

test('decodeSacdPrivileges_: 2-bit pairs from the LSB', () => {
  const env = makeEnv();
  const d = (h) => Array.from(env.call('decodeSacdPrivileges_', h));
  assert.deepEqual(d('0xc'), [1]); // privilege 1 only (all-time non-location)
  assert.deepEqual(d('0xC'), [1]);
  assert.deepEqual(d('c'), [1]);
  assert.deepEqual(d('0x3'), [0]);
  assert.deepEqual(d('0xf'), [0, 1]);
  assert.deepEqual(d('0x30'), [2]);
  assert.deepEqual(d('0x3c'), [1, 2]);
  assert.deepEqual(d('0x8'), []); // pair 1 = 10, not 11
  assert.deepEqual(d('0x0'), []);
  assert.deepEqual(d('0xc' + '0'.repeat(31)), [63]); // nibble 31 → pairs 62/63
  assert.deepEqual(d('0xffff'), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(d(''), []);
  assert.deepEqual(d(null), []);
  assert.deepEqual(d('0xzz'), []);
});

test('jwtExp_: reads exp from the base64url payload; bad tokens throw without echo', () => {
  const env = makeEnv();
  const jwt = makeJwt({ exp: 1797177600, name: 'Grüße 🚗', sub: '?>?>' });
  assert.equal(env.call('jwtExp_', jwt), 1797177600);
  const padded = jwt.split('.').map((p, i) => (i === 1 ? p + '='.repeat((4 - (p.length % 4)) % 4) : p)).join('.');
  assert.equal(env.call('jwtExp_', padded), 1797177600);
  const noExp = makeJwt({ sub: 'x' });
  for (const bad of [noExp, 'not-a-jwt', '', 'a.!!!.c']) {
    const err = env.catch('jwtExp_', bad);
    assert.equal(err.name, 'DimoError');
    if (bad) assert.ok(!err.message.includes(bad));
  }
});

test('no secret appears in errors: auth failures echoing key, JWT and Authorization are scrubbed', () => {
  const env = makeEnv();
  const leak = JSON.stringify({
    message: 'server echo',
    key: env.key,
    key0x: '0x' + env.key,
    token: makeJwt({ exp: 1 }),
    header: 'Authorization: Bearer abc.def.ghi',
  });
  env.failNext('submit_challenge', 400, 1, leak);
  const err = env.catch('getDevJwt_');
  assert.equal(err.name, 'DimoError');
  assert.equal(err.status, 400);
  assert.match(err.body, /\[hex\]/);
  assert.match(err.body, /\[jwt\]/);
  assert.match(err.body, /Bearer \[redacted\]/);
  assertNoSecrets(env, err);
  // The 130-hex signature sent to the server must not leak either.
  const sig = parseForm(env.calls(SUBMIT_URL)[0].payload).signature;
  assert.ok(!JSON.stringify(err.body).includes(sig.slice(2, 66)));
});

test('no secret appears in errors from the exchange path or network failures', () => {
  const env = makeEnv();
  env.call('getDevJwt_');
  const dev = env.props.get('DEV_JWT');
  env.failNext('/v1/tokens/exchange', 418, 1, 'your header was Authorization: Bearer ' + dev);
  let err = env.catch('getVehicleJwt_', 1001);
  assert.equal(err.status, 418);
  assertNoSecrets(env, err);

  // Transport exception whose message includes a token: retried, then scrubbed.
  env.route('identity-api', () => { throw new Error('DNS error; last header Bearer ' + dev); });
  err = env.catch('httpJson_', IDENTITY_URL, { method: 'post', payload: '{}' });
  assert.equal(err.name, 'DimoError');
  assert.equal(env.sleeps.length, 3);
  assertNoSecrets(env, err);
});

test('nothing in Auth.gs logs, and a full happy path leaves no secret in logs', () => {
  const env = makeEnv();
  env.call('getVehicleJwt_', 1001);
  env.call('getVehicleJwt_', 1002);
  assert.deepEqual(env.logs, []);
  const src = SRC('Auth.gs');
  assert.ok(!/\b(Logger\.log|console\.\w+)\s*\(/.test(src), 'Auth.gs must not log');
});
