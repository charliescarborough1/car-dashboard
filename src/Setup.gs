/**
 * Setup.gs: one-time (and safely re-runnable) setup, triggers and the menu (WS-C).
 *
 * setup() never stores or prints the API key; it only checks that the
 * DIMO_API_KEY Script Property exists.
 */

/** Trigger handlers that belong to this project. installTriggers_ touches only these. */
const SETUP_TRIGGER_HANDLERS = ['collect', 'dailyHealth', 'backfillStep'];

const SETUP_MISSING_KEY_MSG = [
  'Car Dashboard needs your DIMO API key before it can start.',
  '',
  'To add it:',
  '1. In this spreadsheet, open Extensions → Apps Script.',
  '2. Click Project Settings (the gear icon on the left).',
  '3. Scroll to Script Properties and click "Add script property".',
  '4. Property: DIMO_API_KEY    Value: your DIMO API key.',
  '5. Click "Save script properties".',
  '',
  'Then run Car Dashboard → Setup again.',
].join('\n');

const SETUP_MISSING_LOCAL_MSG = [
  'Car Dashboard needs your DIMO developer client ID and vehicle token IDs before it can start.',
  '',
  'To configure them:',
  '1. Copy config/Local.example.gs to src/Local.gs (or add a Local.gs file in Apps Script).',
  '2. Fill in your DIMO clientId and each vehicle tokenId (non-zero).',
  '3. Push with clasp (or save in the Apps Script editor) and run Car Dashboard → Setup again.',
].join('\n');

/** Shows a message: a dialog when a UI is available, and always the execution log. */
function setupNotify_(title, message, toastOnly) {
  try { console.log(title + ': ' + message); } catch (e) { /* no console */ }
  try {
    if (toastOnly) {
      ss_().toast(message, title, 15);
    } else {
      const ui = SpreadsheetApp.getUi();
      ui.alert(title, message, ui.ButtonSet.OK);
    }
    return true;
  } catch (e) {
    return false;                                     // trigger or editor run: no UI
  }
}

/**
 * ENTRY. In order: check DIMO_API_KEY; ensureTabs_; reinstall this project's
 * triggers; seed LAST_DTC_TS_* (only if unset); default ALERT_EMAILS (only if
 * unset); first collect(); startBackfill_(). Steps 6 and 7 are each wrapped
 * so a failure there is logged and setup still completes.
 * -> {ok, message, steps}
 */
function setup() {
  const props = PropertiesService.getScriptProperties();

  // 1. API key present? Never read it into a message.
  const key = props.getProperty(PROP.API_KEY);
  if (!key || !String(key).trim()) {
    setupNotify_('Car Dashboard setup', SETUP_MISSING_KEY_MSG);
    // Log to the Log tab only if it already exists: setup must stop without creating anything.
    try {
      if (ss_().getSheetByName(TABS.LOG.name)) {
        logRun_('setup', null, false, 'DIMO_API_KEY is not set in Script Properties; setup stopped.');
      }
    } catch (e) { /* no sheet */ }
    return { ok: false, message: SETUP_MISSING_KEY_MSG, steps: {} };
  }

  // 1b. Local vehicle/client IDs configured (not placeholder defaults)?
  if (typeof isLocalConfigured_ === 'function' && !isLocalConfigured_()) {
    setupNotify_('Car Dashboard setup', SETUP_MISSING_LOCAL_MSG);
    try {
      if (ss_().getSheetByName(TABS.LOG.name)) {
        logRun_('setup', null, false, 'Local.gs is missing or still uses placeholder IDs; setup stopped.');
      }
    } catch (e) { /* no sheet */ }
    return { ok: false, message: SETUP_MISSING_LOCAL_MSG, steps: {} };
  }

  const steps = {};

  // 2. Tabs, headers, formats.
  ensureTabs_();
  steps.tabs = 'ok';

  // 3. Triggers.
  installTriggers_();
  steps.triggers = 'ok';

  // 4. Seed the last-seen DTC timestamps so migrated codes never fire a "new code" email.
  Object.keys(SEED_LAST_DTC_TS).forEach(function (tokenId) {
    const name = PROP.lastDtcTs(tokenId);
    if (!props.getProperty(name)) props.setProperty(name, SEED_LAST_DTC_TS[tokenId]);
  });
  steps.seed = 'ok';

  // 5. Alert recipients default to the owner.
  if (!props.getProperty(PROP.ALERT_EMAILS)) {
    let me = '';
    try { me = Session.getEffectiveUser().getEmail(); } catch (e) { /* unknown */ }
    if (me) props.setProperty(PROP.ALERT_EMAILS, me);
  }
  steps.alertEmails = 'ok';

  // 6. First collect.
  try {
    collect();
    steps.collect = 'ok';
  } catch (e) {
    steps.collect = 'error';
    logRun_('setup', null, false, 'First collect() failed (setup still completed): ' + (e && e.message));
  }

  // 7. Backfill. Skipped once it has finished, so re-running setup doesn't restart it.
  if (props.getProperty(PROP.BACKFILL_DONE) === 'true') {
    steps.backfill = 'done already';
  } else {
    try {
      startBackfill_();
      steps.backfill = 'started';
    } catch (e) {
      steps.backfill = 'error';
      logRun_('setup', null, false, 'startBackfill_() failed (setup still completed): ' + (e && e.message));
    }
  }

  const summary = 'Setup complete. Tabs ready; collect runs every ' + SCHEDULE.COLLECT_EVERY_MIN +
    ' min and the health check daily at ' + SCHEDULE.HEALTH_HOUR + ':00. First collect: ' + steps.collect +
    '. Backfill: ' + steps.backfill + '.' +
    (steps.collect === 'error' || steps.backfill === 'error' ? ' See the Log tab for the error.' : '');
  logRun_('setup', null, steps.collect !== 'error' && steps.backfill !== 'error', summary);
  setupNotify_('Car Dashboard', summary, true);
  return { ok: true, message: summary, steps: steps };
}

