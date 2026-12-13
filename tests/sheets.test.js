'use strict';
// WS-C: Sheet layer (src/Sheets.gs). Loads only Config.gs, Sheets.gs, Setup.gs and the Wave 2 stubs.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const { createEnv } = require('./harness');

const ROOT = path.join(__dirname, '..');
const FILES = [
  path.join(ROOT, 'src', 'Config.gs'),
  path.join(ROOT, 'src', 'Sheets.gs'),
  path.join(ROOT, 'src', 'Setup.gs'),
  path.join(ROOT, 'tests', 'stubs', 'wave2-stubs.gs'),
];
const NOW = '2026-12-13T15:00:00Z';

function makeEnv(extra) {
  return createEnv(Object.assign({
    now: NOW,
    properties: { DIMO_API_KEY: crypto.randomBytes(32).toString('hex') },
    files: FILES,
    userEmail: 'owner@example.com',
  }, extra || {}));
}

/** Evaluates in the VM and returns a JSON round-trip (avoids cross-realm objects). */
function j(env, expr) {
  return JSON.parse(env.eval('JSON.stringify(' + expr + ')'));
}

function t(v) {
  return v && typeof v.getTime === 'function' ? v.getTime() : v;
}

test('ensureTabs_ creates every tab in TAB_ORDER with frozen bold headers, and is idempotent', () => {
  const env = makeEnv();
  env.call('ensureTabs_');
  const order = j(env, 'TAB_ORDER.map(function (k) { return TABS[k].name; })');
  const names = env.sheetNames().filter((n) => order.includes(n));
  assert.deepEqual(names, order);

  for (const key of j(env, 'TAB_ORDER')) {
    const def = j(env, 'TABS.' + key);
    if (!def.headers) continue;
    assert.deepEqual(env.sheet(def.name).headers(), def.headers, def.name + ' headers');
    assert.equal(env.eval(`ss_().getSheetByName(${JSON.stringify(def.name)}).getFrozenRows()`), 1);
  }
  assert.equal(env.eval("ss_().getSheetByName('History').getRange(1, 1).getFontWeight()"), 'bold');

  const before = JSON.stringify(env.sheetNames().map((n) => [n, env.sheet(n).values()]));
  env.call('ensureTabs_');
  env.call('ensureTabs_');
  const after = JSON.stringify(env.sheetNames().map((n) => [n, env.sheet(n).values()]));
  assert.equal(after, before);
});

test('ensureTabs_ sets number formats from header text', () => {
  const env = makeEnv();
  env.call('ensureTabs_');
  const fmt = (tab, header) => env.eval(
    `(function () { var sh = ss_().getSheetByName(${JSON.stringify(tab)});
       var h = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
       return sh.getRange(2, h.indexOf(${JSON.stringify(header)}) + 1).getNumberFormat(); })()`);
  assert.equal(fmt('History', 'Hour'), 'yyyy-mm-dd hh:mm');
  assert.equal(fmt('Daily', 'Date'), 'yyyy-mm-dd');
  assert.equal(fmt('Log', 'Time'), 'yyyy-mm-dd hh:mm');
  assert.equal(fmt('Status', 'Tire FL (psi)'), '0.0');
  assert.equal(fmt('Status', 'Coolant (°F)'), '0');
  assert.equal(fmt('History', 'Speed max (mph)'), '0');
  assert.equal(fmt('History', 'Odometer (mi)'), '#,##0.0');
  assert.equal(fmt('Status', '12V (V)'), '0.00');
  assert.equal(fmt('Status', 'Fuel (est gal)'), '0.0');
  assert.equal(fmt('Status', 'Fuel %'), '0');
  assert.equal(fmt('Daily', 'Est MPG'), '0.0');
});

test('ensureTabs_ appends missing headers to an existing tab without reordering or clearing it', () => {
  const env = makeEnv();
  env.eval(`(function () {
    var sh = ss_().insertSheet('History');
    sh.getRange(1, 1, 2, 3).setValues([
      ['Car', 'My notes', 'Hour'],
      ['Fusion', 'keep me', new Date('2026-12-13T10:00:00Z')],
    ]);
  })()`);
  env.call('ensureTabs_');
  const headers = env.sheet('History').headers();
  assert.deepEqual(headers.slice(0, 3), ['Car', 'My notes', 'Hour']);
  const schema = j(env, 'TABS.HISTORY.headers');
  for (const h of schema) assert.ok(headers.includes(h), 'missing ' + h);
  assert.equal(headers.length, 3 + schema.length - 2);
  const rows = env.sheet('History').rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]['My notes'], 'keep me');
  assert.equal(t(rows[0].Hour), Date.parse('2026-12-13T10:00:00Z'));
});

