'use strict';
/**
 * UrlFetchApp fake. Every request is recorded in env.fetchLog. Routing order:
 *   1. safety screen (location / command / mutation)  -> env.violations + 404
 *   2. env.http.failNext(...) injections
 *   3. env.http.route(...) custom routes (newest first)
 *   4. the DIMO simulator
 *   5. anything else                                   -> env.violations + 404
 * Without muteHttpExceptions a status >= 400 throws, like the real service.
 */

/** UrlFetchApp form-encodes object payloads like Java's URLEncoder (space -> '+'). */
function formEncode(obj) {
  return Object.keys(obj).map((k) => javaEncode(k) + '=' + javaEncode(obj[k] === null || obj[k] === undefined ? '' : String(obj[k]))).join('&');
}
function javaEncode(s) {
  let out = '';
  for (const b of Buffer.from(String(s), 'utf8')) {
    const ch = String.fromCharCode(b);
    if (/[A-Za-z0-9.\-*_]/.test(ch)) out += ch;
    else if (b === 0x20) out += '+';
    else out += '%' + b.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}
function formDecode(s) {
  const out = {};
  if (!s) return out;
  for (const part of String(s).split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    const k = i < 0 ? part : part.slice(0, i);
    const v = i < 0 ? '' : part.slice(i + 1);
    const dec = (x) => { try { return decodeURIComponent(x.replace(/\+/g, ' ')); } catch (e) { return x; } };
    out[dec(k)] = dec(v);
  }
  return out;
}

function headerValue(headers, name) {
  const k = Object.keys(headers || {}).find((x) => x.toLowerCase() === name.toLowerCase());
  return k === undefined ? undefined : headers[k];
}

function createUrlFetch(h) {
  const { stub, realm, err } = h;
  const routes = [];
  const failures = [];

  const http = {
    latencyMs: 0,
    /** matcher: fn(req) -> bool, a RegExp, or a URL substring. responder: fn(req) -> {code, body, headers} */
    route(matcher, responder) {
      const m = typeof matcher === 'function' ? matcher
        : matcher instanceof RegExp ? (req) => matcher.test(req.url)
          : (req) => req.url.includes(String(matcher));
      const r = typeof responder === 'function' ? responder : () => responder;
      const entry = { match: m, respond: r };
      routes.unshift(entry);
      return () => { const i = routes.indexOf(entry); if (i >= 0) routes.splice(i, 1); };
    },
    /** The next `times` requests whose URL contains urlSubstring get HTTP `code`. */
    failNext(urlSubstring, code, times, body) {
      failures.push({ sub: String(urlSubstring), code: code || 500, left: times === undefined ? 1 : times, body });
    },
    pendingFailures() { return failures.filter((f) => f.left > 0).map((f) => ({ urlSubstring: f.sub, code: f.code, left: f.left })); },
    clearFailures() { failures.length = 0; },
    formEncode,
    formDecode,
  };

  function buildRequest(url, params) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw err('Exception: Invalid argument: url');
    const p = params ? realm.toHost(params) : {};
    const method = String(p.method || 'get').toUpperCase();
    const headers = p.headers ? Object.assign({}, p.headers) : {};
    let contentType = p.contentType || headerValue(headers, 'Content-Type') || null;
    let payload = null;
    let payloadObject = null;
    const raw = params ? params.payload : undefined;
    if (raw !== undefined && raw !== null) {
      if (typeof raw === 'string') payload = raw;
      else if (Array.isArray(raw)) payload = Buffer.from(Array.from(raw, (b) => b & 0xff)).toString('utf8');
      else if (typeof raw.getBytes === 'function' && typeof raw.getDataAsString === 'function') payload = raw.getDataAsString();
      else if (typeof raw === 'object') { payloadObject = realm.toHost(raw); payload = formEncode(payloadObject); }
      else payload = String(raw);
      if (!contentType) contentType = 'application/x-www-form-urlencoded';
    }
    const req = {
      url, method, contentType, headers, payload, payloadObject,
      muteHttpExceptions: !!p.muteHttpExceptions,
      form: null, json: null,
    };
    if (payload !== null && /x-www-form-urlencoded/i.test(contentType || '')) req.form = formDecode(payload);
    if (payload !== null && /json/i.test(contentType || '')) { try { req.json = JSON.parse(payload); } catch (e) { req.json = undefined; } }
    req.header = (name) => headerValue(headers, name);
    return req;
  }

  function normalizeResponse(res) {
    const r = res || {};
    const body = r.body === undefined || r.body === null ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    const headers = Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, r.headers || {});
    return { code: r.code || 200, body, headers };
  }

  function dispatch(req) {
    const screened = h.dimo.screen(req);
    if (screened) {
      h.violations.push(Object.assign({ at: h.isoNow(), url: req.url, method: req.method, payload: (req.payload || '').slice(0, 500) }, screened));
      return { res: normalizeResponse({ code: 404, body: { message: 'not found' } }), via: 'violation' };
    }
    const f = failures.find((x) => x.left > 0 && req.url.includes(x.sub));
    if (f) {
      f.left--;
      const headers = f.code === 429 ? { 'Retry-After': '1' } : {};
      return { res: normalizeResponse({ code: f.code, body: f.body === undefined ? { message: 'injected HTTP ' + f.code } : f.body, headers }), via: 'failNext' };
    }
    for (const r of routes) {
      if (r.match(req)) return { res: normalizeResponse(r.respond(req)), via: 'route' };
    }
    const sim = h.dimo.handle(req);
    if (sim) return { res: normalizeResponse(sim), via: 'dimo' };
    h.violations.push({ at: h.isoNow(), reason: 'unrouted request', url: req.url, method: req.method, payload: (req.payload || '').slice(0, 500) });
    return { res: normalizeResponse({ code: 404, body: { message: 'not found' } }), via: 'violation' };
  }

  function response(res) {
    return stub({
      toString() { return 'HTTPResponse'; },
      getResponseCode() { return res.code; },
      getContentText(charset) { void charset; return res.body; },
      getContent() { return realm.arr(Array.from(Buffer.from(res.body, 'utf8'), (b) => (b > 127 ? b - 256 : b))); },
      getHeaders() { return realm.obj(res.headers); },
      getAllHeaders() { return realm.obj(res.headers); },
      getBlob() { return h.makeBlob(Buffer.from(res.body, 'utf8'), res.headers['Content-Type'], null); },
    }, 'HTTPResponse');
  }

  function fetchOne(url, params) {
    h.checkRuntime();
    const req = buildRequest(url, params);
    const { res, via } = dispatch(req);
    const entry = {
      url: req.url, method: req.method, contentType: req.contentType, headers: req.headers, payload: req.payload,
      payloadObject: req.payloadObject, form: req.form, json: req.json, muteHttpExceptions: req.muteHttpExceptions,
      response: { code: res.code, body: res.body, headers: res.headers }, via, at: h.isoNow(),
    };
    h.fetchLog.push(entry);
    if (http.latencyMs) h.advance(http.latencyMs);
    if (res.code >= 400 && !req.muteHttpExceptions) {
      const origin = /^(https?:\/\/[^/?#]+)/i.exec(req.url)[1];
      throw err('Exception: Request failed for ' + origin + ' returned code ' + res.code +
        '. Truncated server response: ' + res.body.slice(0, 200) + ' (use muteHttpExceptions option to examine full response)');
    }
    return response(res);
  }

  const UrlFetchApp = stub({
    toString() { return 'UrlFetchApp'; },
    fetch: fetchOne,
    fetchAll(requests) {
      const out = [];
      for (const r of requests) {
        if (typeof r === 'string') { out.push(fetchOne(r, {})); continue; }
        const params = {};
        for (const k of Object.keys(r)) if (k !== 'url') params[k] = r[k];
        out.push(fetchOne(r.url, params));
      }
      return realm.arr(out);
    },
    getRequest(url, params) {
      const req = buildRequest(url, params);
      return realm.toVm({ url: req.url, method: req.method.toLowerCase(), contentType: req.contentType, headers: req.headers, payload: req.payload, muteHttpExceptions: req.muteHttpExceptions });
    },
  }, 'UrlFetchApp');

  return { UrlFetchApp, http };
}

module.exports = { createUrlFetch, formEncode, formDecode, javaEncode, headerValue };
