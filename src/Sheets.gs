/**
 * Sheets.gs: tab creation, headers, number formats, row read/upsert/append,
 * the run Log, the script lock wrapper and failure-streak email (WS-C).
 *
 * Rows are plain objects keyed by exact header text (TABS.*.headers). Columns
 * are always located by header name, never by position, so a user who moves
 * or adds columns doesn't break anything.
 *
 * Private helpers that only this file uses start with `sh` to avoid colliding
 * with other files in Apps Script's single global scope.
 */

// ---- Spreadsheet and tabs ----------------------------------------------------

function ss_() {
  // Triggers, the editor and menus run with the bound spreadsheet active; a web app
  // (doGet / google.script.run) does not. Remember the ID whenever it is available and
  // open by ID otherwise.
  const props = PropertiesService.getScriptProperties();
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) {
    const id = active.getId();
    if (props.getProperty(PROP.SHEET_ID) !== id) props.setProperty(PROP.SHEET_ID, id);
    return active;
  }
  const id = props.getProperty(PROP.SHEET_ID);
  if (!id) {
    throw new Error('The spreadsheet ID is not known yet: open the Car Dashboard Sheet and run ' +
      'Car Dashboard → Run collect now once.');
  }
  return SpreadsheetApp.openById(id);
}

/** TABS entry for a tab name ('History') or TABS key ('HISTORY'), else null. */
function shTabDef_(tabName) {
  if (TABS[tabName]) return TABS[tabName];
  const keys = Object.keys(TABS);
  for (let i = 0; i < keys.length; i++) {
    if (TABS[keys[i]].name === tabName) return TABS[keys[i]];
  }
  return null;
}

/** Date/time and unit formats, chosen from the header text and DP. null = leave as is. */
const SH_DATETIME_HEADERS = ['Hour', 'Time', 'Last seen', 'DTC time', 'Updated at', 'Reported at',
  'Checked at', 'Last timestamp'];
const SH_FORMAT_DATETIME = 'yyyy-mm-dd hh:mm';
const SH_FORMAT_DATE = 'yyyy-mm-dd';

function shDpFormat_(dp, thousands) {
  const int = thousands ? '#,##0' : '0';
  return dp > 0 ? int + '.' + new Array(dp + 1).join('0') : int;
}

function shNumberFormat_(header) {
  const h = String(header);
  if (h === 'Date') return SH_FORMAT_DATE;
  if (SH_DATETIME_HEADERS.indexOf(h) >= 0) return SH_FORMAT_DATETIME;
  if (h === 'Placard (psi)') return null;             // text like "32 F / 30 R"
  if (h === 'Token ID') return '0';
  if (/\(psi\)/.test(h)) return shDpFormat_(DP.psi);
  if (/°F/.test(h)) return shDpFormat_(DP.f);
  if (/mph/.test(h)) return shDpFormat_(DP.mph);
  if (/gal/.test(h)) return shDpFormat_(DP.gal);
  if (/%/.test(h)) return shDpFormat_(DP.pct);        // values are 0–100, not fractions
  if (/\(mi\)|^Miles /.test(h)) return shDpFormat_(DP.mi, true);
  if (/^12V/.test(h)) return shDpFormat_(DP.v);
  if (/\(min\)|^Min since/.test(h)) return shDpFormat_(DP.min);
  if (/\(h\)/.test(h)) return shDpFormat_(DP.h);
  if (/MPG/.test(h)) return shDpFormat_(DP.mpg);
  if (h === 'RPM max') return '#,##0';
  if (h === 'Ignition-on fraction') return '0.00';
  return null;
}

/** Row-1 headers of a sheet: {headers: string[], index: {header: col0}}. First occurrence wins. */
function shHeaderIndex_(headerRow) {
  const headers = headerRow.map(function (h) { return String(h === null ? '' : h).trim(); });
  const index = {};
  headers.forEach(function (h, i) { if (h && !(h in index)) index[h] = i; });
  return { headers: headers, index: index };
}

