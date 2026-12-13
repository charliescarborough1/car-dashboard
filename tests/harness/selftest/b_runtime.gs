/** Harness self-test: uses globals from a_globals.gs, the clock and the sandbox. */
function readAnswer() { return SELF.answer + bump_(); }
function makeWidget(n) { return new Widget(n).double(); }

function clockInfo() {
  const d = new Date();
  return {
    iso: d.toISOString(), now: Date.now(), isDate: d instanceof Date,
    fnForm: typeof Date(), explicit: new Date('2026-01-02T03:04:05Z').getTime(),
  };
}

function sandboxProbe() {
  return {
    require: typeof require, process: typeof process, crypto: typeof crypto, TextEncoder: typeof TextEncoder,
    fetch: typeof fetch, setTimeout: typeof setTimeout, console: typeof console, Logger: typeof Logger,
  };
}

function sleepFor(ms) { Utilities.sleep(ms); return Date.now(); }
function logSomething() { console.log('hello', { a: 1 }); Logger.log('n=%s', 5); return Logger.getLog(); }
function echo(x) { return { isArray: Array.isArray(x.list), isArrayInstance: x.list instanceof Array, isDate: x.when instanceof Date, ms: x.when.getTime() }; }
