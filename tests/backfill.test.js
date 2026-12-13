'use strict';
// WS-F: Resumable historical backfill (src/Backfill.gs).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createEnv, randomTestKey } = require('./harness');
const { makeDataset } = require('./fixtures/datasets');

const ROOT = path.join(__dirname, '..');
const FILES = [
  'Crypto.gs', 'Config.gs', 'Auth.gs', 'Sheets.gs', 'Dimo.gs',
  'Health.gs', 'Derive.gs', 'Trouble.gs', 'Collect.gs', 'Backfill.gs',
].map((f) => path.join(ROOT, 'src', f));

function makeEnv(opts) {
  return createEnv(Object.assign({
    now: '2026-12-13T15:00:00Z',
    properties: { DIMO_API_KEY: randomTestKey() },
    files: FILES,
  }, opts || {}));
}

test('startBackfill_: resets cursors, sets BACKFILL_DONE=false, installs 5-min trigger once', () => {
  const env = makeEnv({
    properties: {
      DIMO_API_KEY: randomTestKey(),
      BACKFILL_DONE: 'true',
      BACKFILL_CURSOR_1001: '{"toIso":"2026-10-01T00:00:00Z"}',
    },
  });

  env.call('startBackfill_');
  assert.equal(env.props().BACKFILL_DONE, 'false');
  assert.equal(env.props().BACKFILL_CURSOR_1001, undefined);
  assert.equal(env.triggers().filter((t) => t.handler === 'backfillStep').length, 1);
  assert.equal(env.triggers()[0].everyMinutes, 5);

  // Calling again does not duplicate the trigger
  env.call('startBackfill_');
  assert.equal(env.triggers().filter((t) => t.handler === 'backfillStep').length, 1);
});

test('backfillStep(): walks default datasets back to 2026-09-01, stops on 2 empty chunks, deletes trigger, logs earliest date', () => {
  const env = makeEnv();
  env.call('ensureTabs_');
  env.call('startBackfill_');

  const done = env.call('backfillStep');
  assert.equal(done, true);
  assert.equal(env.props().BACKFILL_DONE, 'true');
  assert.equal(env.triggers().filter((t) => t.handler === 'backfillStep').length, 0, 'trigger deleted');

  // Fusion and HR-V History spans back to 2026-09-01
  const hist = env.sheet('History').rows();
  const fusionHours = hist.filter((r) => r['Car'] === 'Fusion').map((r) => r['Hour'].getTime());
  const hrvHours = hist.filter((r) => r['Car'] === 'HR-V').map((r) => r['Hour'].getTime());
  assert.ok(fusionHours.length > 2000);
  assert.ok(hrvHours.length > 2000);
  assert.equal(new Date(Math.min(...fusionHours)).toISOString().slice(0, 10), '2026-09-01');
  assert.equal(new Date(Math.min(...hrvHours)).toISOString().slice(0, 10), '2026-09-01');

  // Verify Log contains earliest date per car
  const log = env.sheet('Log').rows();
  assert.ok(log.some((r) => r['Function'] === 'backfillStep' && r['Car'] === 'Fusion' && /2026-09-01/.test(r['Message'])));
  assert.ok(log.some((r) => r['Function'] === 'backfillStep' && r['Car'] === 'HR-V' && /2026-09-01/.test(r['Message'])));

  // Daily rebuilt for both cars, and sum of Daily miles equals odometer delta across History
  const daily = env.sheet('Daily').rows();
  assert.ok(daily.some((r) => r['Car'] === 'Fusion' && r['Fill-up detected'] === 'Y' && r['Est MPG'] !== ''));
  assert.ok(daily.some((r) => r['Car'] === 'HR-V'));

  for (const carName of ['Fusion', 'HR-V']) {
    const carHist = hist
      .filter((r) => r['Car'] === carName && typeof r['Odometer (mi)'] === 'number')
      .sort((a, b) => a['Hour'].getTime() - b['Hour'].getTime());
    const blankMilesRows = carHist.filter((r) => r['Miles this hour'] === '');
    assert.equal(blankMilesRows.length, 1, carName + ' has only its very first History hour blank (no boundary gaps)');
    assert.equal(blankMilesRows[0]['Hour'].getTime(), carHist[0]['Hour'].getTime());

    const odoDelta = Math.round((carHist[carHist.length - 1]['Odometer (mi)'] - carHist[0]['Odometer (mi)']) * 10) / 10;
    const dailyMilesSum = Math.round(
      daily.filter((r) => r['Car'] === carName && typeof r['Miles driven'] === 'number')
        .reduce((sum, r) => sum + r['Miles driven'], 0) * 10
    ) / 10;
    assert.equal(dailyMilesSum, odoDelta, carName + ' sum of Daily miles equals odometer delta');
  }
  assert.deepEqual(env.violations, []);
});

