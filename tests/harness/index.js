'use strict';
/**
 * Local Apps Script harness: loads .gs files into ONE node:vm context with
 * faithful fakes of the Apps Script services and a DIMO simulator.
 * API: docs/CONTRACT.md §6. Usage: tests/harness/README.md.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const nodeCrypto = require('node:crypto');

const { createRealm } = require('./realm');
const { makeStubber } = require('./stub');
const { createSpreadsheetService } = require('./fakes/spreadsheet');
const { createServices } = require('./fakes/services');
const { createUtilities } = require('./fakes/utilities');
const { createUrlFetch } = require('./fakes/urlfetch');
const { createSimulator } = require('./dimo/simulator');

const ROOT = path.resolve(__dirname, '..', '..');
const SRC = path.join(ROOT, 'src');
const DEFAULT_NOW = '2026-12-13T15:00:00Z';
const MAX_RUNTIME_MS = 6 * 60 * 1000;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Default load order: Crypto.gs first (if present), then every other src/*.gs alphabetically (excluding gitignored Local.gs). */
function defaultFiles() {
  if (!fs.existsSync(SRC)) return [];
  const all = fs.readdirSync(SRC).filter((f) => f.endsWith('.gs') && f !== 'Local.gs').sort((a, b) => a.localeCompare(b));
  const ordered = all.includes('Crypto.gs') ? ['Crypto.gs'].concat(all.filter((f) => f !== 'Crypto.gs')) : all;
  return ordered.map((f) => path.join(SRC, f));
}

const TEST_LOCAL_CONFIG = {
  clientId: '0x1111111111111111111111111111111111111111',
  vehicles: {
    fusion: { tokenId: 1001, label: '2017 Demo Sedan 2.0T' },
    hrv: { tokenId: 1002, label: '2021 Demo Crossover' },
  },
  seedLastDtcTs: { 1001: '2026-04-15T14:20:00Z' },
  p2196Note: 'Synthetic test diagnostic note for primary vehicle.',
};

function resolveScripts(files, loadOrder) {
  const list = (files || defaultFiles()).map((f) => {
    if (f && typeof f === 'object') return { name: f.name || 'inline.gs', code: String(f.code) };
    const p = path.isAbsolute(f) ? f : (fs.existsSync(path.resolve(f)) ? path.resolve(f) : path.join(ROOT, f));
    return { name: path.relative(ROOT, p) || p, code: fs.readFileSync(p, 'utf8') };
  });
  if (loadOrder === 'reverse') list.reverse();
  return list;
}

/** A throwaway secp256k1-range private key (hex, no 0x) for tests. Never a real key. */
function randomTestKey() {
  const N = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');
  for (;;) {
    const k = nodeCrypto.randomBytes(32);
    const n = BigInt('0x' + k.toString('hex'));
    if (n > 0n && n < N) return k.toString('hex');
  }
}