/** Make sure the sheet has at least `rows` rows and `cols` columns. */
function shEnsureSize_(sh, rows, cols) {
  const maxR = sh.getMaxRows();
  if (rows > maxR) sh.insertRowsAfter(maxR, rows - maxR);
  const maxC = sh.getMaxColumns();
  if (cols > maxC) sh.insertColumnsAfter(maxC, cols - maxC);
}

/**
 * Idempotent. Creates missing tabs in TAB_ORDER with a bold, frozen header
 * row; appends any schema header missing from an existing tab at the end of
 * row 1 (never reorders or clears); applies number formats per header.
 * The Dashboard tab is only ever created, never touched.
 */
function ensureTabs_() {
  const ss = ss_();
  if (ss.getSpreadsheetTimeZone && ss.getSpreadsheetTimeZone() !== APP.TZ) {
    ss.setSpreadsheetTimeZone(APP.TZ);
  }
  let prev = null;
  TAB_ORDER.forEach(function (key) {
    const def = TABS[key];
    let sh = ss.getSheetByName(def.name);
    if (!sh) {
      sh = ss.insertSheet(def.name, prev ? prev.getIndex() : 0);
    }
    prev = sh;
    if (!def.headers) return;                           // Dashboard: create only

    const lastCol = sh.getLastColumn();
    const row1 = lastCol > 0 ? sh.getRange(1, 1, 1, lastCol).getValues()[0] : [];
    const have = shHeaderIndex_(row1).index;
    const missing = def.headers.filter(function (h) { return !(h in have); });
    if (missing.length) {
      const start = lastCol + 1;
      shEnsureSize_(sh, 1, start + missing.length - 1);
      sh.getRange(1, start, 1, missing.length).setValues([missing]).setFontWeight('bold');
    }
    if (sh.getFrozenRows() < 1) sh.setFrozenRows(1);

    // Number formats for every schema column, wherever the user has put it.
    const finalRow1 = missing.length ? row1.concat(missing) : row1;
    const idx = shHeaderIndex_(finalRow1).index;
    const bodyRows = sh.getMaxRows() - 1;
    if (bodyRows < 1) return;
    def.headers.forEach(function (h) {
      const fmt = shNumberFormat_(h);
      if (fmt) sh.getRange(2, idx[h] + 1, bodyRows, 1).setNumberFormat(fmt);
    });
  });
}

/** -> Sheet for a tab name (or TABS key). Creates it (via ensureTabs_) if missing. */
function sheet_(tabName) {
  const def = shTabDef_(tabName);
  const name = def ? def.name : tabName;
  const ss = ss_();
  let sh = ss.getSheetByName(name);
  if (sh) return sh;
  if (def) {
    ensureTabs_();
    sh = ss.getSheetByName(name);
  }
  return sh || ss.insertSheet(name);
}

// ---- Rows -------------------------------------------------------------------

/** Date check that also works for Dates created in another realm (tests, fakes). */
function shIsDate_(v) {
  return Object.prototype.toString.call(v) === '[object Date]';
}

/** JS value -> cell value. null/undefined/NaN/Infinity -> blank. */
function shToCell_(v) {
  if (v === null || v === undefined) return '';
  if (shIsDate_(v)) return isNaN(v.getTime()) ? '' : v;
  if (typeof v === 'number') return isFinite(v) ? v : '';
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}

/** Key part for matching: Dates by getTime(), everything else by String(). */
function shKeyPart_(v) {
  // Sheets stores datetimes as floating-point day numbers, so a value read back can be a
  // millisecond off: compare Date keys to the second.
  if (shIsDate_(v)) return 'D' + Math.round(v.getTime() / 1000);
  if (v === null || v === undefined) return 'S';
  return 'S' + String(v);
}

/**
 * Reads the whole used range in one getValues:
 * {sh, header:{headers,index}, data: 2D (rows 2..last), width}.
 * If a schema header is missing from row 1 (new code, setup not re-run), runs
 * ensureTabs_ once so the new column exists before anything is written.
 */
