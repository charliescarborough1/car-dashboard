'use strict';
// WS-C: setup(), installTriggers_(), onOpen() (src/Setup.gs). Loads only Config.gs,
// Sheets.gs, Setup.gs and tests/stubs/wave2-stubs.gs (collect, startBackfill_, …).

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

function makeEnv(props, extra) {
  return createEnv(Object.assign({
    now: NOW,
    properties: props === undefined ? { DIMO_API_KEY: crypto.randomBytes(32).toString('hex') } : props,
    files: FILES,
    userEmail: 'owner@example.com',
  }, extra || {}));
}

function j(env, expr) {
  return JSON.parse(env.eval('JSON.stringify(' + expr + ')'));
}

/** Trigger set without ids, sorted, so two runs can be compared. */
function triggerSet(env) {
  return env.triggers()
    .map((tr) => { const c = Object.assign({}, tr); delete c.id; return JSON.stringify(c, Object.keys(c).sort()); })
    .sort();
}

function stubCalls(env) {
  return j(env, 'STUB_CALLS.map(function (c) { return c.name; })');
}

/** Everything setup is allowed to own, minus the Log (which records each run). */
function snapshot(env) {
  return {
    names: env.sheetNames(),
    sheets: env.sheetNames().filter((n) => n !== 'Log').map((n) => [n, env.sheet(n).values()]),
    logHeaders: env.sheet('Log').headers(),
    triggers: triggerSet(env),
    props: env.props(),
  };
}

test('setup: tabs, two triggers, seed, alert email, then collect and startBackfill_', () => {
  const env = makeEnv();
  const res = j(env, 'setup()');
  assert.equal(res.ok, true);

  const order = j(env, 'TAB_ORDER.map(function (k) { return TABS[k].name; })');
  assert.deepEqual(env.sheetNames().filter((n) => order.includes(n)), order);
  assert.deepEqual(env.sheet('History').headers(), j(env, 'TABS.HISTORY.headers'));

  const trig = env.triggers();
  assert.equal(trig.length, 2);
  const collect = trig.find((x) => x.handler === 'collect');
  const health = trig.find((x) => x.handler === 'dailyHealth');
  assert.equal(collect.everyMinutes, 30);
  assert.equal(health.atHour, 9);
  assert.equal(health.everyDays, 1);
  if ('timezone' in health) assert.equal(health.timezone, 'America/New_York');

  const p = env.props();
  assert.equal(p.LAST_DTC_TS_1001, '2026-04-15T14:20:00Z');
  assert.equal(p.ALERT_EMAILS, 'owner@example.com');
  assert.deepEqual(stubCalls(env), ['collect', 'startBackfill_']);
  assert.ok(env.toasts.some((x) => /Setup complete/.test(x.message)), 'summary toast');
});

test('re-running setup() changes nothing: same tabs, headers, trigger set and properties', () => {
  const env = makeEnv();
  env.call('setup');
  const first = snapshot(env);
  env.call('setup');
  const second = snapshot(env);
  assert.deepEqual(second.names, first.names);
  assert.deepEqual(second.sheets, first.sheets);
  assert.deepEqual(second.logHeaders, first.logHeaders);
  assert.deepEqual(second.triggers, first.triggers);
  assert.equal(env.triggers().length, 2);
  assert.deepEqual(second.props, first.props);
  // A third run for good measure.
  env.call('setup');
  assert.deepEqual(triggerSet(env), first.triggers);
  assert.deepEqual(env.props(), first.props);
});

test('missing DIMO_API_KEY: clear message, no triggers, no tabs, nothing run', () => {
  const env = makeEnv({});
  const before = env.sheetNames();
  let res;
  assert.doesNotThrow(() => { res = j(env, 'setup()'); });
  assert.equal(res.ok, false);
  assert.match(res.message, /DIMO_API_KEY/);
  assert.match(res.message, /Extensions → Apps Script/);
  assert.match(res.message, /Project Settings/);
  assert.match(res.message, /Script Properties/);
  assert.equal(env.ui.alerts.length, 1, 'shown as a dialog');
  assert.match(env.ui.alerts[0].message, /DIMO_API_KEY/);
  assert.equal(env.triggers().length, 0);
  assert.deepEqual(env.sheetNames(), before);
  assert.deepEqual(stubCalls(env), []);
  // ss_() may remember the Sheet ID (needed by the web app); nothing else is written.
  assert.deepEqual(Object.keys(env.props()).filter((k) => k !== 'CAR_DASHBOARD_SHEET_ID'), []);

  // A blank value counts as missing too.
  const env2 = makeEnv({ DIMO_API_KEY: '   ' });
  assert.equal(j(env2, 'setup()').ok, false);
  assert.equal(env2.triggers().length, 0);
});

test('missing Local.gs placeholders: clear message, no triggers, no tabs, nothing run', () => {
  const env = makeEnv(undefined, { local: false });
  const before = env.sheetNames();
  const res = j(env, 'setup()');
  assert.equal(res.ok, false);
  assert.match(res.message, /Local\.gs/);
  assert.match(res.message, /tokenId/);
  assert.equal(env.ui.alerts.length, 1);
  assert.equal(env.triggers().length, 0);
  assert.deepEqual(env.sheetNames(), before);
  assert.deepEqual(stubCalls(env), []);
});

