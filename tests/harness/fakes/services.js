'use strict';
/**
 * PropertiesService, CacheService, LockService, MailApp, Session, ScriptApp,
 * Logger and console fakes. All time-based behaviour follows the fake clock (h.clock).
 */
const util = require('node:util');

const PROP_VALUE_MAX = 9 * 1024;
const CACHE_VALUE_MAX = 100 * 1024;
const CACHE_TTL_DEFAULT_S = 600;
const CACHE_TTL_MAX_S = 21600;
const TRIGGER_LIMIT = 20;
const MAIL_QUOTA = 100;

function createServices(h) {
  const { stub, enumOf, realm, err } = h;

  // ------------------------------------------------------------ Properties
  function makeProperties(initial) {
    const data = new Map();
    for (const k of Object.keys(initial || {})) data.set(String(k), String(initial[k]));
    let self;
    const set = (k, v) => {
      const s = String(v);
      if (Buffer.byteLength(s) > PROP_VALUE_MAX) throw err('Exception: Argument too large: value');
      data.set(String(k), s);
    };
    self = stub({
      toString() { return 'Properties'; },
      getProperty(k) { return data.has(String(k)) ? data.get(String(k)) : null; },
      setProperty(k, v) { set(k, v); return self; },
      setProperties(obj, deleteAllOthers) {
        if (deleteAllOthers) data.clear();
        for (const k of Object.keys(obj)) set(k, obj[k]);
        return self;
      },
      getProperties() { return realm.obj(Object.fromEntries(data)); },
      getKeys() { return realm.arr([...data.keys()]); },
      deleteProperty(k) { data.delete(String(k)); return self; },
      deleteAllProperties() { data.clear(); return self; },
    }, 'Properties');
    return { api: self, data };
  }
  const scriptProps = makeProperties(h.opts.properties);
  const userProps = makeProperties(h.opts.userProperties);
  const docProps = makeProperties(h.opts.documentProperties);
  const PropertiesService = stub({
    toString() { return 'PropertiesService'; },
    getScriptProperties() { return scriptProps.api; },
    getUserProperties() { return userProps.api; },
    getDocumentProperties() { return docProps.api; },
  }, 'PropertiesService');

  // ------------------------------------------------------------ Cache
  function makeCache() {
    const data = new Map();
    const live = (k) => {
      const e = data.get(String(k));
      if (!e) return null;
      if (e.exp <= h.clock.ms) { data.delete(String(k)); return null; }
      return e;
    };
    const put = (k, v, ttl) => {
      const key = String(k);
      if (key.length > 250) throw err('Exception: Argument too large: key');
      const s = String(v);
      if (Buffer.byteLength(s) > CACHE_VALUE_MAX) throw err('Exception: Argument too large: value');
      let t = ttl === undefined || ttl === null ? CACHE_TTL_DEFAULT_S : Number(ttl);
      if (t > CACHE_TTL_MAX_S) t = CACHE_TTL_MAX_S;
      data.set(key, { value: s, exp: h.clock.ms + t * 1000 });
    };
    const api = stub({
      toString() { return 'Cache'; },
      get(k) { const e = live(k); return e ? e.value : null; },
      put(k, v, ttl) { put(k, v, ttl); },
      remove(k) { data.delete(String(k)); },
      getAll(keys) {
        const out = {};
        for (const k of keys) { const e = live(k); if (e) out[k] = e.value; }
        return realm.obj(out);
      },
      putAll(values, ttl) { for (const k of Object.keys(values)) put(k, values[k], ttl); },
      removeAll(keys) { for (const k of keys) data.delete(String(k)); },
    }, 'Cache');
    const snapshot = () => {
      const out = {};
      for (const k of [...data.keys()]) { const e = live(k); if (e) out[k] = e.value; }
      return out;
    };
    const entries = () => {
      const out = {};
      for (const k of [...data.keys()]) { const e = live(k); if (e) out[k] = { value: e.value, expiresAt: new Date(e.exp).toISOString() }; }
      return out;
    };
    return { api, data, snapshot, entries };
  }
  const scriptCache = makeCache();
  const userCache = makeCache();
  const docCache = makeCache();
  const CacheService = stub({
    toString() { return 'CacheService'; },
    getScriptCache() { return scriptCache.api; },
    getUserCache() { return userCache.api; },
    getDocumentCache() { return docCache.api; },
  }, 'CacheService');

  // ------------------------------------------------------------ Lock
  // One state per scope. holder: null | 'self' (the current execution) | 'other' (env.holdLock()).
  // Locks belong to the execution: every Lock object from getScriptLock() in one execution
  // shares hasLock()/releaseLock(). Re-acquiring while held is allowed but warned
  // (h.warnings, area 'lock') because nested withScriptLock_-style code is suspicious.
  const lockScopes = { script: { holder: null }, user: { holder: null }, document: { holder: null } };
  function makeLock(scope) {
    const s = lockScopes[scope];
    const acquire = (ms) => {
      h.checkRuntime();
      if (s.holder === null) { s.holder = 'self'; h.lockEvents.push({ scope, event: 'acquired', at: h.isoNow() }); return true; }
      if (s.holder === 'self') { h.warn('lock', scope + ' lock acquired again in the same execution (nested locking?)'); return true; }
      // Held by another execution: the real call blocks for up to `ms`. Advance the clock accordingly.
      h.advance(Math.max(0, Number(ms) || 0));
      h.lockEvents.push({ scope, event: 'busy', at: h.isoNow() });
      return false;
    };
    return stub({
      toString() { return 'Lock'; },
      tryLock(ms) { return acquire(ms); },
      waitLock(ms) {
        if (!acquire(ms)) throw err('Exception: Lock timeout: another process was holding the lock for too long.');
      },
      releaseLock() { if (s.holder === 'self') { s.holder = null; h.lockEvents.push({ scope, event: 'released', at: h.isoNow() }); } },
      hasLock() { return s.holder === 'self'; },
    }, 'Lock');
  }
  const LockService = stub({
    toString() { return 'LockService'; },
    getScriptLock() { return makeLock('script'); },
    getUserLock() { return makeLock('user'); },
    getDocumentLock() { return makeLock('document'); },
  }, 'LockService');
  /** Called at the end of every env.call(): Apps Script releases locks when an execution ends. */
  function releaseExecutionLocks() {
    for (const scope of Object.keys(lockScopes)) {
      if (lockScopes[scope].holder === 'self') {
        lockScopes[scope].holder = null;
        h.lockEvents.push({ scope, event: 'released-at-exit', at: h.isoNow() });
      }
    }
  }

  // ------------------------------------------------------------ Mail
  let mailSent = 0;
  const MailApp = stub({
    toString() { return 'MailApp'; },
    sendEmail(a, b, c, d) {
      h.checkRuntime();
      let m;
      if (a && typeof a === 'object') {
        const o = realm.toHost(a);
        m = { to: o.to, subject: o.subject, body: o.body, htmlBody: o.htmlBody, name: o.name, cc: o.cc, bcc: o.bcc, replyTo: o.replyTo, noReply: o.noReply };
        if (o.attachments) m.attachments = o.attachments.length;
      } else if (arguments.length === 4 && typeof d === 'string') {
        m = { to: a, replyTo: b, subject: c, body: d };
      } else {
        const o = d === undefined ? {} : realm.toHost(d);
        m = { to: a, subject: b, body: c, htmlBody: o.htmlBody, name: o.name, cc: o.cc, bcc: o.bcc, replyTo: o.replyTo, noReply: o.noReply };
      }
      if (!m.to) throw err('Exception: Failed to send email: no recipient');
      if (m.subject === undefined || m.subject === null) throw err('Exception: Invalid argument: subject');
      if (mailSent >= MAIL_QUOTA) throw err('Exception: Service invoked too many times for one day: email.');
      for (const k of Object.keys(m)) if (m[k] === undefined) delete m[k];
      m.to = String(m.to);
      m.subject = String(m.subject);
      if (m.body === undefined) m.body = '';
      m.sentAt = h.isoNow();
      mailSent += String(m.to).split(',').filter(Boolean).length;
      h.mail.push(m);
    },
    getRemainingDailyQuota() { return Math.max(0, MAIL_QUOTA - mailSent); },
  }, 'MailApp');

  // ------------------------------------------------------------ Session
  const user = (email) => stub({ toString() { return email; }, getEmail() { return email; } }, 'User');
  const Session = stub({
    toString() { return 'Session'; },
    getScriptTimeZone() { return h.opts.scriptTimeZone || 'America/New_York'; },
    getTimeZone() { return h.opts.scriptTimeZone || 'America/New_York'; },
    getEffectiveUser() { return user(h.opts.userEmail); },
    getActiveUser() { return user(h.opts.activeUserEmail === undefined ? h.opts.userEmail : h.opts.activeUserEmail); },
    getActiveUserLocale() { return 'en'; },
    getTemporaryActiveUserKey() { return 'fake-temp-user-key'; },
  }, 'Session');

  // ------------------------------------------------------------ ScriptApp
  const EventType = enumOf('ScriptApp.EventType', ['CLOCK', 'ON_OPEN', 'ON_EDIT', 'ON_FORM_SUBMIT', 'ON_CHANGE', 'ON_EVENT_UPDATED']);
  const TriggerSource = enumOf('ScriptApp.TriggerSource', ['SPREADSHEETS', 'CLOCK', 'FORMS', 'DOCUMENTS', 'CALENDAR']);
  const WeekDay = enumOf('ScriptApp.WeekDay', ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY']);
  const triggers = [];
  let triggerSeq = 0;

  function triggerProxy(t) {
    return stub({
      toString() { return 'Trigger'; },
      $trigger() { return t; },
      getHandlerFunction() { return t.handler; },
      getUniqueId() { return t.id; },
      getEventType() { return t.type; },
      getTriggerSource() { return t.type === 'CLOCK' ? 'CLOCK' : 'SPREADSHEETS'; },
      getTriggerSourceId() { return t.type === 'CLOCK' ? null : h.spreadsheetId(); },
    }, 'Trigger');
  }

  function create(spec) {
    if (triggers.length >= TRIGGER_LIMIT) {
      throw err('Exception: This script has too many triggers. Triggers must be deleted from the script before more can be added.');
    }
    const t = Object.assign({ id: String(1000000 + (++triggerSeq)) }, spec);
    triggers.push(t);
    return triggerProxy(t);
  }

  function clockBuilder(handler) {
    const spec = { handler, type: 'CLOCK' };
    let self;
    const check = (cond, msg) => { if (!cond) throw err('Exception: ' + msg); };
    self = stub({
      toString() { return 'ClockTriggerBuilder'; },
      everyMinutes(n) { check([1, 5, 10, 15, 30].includes(n), 'Invalid argument: minutes. Must be 1, 5, 10, 15 or 30.'); spec.everyMinutes = n; return self; },
      everyHours(n) { check([1, 2, 4, 6, 8, 12].includes(n), 'Invalid argument: hours. Must be 1, 2, 4, 6, 8 or 12.'); spec.everyHours = n; return self; },
      everyDays(n) { check(Number.isInteger(n) && n >= 1, 'Invalid argument: days'); spec.everyDays = n; return self; },
      everyWeeks(n) { check(Number.isInteger(n) && n >= 1, 'Invalid argument: weeks'); spec.everyWeeks = n; return self; },
      onWeekDay(d) { spec.weekDay = String(d); return self; },
      onMonthDay(d) { spec.monthDay = d; return self; },
      atHour(n) { check(Number.isInteger(n) && n >= 0 && n <= 23, 'Invalid argument: hour'); spec.atHour = n; return self; },
      nearMinute(n) { check(Number.isInteger(n) && n >= 0 && n <= 59, 'Invalid argument: minute'); spec.nearMinute = n; return self; },
      inTimezone(tz) { spec.timezone = String(tz); return self; },
      at(date) { spec.at = new Date(realm.timeOf(date)).toISOString(); return self; },
      after(ms) { spec.after = ms; spec.at = new Date(h.clock.ms + ms).toISOString(); return self; },
      create() {
        const recurring = ['everyMinutes', 'everyHours', 'everyDays', 'everyWeeks', 'monthDay'].filter((k) => spec[k] !== undefined);
        check(recurring.length + (spec.at ? 1 : 0) >= 1, 'Missing schedule: call everyMinutes/everyHours/everyDays/everyWeeks/at/after before create().');
        check(recurring.length <= 1, 'Only one of everyMinutes/everyHours/everyDays/everyWeeks may be set.');
        check(spec.atHour === undefined || spec.everyDays !== undefined || spec.everyWeeks !== undefined,
          'atHour() needs everyDays() or everyWeeks().');
        check(!(spec.everyMinutes || spec.everyHours) || spec.atHour === undefined, 'atHour() can not be combined with everyMinutes/everyHours.');
        return create(Object.assign({}, spec));
      },
    }, 'ClockTriggerBuilder');
    return self;
  }

  const ScriptApp = stub({
    toString() { return 'ScriptApp'; },
    EventType,
    TriggerSource,
    WeekDay,
    AuthMode: enumOf('ScriptApp.AuthMode', ['NONE', 'CUSTOM_FUNCTION', 'LIMITED', 'FULL']),
    newTrigger(handler) {
      const fn = String(handler);
      let self;
      self = stub({
        toString() { return 'TriggerBuilder'; },
        timeBased() { return clockBuilder(fn); },
        forSpreadsheet() {
          const kind = (type) => () => stub({ create() { return create({ handler: fn, type }); } }, 'SpreadsheetTriggerBuilder');
          return stub({ onOpen: kind('ON_OPEN'), onEdit: kind('ON_EDIT'), onChange: kind('ON_CHANGE'), onFormSubmit: kind('ON_FORM_SUBMIT') }, 'SpreadsheetTriggerBuilder');
        },
      }, 'TriggerBuilder');
      return self;
    },
    getProjectTriggers() { return realm.arr(triggers.map(triggerProxy)); },
    getUserTriggers() { return realm.arr(triggers.map(triggerProxy)); },
    deleteTrigger(t) {
      const id = t && typeof t.getUniqueId === 'function' ? t.getUniqueId() : null;
      const i = triggers.findIndex((x) => x.id === id);
      if (i >= 0) triggers.splice(i, 1);
    },
    getService() {
      return stub({ getUrl() { return 'https://script.google.com/macros/s/FAKE_DEPLOYMENT_ID/exec'; }, isEnabled() { return false; } }, 'Service');
    },
    getScriptId() { return 'fake-script-id'; },
  }, 'ScriptApp');

  // ------------------------------------------------------------ Logger + console
  const fmt = (args) => util.formatWithOptions({ depth: 4, breakLength: Infinity }, ...args.map((a) => realm.toHost(a)));
  const log = (source, level) => function () {
    const message = fmt(Array.prototype.slice.call(arguments));
    h.logs.push({ source, level, message, at: h.isoNow() });
    if (h.opts.verbose) process.stdout.write('[vm ' + source + '.' + level + '] ' + message + '\n');
  };
  const loggerLines = [];
  const Logger = stub({
    toString() { return 'Logger'; },
    log(data) {
      const rest = Array.prototype.slice.call(arguments, 1);
      let message = typeof data === 'string' ? data : fmt([data]);
      if (rest.length) { let i = 0; message = message.replace(/%s|%d|%f/g, () => (i < rest.length ? String(realm.toHost(rest[i++])) : '')); }
      loggerLines.push(message);
      h.logs.push({ source: 'Logger', level: 'log', message, at: h.isoNow() });
      if (h.opts.verbose) process.stdout.write('[vm Logger] ' + message + '\n');
      return Logger;
    },
    getLog() { return loggerLines.join('\n'); },
    clear() { loggerLines.length = 0; },
  }, 'Logger');
  const timers = new Map();
  const consoleFake = {
    log: log('console', 'log'),
    info: log('console', 'info'),
    warn: log('console', 'warn'),
    error: log('console', 'error'),
    debug: log('console', 'debug'),
    time(label) { timers.set(label || 'default', h.clock.ms); },
    timeEnd(label) { const k = label || 'default'; log('console', 'log')(k + ': ' + (h.clock.ms - (timers.get(k) || h.clock.ms)) + 'ms'); timers.delete(k); },
  };

  // Services this project should never touch: present so misuse fails with a clear message.
  const unused = {};
  for (const name of ['HtmlService', 'DriveApp', 'GmailApp', 'ContentService', 'DocumentApp', 'CalendarApp', 'FormApp']) {
    unused[name] = stub({ toString() { return name; } }, name);
  }

  return {
    globals: Object.assign({ PropertiesService, CacheService, LockService, MailApp, Session, ScriptApp, Logger, console: consoleFake }, unused),
    scriptProps, userProps, docProps, scriptCache, userCache, docCache,
    lockScopes, releaseExecutionLocks, triggers,
    triggerProxy,
  };
}

module.exports = { createServices, TRIGGER_LIMIT };