function shReadAll_(tabName) {
  const def = shTabDef_(tabName);
  const sh = sheet_(tabName);
  for (let attempt = 0; attempt < 2; attempt++) {
    const lastRow = sh.getLastRow();
    const width = sh.getLastColumn();
    const all = (lastRow >= 1 && width >= 1) ? sh.getRange(1, 1, lastRow, width).getValues() : [[]];
    const header = shHeaderIndex_(all[0]);
    const complete = !def || !def.headers ||
      def.headers.every(function (h) { return h in header.index; });
    if (complete || attempt === 1) {
      return { sh: sh, header: header, data: all.slice(1), width: width };
    }
    ensureTabs_();
  }
}

/** -> row objects keyed by header text. Blank cells come back as ''. Fully blank rows are skipped. */
function readRows_(tabName) {
  const t = shReadAll_(tabName);
  const headers = t.header.headers;
  const out = [];
  t.data.forEach(function (r) {
    let any = false;
    const o = {};
    for (let c = 0; c < headers.length; c++) {
      if (!headers[c] || headers[c] in o) continue;
      o[headers[c]] = r[c];
      if (r[c] !== '' && r[c] !== null) any = true;
    }
    if (any) out.push(o);
  });
  return out;
}

/**
 * Fills `target` (a full-width row array) from a row object. Columns in the
 * tab's schema that the row omits become blank (row convention); columns the
 * user added that aren't in the schema are left alone.
 */
function shFillRow_(target, row, header, schemaSet) {
  const headers = header.headers;
  for (let c = 0; c < headers.length; c++) {
    const h = headers[c];
    if (!h || header.index[h] !== c) continue;
    if (Object.prototype.hasOwnProperty.call(row, h)) target[c] = shToCell_(row[h]);
    else if (schemaSet[h]) target[c] = '';
  }
  return target;
}

function shSchemaSet_(tabName) {
  const def = shTabDef_(tabName);
  const set = {};
  if (def && def.headers) def.headers.forEach(function (h) { set[h] = true; });
  return set;
}

/** Column span [first, last] (0-based) this tab's writers own: schema headers present in row 1. */
function shWriteSpan_(header, schemaSet, rows) {
  let lo = Infinity, hi = -1;
  const mark = function (h) {
    const c = header.index[h];
    if (c === undefined) return;
    if (c < lo) lo = c;
    if (c > hi) hi = c;
  };
  Object.keys(schemaSet).forEach(mark);
  rows.forEach(function (r) { Object.keys(r).forEach(mark); });
  return hi < 0 ? null : [lo, hi];
}

/**
 * Upsert rows by key columns. Reads the sheet once, updates matched rows in
 * place (contiguous runs batched into one setValues each), appends the rest
 * in one setValues. Key match: Dates by getTime(), otherwise String().
 * -> {inserted, updated}
 */
function upsertRows_(tabName, keyCols, rows) {
  if (!rows || !rows.length) return { inserted: 0, updated: 0 };
  const t = shReadAll_(tabName);
  const sh = t.sh;
  const header = t.header;
  if (!t.width) throw new Error('upsertRows_: ' + sh.getName() + ' has no header row');
  const keyIdx = keyCols.map(function (k) {
    if (!(k in header.index)) throw new Error('upsertRows_: key column "' + k + '" not found on ' + sh.getName());
    return header.index[k];
  });
  const schemaSet = shSchemaSet_(tabName);
  const width = t.width;
  const data = t.data;

  const keyOfArr = function (arr) {
    return keyIdx.map(function (c) { return shKeyPart_(arr[c]); }).join('\u0001');
  };
  const keyOfObj = function (o) {
    return keyCols.map(function (k) { return shKeyPart_(o[k]); }).join('\u0001');
  };

  const existing = {};
  for (let i = 0; i < data.length; i++) {
    const k = keyOfArr(data[i]);
    if (!(k in existing)) existing[k] = i;
  }

  const touched = {};
  const appended = [];
  const pending = {};
  let updated = 0;
  rows.forEach(function (row) {
    const k = keyOfObj(row);
    if (k in existing) {
      const i = existing[k];
      shFillRow_(data[i], row, header, schemaSet);
      if (!touched[i]) { touched[i] = true; updated++; }
    } else if (k in pending) {
      shFillRow_(appended[pending[k]], row, header, schemaSet);
    } else {
      const arr = new Array(width).fill('');
      pending[k] = appended.length;
      appended.push(shFillRow_(arr, row, header, schemaSet));
    }
  });

  const span = shWriteSpan_(header, schemaSet, rows) || [0, width - 1];
  const c0 = span[0], nCols = span[1] - span[0] + 1;
  const sliceRow = function (arr) { return arr.slice(c0, c0 + nCols); };

  // Updates: group touched rows into runs; bridge small gaps (rewriting their own
  // unchanged values) so a scattered update is still a handful of calls.
  const idx = Object.keys(touched).map(Number).sort(function (a, b) { return a - b; });
  const GAP = 10;
  let r = 0;
  while (r < idx.length) {
    let start = idx[r], end = idx[r];
    while (r + 1 < idx.length && idx[r + 1] - end <= GAP) { r++; end = idx[r]; }
    r++;
    const block = [];
    for (let i = start; i <= end; i++) block.push(sliceRow(data[i]));
    sh.getRange(start + 2, c0 + 1, block.length, nCols).setValues(block);
  }

  if (appended.length) {
    const first = Math.max(sh.getLastRow(), 1) + 1;
    shEnsureSize_(sh, first + appended.length - 1, c0 + nCols);
    sh.getRange(first, c0 + 1, appended.length, nCols).setValues(appended.map(sliceRow));
  }
  return { inserted: appended.length, updated: updated };
}