test('ensureTabs_ never touches an existing Dashboard tab', () => {
  const env = makeEnv();
  env.eval("ss_().insertSheet('Dashboard').getRange(1, 1).setValue('my card')");
  env.call('ensureTabs_');
  assert.deepEqual(env.sheet('Dashboard').values()[0].slice(0, 1), ['my card']);
});

test('upsertRows_ on the History key: same car+hour twice -> one row, values updated', () => {
  const env = makeEnv();
  env.call('ensureTabs_');
  const r1 = j(env, `upsertRows_('History', TABS.HISTORY.key, [
    {'Hour': new Date('2026-12-13T13:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 1000.1, 'Fuel % (last)': 50},
    {'Hour': new Date('2026-12-13T14:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 1010.2, 'Fuel % (last)': 49},
    {'Hour': new Date('2026-12-13T14:00:00Z'), 'Car': 'HR-V', 'Odometer (mi)': 500, 'Fuel % (last)': 80},
  ])`);
  assert.deepEqual(r1, { inserted: 3, updated: 0 });

  // Second collect in the same hour: fresh Date instances, new values.
  const r2 = j(env, `upsertRows_('History', TABS.HISTORY.key, [
    {'Hour': new Date('2026-12-13T14:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 1012.5, 'Fuel % (last)': 47},
    {'Hour': new Date('2026-12-13T15:00:00Z'), 'Car': 'Fusion', 'Odometer (mi)': 1020, 'Fuel % (last)': 46},
  ])`);
  assert.deepEqual(r2, { inserted: 1, updated: 1 });

  const rows = env.sheet('History').rows();
  assert.equal(rows.length, 4);
  const keys = rows.map((r) => r.Car + '@' + t(r.Hour));
  assert.equal(new Set(keys).size, 4, 'no duplicate car+hour');
  const f14 = rows.find((r) => r.Car === 'Fusion' && t(r.Hour) === Date.parse('2026-12-13T14:00:00Z'));
  assert.equal(f14['Odometer (mi)'], 1012.5);
  assert.equal(f14['Fuel % (last)'], 47);
  const h14 = rows.find((r) => r.Car === 'HR-V');
  assert.equal(h14['Odometer (mi)'], 500, 'other car untouched');
});

test('upsertRows_: missing keys and null blank the schema cell; user columns survive', () => {
  const env = makeEnv();
  env.call('ensureTabs_');
  env.eval(`(function () {
    var sh = ss_().getSheetByName('Status');
    sh.getRange(1, sh.getLastColumn() + 1).setValue('My column');
  })()`);
  env.eval(`upsertRows_('Status', ['Car'], [{'Car': 'Fusion', 'Fuel %': 50, '12V (V)': 12.6, 'Odometer (mi)': 10}])`);
  env.eval(`(function () {
    var sh = ss_().getSheetByName('Status');
    sh.getRange(2, sh.getLastColumn()).setValue('mine');
  })()`);
  const r = j(env, `upsertRows_('Status', ['Car'], [{'Car': 'Fusion', 'Fuel %': 48, '12V (V)': null}])`);
  assert.deepEqual(r, { inserted: 0, updated: 1 });
  const rows = env.sheet('Status').rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]['Fuel %'], 48);
  assert.equal(rows[0]['12V (V)'], '');
  assert.equal(rows[0]['Odometer (mi)'], '');
  assert.equal(rows[0]['My column'], 'mine');
});