test('the DTC seed never overwrites a newer timestamp, and ALERT_EMAILS is kept', () => {
  const env = makeEnv({
    DIMO_API_KEY: crypto.randomBytes(32).toString('hex'),
    LAST_DTC_TS_1001: '2026-11-30T12:00:00Z',
    ALERT_EMAILS: 'someone@example.com',
  });
  env.call('setup');
  assert.equal(env.props().LAST_DTC_TS_1001, '2026-11-30T12:00:00Z');
  assert.equal(env.props().ALERT_EMAILS, 'someone@example.com');
  assert.equal(env.props().LAST_DTC_TS_1002, undefined, 'no seed for the HR-V');
});

test('installTriggers_ removes only this project\'s triggers and de-duplicates them', () => {
  const env = makeEnv();
  env.eval(`(function () {
    ScriptApp.newTrigger('collect').timeBased().everyMinutes(5).create();
    ScriptApp.newTrigger('collect').timeBased().everyMinutes(30).create();
    ScriptApp.newTrigger('backfillStep').timeBased().everyMinutes(5).create();
    ScriptApp.newTrigger('someoneElsesJob').timeBased().everyHours(1).create();
  })()`);
  env.call('installTriggers_');
  const handlers = env.triggers().map((x) => x.handler).sort();
  assert.deepEqual(handlers, ['collect', 'dailyHealth', 'someoneElsesJob']);
  assert.equal(env.triggers().find((x) => x.handler === 'collect').everyMinutes, 30);
});

test('a failing first collect() is logged and setup still completes', () => {
  const env = makeEnv();
  env.eval("STUB_THROW.collect = 'DIMO said no'");
  let res;
  assert.doesNotThrow(() => { res = j(env, 'setup()'); });
  assert.equal(res.ok, true);
  assert.equal(res.steps.collect, 'error');
  assert.equal(env.triggers().length, 2);
  assert.deepEqual(stubCalls(env), ['collect', 'startBackfill_']);
  const errors = env.sheet('Log').rows().filter((r) => r.Result === 'error');
  assert.ok(errors.some((r) => /DIMO said no/.test(r.Message)), JSON.stringify(errors));
});

test('a failing startBackfill_() is logged and setup still completes', () => {
  const env = makeEnv();
  env.eval("STUB_THROW.startBackfill_ = 'backfill broke'");
  const res = j(env, 'setup()');
  assert.equal(res.ok, true);
  assert.equal(res.steps.backfill, 'error');
  assert.ok(env.sheet('Log').rows().some((r) => r.Result === 'error' && /backfill broke/.test(r.Message)));
});

test('setup does not restart a finished backfill', () => {
  const env = makeEnv({ DIMO_API_KEY: crypto.randomBytes(32).toString('hex'), BACKFILL_DONE: 'true' });
  const res = j(env, 'setup()');
  assert.equal(res.ok, true);
  assert.deepEqual(stubCalls(env), ['collect']);
});

test('setup never writes the API key anywhere', () => {
  const key = crypto.randomBytes(32).toString('hex');
  const env = makeEnv({ DIMO_API_KEY: key });
  env.eval("STUB_THROW.collect = 'failed with key " + key + "'");
  env.call('setup');
  for (const n of env.sheetNames()) {
    assert.ok(!JSON.stringify(env.sheet(n).values()).includes(key), 'key leaked into ' + n);
  }
  assert.ok(!JSON.stringify(env.mail).includes(key));
});

test('onOpen adds the Car Dashboard menu', () => {
  const env = makeEnv();
  env.call('onOpen');
  const m = env.menus().find((x) => x.caption === 'Car Dashboard');
  assert.ok(m, 'menu added');
  assert.deepEqual(m.items.filter((i) => !i.separator).map((i) => [i.caption, i.functionName]), [
    ['Run collect now', 'collect'],
    ['Daily health now', 'dailyHealth'],
    ['Build dashboard', 'buildDashboard'],
    ['Analyze a moment…', 'analyzeMomentPrompt'],
    ['Restart backfill', 'restartBackfill'],
    ['Setup', 'setup'],
  ]);
  // No UI (trigger context): onOpen must not throw.
  const env2 = makeEnv(undefined, { uiAvailable: false });
  assert.doesNotThrow(() => env2.call('onOpen'));
});

test('analyzeMomentPrompt asks for car and time, then calls analyzeMoment', () => {
  const env = makeEnv();
  env.ui.promptResponses.push({ text: 'Fusion', button: 'OK' }, { text: '2026-04-15T14:20:00Z', button: 'OK' });
  env.call('analyzeMomentPrompt');
  assert.deepEqual(j(env, 'STUB_CALLS'), [{ name: 'analyzeMoment', args: ['fusion', '2026-04-15T14:20:00.000Z'] }]);
  assert.equal(env.ui.prompts.length, 2);

  // Unknown car: alert, no call. Cancel: no call.
  const env2 = makeEnv();
  env2.ui.promptResponses.push({ text: 'Tesla', button: 'OK' });
  env2.call('analyzeMomentPrompt');
  assert.deepEqual(stubCalls(env2), []);
  assert.match(env2.ui.alerts[0].message, /Unknown car/);
  const env3 = makeEnv();
  env3.ui.promptResponses.push({ text: 'hrv', button: 'CANCEL' });
  env3.call('analyzeMomentPrompt');
  assert.deepEqual(stubCalls(env3), []);
});

test('setupParseTime_ reads ISO and local "YYYY-MM-DD HH:MM"', () => {
  const env = makeEnv();
  assert.equal(env.eval("setupParseTime_('2026-04-15T14:20:00Z').toISOString()"), '2026-04-15T14:20:00.000Z');
  assert.equal(env.eval("setupParseTime_('nonsense')"), null);
  assert.equal(env.eval("setupParseTime_('')"), null);
  assert.equal(env.eval("setupParseTime_('2026-03-14 14:30') instanceof Date"), true);
});
