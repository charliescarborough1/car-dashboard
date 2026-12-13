#!/usr/bin/env node
/**
 * Builds src/Crypto.gs: @noble/secp256k1 + @noble/hashes bundled with esbuild
 * as an IIFE that declares exactly one top-level global, `var DimoCrypto`.
 *
 * Run: npm run build:crypto
 *
 * Apps Script loads every .gs file as a classic script in one shared global
 * scope. esbuild's `format: 'iife'` + `globalName: 'DimoCrypto'` emits
 * `var DimoCrypto = (() => { ... })();`, and a top-level `var` in a classic
 * script is a global binding visible to every other .gs file. This script
 * asserts that shape after building so a future esbuild change can't silently
 * break it.
 */
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const outfile = join(root, 'src', 'Crypto.gs');

const pkgVersion = (name) =>
  JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')).version;
const esbuildVersion = pkgVersion('esbuild');
const secpVersion = pkgVersion('@noble/secp256k1');
const hashesVersion = pkgVersion('@noble/hashes');

const banner = [
  '/**',
  ' * Crypto.gs: GENERATED FILE. DO NOT EDIT BY HAND.',
  ' *',
  ' * Built by: npm run build:crypto   (tools/build-crypto/build.mjs, entry tools/build-crypto/entry.js)',
  ` * Bundles:  @noble/secp256k1@${secpVersion}, @noble/hashes@${hashesVersion} (keccak_256, sha256, hmac)`,
  ` * Bundler:  esbuild@${esbuildVersion}, format iife, target es2020`,
  ' *',
  ' * Declares one global: DimoCrypto { personalSign, keccak256Hex, addressFromPrivateKey }.',
  ' * Signing is deterministic RFC 6979 (no randomness, no WebCrypto, no TextEncoder).',
  ' * The library\'s unused randomBytes() and async (*Async) paths still reference',
  ' * crypto.getRandomValues / crypto.subtle, but nothing here ever calls them.',
  ' */',
].join('\n');

const result = await build({
  entryPoints: [join(here, 'entry.js')],
  bundle: true,
  format: 'iife',
  globalName: 'DimoCrypto',
  platform: 'neutral',
  target: 'es2020',
  minify: false,
  treeShaking: true,
  legalComments: 'inline',
  charset: 'utf8',
  banner: { js: banner },
  write: false,
  logLevel: 'warning',
});

let code = result.outputFiles[0].text;

// esbuild wraps the namespace with __toCommonJS, which adds an `__esModule` marker.
// Replace the namespace with a plain frozen object holding exactly the three functions.
const before = code;
code = code.replace(
  /return __toCommonJS\((\w+)\);\n\}\)\(\);\s*$/,
  (_m, ns) =>
    'return Object.freeze({\n' +
    `    personalSign: ${ns}.personalSign,\n` +
    `    keccak256Hex: ${ns}.keccak256Hex,\n` +
    `    addressFromPrivateKey: ${ns}.addressFromPrivateKey\n` +
    '  });\n})();\n',
);
if (code === before) throw new Error('build-crypto: unexpected esbuild IIFE tail; update build.mjs');

// Apps Script's server-side parser (used on clasp push and in the editor) rejects
// BigInt literal syntax (`0xffn`, `1n`) with "Unexpected token ILLEGAL", although the
// V8 runtime supports BigInt itself. Rewrite every literal into an equivalent
// BigInt("...") call. Hoist each distinct value into a cached constant inside the
// IIFE so hot paths don't re-parse strings.
{
  const literal = /(?<![\w$.])(0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*)n\b/g;
  const seen = new Map();
  code = code.replace(literal, (_m, digits) => {
    const clean = digits.replace(/_/g, '');
    if (!seen.has(clean)) seen.set(clean, `__big${seen.size}`);
    return seen.get(clean);
  });
  const decls = [...seen].map(([digits, name]) => `  var ${name} = BigInt("${digits}");`).join('\n');
  const head = /^var DimoCrypto = \(\(\) => \{\n/m;
  if (!head.test(code)) throw new Error('build-crypto: cannot find the IIFE head to hoist BigInt constants');
  code = code.replace(head, (h) => h + '  // BigInt literals rewritten for the Apps Script parser (see build.mjs).\n' + decls + '\n');
  const left = code.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, '').match(/(?<![\w$.])(0[xX][0-9a-fA-F]+|\d+)n\b/);
  if (left) throw new Error('build-crypto: BigInt literal left after rewrite: ' + left[0]);
}

// Shape checks: exactly one top-level declaration, and it is `var DimoCrypto`.
const body = code.slice(banner.length);
const topLevel = body.split('\n').filter((l) => /^(var|let|const|function|class)\b/.test(l));
if (topLevel.length !== 1 || !/^var DimoCrypto = \(\(\) => \{/.test(topLevel[0])) {
  throw new Error('build-crypto: expected exactly one top-level `var DimoCrypto = (() => {`, got: ' +
    JSON.stringify(topLevel));
}
if (/\bTextEncoder\b/.test(code.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, ''))) {
  // utils.utf8ToBytes uses TextEncoder; tree shaking should have dropped it.
  console.warn('build-crypto: warning: bundle references TextEncoder');
}

writeFileSync(outfile, code);
const bytes = Buffer.byteLength(code);
console.log(`build-crypto: wrote ${outfile} (${bytes} bytes, ${(bytes / 1024).toFixed(1)} KiB)`);