test('upsertRows_ Date keys match by getTime(), against Dates read back from the sheet', () => {
  const env = makeEnv();
  env.call('ensureTabs_');
  env.eval(`upsertRows_('Daily', TABS.DAILY.key, [
    {'Date': new Date('2026-12-12T05:00:00Z'), 'Car': 'Fusion', 'Miles driven': 10},
    {'Date': new Date('2026-12-13T05:00:00Z'), 'Car': 'Fusion', 'Miles driven': 20},
  ])`);
  // Same instant, built differently (epoch ms), plus a key Car given as a string vs number check below.
  const r = j(env, `upsertRows_('Daily', TABS.DAILY.key, [
    {'Date': new Date(Date.parse('2026-12-13T05:00:00Z')), 'Car': 'Fusion', 'Miles driven': 25},
    {'Date': new Date('2026-12-13T05:00:01Z'), 'Car': 'Fusion', 'Miles driven': 1},
  ])`);
  assert.deepEqual(r, { inserted: 1, updated: 1 });
  const rows = env.sheet('Daily').rows();
  assert.equal(rows.length, 3);
  assert.equal(rows.find((x) => t(x.Date) === Date.parse('2026-12-13T05:00:00Z'))['Miles driven'], 25);

  // String() equality for non-Date keys: number 1001 matches '1001'.
  env.eval(`upsertRows_('Signals', TABS.SIGNALS.key, [{'Car': 'Fusion', 'Token ID': 1001, 'Signal': 'speed', 'Last value': 1}])`);
  const r2 = j(env, `upsertRows_('Signals', ['Token ID', 'Signal'], [{'Token ID': '1001', 'Signal': 'speed', 'Car': 'Fusion', 'Last value': 2}])`);
  assert.deepEqual(r2, { inserted: 0, updated: 1 });
});

test('upsertRows_ de-duplicates keys repeated within one batch', () => {
  const env = makeEnv();
  env.call('ensureTabs_');
  const r = j(env, `upsertRows_('History', TABS.HISTORY.key, [
    {'Hour': new Date('2026-12-13T14:00:00Z'), 'Car': 'Fusion', 'RPM max': 2000},
    {'Hour': new Date('2026-12-13T14:00:00Z'), 'Car': 'Fusion', 'RPM max': 2500},
  ])`);
  assert.equal(r.inserted, 1);
  const rows = env.sheet('History').rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]['RPM max'], 2500);
});

test('readRows_ maps by header name when the user reorders columns', () => {
  const env = makeEnv();
  env.eval(`(function () {
    var sh = ss_().insertSheet('Daily');
    var h = TABS.DAILY.headers.slice().reverse();
    sh.getRange(1, 1, 1, h.length).setValues([h]);
  })()`);
  env.call('ensureTabs_');
  env.eval(`upsertRows_('Daily', TABS.DAILY.key, [{'Date': new Date('2026-12-13T05:00:00Z'), 'Car': 'HR-V', 'Est MPG': 31.4}])`);
  const rows = j(env, `readRows_('Daily')`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].Car, 'HR-V');
  assert.equal(rows[0]['Est MPG'], 31.4);
  assert.equal(env.sheet('Daily').values()[1][0], '', 'Max speed (first column after reversal) is blank');
  assert.equal(env.eval(`readRows_('Daily')[0]['Date'] instanceof Date`), true);
});

test('upsertRows_ handles ~20k History rows: one read, a few writes, correct result', () => {
  const env = makeEnv();
  env.call('ensureTabs_');
  env.eval(`(function () {
    var rows = [];
    var t0 = Date.parse('2024-09-01T00:00:00Z');
    for (var i = 0; i < 10000; i++) {
      rows.push({'Hour': new Date(t0 + i * 3600000), 'Car': 'Fusion', 'Odometer (mi)': i});
      rows.push({'Hour': new Date(t0 + i * 3600000), 'Car': 'HR-V', 'Odometer (mi)': i});
    }
    appendRows_('History', rows);
  })()`);
  // Count range reads/writes made by the upsert itself.
  const counts = j(env, `(function () {
    var sh = ss_().getSheetByName('History');
    var calls = {getValues: 0, setValues: 0, setValue: 0};
    var origFn = sh.getRange;
    var orig = origFn.bind(sh);
    sh.getRange = function () {
      var r = orig.apply(null, arguments);
      ['getValues', 'setValues', 'setValue'].forEach(function (m) {
        var f = r[m].bind(r);
        r[m] = function () { calls[m]++; return f.apply(null, arguments); };
      });
      return r;
    };
    var t0 = Date.parse('2024-09-01T00:00:00Z');
    var res = upsertRows_('History', TABS.HISTORY.key, [
      {'Hour': new Date(t0 + 9998 * 3600000), 'Car': 'Fusion', 'Odometer (mi)': -1},
      {'Hour': new Date(t0 + 9999 * 3600000), 'Car': 'Fusion', 'Odometer (mi)': -2},
      {'Hour': new Date(t0 + 9999 * 3600000), 'Car': 'HR-V', 'Odometer (mi)': -3},
      {'Hour': new Date(t0 + 10000 * 3600000), 'Car': 'Fusion', 'Odometer (mi)': -4},
    ]);
    sh.getRange = origFn;
    return {res: res, calls: calls};
  })()`);
  assert.deepEqual(counts.res, { inserted: 1, updated: 3 });
  assert.equal(counts.calls.getValues, 1, 'one read');
  assert.equal(counts.calls.setValue, 0, 'never one setValue per cell');
  assert.ok(counts.calls.setValues <= 2, 'updates in one contiguous block plus one append, got ' + counts.calls.setValues);
  assert.equal(env.sheet('History').rows().length, 20001);
});