/**
 * Deletes ONLY this project's triggers (handlers collect, dailyHealth,
 * backfillStep), then installs collect every SCHEDULE.COLLECT_EVERY_MIN
 * minutes and dailyHealth daily at SCHEDULE.HEALTH_HOUR in APP.TZ.
 * backfillStep's trigger is installed by startBackfill_().
 */
function installTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (SETUP_TRIGGER_HANDLERS.indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('collect')
    .timeBased()
    .everyMinutes(SCHEDULE.COLLECT_EVERY_MIN)
    .create();
  ScriptApp.newTrigger('dailyHealth')
    .timeBased()
    .everyDays(1)
    .atHour(SCHEDULE.HEALTH_HOUR)
    .inTimezone(APP.TZ)
    .create();
}

/** Simple trigger: adds the "Car Dashboard" menu. */
function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu('Car Dashboard')
      .addItem('Run collect now', 'collect')
      .addItem('Daily health now', 'dailyHealth')
      .addItem('Build dashboard', 'buildDashboard')
      .addItem('Analyze a moment…', 'analyzeMomentPrompt')
      .addItem('Restart backfill', 'restartBackfill')
      .addSeparator()
      .addItem('Setup', 'setup')
      .addToUi();
  } catch (e) {
    try { console.log('onOpen: no UI available (' + e.message + ')'); } catch (e2) { /* ignore */ }
  }
}

/**
 * Menu wrapper: asks for a car (key or name) and a time, then calls
 * analyzeMoment(carKey, isoTime). A time without a zone is read as APP.TZ
 * local time (the script's time zone).
 */
function analyzeMomentPrompt() {
  const ui = SpreadsheetApp.getUi();
  const keys = VEHICLES.map(function (v) { return v.key; });

  const carResp = ui.prompt('Analyze a moment',
    'Which car? (' + VEHICLES.map(function (v) { return v.key + ' = ' + v.name; }).join(', ') + ')',
    ui.ButtonSet.OK_CANCEL);
  if (carResp.getSelectedButton() !== ui.Button.OK) return null;
  const carText = String(carResp.getResponseText() || '').trim().toLowerCase();
  const car = VEHICLES.filter(function (v) {
    return v.key === carText || v.name.toLowerCase() === carText || String(v.tokenId) === carText;
  })[0];
  if (!car) {
    ui.alert('Analyze a moment', 'Unknown car "' + carText + '". Use one of: ' + keys.join(', ') + '.', ui.ButtonSet.OK);
    return null;
  }

  const timeResp = ui.prompt('Analyze a moment',
    'When? ISO time, e.g. 2026-03-14T18:30:00Z (UTC) or 2026-03-14 14:30 (local time).',
    ui.ButtonSet.OK_CANCEL);
  if (timeResp.getSelectedButton() !== ui.Button.OK) return null;
  const when = setupParseTime_(timeResp.getResponseText());
  if (!when) {
    ui.alert('Analyze a moment', 'Could not read that time. Try 2026-03-14T18:30:00Z.', ui.ButtonSet.OK);
    return null;
  }

  const result = analyzeMoment(car.key, when.toISOString());
  ui.alert('Analyze a moment', result
    ? 'Done: a manual row for ' + car.name + ' at ' + when.toISOString() + ' was added to the Trouble codes tab.'
    : 'Nothing was written: DIMO had no data for ' + car.name + ' around ' + when.toISOString() +
      ', or another run was busy. See the Log tab.',
    ui.ButtonSet.OK);
  return result;
}

/** 'YYYY-MM-DD HH:MM[:SS]' (local) or any ISO string -> Date, or null. */
function setupParseTime_(text) {
  let s = String(text || '').trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s)) s = s.replace(' ', 'T');
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}
