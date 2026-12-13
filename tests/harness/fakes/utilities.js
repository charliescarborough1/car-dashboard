'use strict';
/**
 * Utilities fake. Byte arrays are signed Java bytes (-128..127), like Apps Script.
 * Utilities.sleep advances the fake clock; it never blocks.
 */
const nodeCrypto = require('node:crypto');
const { formatJava } = require('./tz');

const CHARSETS = { 'UTF-8': 'utf8', UTF_8: 'utf8', 'US-ASCII': 'ascii', US_ASCII: 'ascii', 'ISO-8859-1': 'latin1' };
const DIGESTS = { MD5: 'md5', SHA_1: 'sha1', SHA_256: 'sha256', SHA_384: 'sha384', SHA_512: 'sha512' };
const MACS = { HMAC_MD5: 'md5', HMAC_SHA_1: 'sha1', HMAC_SHA_256: 'sha256', HMAC_SHA_384: 'sha384', HMAC_SHA_512: 'sha512' };

function createUtilities(h) {
  const { stub, enumOf, realm, err } = h;

  const enc = (charset) => {
    if (charset === undefined || charset === null) return 'utf8';
    const e = CHARSETS[String(charset)];
    if (!e) throw err('Exception: Invalid argument: charset');
    return e;
  };
  const signed = (buf) => realm.arr(Array.from(buf, (b) => (b > 127 ? b - 256 : b)));
  const isBytes = (v) => Array.isArray(v);
  const toBuf = (v, charset) => {
    if (isBytes(v)) return Buffer.from(Array.from(v, (b) => Number(b) & 0xff));
    if (v && typeof v.getBytes === 'function') return toBuf(v.getBytes());
    return Buffer.from(String(v), enc(charset));
  };

  function makeBlob(buf, contentType, name) {
    let data = buf;
    let ct = contentType || null;
    let nm = name || null;
    let self;
    self = stub({
      toString() { return 'Blob'; },
      getBytes() { return signed(data); },
      setBytes(b) { data = toBuf(b); return self; },
      getDataAsString(charset) { return data.toString(enc(charset)); },
      setDataFromString(s, charset) { data = Buffer.from(String(s), enc(charset)); return self; },
      getContentType() { return ct; },
      setContentType(t) { ct = t; return self; },
      getName() { return nm; },
      setName(n) { nm = n; return self; },
      copyBlob() { return makeBlob(Buffer.from(data), ct, nm); },
      isGoogleType() { return false; },
    }, 'Blob');
    return self;
  }

  const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
  const B64WS = /^[A-Za-z0-9\-_]*={0,2}$/;
  const decode = (s, websafe, charset) => {
    const str = String(s).replace(/\s+/g, '');
    if (!(websafe ? B64WS : B64).test(str)) throw err('Exception: Could not decode string.');
    void charset;
    return Buffer.from(websafe ? str.replace(/-/g, '+').replace(/_/g, '/') : str, 'base64');
  };

  let uuidSeq = 0;
  const uuidRng = h.makeRng(h.seed ^ 0x5eed);

  const Utilities = stub({
    toString() { return 'Utilities'; },
    Charset: enumOf('Utilities.Charset', ['US_ASCII', 'UTF_8']),
    DigestAlgorithm: enumOf('Utilities.DigestAlgorithm', ['MD2', 'MD5', 'SHA_1', 'SHA_256', 'SHA_384', 'SHA_512']),
    MacAlgorithm: enumOf('Utilities.MacAlgorithm', ['HMAC_MD5', 'HMAC_SHA_1', 'HMAC_SHA_256', 'HMAC_SHA_384', 'HMAC_SHA_512']),

    formatDate(date, tz, pattern) {
      if (!realm.isDate(date) || typeof pattern !== 'string') {
        throw err('Exception: The parameters (' + [date, tz, pattern].map((x) => (realm.isDate(x) ? 'Date' : typeof x)).join(',') + ") don't match the method signature for Utilities.formatDate.");
      }
      return formatJava(realm.timeOf(date), tz, pattern, err);
    },
    sleep(ms) {
      const n = Number(ms);
      if (!(n >= 0)) throw err('Exception: Invalid argument: milliseconds');
      if (n > 300000) throw err('Exception: Invalid argument: milliseconds. Maximum is 300000.');
      h.sleeps.push(n);
      h.advance(n);
      h.checkRuntime();
    },
    base64Encode(data, charset) { return toBuf(data, charset).toString('base64'); },
    base64EncodeWebSafe(data, charset) { return toBuf(data, charset).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'); },
    base64Decode(s, charset) { return signed(decode(s, false, charset)); },
    base64DecodeWebSafe(s, charset) { return signed(decode(s, true, charset)); },
    newBlob(data, contentType, name) {
      return makeBlob(data === undefined ? Buffer.alloc(0) : toBuf(data), contentType, name);
    },
    computeDigest(alg, value, charset) {
      const a = DIGESTS[String(alg)];
      if (!a) throw err('Fake Utilities.computeDigest not implemented for ' + alg);
      return signed(nodeCrypto.createHash(a).update(toBuf(value, charset)).digest());
    },
    computeHmacSha256Signature(value, key, charset) {
      return signed(nodeCrypto.createHmac('sha256', toBuf(key, charset)).update(toBuf(value, charset)).digest());
    },
    computeHmacSignature(alg, value, key, charset) {
      const a = MACS[String(alg)];
      if (!a) throw err('Exception: Invalid argument: algorithm');
      return signed(nodeCrypto.createHmac(a, toBuf(key, charset)).update(toBuf(value, charset)).digest());
    },
    getUuid() {
      const b = Buffer.alloc(16);
      for (let i = 0; i < 16; i++) b[i] = Math.floor(uuidRng() * 256);
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      b[15] = (b[15] + (uuidSeq++)) & 0xff;
      const x = b.toString('hex');
      return x.slice(0, 8) + '-' + x.slice(8, 12) + '-' + x.slice(12, 16) + '-' + x.slice(16, 20) + '-' + x.slice(20);
    },
  }, 'Utilities');

  return { Utilities, makeBlob, toBuf, signed };
}

module.exports = { createUtilities };