test('appendRows_ writes by header name and returns the count', () => {
  const env = makeEnv();
  env.call('ensureTabs_');
  const n = env.eval(`appendRows_('Trouble codes', [
    {'Car': 'Fusion', 'Code': 'P2196', 'Reported at': new Date('2026-04-15T14:20:00Z'), 'Source': 'migrated'},
    {'Car': 'HR-V', 'Code': 'P0420', 'Source': 'manual', 'Notes': 'test'},
  ])`);
  assert.equal(n, 2);
  const rows = env.sheet('Trouble codes').rows();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].Code, 'P2196');
  assert.equal(rows[1].Notes, 'test');
  assert.equal(rows[1]['Reported at'], '');
});

test('logRun_ writes Time/Function/Car/Result/Message and maps ok to ok|error|skipped', () => {
  const env = makeEnv();
  env.eval(`logRun_('collect', 'fusion', true, 'fine')`);
  env.eval(`logRun_('collect', 'hrv', false, new Error('boom'))`);
  env.eval(`logRun_('collect', null, 'skipped', 'busy')`);
  const rows = env.sheet('Log').rows();
  assert.deepEqual(rows.map((r) => [r.Function, r.Car, r.Result, r.Message]), [
    ['collect', 'Fusion', 'ok', 'fine'],
    ['collect', 'HR-V', 'error', 'boom'],
    ['collect', '', 'skipped', 'busy'],
  ]);
  assert.equal(t(rows[0].Time), Date.parse(NOW));
});

test('logRun_ caps the Log at APP.LOG_MAX_ROWS, deleting the oldest rows', () => {
  const env = makeEnv();
  env.eval('APP.LOG_MAX_ROWS = 5');
  for (let i = 1; i <= 8; i++) env.eval(`logRun_('collect', null, true, 'run ${i}')`);
  const rows = env.sheet('Log').rows();
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.map((r) => r.Message), ['run 4', 'run 5', 'run 6', 'run 7', 'run 8']);
  assert.deepEqual(env.sheet('Log').headers(), ['Time', 'Function', 'Car', 'Result', 'Message']);
});

test('logRun_ scrubs JWTs, 64-hex keys, Bearer tokens and the API key value', () => {
  const key = crypto.randomBytes(32).toString('hex');
  const env = makeEnv({ properties: { DIMO_API_KEY: key } });
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl';
  const otherHex = crypto.randomBytes(32).toString('hex');
  const msg = `token ${jwt} key 0x${otherHex} raw ${key} auth: Bearer abc.def-123 status 401`;
  env.eval(`logRun_('getDevJwt_', null, false, ${JSON.stringify(msg)})`);
  const logged = env.sheet('Log').rows()[0].Message;
  assert.ok(!logged.includes('eyJ'), logged);
  assert.ok(!logged.includes(otherHex), logged);
  assert.ok(!logged.includes(key), logged);
  assert.ok(!logged.includes('abc.def-123'), logged);
  assert.ok(logged.includes('[redacted]'));
  assert.ok(logged.includes('status 401'), 'non-secret text kept');
  // Short hex (a tokenId, an address) is not redacted.
  env.eval(`logRun_('x', null, true, 'addr 0xbA5738a18d83D41847dfFbDC6101d37C69c9B0cF id 1001')`);
  assert.match(env.sheet('Log').rows()[1].Message, /0xbA5738a18d83D41847dfFbDC6101d37C69c9B0cF id 1001/);
});