/** Appends rows (objects keyed by header) in one setValues. -> count */
function appendRows_(tabName, rows) {
  if (!rows || !rows.length) return 0;
  const sh = sheet_(tabName);
  let width = sh.getLastColumn();
  let header = shHeaderIndex_(width > 0 ? sh.getRange(1, 1, 1, width).getValues()[0] : []);
  const def = shTabDef_(tabName);
  if (def && def.headers && !def.headers.every(function (h) { return h in header.index; })) {
    ensureTabs_();
    width = sh.getLastColumn();
    header = shHeaderIndex_(sh.getRange(1, 1, 1, width).getValues()[0]);
  }
  if (width < 1) throw new Error('appendRows_: ' + sh.getName() + ' has no header row');
  const schemaSet = shSchemaSet_(tabName);
  const span = shWriteSpan_(header, schemaSet, rows) || [0, width - 1];
  const c0 = span[0], nCols = span[1] - span[0] + 1;
  const block = rows.map(function (row) {
    return shFillRow_(new Array(width).fill(''), row, header, schemaSet).slice(c0, c0 + nCols);
  });
  const first = Math.max(sh.getLastRow(), 1) + 1;
  shEnsureSize_(sh, first + block.length - 1, c0 + nCols);
  sh.getRange(first, c0 + 1, block.length, nCols).setValues(block);
  return block.length;
}

// ---- Log, secrets ---------------------------------------------------------

/**
 * Replaces anything that looks like a secret with [redacted]: JWTs (eyJ… with
 * two dots), 64+ hex-digit strings (private keys, with or without 0x), Bearer
 * tokens, and the literal DIMO_API_KEY value if it is set.
 */
function scrubSecrets_(text) {
  if (text === null || text === undefined) return '';
  let s = String(text);
  try {
    const key = PropertiesService.getScriptProperties().getProperty(PROP.API_KEY);
    if (key && key.length >= 8) s = s.split(key).join('[redacted]');
  } catch (e) { /* properties unavailable: the patterns below still apply */ }
  return s
    .replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g, '[redacted]')
    .replace(/(?:0x)?[0-9a-fA-F]{64,}/g, '[redacted]');
}

function shCarName_(carKey) {
  if (carKey === null || carKey === undefined || carKey === '') return '';
  const v = VEHICLES.filter(function (x) {
    return x.key === carKey || x.name === carKey || String(x.tokenId) === String(carKey);
  })[0];
  return v ? v.name : String(carKey);
}

/**
 * Appends one Log row. ok: true -> 'ok', false -> 'error', or the strings
 * 'ok' | 'error' | 'skipped'. Message is scrubbed and truncated. Caps the Log
 * at APP.LOG_MAX_ROWS data rows by deleting the oldest. Never throws.
 */
