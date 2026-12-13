'use strict';
/**
 * Cross-realm helpers. Code inside the VM has its own Array/Object/Date/Error,
 * so values crossing the boundary are copied into the right realm:
 *   - toVm(v):   host or VM plain data -> VM realm (Array.isArray / instanceof Date work in the VM)
 *   - toHost(v): VM plain data -> host realm (assert.deepStrictEqual works in tests)
 * Functions, class instances and fake service objects pass through untouched.
 */
const vm = require('node:vm');

const isDate = (v) => Object.prototype.toString.call(v) === '[object Date]';
const timeOf = (d) => Date.prototype.getTime.call(d);

/** Installs a fake clock: Date, new Date(), Date.now() follow getNow(). Also a seeded Math.random. */
const CLOCK_SRC = `(function (getNow, random) {
  'use strict';
  const RealDate = Date;
  function Date_() {
    const args = Array.prototype.slice.call(arguments);
    if (!new.target) return new RealDate(getNow()).toString();
    return Reflect.construct(RealDate, args.length === 0 ? [getNow()] : args, new.target);
  }
  Date_.prototype = RealDate.prototype;
  Date_.now = function now() { return getNow(); };
  Date_.parse = RealDate.parse;
  Date_.UTC = RealDate.UTC;
  Object.defineProperty(Date_, 'name', { value: 'Date' });
  Object.defineProperty(Date_, 'length', { value: 7 });
  Object.defineProperty(RealDate.prototype, 'constructor', { value: Date_, writable: true, configurable: true });
  Object.defineProperty(globalThis, 'Date', { value: Date_, writable: true, configurable: true, enumerable: false });
  Math.random = function random_() { return random(); };
})`;

function createRealm(ctx, getNow, random) {
  vm.runInContext(CLOCK_SRC, ctx, { filename: 'harness-clock.js' })(getNow, random);
  const I = vm.runInContext('({ Array: Array, Object: Object, Date: Date, Error: Error, TypeError: TypeError })', ctx);
  const vmObjectProto = I.Object.prototype;
  const vmArrayProto = I.Array.prototype;

  function isPlain(v) {
    const p = Object.getPrototypeOf(v);
    return p === null || p === Object.prototype || p === vmObjectProto;
  }

  function toVm(v, seen) {
    if (v === null || typeof v !== 'object') return v;
    if (isDate(v)) return new I.Date(timeOf(v));
    seen = seen || new Map();
    if (seen.has(v)) return seen.get(v);
    if (Array.isArray(v)) {
      const out = new I.Array();
      seen.set(v, out);
      for (let i = 0; i < v.length; i++) out.push(toVm(v[i], seen));
      return out;
    }
    if (!isPlain(v)) return v;
    const out = new I.Object();
    seen.set(v, out);
    for (const k of Object.keys(v)) out[k] = toVm(v[k], seen);
    return out;
  }

  function toHost(v, seen) {
    if (v === null || typeof v !== 'object') return v;
    if (isDate(v)) return new Date(timeOf(v));
    seen = seen || new Map();
    if (seen.has(v)) return seen.get(v);
    if (Array.isArray(v)) {
      const out = [];
      seen.set(v, out);
      for (let i = 0; i < v.length; i++) out.push(toHost(v[i], seen));
      return out;
    }
    if (!isPlain(v)) return v;
    const out = {};
    seen.set(v, out);
    for (const k of Object.keys(v)) out[k] = toHost(v[k], seen);
    return out;
  }

  return {
    I,
    isDate,
    timeOf,
    toVm,
    toHost,
    /** Error created in the VM realm, so `e instanceof Error` holds inside .gs code. */
    error(msg) { return new I.Error(msg); },
    date(ms) { return new I.Date(ms); },
    /** Shallow host array -> VM array (elements must already be VM-safe). */
    arr(list) { return I.Array.from(list); },
    obj(entries) { const o = new I.Object(); for (const k of Object.keys(entries)) o[k] = entries[k]; return o; },
    isVmArray(v) { return Array.isArray(v) && Object.getPrototypeOf(v) === vmArrayProto; },
  };
}

module.exports = { createRealm, isDate, timeOf };