test('withScriptLock_ runs fn and releases; when busy, logs skipped and returns null', () => {
  const env = makeEnv();
  env.eval(`(function () {
    var held = false;
    globalThis.__lockLog = [];
    globalThis.__lockBusy = false;
    LockService.getScriptLock = function () {
      return {
        tryLock: function (ms) { __lockLog.push('try:' + ms); if (__lockBusy || held) return false; held = true; return true; },
        releaseLock: function () { __lockLog.push('release'); held = false; },
        hasLock: function () { return held; },
      };
    };
  })()`);
  assert.equal(env.eval(`withScriptLock_('collect', function () { return 42; })`), 42);
  assert.throws(() => env.eval(`withScriptLock_('collect', function () { throw new Error('inner'); })`), /inner/);
  assert.deepEqual(j(env, '__lockLog'), ['try:1000', 'release', 'try:1000', 'release'], 'released in finally');

  env.eval('__lockBusy = true');
  let ran = false;
  const res = env.eval(`withScriptLock_('collect', function () { globalThis.__ran = true; return 1; })`);
  ran = env.eval('typeof __ran !== "undefined"');
  assert.equal(res, null);
  assert.equal(ran, false);
  const log = env.sheet('Log').rows();
  assert.equal(log.length, 1);
  assert.equal(log[0].Function, 'collect');
  assert.equal(log[0].Result, 'skipped');
  assert.deepEqual(j(env, '__lockLog').slice(-1), ['try:1000'], 'no release when the lock was never taken');
});

test('withScriptLock_ with the harness lock: another execution holds it -> skipped', () => {
  const env = makeEnv();
  env.call('ensureTabs_');
  const release = env.holdLock();
  assert.equal(env.call('withScriptLock_', 'backfillStep', () => 'ran'), null);
  assert.equal(env.sheet('Log').rows().slice(-1)[0].Result, 'skipped');
  release();
  assert.equal(env.eval(`withScriptLock_('backfillStep', function () { return 'ran'; })`), 'ran');
  assert.equal(env.lockHolder(), null, 'released after the run');
});

test('noteRunOutcome_: one failure email per local day after APP.FAILURE_EMAIL_AFTER; success resets', () => {
  const env = makeEnv();
  env.call('ensureTabs_');
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl';
  const streakKey = 'FAIL_STREAK_collect';
  const fail = (m) => env.eval(`noteRunOutcome_('collect', false, ${JSON.stringify(m)})`);

  fail('err 1');
  fail('err 2');
  assert.equal(env.mail.length, 0);
  assert.equal(env.props()[streakKey], '2');
  fail('err 3 ' + jwt);
  assert.equal(env.mail.length, 1);
  const m = env.mail[0];
  assert.equal(m.to, 'owner@example.com');
  assert.match(m.subject, /collect/);
  assert.match(m.body, /collect/);
  assert.match(m.body, /err 3/);
  assert.ok(!m.body.includes('eyJ'), 'message scrubbed');
  assert.match(m.body, /Sheet: \S+/);
  assert.equal(env.props().FAIL_EMAIL_DATE, '2026-12-13');

  for (let i = 4; i <= 8; i++) fail('err ' + i);
  assert.equal(env.mail.length, 1, 'at most once per day');
  assert.equal(env.props()[streakKey], '8');

  env.setNow('2026-12-14T15:00:00Z');
  fail('err 9');
  assert.equal(env.mail.length, 2, 'a new local day allows one more');
  fail('err 10');
  assert.equal(env.mail.length, 2);

  env.eval(`noteRunOutcome_('collect', true, 'ok')`);
  assert.equal(env.props()[streakKey], '0');
  env.setNow('2026-12-15T15:00:00Z');
  fail('a');
  fail('b');
  assert.equal(env.mail.length, 2, 'streak restarted after success');
});

test('noteRunOutcome_ uses ALERT_EMAILS and the APP.TZ day boundary', () => {
  const env = makeEnv({
    properties: {
      DIMO_API_KEY: crypto.randomBytes(32).toString('hex'),
      ALERT_EMAILS: ' a@example.com, b@example.com ,',
      FAIL_EMAIL_DATE: '2026-12-13',
      FAIL_STREAK_dailyHealth: '5',
    },
  });
  // 2026-12-14T03:00Z is still 2026-12-13 in New York: no second email that day.
  env.setNow('2026-12-14T03:00:00Z');
  env.eval(`noteRunOutcome_('dailyHealth', false, 'x')`);
  assert.equal(env.mail.length, 0);
  env.setNow('2026-12-14T06:00:00Z');
  env.eval(`noteRunOutcome_('dailyHealth', false, 'x')`);
  assert.equal(env.mail.length, 1);
  assert.equal(env.mail[0].to, 'a@example.com,b@example.com');
  assert.match(env.mail[0].subject, /dailyHealth/);
});