function logRun_(fn, carKey, ok, message) {
  const result = (ok === 'skipped' || ok === 'ok' || ok === 'error') ? ok : (ok ? 'ok' : 'error');
  const raw = (message && typeof message === 'object' && 'message' in message) ? message.message : message;
  let msg = scrubSecrets_(raw);
  if (msg.length > 1000) msg = msg.slice(0, 1000) + '…';
  try {
    console.log('[' + result + '] ' + fn + (carKey ? ' ' + carKey : '') + ': ' + msg);
  } catch (e) { /* no console */ }
  try {
    appendRows_(TABS.LOG.name, [{
      'Time': new Date(), 'Function': fn || '', 'Car': shCarName_(carKey), 'Result': result, 'Message': msg,
    }]);
    const sh = sheet_(TABS.LOG.name);
    const extra = (sh.getLastRow() - 1) - APP.LOG_MAX_ROWS;
    if (extra > 0) sh.deleteRows(2, extra);
  } catch (e) {
    try { console.error('logRun_ could not write to the Log tab: ' + scrubSecrets_(e && e.message)); } catch (e2) { /* ignore */ }
  }
}

// ---- Concurrency and failure alerts --------------------------------------

/** Runs fn under the script lock. When busy: logs 'skipped' and returns null. */
function withScriptLock_(fnName, fn, waitMs) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(waitMs === undefined ? APP.LOCK_WAIT_MS : waitMs)) {
    logRun_(fnName, null, 'skipped', 'Another run is in progress (script lock busy); skipped this one.');
    return null;
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/** Alert recipients: PROP.ALERT_EMAILS (comma-separated) or the effective user. */
function shAlertRecipients_() {
  const list = String(PropertiesService.getScriptProperties().getProperty(PROP.ALERT_EMAILS) || '')
    .split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  if (list.length) return list;
  try {
    const me = Session.getEffectiveUser().getEmail();
    return me ? [me] : [];
  } catch (e) {
    return [];
  }
}

/**
 * Failure-streak bookkeeping, one call per entry-point run. Success resets
 * PROP.FAIL_STREAK. At APP.FAILURE_EMAIL_AFTER or more consecutive failures,
 * sends at most one email per local (APP.TZ) day.
 */
function noteRunOutcome_(fnName, ok, message) {
  const props = PropertiesService.getScriptProperties();
  // One streak per entry point, so a succeeding collect never hides a failing dailyHealth.
  const streakKey = PROP.FAIL_STREAK + '_' + fnName;
  const cur = parseInt(props.getProperty(streakKey) || '0', 10) || 0;
  if (ok) {
    if (cur !== 0) props.setProperty(streakKey, '0');
    return;
  }
  const streak = cur + 1;
  props.setProperty(streakKey, String(streak));
  if (streak < APP.FAILURE_EMAIL_AFTER) return;

  const today = Utilities.formatDate(new Date(), APP.TZ, 'yyyy-MM-dd');
  if (props.getProperty(PROP.FAIL_EMAIL_DATE) === today) return;

  const to = shAlertRecipients_();
  if (!to.length) {
    logRun_(fnName, null, false, 'Runs are failing but there is no alert recipient to email.');
    return;
  }
  let url = '';
  try { url = ss_().getUrl(); } catch (e) { /* no sheet URL */ }
  const raw = (message && typeof message === 'object' && 'message' in message) ? message.message : message;
  const body = [
    'The Car Dashboard function "' + fnName + '" has failed ' + streak + ' runs in a row.',
    '',
    'Last error: ' + scrubSecrets_(raw),
    '',
    'Sheet: ' + (url || '(unavailable)'),
    'Check the Log tab for details. You will get at most one of these emails a day.',
  ].join('\n');
  try {
    MailApp.sendEmail({ to: to.join(','), subject: '[Car Dashboard] ' + fnName + ' is failing', body: body });
    props.setProperty(PROP.FAIL_EMAIL_DATE, today);
  } catch (e) {
    logRun_(fnName, null, false, 'Could not send the failure email: ' + (e && e.message));
  }
}
