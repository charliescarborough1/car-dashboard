/**
 * Auth.gs (WS-A): DIMO developer JWT, vehicle JWT and the HTTP helper.
 *
 * Wire format is plan §3.2 (dimo-python-sdk 1.8.0):
 *   1. POST {AUTH_URL}/auth/web3/generate_challenge   (form)  -> {challenge, state}
 *   2. EIP-191 personal_sign(challenge) with DIMO_API_KEY      (DimoCrypto, Crypto.gs)
 *   3. POST {AUTH_URL}/auth/web3/submit_challenge     (form)  -> {access_token} = developer JWT
 *   4. POST EXCHANGE_URL  Bearer devJwt  (JSON {nftContractAddress, privileges:[1], tokenId})
 *                                                             -> {token} = vehicle JWT
 *
 * Read-only: only privilege 1 (all-time, NON-location data) is ever requested.
 * Secrets: the API key, JWTs and the Authorization header never reach a log,
 * an error message or an error body. Nothing in this file logs at all.
 *
 * Globals rule: top-level code only declares. Every DIMO/PROP/DimoError/DimoCrypto
 * reference happens inside a function body, at call time.
 *
 * Private helpers owned by this file use the `auth` prefix (authFormBody_,
 * authScrub_, ...) so they can't collide with helpers in other .gs files.
 */

/** Characters for the base64url decoder used by jwtExp_ (pure, no Utilities needed). */
var AUTH_B64_ALPHABET_ = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

// ---- HTTP ------------------------------------------------------------------------

/**
 * Fetch and parse JSON.
 * opts = {method, contentType, payload, headers}.
 * Retries HTTP 429 and 5xx (and transport exceptions) up to DIMO.MAX_RETRIES times
 * after the first attempt, sleeping 1 s, 2 s, 4 s ... (Utilities.sleep).
 * Throws DimoError(message, status, body). The body is scrubbed of JWTs, 64-hex
 * keys and Bearer tokens, then truncated to 500 chars. Headers never appear in it.
 */
function httpJson_(url, opts) {
  opts = opts || {};
  var params = {
    method: String(opts.method || 'get').toLowerCase(),
    muteHttpExceptions: true,
    followRedirects: true,
  };
  if (opts.contentType) params.contentType = opts.contentType;
  if (opts.payload !== undefined && opts.payload !== null) params.payload = opts.payload;
  if (opts.headers) params.headers = opts.headers;

  var where = authUrlLabel_(url);
  var maxRetries = DIMO.MAX_RETRIES;
  for (var attempt = 0; ; attempt++) {
    var resp;
    try {
      resp = UrlFetchApp.fetch(url, params);
    } catch (e) {
      // Transport failure (DNS, timeout). The message is scrubbed; params are never included.
      if (attempt < maxRetries) {
        Utilities.sleep(authBackoffMs_(attempt));
        continue;
      }
      throw new DimoError('DIMO request failed (network) at ' + where + ': ' +
        authScrub_(e && e.message ? e.message : String(e)), null, null);
    }

    var code = resp.getResponseCode();
    var text = resp.getContentText();

    if (code >= 200 && code < 300) {
      if (text === '' || text === null || text === undefined) return null;
      try {
        return JSON.parse(text);
      } catch (parseErr) {
        throw new DimoError('DIMO returned invalid JSON at ' + where, code, authScrub_(text));
      }
    }

    if ((code === 429 || code >= 500) && attempt < maxRetries) {
      Utilities.sleep(authBackoffMs_(attempt));
      continue;
    }
    throw new DimoError('DIMO request failed: HTTP ' + code + ' at ' + where, code, authScrub_(text));
  }
}

/** 1 s, 2 s, 4 s, ... capped at 30 s. */
function authBackoffMs_(attempt) {
  return Math.min(30000, 1000 * Math.pow(2, attempt));
}

