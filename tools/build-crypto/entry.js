/**
 * Entry module for the DimoCrypto bundle (src/Crypto.gs).
 *
 * Exposes exactly three functions (docs/CONTRACT.md §5, Crypto.gs):
 *   personalSign(messageString, privateKeyHex) -> '0x' + r(32) ‖ s(32) ‖ v(1) hex, v = 27|28, low-s
 *   keccak256Hex(bytesOrString)                -> 64 lowercase hex chars, no 0x
 *   addressFromPrivateKey(privateKeyHex)       -> '0x' + 40 hex, EIP-55 checksummed
 *
 * Apps Script V8 constraints this file respects:
 *   - No crypto.getRandomValues / WebCrypto, at load time or sign time. Signing is
 *     deterministic RFC 6979 (extraEntropy: false) using the synchronous noble
 *     sha256 + HMAC-SHA256 wired into noble-secp256k1 v3's `hashes` hooks.
 *   - No TextEncoder: UTF-8 encoding is done by hand (utf8Bytes below).
 *   - Error messages never contain the key or message.
 */
import * as secp from '@noble/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';

// noble-secp256k1 v3 sync API reads these hooks (index.js `hashes` object).
secp.hashes.sha256 = sha256;
secp.hashes.hmacSha256 = (key, msg) => hmac(sha256, key, msg);

const HEX = '0123456789abcdef';

function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15];
  }
  return out;
}

/**
 * UTF-8 encode a JS string without TextEncoder. Matches TextEncoder exactly:
 * surrogate pairs become 4-byte sequences; lone surrogates become U+FFFD.
 */
function utf8Bytes(str) {
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i++;
      } else {
        cp = 0xfffd;
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      cp = 0xfffd;
    }
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    } else {
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    }
  }
  return Uint8Array.from(out);
}

/**
 * Accepts a string (UTF-8 encoded), a Uint8Array, or a plain array of byte values
 * (Apps Script's Utilities returns signed bytes -128..127, so every value is masked to 0..255).
 */
function toBytes(input) {
  if (typeof input === 'string') return utf8Bytes(input);
  if (input instanceof Uint8Array) return input;
  if (Array.isArray(input)) return Uint8Array.from(input, (b) => Number(b) & 0xff);
  // Uint8Array from another realm (e.g. a test VM).
  if (input && typeof input.length === 'number' && ArrayBuffer.isView(input)) {
    return Uint8Array.from(input, (b) => b & 0xff);
  }
  throw new TypeError('DimoCrypto: expected a string or bytes');
}

/** Parses a 32-byte secp256k1 private key in hex, with or without 0x. Never echoes the key. */
function parsePrivateKey(privateKeyHex) {
  if (typeof privateKeyHex !== 'string') throw new TypeError('DimoCrypto: private key must be a hex string');
  let h = privateKeyHex.trim();
  if (h.slice(0, 2).toLowerCase() === '0x') h = h.slice(2);
  if (!/^[0-9a-fA-F]{64}$/.test(h)) throw new Error('DimoCrypto: private key must be 32 bytes of hex');
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(h.substr(i * 2, 2), 16);
  return bytes;
}

export function keccak256Hex(bytesOrString) {
  return toHex(keccak_256(toBytes(bytesOrString)));
}

/** EIP-191 personal_sign, identical to eth_account Account.sign_message(encode_defunct(text=msg)). */
export function personalSign(messageString, privateKeyHex) {
  if (typeof messageString !== 'string') throw new TypeError('DimoCrypto: message must be a string');
  const sk = parsePrivateKey(privateKeyHex);
  const msg = utf8Bytes(messageString);
  const prefix = utf8Bytes('\x19Ethereum Signed Message:\n' + msg.length);
  const full = new Uint8Array(prefix.length + msg.length);
  full.set(prefix, 0);
  full.set(msg, prefix.length);
  const digest = keccak_256(full);
  // 'recovered' format is [recovery(1) ‖ r(32) ‖ s(32)]. Deterministic RFC 6979, low-s.
  const sig = secp.sign(digest, sk, { prehash: false, lowS: true, extraEntropy: false, format: 'recovered' });
  sk.fill(0);
  // eth_keys derives v from R.y parity only (27 or 28); recovery ids 2/3 (R.x >= n) are
  // astronomically unlikely, and masking to the parity bit matches eth_account.
  const v = 27 + (sig[0] & 1);
  return '0x' + toHex(sig.subarray(1, 65)) + toHex(Uint8Array.of(v));
}

/** EIP-55 checksummed address for a private key. Used by tests. */
export function addressFromPrivateKey(privateKeyHex) {
  const sk = parsePrivateKey(privateKeyHex);
  const pub = secp.getPublicKey(sk, false); // 65 bytes: 0x04 ‖ X ‖ Y
  sk.fill(0);
  const addr = toHex(keccak_256(pub.subarray(1)).subarray(12));
  const hash = toHex(keccak_256(utf8Bytes(addr)));
  let out = '0x';
  for (let i = 0; i < 40; i++) {
    out += parseInt(hash[i], 16) >= 8 ? addr[i].toUpperCase() : addr[i];
  }
  return out;
}