test('backfillStep(): resumes cleanly after simulated 4.5-min timeout', () => {
  const env = makeEnv();
  env.call('ensureTabs_');
  env.call('startBackfill_');

  // Advance fake clock by 4.6 minutes after 2 telemetry signals queries (one chunk per car).
  let sigQueries = 0;
  env.http.route(
    (req) => {
      if (req.url.includes('telemetry-api.dimo.zone') && req.json && /signals\(/.test(req.json.query)) {
        sigQueries += 1;
        if (sigQueries === 2) env.advance(4.6 * 60 * 1000);
      }
      return false; // never intercept; let the DIMO simulator handle the request
    },
    () => ({})
  );

  const firstDone = env.call('backfillStep');
  assert.equal(firstDone, false);
  assert.equal(env.timeouts.length, 0, 'stopped cleanly before 6-min Apps Script limit');
  assert.equal(env.props().BACKFILL_DONE, 'false');
  assert.equal(env.triggers().filter((t) => t.handler === 'backfillStep').length, 1, 'trigger retained');

  const fusionCursor1 = JSON.parse(env.props().BACKFILL_CURSOR_1001);
  const hrvCursor1 = JSON.parse(env.props().BACKFILL_CURSOR_1002);
  assert.equal(fusionCursor1.toIso, '2026-12-06T15:00:00.000Z');
  assert.equal(hrvCursor1.toIso, '2026-12-06T15:00:00.000Z');

  const countAfterPart1 = env.sheet('History').rows().length;
  assert.ok(countAfterPart1 > 0);

  // Resume on next 5-min trigger: let it finish without extra timeout injection.
  sigQueries = 999;
  const secondDone = env.call('backfillStep');
  assert.equal(secondDone, true);
  assert.equal(env.props().BACKFILL_DONE, 'true');
  assert.equal(env.triggers().filter((t) => t.handler === 'backfillStep').length, 0);
  assert.ok(env.sheet('History').rows().length > countAfterPart1);

  // Check no duplicate Car+Hour keys exist in History.
  const keys = env.sheet('History').rows().map((r) => r['Car'] + '|' + r['Hour'].toISOString());
  assert.equal(new Set(keys).size, keys.length);
});

test('backfillStep(): stops at BACKFILL.HARD_STOP_ISO (2025-01-01) and isolates per-car failure', () => {
  const oldDs = makeDataset({
    available: ['speed'],
    samples: [
      { ts: '2024-12-20T12:00:00Z', speed: 60 }, // before hard stop: must NOT be written
      { ts: '2025-01-01T10:00:00Z', speed: 55 }, // on 2025-01-01
      { ts: '2025-01-08T10:00:00Z', speed: 50 },
    ],
  });
  const env = makeEnv({
    now: '2025-01-10T15:00:00Z',
    datasets: { 1001: oldDs, 1002: oldDs },
  });
  env.call('ensureTabs_');
  env.call('startBackfill_');

  // Fail HR-V on first run; Fusion should finish at 2025-01-01.
  env.dimo.setUnavailable(1002, true);
  const done1 = env.call('backfillStep');
  assert.equal(done1, false);
  assert.equal(env.props().BACKFILL_DONE, 'false');

  const fusionCursor = JSON.parse(env.props().BACKFILL_CURSOR_1001);
  assert.equal(fusionCursor.done, true);
  assert.equal(fusionCursor.toIso, '2025-01-01T00:00:00.000Z');
  const fusionHours = env.sheet('History').rows().filter((r) => r['Car'] === 'Fusion').map((r) => r['Hour'].toISOString());
  assert.ok(fusionHours.includes('2025-01-01T10:00:00.000Z'));
  assert.ok(!fusionHours.some((h) => h < '2025-01-01'));

  // Recover HR-V and finish backfill.
  env.dimo.setUnavailable(1002, false);
  const done2 = env.call('backfillStep');
  assert.equal(done2, true);
  assert.equal(env.props().BACKFILL_DONE, 'true');
  assert.deepEqual(env.violations, []);
});