/** host + path, no query string, for error messages. */
function authUrlLabel_(url) {
  var s = String(url).replace(/^https?:\/\//, '');
  var q = s.indexOf('?');
  return q === -1 ? s : s.slice(0, q);
}

/** Removes JWTs, Bearer tokens and 64+ hex-digit runs (keys, signatures), then caps at 500 chars. */
function authScrub_(text) {
  if (text === null || text === undefined) return null;
  var s = String(text)
    .replace(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.?[A-Za-z0-9_-]*/g, '[jwt]')
    .replace(/(Bearer)\s+[^\s"',}]+/gi, '$1 [redacted]')
    .replace(/(0x)?[0-9a-fA-F]{64,}/g, '[hex]');
  return s.length > 500 ? s.slice(0, 500) : s;
}

/**
 * application/x-www-form-urlencoded body from ordered [name, value] pairs.
 *
 * Why a pre-encoded string and not a payload object: UrlFetchApp sends a string
 * payload byte for byte, so the field order and encoding are exactly what we
 * build here and what the tests assert. With an object payload, UrlFetchApp does
 * the encoding itself; its key order and space encoding are undocumented.
 *
 * Encoding matches Python's urllib.parse.urlencode (quote_plus), which is what
 * dimo-python-sdk 1.8.0 sends: space -> '+', and everything except
 * A-Z a-z 0-9 _ . - ~ is percent-encoded as UTF-8.
 *   scope=openid email  ->  scope=openid+email
 *   http://localhost:3000 -> http%3A%2F%2Flocalhost%3A3000
 */
function authFormBody_(pairs) {
  return pairs.map(function (p) {
    return authQuotePlus_(p[0]) + '=' + authQuotePlus_(p[1]);
  }).join('&');
}

function authQuotePlus_(v) {
  return encodeURIComponent(String(v))
    .replace(/[!'()*]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); })
    .replace(/%20/g, '+');
}

// ---- Developer JWT ---------------------------------------------------------------

/**
 * Developer JWT. Cached in Script Properties DEV_JWT / DEV_JWT_EXP and reused
 * until exp - DIMO.DEV_JWT_REFRESH_MARGIN_S.
 */
function getDevJwt_() {
  var props = PropertiesService.getScriptProperties();
  var nowS = Math.floor(Date.now() / 1000);
  var cached = props.getProperty(PROP.DEV_JWT);
  var cachedExp = Number(props.getProperty(PROP.DEV_JWT_EXP));
  if (cached && cachedExp && nowS < cachedExp - DIMO.DEV_JWT_REFRESH_MARGIN_S) return cached;

  var key = props.getProperty(PROP.API_KEY);
  key = key ? String(key).trim() : '';
  if (!key) {
    throw new DimoError('DIMO_API_KEY is not set. In the Apps Script editor open Project Settings → ' +
      'Script Properties, add the property DIMO_API_KEY with your DIMO developer API key, then run setup again.',
      null, null);
  }

  var form = 'application/x-www-form-urlencoded';
  var challenge = httpJson_(DIMO.AUTH_URL + '/auth/web3/generate_challenge', {
    method: 'post',
    contentType: form,
    payload: authFormBody_([
      ['client_id', DIMO.CLIENT_ID],
      ['domain', DIMO.DOMAIN],
      ['scope', 'openid email'],
      ['response_type', 'code'],
      ['address', DIMO.CLIENT_ID],
    ]),
  });
  if (!challenge || typeof challenge.challenge !== 'string' || !challenge.state) {
    throw new DimoError('DIMO generate_challenge returned no challenge/state', null, null);
  }

  var signature;
  try {
    signature = DimoCrypto.personalSign(challenge.challenge, key);
  } catch (e) {
    // Never include the key or the library message (which could describe it).
    throw new DimoError('Could not sign the DIMO challenge. DIMO_API_KEY must be a 32-byte hex private key ' +
      '(64 hex characters, optional 0x).', null, null);
  }

  var tok = httpJson_(DIMO.AUTH_URL + '/auth/web3/submit_challenge', {
    method: 'post',
    contentType: form,
    payload: authFormBody_([
      ['client_id', DIMO.CLIENT_ID],
      ['domain', DIMO.DOMAIN],
      ['state', String(challenge.state)],
      ['signature', signature],
      ['grant_type', 'authorization_code'],
    ]),
  });
  var jwt = tok && tok.access_token;
  if (!jwt || typeof jwt !== 'string') {
    throw new DimoError('DIMO submit_challenge returned no access_token', null, null);
  }
  var exp = jwtExp_(jwt);
  props.setProperty(PROP.DEV_JWT, jwt);
  props.setProperty(PROP.DEV_JWT_EXP, String(exp));
  return jwt;
}

/** Clears the cached developer JWT (callers do this after a 401). */
function invalidateDevJwt_() {
  var props = PropertiesService.getScriptProperties();
  props.deleteProperty(PROP.DEV_JWT);
  props.deleteProperty(PROP.DEV_JWT_EXP);
}

// ---- Vehicle JWT -----------------------------------------------------------------

/**
 * Vehicle JWT for tokenId. Cached in CacheService.getScriptCache() under
 * 'VJWT_<tokenId>' for DIMO.VEHICLE_JWT_CACHE_S seconds.
 * 401 from the exchange: invalidate the developer JWT and retry once.
 * 400/403 from the exchange: read the SACD from Identity; retry once only if
 * privilege 1 is granted to DIMO.CLIENT_ID, else throw "isn't shared".
 */
function getVehicleJwt_(tokenId) {
  var id = Number(tokenId);
  if (!isFinite(id) || id <= 0 || Math.floor(id) !== id) {
    throw new DimoError('Invalid vehicle tokenId: ' + String(tokenId), null, null);
  }
  var cache = CacheService.getScriptCache();
  var cacheKey = 'VJWT_' + id;
  var hit = cache.get(cacheKey);
  if (hit) return hit;

  var privileges = authPrivileges_();
  var devRetried = false;
  var sacdChecked = false;
  var res;
  for (;;) {
    try {
      res = httpJson_(DIMO.EXCHANGE_URL, {
        method: 'post',
        contentType: 'application/json',
        // Key order matches plan §3.2: nftContractAddress, privileges, tokenId (a number).
        payload: JSON.stringify({ nftContractAddress: DIMO.NFT_ADDRESS, privileges: privileges, tokenId: id }),
        headers: { Authorization: 'Bearer ' + getDevJwt_() },
      });
      break;
    } catch (e) {
      if (!(e instanceof DimoError)) throw e;
      if (e.status === 401 && !devRetried) {
        devRetried = true;
        invalidateDevJwt_();
        continue;
      }
      if ((e.status === 400 || e.status === 403) && !sacdChecked) {
        sacdChecked = true;
        var granted = authSacdPrivileges_(id);
        if (granted.indexOf(1) === -1) {
          throw new DimoError('Vehicle ' + id + " isn't shared with this app (developer license " + DIMO.CLIENT_ID +
            '). In the DIMO app, share the car with this app (privilege 1, the All-time data option), then run again.', e.status, e.body);
        }
        continue; // privilege 1 is granted: retry the same [1] request once
      }
      throw e;
    }
  }

  var jwt = res && res.token;
  if (!jwt || typeof jwt !== 'string') {
    throw new DimoError('DIMO token exchange returned no token for vehicle ' + id, null, null);
  }
  cache.put(cacheKey, jwt, DIMO.VEHICLE_JWT_CACHE_S);
  return jwt;
}

function invalidateVehicleJwt_(tokenId) {
  CacheService.getScriptCache().remove('VJWT_' + Number(tokenId));
}

/** The privileges to request: always exactly [1]. Refuses anything else in Config. */
function authPrivileges_() {
  var p = DIMO.PRIVILEGES;
  if (!p || p.length !== 1 || Number(p[0]) !== 1) {
    throw new DimoError('DIMO.PRIVILEGES must be exactly [1]; no other privilege may be requested.', null, null);
  }
  return [1];
}

/**
 * Privileges granted to DIMO.CLIENT_ID on this vehicle, from the public Identity API.
 * Union over every SACD node whose grantee matches CLIENT_ID (case-insensitive).
 */
function authSacdPrivileges_(tokenId) {
  var query = '{ vehicle(tokenId: ' + Number(tokenId) + ') { sacds(first: 100) { nodes { grantee permissions } } } }';
  var res = httpJson_(DIMO.IDENTITY_URL, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ query: query }),
  });
  if (res && res.errors && res.errors.length) {
    throw new DimoError('DIMO Identity query failed for vehicle ' + Number(tokenId), 200,
      authScrub_(JSON.stringify(res.errors)));
  }
  var nodes = (((res && res.data && res.data.vehicle) || {}).sacds || {}).nodes || [];
  var me = String(DIMO.CLIENT_ID).toLowerCase();
  var granted = [];
  nodes.forEach(function (n) {
    if (!n || String(n.grantee || '').toLowerCase() !== me) return;
    decodeSacdPrivileges_(n.permissions).forEach(function (p) {
      if (granted.indexOf(p) === -1) granted.push(p);
    });
  });
  return granted.sort(function (a, b) { return a - b; });
}

// ---- Pure helpers ----------------------------------------------------------------

/**
 * SACD permissions hex -> granted privilege ids, ascending.
 * 2-bit pairs from the least significant bit; pair i === 0b11 means privilege i.
 * Example: '0xc' (binary 1100) -> pair 0 = 00, pair 1 = 11 -> [1].
 * Invalid or empty input -> [].
 */
function decodeSacdPrivileges_(permissionsHex) {
  if (permissionsHex === null || permissionsHex === undefined) return [];
  var h = String(permissionsHex).trim().toLowerCase();
  if (h.slice(0, 2) === '0x') h = h.slice(2);
  if (!h || !/^[0-9a-f]+$/.test(h)) return [];
  var out = [];
  // Each hex digit holds two pairs. Walk digits from the least significant end.
  for (var d = 0; d < h.length; d++) {
    var nibble = parseInt(h.charAt(h.length - 1 - d), 16);
    if ((nibble & 3) === 3) out.push(2 * d);
    if (((nibble >> 2) & 3) === 3) out.push(2 * d + 1);
  }
  return out;
}

/** JWT -> `exp` claim (epoch seconds) from the base64url payload. Never echoes the token. */
function jwtExp_(jwt) {
  var parts = String(jwt === null || jwt === undefined ? '' : jwt).split('.');
  var payload = null;
  if (parts.length >= 2) {
    try {
      payload = JSON.parse(authUtf8Decode_(authB64UrlDecode_(parts[1])));
    } catch (e) {
      payload = null;
    }
  }
  var exp = payload ? Number(payload.exp) : NaN;
  if (!isFinite(exp) || exp <= 0) throw new DimoError('Could not read exp from a DIMO JWT', null, null);
  return Math.floor(exp);
}

/** base64url (padding optional) -> byte array. Throws on bad characters. */
function authB64UrlDecode_(s) {
  s = String(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  var bytes = [];
  var buf = 0;
  var bits = 0;
  for (var i = 0; i < s.length; i++) {
    var v = AUTH_B64_ALPHABET_.indexOf(s.charAt(i));
    if (v === -1) throw new Error('bad base64url');
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buf >> bits) & 0xff);
    }
  }
  return bytes;
}

/** UTF-8 byte array -> string (no TextDecoder in Apps Script). */
function authUtf8Decode_(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length;) {
    var b = bytes[i++];
    var cp;
    if (b < 0x80) cp = b;
    else if (b < 0xe0) cp = ((b & 0x1f) << 6) | (bytes[i++] & 0x3f);
    else if (b < 0xf0) cp = ((b & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
    else cp = ((b & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
    out += String.fromCodePoint(cp);
  }
  return out;
}
