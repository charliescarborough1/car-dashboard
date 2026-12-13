/**
 * Test-only stubs for entry points other workstreams provide in Wave 2.
 * Loaded by tests/sheets.test.js and tests/setup.test.js in place of the real
 * Collect.gs, Backfill.gs, Health.gs, Dashboard.gs and Trouble.gs.
 *
 * STUB_CALLS records every call; STUB_THROW makes a stub throw by name.
 */
var STUB_CALLS = [];
var STUB_THROW = {};

function stubRecord_(name, args) {
  STUB_CALLS.push({ name: name, args: Array.prototype.slice.call(args) });
  if (STUB_THROW[name]) throw new Error(STUB_THROW[name]);
  return null;
}

function collect() { return stubRecord_('collect', arguments); }
function startBackfill_() { return stubRecord_('startBackfill_', arguments); }
function dailyHealth() { return stubRecord_('dailyHealth', arguments); }
function backfillStep() { return stubRecord_('backfillStep', arguments); }
function buildDashboard() { return stubRecord_('buildDashboard', arguments); }
function analyzeMoment(carKey, isoTime) { return stubRecord_('analyzeMoment', arguments); }