function createEnv(options) {
  const opts = Object.assign({ userEmail: 'owner@example.com', seed: 1001 }, options || {});
  const startMs = Date.parse(opts.now || DEFAULT_NOW);
  if (!Number.isFinite(startMs)) throw new Error('createEnv: invalid `now`: ' + opts.now);

  // ------------------------------------------------------------ internals
  const h = {
    opts,
    seed: opts.seed >>> 0,
    makeRng: (s) => mulberry32(s >>> 0),
    clock: { ms: startMs },
    exec: null,
    maxRuntimeMs: opts.maxRuntimeMs === undefined ? MAX_RUNTIME_MS : opts.maxRuntimeMs,
    fetchLog: [],
    mail: [],
    violations: [],
    logs: [],
    warnings: [],
    toasts: [],
    sleeps: [],
    lockEvents: [],
    timeouts: [],
    ui: { available: opts.uiAvailable !== false, alerts: [], prompts: [], menus: [], alertResponses: [], promptResponses: [] },
  };
  h.isoNow = () => new Date(h.clock.ms).toISOString();
  h.advance = (ms) => { h.clock.ms += Number(ms) || 0; };
  h.warn = (area, message) => h.warnings.push({ area, message, at: h.isoNow() });

  const ctx = vm.createContext({}, { name: 'apps-script-v8', codeGeneration: { strings: true, wasm: false } });
  const vmRandom = mulberry32(h.seed ^ 0xa11ce);
  const realm = createRealm(ctx, () => h.clock.ms, vmRandom);
  h.realm = realm;
  h.err = (msg) => realm.error(msg);
  Object.assign(h, makeStubber(h.err));
  h.checkRuntime = () => {
    if (h.exec && h.maxRuntimeMs && h.clock.ms - h.exec.startMs > h.maxRuntimeMs) {
      h.timeouts.push({ fn: h.exec.fn, at: h.isoNow() });
      throw h.err('Exceeded maximum execution time');
    }
  };

  const sheets = createSpreadsheetService(h);
  h.spreadsheetId = () => sheets.spreadsheet.getId();
  const services = createServices(h);
  const utils = createUtilities(h);
  h.makeBlob = utils.makeBlob;
  const sim = createSimulator(h);
  h.dimo = sim;
  const fetcher = createUrlFetch(h);

  // Datasets
  let ds = opts.datasets === undefined ? 'default' : opts.datasets;
  if (ds === 'default') ds = require('../fixtures/datasets').defaultDatasets();
  if (ds && typeof ds === 'object') for (const k of Object.keys(ds)) sim.setDataset(k, ds[k]);

  // Globals (only what Apps Script has; no require/process/crypto/TextEncoder/fetch)
  const globals = Object.assign({
    SpreadsheetApp: sheets.SpreadsheetApp,
    Charts: sheets.Charts,
    UrlFetchApp: fetcher.UrlFetchApp,
    Utilities: utils.Utilities,
  }, services.globals);
  for (const k of Object.keys(globals)) {
    Object.defineProperty(ctx, k, { value: globals[k], writable: true, configurable: true, enumerable: false });
  }

  // Inject synthetic LOCAL_CONFIG unless explicitly disabled (opts.local === false),
  // so tests never depend on the gitignored src/Local.gs file.
  if (opts.local !== false) {
    const localObj = opts.local && typeof opts.local === 'object' ? opts.local : TEST_LOCAL_CONFIG;
    vm.runInContext('const LOCAL_CONFIG = ' + JSON.stringify(localObj) + ';', ctx, { filename: 'harness-local.js' });
  }

  // Load scripts into the one shared global scope.
  const scripts = resolveScripts(opts.files, opts.loadOrder);
  for (const s of scripts) {
    try {
      vm.runInContext(s.code, ctx, { filename: s.name });
    } catch (e) {
      e.message = 'Loading ' + s.name + ' failed: ' + e.message;
      throw e;
    }
  }

  // ------------------------------------------------------------ execution
  function execute(fnName, run) {
    const outer = h.exec;
    if (!outer) h.exec = { fn: fnName, startMs: h.clock.ms };
    try {
      return run();
    } finally {
      if (!outer) { h.exec = null; services.releaseExecutionLocks(); }
    }
  }

  function lookup(name) {
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw new Error('env.call: not a function name: ' + name);
    const fn = vm.runInContext('typeof ' + name + ' === "function" ? ' + name + ' : undefined', ctx);
    if (typeof fn !== 'function') throw new Error('env.call: no global function named "' + name + '"');
    return fn;
  }

  const env = {
    /** Calls a global function in the VM (one Apps Script "execution"). Plain data results come back as host copies. */
    call(name, ...args) { return realm.toHost(env.callRaw(name, ...args)); },
    /** Like call() but returns the VM value untouched (no host copy). */
    callRaw(name, ...args) {
      const fn = lookup(name);
      return execute(name, () => fn.apply(undefined, args.map((a) => realm.toVm(a))));
    },
    /** Evaluates an expression/statement in the VM global scope. */
    eval(code) { return realm.toHost(env.evalRaw(code)); },
    evalRaw(code) { return execute('(eval)', () => vm.runInContext(String(code), ctx, { filename: 'env.eval' })); },
    /** Fires a trigger handler with a minimal event object, like a time-driven trigger would. */
    fire(handler, event) {
      const t = services.triggers.find((x) => x.handler === handler || x.id === handler);
      const name = t ? t.handler : handler;
      const now = new Date(h.clock.ms);
      const ev = Object.assign({
        authMode: 'FULL', triggerUid: t ? t.id : 'manual',
        year: now.getUTCFullYear(), month: now.getUTCMonth() + 1, 'day-of-month': now.getUTCDate(),
        hour: now.getUTCHours(), minute: now.getUTCMinutes(), second: now.getUTCSeconds(), timezone: 'UTC',
      }, event || {});
      return env.call(name, ev);
    },

    // Sheets
    sheet: (name) => sheets.sheetView(name),
    sheetNames: () => sheets.sheetNames(),
    hasSheet: (name) => sheets.sheetNames().includes(name),
    charts: (name) => sheets.chartsOf(name),
    spreadsheet: sheets.spreadsheet,
    toasts: h.toasts,
    ui: h.ui,
    menus: () => JSON.parse(JSON.stringify(h.ui.menus)),

    // Records
    fetchLog: h.fetchLog,
    mail: h.mail,
    violations: h.violations,
    logs: h.logs,
    warnings: h.warnings,
    sleeps: h.sleeps,
    lockEvents: h.lockEvents,
    timeouts: h.timeouts,
    dimo: sim.api,
    http: fetcher.http,

    // State snapshots
    triggers: () => services.triggers.map((t) => {
      const o = {};
      for (const k of ['id', 'handler', 'type', 'everyMinutes', 'everyHours', 'atHour', 'nearMinute', 'everyDays', 'everyWeeks', 'weekDay', 'monthDay', 'timezone', 'at']) {
        if (t[k] !== undefined) o[k] = t[k];
      }
      return o;
    }),
    props: () => Object.fromEntries(services.scriptProps.data),
    userProps: () => Object.fromEntries(services.userProps.data),
    docProps: () => Object.fromEntries(services.docProps.data),
    setProps(obj) { for (const k of Object.keys(obj)) { if (obj[k] === null || obj[k] === undefined) services.scriptProps.data.delete(k); else services.scriptProps.data.set(k, String(obj[k])); } },
    cache: () => services.scriptCache.snapshot(),
    cacheEntries: () => services.scriptCache.entries(),

    // Clock
    get now() { return new Date(h.clock.ms); },
    nowMs: () => h.clock.ms,
    advance(ms) { h.advance(ms); return new Date(h.clock.ms); },
    setNow(iso) {
      const ms = typeof iso === 'number' ? iso : Date.parse(iso);
      if (!Number.isFinite(ms)) throw new Error('env.setNow: invalid time ' + iso);
      h.clock.ms = ms;
      return new Date(ms);
    },

    // Locks
    /** Simulates another execution holding the script lock. Returns a release function. */
    holdLock(scope) {
      const s = services.lockScopes[scope || 'script'];
      s.holder = 'other';
      return () => { if (s.holder === 'other') s.holder = null; };
    },
    releaseLock(scope) { const s = services.lockScopes[scope || 'script']; if (s.holder === 'other') s.holder = null; },
    lockHolder: (scope) => services.lockScopes[scope || 'script'].holder,

    // Convenience shims for the http handle
    route: (m, r) => fetcher.http.route(m, r),
    failNext: (u, c, t, b) => fetcher.http.failNext(u, c, t, b),
    /** Requests whose URL contains `sub` (all requests when omitted). */
    requests: (sub) => h.fetchLog.filter((e) => sub === undefined || e.url.includes(sub)),

    context: ctx,
    scripts: scripts.map((s) => s.name),
  };
  return env;
}

module.exports = { createEnv, randomTestKey, defaultFiles, DEFAULT_NOW };
