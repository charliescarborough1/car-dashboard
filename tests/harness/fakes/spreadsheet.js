'use strict';
/**
 * SpreadsheetApp + Charts fakes. One bound spreadsheet. Values are stored in
 * host form (Dates as host Date); getValues() hands back VM-realm copies.
 * Formulas are stored, never evaluated: getValues() shows '' for formula cells.
 *
 * Faithful bits that catch real bugs:
 *   - getRange outside getMaxRows()/getMaxColumns() throws (use insertRowsAfter / appendRow to grow)
 *   - setValues/setFormulas/... check dimensions with the real error text
 *   - numeric strings are stored as numbers (unless the cell format is '@' or the text starts with ')
 *   - a string starting with '=' passed to setValue(s) becomes a formula
 *   - deleting every non-frozen row or the last sheet throws
 *   - insertSheet(name) inserts after the active sheet and activates the new sheet
 */
const A1 = require('./a1');
const { isDate, timeOf } = require('../realm');

const DEFAULT_ROWS = 1000;
const DEFAULT_COLS = 26;
const FORMAT_KEYS = ['numberFormat', 'fontWeight', 'fontSize', 'fontColor', 'fontFamily', 'fontStyle', 'fontLine',
  'background', 'hAlign', 'vAlign', 'wrap', 'wrapStrategy', 'border', 'textRotation'];
const NUMERIC_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

function createSpreadsheetService(h) {
  const { stub, enumOf, realm, err } = h;
  const sheetsOpts = h.opts.sheets || {};
  const strictBounds = sheetsOpts.autoGrow !== true;
  const coerceNumbers = sheetsOpts.coerceNumericStrings !== false;

  let sheetSeq = 0;
  let chartSeq = 0;

  const ss = {
    id: h.opts.spreadsheetId || '1FakeCarDashSpreadsheetId0000000000000000',
    name: h.opts.spreadsheetName || 'Car Dashboard',
    tz: h.opts.spreadsheetTimeZone || 'America/New_York',
    sheets: [],
    active: null,
    proxy: null,
  };

  // ---------------------------------------------------------------- enums
  const BooleanCriteria = enumOf('SpreadsheetApp.BooleanCriteria', [
    'CELL_EMPTY', 'CELL_NOT_EMPTY', 'DATE_AFTER', 'DATE_BEFORE', 'DATE_EQUAL_TO', 'DATE_NOT_EQUAL_TO',
    'DATE_AFTER_RELATIVE', 'DATE_BEFORE_RELATIVE', 'DATE_EQUAL_TO_RELATIVE', 'NUMBER_BETWEEN',
    'NUMBER_EQUAL_TO', 'NUMBER_GREATER_THAN', 'NUMBER_GREATER_THAN_OR_EQUAL_TO', 'NUMBER_LESS_THAN',
    'NUMBER_LESS_THAN_OR_EQUAL_TO', 'NUMBER_NOT_BETWEEN', 'NUMBER_NOT_EQUAL_TO', 'TEXT_CONTAINS',
    'TEXT_DOES_NOT_CONTAIN', 'TEXT_EQUAL_TO', 'TEXT_NOT_EQUAL_TO', 'TEXT_STARTS_WITH', 'TEXT_ENDS_WITH',
    'CUSTOM_FORMULA']);
  const DataValidationCriteria = enumOf('SpreadsheetApp.DataValidationCriteria', [
    'CHECKBOX', 'CUSTOM_FORMULA', 'DATE_AFTER', 'DATE_BEFORE', 'DATE_BETWEEN', 'DATE_EQUAL_TO', 'DATE_IS_VALID_DATE',
    'DATE_NOT_BETWEEN', 'DATE_ON_OR_AFTER', 'DATE_ON_OR_BEFORE', 'NUMBER_BETWEEN', 'NUMBER_EQUAL_TO',
    'NUMBER_GREATER_THAN', 'NUMBER_GREATER_THAN_OR_EQUAL_TO', 'NUMBER_LESS_THAN', 'NUMBER_LESS_THAN_OR_EQUAL_TO',
    'NUMBER_NOT_BETWEEN', 'NUMBER_NOT_EQUAL_TO', 'TEXT_CONTAINS', 'TEXT_DOES_NOT_CONTAIN', 'TEXT_EQUAL_TO',
    'TEXT_IS_VALID_EMAIL', 'TEXT_IS_VALID_URL', 'VALUE_IN_LIST', 'VALUE_IN_RANGE']);
  const ButtonEnum = enumOf('Ui.Button', ['CLOSE', 'OK', 'CANCEL', 'YES', 'NO']);
  const ButtonSet = enumOf('Ui.ButtonSet', ['OK', 'OK_CANCEL', 'YES_NO', 'YES_NO_CANCEL']);

  // ---------------------------------------------------------------- cells
  function rowOf(st, r) { return st.grid[r - 1]; }
  function cellAt(st, r, c) { const row = st.grid[r - 1]; return row ? row[c - 1] : undefined; }
  function cellFor(st, r, c) {
    let row = st.grid[r - 1];
    if (!row) { row = []; st.grid[r - 1] = row; }
    let cell = row[c - 1];
    if (!cell) { cell = { v: '', f: null, fmt: null, note: '', dv: null }; row[c - 1] = cell; }
    return cell;
  }
  function hasContent(cell) { return !!cell && (cell.v !== '' || !!cell.f); }

  function lastRowOf(st) {
    for (let r = st.grid.length; r >= 1; r--) {
      const row = st.grid[r - 1];
      if (row && row.some(hasContent)) return r;
    }
    return 0;
  }
  function lastColOf(st) {
    let m = 0;
    for (const row of st.grid) {
      if (!row) continue;
      for (let c = row.length; c > m; c--) if (hasContent(row[c - 1])) { m = c; break; }
    }
    return m;
  }

  /** VM value -> stored {v} or {formula}. */
  function normalizeIn(raw, fmtObj) {
    if (raw === null || raw === undefined) return { v: '' };
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) { h.warn('sheet', 'non-finite number written: ' + raw); return { v: '#NUM!' }; }
      return { v: raw };
    }
    if (typeof raw === 'boolean') return { v: raw };
    if (isDate(raw)) return { v: new Date(timeOf(raw)) };
    if (typeof raw === 'string') {
      if (raw.length > 1 && raw[0] === '=') return { formula: raw };
      if (raw[0] === "'") return { v: raw.slice(1) };
      const text = fmtObj && fmtObj.numberFormat === '@';
      if (!text && coerceNumbers && NUMERIC_RE.test(raw.trim())) return { v: Number(raw.trim()) };
      if (raw.length > 50000) throw err('Exception: Your input contains more than the maximum of 50000 characters in a single cell.');
      return { v: raw };
    }
    if (Array.isArray(raw)) throw err('Exception: The parameters (number[]) don\'t match the method signature for SpreadsheetApp.Range.setValue.');
    h.warn('sheet', 'object written to a cell; stored as String(): ' + Object.prototype.toString.call(raw));
    return { v: String(raw) };
  }

  function writeCell(st, r, c, raw) {
    const cell = cellFor(st, r, c);
    const n = normalizeIn(raw, cell.fmt);
    if (n.formula) { cell.f = n.formula; cell.v = ''; } else { cell.f = null; cell.v = n.v; }
  }

  function readValue(cell) {
    if (!cell || cell.f) return '';
    const v = cell.v;
    return isDate(v) ? realm.date(timeOf(v)) : v;
  }

  function setFmt(st, r, c, key, value) {
    const cell = cellFor(st, r, c);
    if (!cell.fmt) cell.fmt = {};
    if (value === null || value === undefined) delete cell.fmt[key];
    else cell.fmt[key] = value;
  }
  function getFmt(st, r, c, key, dflt) {
    const cell = cellAt(st, r, c);
    return cell && cell.fmt && cell.fmt[key] !== undefined ? cell.fmt[key] : dflt;
  }

  // ---------------------------------------------------------------- ranges
  function checkBounds(st, r, c, nr, nc) {
    if (![r, c, nr, nc].every((x) => Number.isInteger(x))) {
      throw err('Exception: The parameters (' + [r, c, nr, nc].map((x) => typeof x).join(',') + ') don\'t match the method signature for SpreadsheetApp.Sheet.getRange.');
    }
    if (nr < 1) throw err('Exception: The number of rows in the range must be at least 1.');
    if (nc < 1) throw err('Exception: The number of columns in the range must be at least 1.');
    if (r < 1 || c < 1) throw err('Exception: The starting row/column of the range is too small.');
    if (r + nr - 1 > st.maxRows || c + nc - 1 > st.maxCols) {
      if (strictBounds) throw err('Exception: The coordinates of the range are outside the dimensions of the sheet.');
      st.maxRows = Math.max(st.maxRows, r + nr - 1);
      st.maxCols = Math.max(st.maxCols, c + nc - 1);
    }
  }

  function grid2(nr, nc, fn) {
    const out = [];
    for (let i = 0; i < nr; i++) {
      const row = [];
      for (let j = 0; j < nc; j++) row.push(fn(i, j));
      out.push(realm.arr(row));
    }
    return realm.arr(out);
  }

  function checkDims(values, nr, nc, method) {
    if (!Array.isArray(values)) {
      throw err('Exception: The parameters (' + typeof values + ') don\'t match the method signature for SpreadsheetApp.Range.' + method + '.');
    }
    if (values.length !== nr) {
      throw err('Exception: The number of rows in the data does not match the number of rows in the range. The data has ' + values.length + ' but the range has ' + nr + '.');
    }
    for (const row of values) {
      if (!Array.isArray(row)) {
        throw err('Exception: The parameters (' + typeof row + '[]) don\'t match the method signature for SpreadsheetApp.Range.' + method + '.');
      }
      if (row.length !== nc) {
        throw err('Exception: The number of columns in the data does not match the number of columns in the range. The data has ' + row.length + ' but the range has ' + nc + '.');
      }
    }
  }

  function makeRange(st, r, c, nr, nc) {
    checkBounds(st, r, c, nr, nc);
    const each = (fn) => { for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) fn(r + i, c + j, i, j); };
    let self;
    const fmtSetter = (key, map) => function (value) { each((rr, cc) => setFmt(st, rr, cc, key, map ? map(value) : value)); return self; };
    const fmtSetter2 = (key, method) => function (values) {
      checkDims(values, nr, nc, method);
      each((rr, cc, i, j) => setFmt(st, rr, cc, key, values[i][j]));
      return self;
    };
    const fmtGetter = (key, dflt) => function () { return getFmt(st, r, c, key, dflt); };
    const fmtGetter2 = (key, dflt) => function () { return grid2(nr, nc, (i, j) => getFmt(st, r + i, c + j, key, dflt)); };

    const api = {
      toString() { return 'Range'; },
      $info() { return { sheet: st.name, r, c, nr, nc, a1: A1.toA1(r, c, nr, nc) }; },
      getSheet() { return st.proxy; },
      getGridId() { return st.id; },
      getRow() { return r; },
      getRowIndex() { return r; },
      getColumn() { return c; },
      getNumRows() { return nr; },
      getNumColumns() { return nc; },
      getHeight() { return nr; },
      getWidth() { return nc; },
      getLastRow() { return r + nr - 1; },
      getLastColumn() { return c + nc - 1; },
      getA1Notation() { return A1.toA1(r, c, nr, nc); },
      offset(dr, dc, nr2, nc2) {
        return makeRange(st, r + dr, c + dc, nr2 === undefined ? nr : nr2, nc2 === undefined ? nc : nc2);
      },
      getCell(row, col) { return makeRange(st, r + row - 1, c + col - 1, 1, 1); },
      activate() { ss.active = st; return self; },
      isBlank() { let blank = true; each((rr, cc) => { if (hasContent(cellAt(st, rr, cc))) blank = false; }); return blank; },

      // values
      getValues() { return grid2(nr, nc, (i, j) => readValue(cellAt(st, r + i, c + j))); },
      getValue() { return readValue(cellAt(st, r, c)); },
      setValues(values) {
        checkDims(values, nr, nc, 'setValues');
        each((rr, cc, i, j) => writeCell(st, rr, cc, values[i][j]));
        return self;
      },
      setValue(v) { each((rr, cc) => writeCell(st, rr, cc, v)); return self; },
      getDisplayValues() {
        return grid2(nr, nc, (i, j) => {
          const cell = cellAt(st, r + i, c + j);
          return cell && !cell.f ? A1.displayOf(cell.v, cell.fmt && cell.fmt.numberFormat, ss.tz) : '';
        });
      },
      getDisplayValue() {
        const cell = cellAt(st, r, c);
        return cell && !cell.f ? A1.displayOf(cell.v, cell.fmt && cell.fmt.numberFormat, ss.tz) : '';
      },

      // formulas
      setFormula(f) { each((rr, cc) => { const cell = cellFor(st, rr, cc); cell.f = String(f); cell.v = ''; }); return self; },
      setFormulas(fs) {
        checkDims(fs, nr, nc, 'setFormulas');
        each((rr, cc, i, j) => {
          const cell = cellFor(st, rr, cc);
          const f = fs[i][j];
          if (f === '' || f === null || f === undefined) { cell.f = null; } else { cell.f = String(f); cell.v = ''; }
        });
        return self;
      },
      getFormula() { const cell = cellAt(st, r, c); return cell && cell.f ? cell.f : ''; },
      getFormulas() { return grid2(nr, nc, (i, j) => { const cell = cellAt(st, r + i, c + j); return cell && cell.f ? cell.f : ''; }); },

      // formats
      setNumberFormat: fmtSetter('numberFormat'),
      setNumberFormats: fmtSetter2('numberFormat', 'setNumberFormats'),
      getNumberFormat: fmtGetter('numberFormat', 'General'),
      getNumberFormats: fmtGetter2('numberFormat', 'General'),
      setFontWeight: fmtSetter('fontWeight'),
      setFontWeights: fmtSetter2('fontWeight', 'setFontWeights'),
      getFontWeight: fmtGetter('fontWeight', 'normal'),
      getFontWeights: fmtGetter2('fontWeight', 'normal'),
      setFontSize: fmtSetter('fontSize'),
      getFontSize: fmtGetter('fontSize', 10),
      setFontColor: fmtSetter('fontColor'),
      setFontColors: fmtSetter2('fontColor', 'setFontColors'),
      getFontColor: fmtGetter('fontColor', '#000000'),
      setFontFamily: fmtSetter('fontFamily'),
      getFontFamily: fmtGetter('fontFamily', 'Arial'),
      setFontStyle: fmtSetter('fontStyle'),
      getFontStyle: fmtGetter('fontStyle', 'normal'),
      setFontLine: fmtSetter('fontLine'),
      setBackground: fmtSetter('background'),
      setBackgroundColor: fmtSetter('background'),
      setBackgrounds: fmtSetter2('background', 'setBackgrounds'),
      getBackground: fmtGetter('background', '#ffffff'),
      getBackgrounds: fmtGetter2('background', '#ffffff'),
      setHorizontalAlignment: fmtSetter('hAlign'),
      setHorizontalAlignments: fmtSetter2('hAlign', 'setHorizontalAlignments'),
      getHorizontalAlignment: fmtGetter('hAlign', 'general'),
      setVerticalAlignment: fmtSetter('vAlign'),
      getVerticalAlignment: fmtGetter('vAlign', 'bottom'),
      setWrap: fmtSetter('wrap', (v) => !!v),
      getWrap: fmtGetter('wrap', true),
      setWrapStrategy: fmtSetter('wrapStrategy'),
      setTextRotation: fmtSetter('textRotation'),
      setBorder() { const args = Array.prototype.slice.call(arguments); each((rr, cc) => setFmt(st, rr, cc, 'border', args.slice(0, 6).map(Boolean))); return self; },

      // notes and validation
      setNote(note) { each((rr, cc) => { cellFor(st, rr, cc).note = note == null ? '' : String(note); }); return self; },
      setNotes(notes) { checkDims(notes, nr, nc, 'setNotes'); each((rr, cc, i, j) => { cellFor(st, rr, cc).note = notes[i][j] == null ? '' : String(notes[i][j]); }); return self; },
      getNote() { const cell = cellAt(st, r, c); return cell ? cell.note : ''; },
      getNotes() { return grid2(nr, nc, (i, j) => { const cell = cellAt(st, r + i, c + j); return cell ? cell.note : ''; }); },
      clearNote() { each((rr, cc) => { const cell = cellAt(st, rr, cc); if (cell) cell.note = ''; }); return self; },
      setDataValidation(rule) { each((rr, cc) => { cellFor(st, rr, cc).dv = rule || null; }); return self; },
      setDataValidations(rules) { checkDims(rules, nr, nc, 'setDataValidations'); each((rr, cc, i, j) => { cellFor(st, rr, cc).dv = rules[i][j] || null; }); return self; },
      getDataValidation() { const cell = cellAt(st, r, c); return cell && cell.dv ? cell.dv : null; },
      clearDataValidations() { each((rr, cc) => { const cell = cellAt(st, rr, cc); if (cell) cell.dv = null; }); return self; },
      insertCheckboxes() {
        const rule = dataValidationBuilder().requireCheckbox().build();
        each((rr, cc) => { const cell = cellFor(st, rr, cc); cell.dv = rule; if (!hasContent(cell)) cell.v = false; });
        return self;
      },

      // merges
      merge() { st.merges = st.merges.filter((m) => !overlaps(m, { r, c, nr, nc })); st.merges.push({ r, c, nr, nc }); return self; },
      mergeAcross() { for (let i = 0; i < nr; i++) st.merges.push({ r: r + i, c, nr: 1, nc }); return self; },
      mergeVertically() { for (let j = 0; j < nc; j++) st.merges.push({ r, c: c + j, nr, nc: 1 }); return self; },
      breakApart() { st.merges = st.merges.filter((m) => !overlaps(m, { r, c, nr, nc })); return self; },
      isPartOfMerge() { return st.merges.some((m) => overlaps(m, { r, c, nr, nc })); },
      getMergedRanges() { return realm.arr(st.merges.filter((m) => overlaps(m, { r, c, nr, nc })).map((m) => makeRange(st, m.r, m.c, m.nr, m.nc))); },

      // clearing
      clear(options) {
        const o = options || {};
        each((rr, cc) => {
          const cell = cellAt(st, rr, cc);
          if (!cell) return;
          if (o.formatOnly) { cell.fmt = null; return; }
          if (o.contentsOnly) { cell.v = ''; cell.f = null; return; }
          if (o.validationsOnly) { cell.dv = null; return; }
          if (o.commentsOnly) { cell.note = ''; return; }
          rowOf(st, rr)[cc - 1] = undefined;
        });
        return self;
      },
      clearContent() { each((rr, cc) => { const cell = cellAt(st, rr, cc); if (cell) { cell.v = ''; cell.f = null; } }); return self; },
      clearFormat() { each((rr, cc) => { const cell = cellAt(st, rr, cc); if (cell) cell.fmt = null; }); return self; },

      sort(spec) {
        const specs = (Array.isArray(spec) ? Array.from(spec) : [spec]).map((s) =>
          typeof s === 'number' ? { column: s, ascending: true } : { column: s.column, ascending: s.ascending !== false });
        const rows = [];
        for (let i = 0; i < nr; i++) { const rr = rowOf(st, r + i) || []; rows.push(rr.slice(c - 1, c - 1 + nc)); }
        const key = (cell) => { if (!cell || cell.v === '') return null; return isDate(cell.v) ? timeOf(cell.v) : cell.v; };
        rows.sort((a, b) => {
          for (const s of specs) {
            const ka = key(a[s.column - c]);
            const kb = key(b[s.column - c]);
            if (ka === kb) continue;
            if (ka === null) return 1;
            if (kb === null) return -1;
            const cmp = typeof ka === typeof kb ? (ka < kb ? -1 : 1) : (typeof ka === 'number' ? -1 : 1);
            return s.ascending ? cmp : -cmp;
          }
          return 0;
        });
        rows.forEach((cells, i) => {
          let row = rowOf(st, r + i);
          if (!row) { row = []; st.grid[r + i - 1] = row; }
          for (let j = 0; j < nc; j++) row[c - 1 + j] = cells[j];
        });
        return self;
      },
    };
    self = stub(api, 'Range');
    return self;
  }

  function overlaps(a, b) {
    return a.r <= b.r + b.nr - 1 && b.r <= a.r + a.nr - 1 && a.c <= b.c + b.nc - 1 && b.c <= a.c + a.nc - 1;
  }

  // ---------------------------------------------------------------- sheets
  function makeSheet(name, rows, cols) {
    const st = {
      id: ++sheetSeq === 1 ? 0 : 100000 + sheetSeq, name, grid: [],
      maxRows: rows || DEFAULT_ROWS, maxCols: cols || DEFAULT_COLS,
      frozenRows: 0, frozenCols: 0, hiddenCols: new Set(), hiddenRows: new Set(),
      colWidths: new Map(), rowHeights: new Map(), charts: [], condRules: [], merges: [],
      tabColor: null, hiddenGridlines: false, hidden: false, proxy: null,
    };
    const rangeArgs = (a, b, cc, d) => {
      if (typeof a === 'string') {
        const p = A1.parseA1(a, st.maxRows, st.maxCols);
        if (!p) throw err('Exception: Range not found');
        if (p.sheetName && p.sheetName !== st.name) throw err('Exception: Range not found');
        return makeRange(st, p.r, p.c, p.nr, p.nc);
      }
      return makeRange(st, a, b, cc === undefined ? 1 : cc, d === undefined ? 1 : d);
    };
    const growRows = (after, n) => {
      if (!Number.isInteger(n) || n < 1) throw err('Exception: Those rows are out of bounds.');
      const template = rowOf(st, after);
      const fresh = [];
      for (let i = 0; i < n; i++) {
        // New rows inherit the formatting (not the content) of the row above, like Sheets.
        fresh.push(template ? template.map((cell) => (cell && cell.fmt ? { v: '', f: null, fmt: Object.assign({}, cell.fmt), note: '', dv: cell.dv } : undefined)) : undefined);
      }
      if (after < st.grid.length) st.grid.splice(after, 0, ...fresh);
      else if (template) { st.grid.length = Math.max(st.grid.length, after); st.grid.push(...fresh); }
      st.maxRows += n;
    };
    let self;
    const api = {
      toString() { return 'Sheet'; },
      $state() { return st; },
      getName() { return st.name; },
      setName(n) {
        n = String(n);
        if (ss.sheets.some((s) => s !== st && s.name.toLowerCase() === n.toLowerCase())) {
          throw err('Exception: A sheet with the name "' + n + '" already exists. Please enter another name.');
        }
        st.name = n;
        return self;
      },
      getSheetId() { return st.id; },
      getSheetName() { return st.name; },
      getParent() { return ss.proxy; },
      getIndex() { return ss.sheets.indexOf(st) + 1; },
      getType() { return 'GRID'; },
      activate() { ss.active = st; return self; },
      showSheet() { st.hidden = false; return self; },
      hideSheet() { st.hidden = true; return self; },
      isSheetHidden() { return st.hidden; },
      setTabColor(c) { st.tabColor = c || null; return self; },
      getTabColor() { return st.tabColor; },
      setHiddenGridlines(b) { st.hiddenGridlines = !!b; return self; },
      hasHiddenGridlines() { return st.hiddenGridlines; },

      getRange: rangeArgs,
      getSheetValues(r, c, nr, nc) {
        const rows = nr === -1 ? Math.max(0, lastRowOf(st) - r + 1) : nr;
        const cols = nc === -1 ? Math.max(0, lastColOf(st) - c + 1) : nc;
        return makeRange(st, r, c, rows, cols).getValues();
      },
      getDataRange() { return makeRange(st, 1, 1, Math.max(1, lastRowOf(st)), Math.max(1, lastColOf(st))); },
      getLastRow() { return lastRowOf(st); },
      getLastColumn() { return lastColOf(st); },
      getMaxRows() { return st.maxRows; },
      getMaxColumns() { return st.maxCols; },

      appendRow(values) {
        if (!Array.isArray(values)) throw err('Exception: The parameters (' + typeof values + ') don\'t match the method signature for SpreadsheetApp.Sheet.appendRow.');
        const r = lastRowOf(st) + 1;
        if (r > st.maxRows) st.maxRows = r;
        if (values.length > st.maxCols) st.maxCols = values.length;
        values.forEach((v, j) => writeCell(st, r, j + 1, v));
        return self;
      },
      insertRowsAfter(after, n) { if (after < 1 || after > st.maxRows) throw err('Exception: Those rows are out of bounds.'); growRows(after, n); return self; },
      insertRowAfter(after) { return api.insertRowsAfter(after, 1); },
      insertRowsBefore(before, n) { if (before < 1 || before > st.maxRows) throw err('Exception: Those rows are out of bounds.'); growRows(before - 1, n); return self; },
      insertRowBefore(before) { return api.insertRowsBefore(before, 1); },
      insertRows(before, n) { api.insertRowsBefore(before, n === undefined ? 1 : n); },
      deleteRows(pos, n) {
        if (!Number.isInteger(pos) || !Number.isInteger(n) || pos < 1 || n < 1 || pos + n - 1 > st.maxRows) {
          throw err('Exception: Those rows are out of bounds.');
        }
        if (st.maxRows - n <= st.frozenRows || st.maxRows - n < 1) {
          throw err('Exception: Sorry, it is not possible to delete all non-frozen rows.');
        }
        st.grid.splice(pos - 1, n);
        st.maxRows -= n;
        return self;
      },
      deleteRow(pos) { return api.deleteRows(pos, 1); },
      insertColumnsAfter(after, n) {
        if (after < 1 || after > st.maxCols) throw err('Exception: Those columns are out of bounds.');
        for (const row of st.grid) if (row && row.length > after) row.splice(after, 0, ...new Array(n));
        st.maxCols += n;
        return self;
      },
      insertColumnAfter(after) { return api.insertColumnsAfter(after, 1); },
      insertColumnsBefore(before, n) { return api.insertColumnsAfter(before - 1 < 1 ? 1 : before - 1, n); },
      insertColumnBefore(before) { return api.insertColumnsBefore(before, 1); },
      deleteColumns(pos, n) {
        if (pos < 1 || pos + n - 1 > st.maxCols) throw err('Exception: Those columns are out of bounds.');
        if (st.maxCols - n < 1) throw err('Exception: Sorry, it is not possible to delete all non-frozen columns.');
        for (const row of st.grid) if (row) row.splice(pos - 1, n);
        st.maxCols -= n;
        return self;
      },
      deleteColumn(pos) { return api.deleteColumns(pos, 1); },

      setFrozenRows(n) { st.frozenRows = n; return self; },
      setFrozenColumns(n) { st.frozenCols = n; return self; },
      getFrozenRows() { return st.frozenRows; },
      getFrozenColumns() { return st.frozenCols; },
      hideColumns(col, n) { for (let i = 0; i < (n || 1); i++) st.hiddenCols.add(col + i); return self; },
      showColumns(col, n) { for (let i = 0; i < (n || 1); i++) st.hiddenCols.delete(col + i); return self; },
      hideColumn(range) { const i = range.$info(); return api.hideColumns(i.c, i.nc); },
      unhideColumn(range) { const i = range.$info(); return api.showColumns(i.c, i.nc); },
      isColumnHiddenByUser(col) { return st.hiddenCols.has(col); },
      hideRows(row, n) { for (let i = 0; i < (n || 1); i++) st.hiddenRows.add(row + i); return self; },
      showRows(row, n) { for (let i = 0; i < (n || 1); i++) st.hiddenRows.delete(row + i); return self; },
      isRowHiddenByUser(row) { return st.hiddenRows.has(row); },
      setColumnWidth(col, w) { st.colWidths.set(col, w); return self; },
      setColumnWidths(col, n, w) { for (let i = 0; i < n; i++) st.colWidths.set(col + i, w); return self; },
      getColumnWidth(col) { return st.colWidths.has(col) ? st.colWidths.get(col) : 100; },
      setRowHeight(row, hgt) { st.rowHeights.set(row, hgt); return self; },
      setRowHeights(row, n, hgt) { for (let i = 0; i < n; i++) st.rowHeights.set(row + i, hgt); return self; },
      setRowHeightsForced(row, n, hgt) { return api.setRowHeights(row, n, hgt); },
      getRowHeight(row) { return st.rowHeights.has(row) ? st.rowHeights.get(row) : 21; },
      autoResizeColumns() { return self; },
      autoResizeColumn() { return self; },
      autoResizeRows() { return self; },

      clear(options) {
        const o = options || {};
        if (o.formatOnly) { for (const row of st.grid) if (row) for (const cell of row) if (cell) cell.fmt = null; return self; }
        if (o.contentsOnly) return api.clearContents();
        st.grid = [];
        st.merges = [];
        return self;
      },
      clearContents() { for (const row of st.grid) if (row) for (const cell of row) if (cell) { cell.v = ''; cell.f = null; } return self; },
      clearFormats() { for (const row of st.grid) if (row) for (const cell of row) if (cell) cell.fmt = null; return self; },
      clearNotes() { for (const row of st.grid) if (row) for (const cell of row) if (cell) cell.note = ''; return self; },
      sort(col, asc) {
        const last = lastRowOf(st);
        const first = st.frozenRows + 1;
        if (last >= first) makeRange(st, first, 1, last - first + 1, st.maxCols).sort({ column: col, ascending: asc !== false });
        return self;
      },
      getFilter() { return null; },

      // charts
      getCharts() { return realm.arr(st.charts.map((ch) => chartProxy(ch))); },
      newChart() { return chartBuilder(st, null); },
      insertChart(chart) {
        const ch = chart.$chart();
        if (st.charts.some((x) => x.id === ch.id)) throw err('Exception: This chart is already in the sheet.');
        st.charts.push(Object.assign(ch, { sheet: st }));
        return undefined;
      },
      updateChart(chart) {
        const ch = chart.$chart();
        const i = st.charts.findIndex((x) => x.id === ch.id);
        if (i < 0) throw err('Exception: The chart does not exist in this sheet.');
        st.charts[i] = Object.assign(ch, { sheet: st });
        return undefined;
      },
      removeChart(chart) {
        const id = chart.$chart().id;
        const i = st.charts.findIndex((x) => x.id === id);
        if (i < 0) throw err('Exception: The chart does not exist in this sheet.');
        st.charts.splice(i, 1);
        return undefined;
      },

      // conditional formats
      getConditionalFormatRules() { return realm.arr(st.condRules.slice()); },
      setConditionalFormatRules(rules) {
        if (!Array.isArray(rules)) throw err('Exception: The parameters don\'t match the method signature for SpreadsheetApp.Sheet.setConditionalFormatRules.');
        st.condRules = Array.from(rules);
        return undefined;
      },
      clearConditionalFormatRules() { st.condRules = []; return undefined; },
    };
    self = stub(api, 'Sheet');
    st.proxy = self;
    return st;
  }

  // ---------------------------------------------------------------- charts
  function chartBuilder(sheetSt, from) {
    const b = from ? {
      id: from.id, type: from.type, ranges: from.ranges.slice(), options: JSON.parse(JSON.stringify(from.options)),
      position: from.position ? Object.assign({}, from.position) : null, numHeaders: from.numHeaders,
      mergeStrategy: from.mergeStrategy, transpose: from.transpose, hiddenDimensionStrategy: from.hiddenDimensionStrategy,
    } : {
      id: null, type: null, ranges: [], options: {}, position: null, numHeaders: null,
      mergeStrategy: null, transpose: false, hiddenDimensionStrategy: null,
    };
    let self;
    const opt = (key) => function (v) { b.options[key] = realm.toHost(v); return self; };
    const nested = (k1, k2) => function (v) { b.options[k1] = Object.assign({}, b.options[k1], { [k2]: realm.toHost(v) }); return self; };
    const as = (type) => function () { b.type = type; return self; };
    const api = {
      toString() { return 'EmbeddedChartBuilder'; },
      addRange(range) { b.ranges.push(range.$info()); return self; },
      removeRange(range) { const a = range.$info(); b.ranges = b.ranges.filter((x) => !(x.sheet === a.sheet && x.a1 === a.a1)); return self; },
      clearRanges() { b.ranges = []; return self; },
      getRanges() { return realm.arr(b.ranges.map(rangeFromInfo)); },
      setChartType(t) { b.type = String(t); return self; },
      getChartType() { return b.type; },
      setOption(k, v) { b.options[String(k)] = realm.toHost(v); return self; },
      setPosition(anchorRow, anchorColumn, offsetX, offsetY) { b.position = { anchorRow, anchorColumn, offsetX, offsetY }; return self; },
      setNumHeaders(n) { b.numHeaders = n; return self; },
      setMergeStrategy(s) { b.mergeStrategy = String(s); return self; },
      setTransposeRowsAndColumns(t) { b.transpose = !!t; return self; },
      setHiddenDimensionStrategy(s) { b.hiddenDimensionStrategy = String(s); return self; },
      asLineChart: as('LINE'), asColumnChart: as('COLUMN'), asBarChart: as('BAR'), asAreaChart: as('AREA'),
      asComboChart: as('COMBO'), asScatterChart: as('SCATTER'), asPieChart: as('PIE'), asTableChart: as('TABLE'),
      asHistogramChart: as('HISTOGRAM'), asSteppedAreaChart: as('STEPPED_AREA'),
      // typed-builder conveniences map onto options
      setTitle: opt('title'),
      setColors: opt('colors'),
      setBackgroundColor: opt('backgroundColor'),
      setLegendPosition: nested('legend', 'position'),
      setXAxisTitle: nested('hAxis', 'title'),
      setYAxisTitle: nested('vAxis', 'title'),
      setCurveStyle: opt('curveType'),
      setPointStyle: opt('pointShape'),
      setStacked() { b.options.isStacked = true; return self; },
      useLogScale() { b.options.vAxis = Object.assign({}, b.options.vAxis, { logScale: true }); return self; },
      reverseCategories() { b.options.reverseCategories = true; return self; },
      setRange(min, max) { b.options.vAxis = Object.assign({}, b.options.vAxis, { viewWindow: { min, max } }); return self; },
      setXAxisRange(min, max) { b.options.hAxis = Object.assign({}, b.options.hAxis, { viewWindow: { min, max } }); return self; },
      setYAxisRange(min, max) { return api.setRange(min, max); },
      setDimensions(w, hgt) { b.options.width = w; b.options.height = hgt; return self; },
      setTitleTextStyle() { return self; },
      setLegendTextStyle() { return self; },
      setXAxisTextStyle() { return self; },
      setYAxisTextStyle() { return self; },
      build() {
        if (!b.type) throw err('Exception: Chart type is required.');
        return chartProxy(Object.assign({}, JSON.parse(JSON.stringify(b)), {
          id: b.id === null ? ++chartSeq : b.id, sheet: sheetSt,
        }));
      },
    };
    self = stub(api, 'EmbeddedChartBuilder');
    return self;
  }

  function rangeFromInfo(info) {
    const st = ss.sheets.find((s) => s.name === info.sheet);
    if (!st) throw err('Exception: The sheet of a chart range was deleted.');
    return makeRange(st, info.r, info.c, info.nr, info.nc);
  }

  function chartProxy(ch) {
    const api = {
      toString() { return 'EmbeddedChart'; },
      $chart() { return JSON.parse(JSON.stringify(Object.assign({}, ch, { sheet: undefined }))); },
      getId() { return 'u' + ch.id; },
      getChartId() { return ch.id; },
      getRanges() { return realm.arr(ch.ranges.map(rangeFromInfo)); },
      getOptions() { return stub({ get(k) { return realm.toVm(ch.options[k] === undefined ? null : ch.options[k]); } }, 'ChartOptions'); },
      getContainerInfo() {
        const p = ch.position || { anchorRow: 1, anchorColumn: 1, offsetX: 0, offsetY: 0 };
        return stub({
          getAnchorRow() { return p.anchorRow; }, getAnchorColumn() { return p.anchorColumn; },
          getOffsetX() { return p.offsetX; }, getOffsetY() { return p.offsetY; },
        }, 'ContainerInfo');
      },
      getNumHeaders() { return ch.numHeaders === null ? -1 : ch.numHeaders; },
      getMergeStrategy() { return ch.mergeStrategy; },
      getTransposeRowsAndColumns() { return !!ch.transpose; },
      getHiddenDimensionStrategy() { return ch.hiddenDimensionStrategy; },
      modify() { return chartBuilder(ch.sheet, ch); },
    };
    return stub(api, 'EmbeddedChart');
  }

  // ------------------------------------------------- conditional format rules
  function condRuleBuilder(from) {
    const b = from ? Object.assign({}, from, { ranges: from.ranges.slice() }) :
      { criteria: null, values: [], background: null, fontColor: null, bold: null, italic: null, ranges: [] };
    let self;
    const when = (criteria) => function () { b.criteria = criteria; b.values = Array.prototype.slice.call(arguments).map((v) => realm.toHost(v)); return self; };
    const api = {
      toString() { return 'ConditionalFormatRuleBuilder'; },
      whenFormulaSatisfied: when('CUSTOM_FORMULA'),
      whenCellEmpty: when('CELL_EMPTY'),
      whenCellNotEmpty: when('CELL_NOT_EMPTY'),
      whenNumberBetween: when('NUMBER_BETWEEN'),
      whenNumberNotBetween: when('NUMBER_NOT_BETWEEN'),
      whenNumberEqualTo: when('NUMBER_EQUAL_TO'),
      whenNumberNotEqualTo: when('NUMBER_NOT_EQUAL_TO'),
      whenNumberGreaterThan: when('NUMBER_GREATER_THAN'),
      whenNumberGreaterThanOrEqualTo: when('NUMBER_GREATER_THAN_OR_EQUAL_TO'),
      whenNumberLessThan: when('NUMBER_LESS_THAN'),
      whenNumberLessThanOrEqualTo: when('NUMBER_LESS_THAN_OR_EQUAL_TO'),
      whenTextContains: when('TEXT_CONTAINS'),
      whenTextDoesNotContain: when('TEXT_DOES_NOT_CONTAIN'),
      whenTextEqualTo: when('TEXT_EQUAL_TO'),
      whenTextStartsWith: when('TEXT_STARTS_WITH'),
      whenTextEndsWith: when('TEXT_ENDS_WITH'),
      setBackground(c) { b.background = c; return self; },
      setFontColor(c) { b.fontColor = c; return self; },
      setBold(v) { b.bold = !!v; return self; },
      setItalic(v) { b.italic = !!v; return self; },
      setRanges(ranges) { b.ranges = Array.from(ranges).map((r) => r.$info()); return self; },
      getRanges() { return realm.arr(b.ranges.map(rangeFromInfo)); },
      build() {
        if (!b.criteria) throw err('Exception: Conditional format rule must have a condition.');
        if (!b.ranges.length) throw err('Exception: Conditional format rule must have at least one range.');
        const snap = JSON.parse(JSON.stringify(b));
        const rule = {
          toString() { return 'ConditionalFormatRule'; },
          $rule() { return JSON.parse(JSON.stringify(snap)); },
          getRanges() { return realm.arr(snap.ranges.map(rangeFromInfo)); },
          getBooleanCondition() {
            return stub({
              getCriteriaType() { return snap.criteria; },
              getCriteriaValues() { return realm.toVm(snap.values); },
              getBackground() { return snap.background; },
              getFontColor() { return snap.fontColor; },
              getBold() { return snap.bold; },
            }, 'BooleanCondition');
          },
          getGradientCondition() { return null; },
          copy() { return condRuleBuilder(snap); },
        };
        return stub(rule, 'ConditionalFormatRule');
      },
    };
    self = stub(api, 'ConditionalFormatRuleBuilder');
    return self;
  }

  // ------------------------------------------------------ data validation
  function dataValidationBuilder(from) {
    const b = from ? Object.assign({}, from) : { criteria: null, values: [], allowInvalid: true, helpText: null };
    let self;
    const req = (criteria) => function () { b.criteria = criteria; b.values = Array.prototype.slice.call(arguments).map((v) => realm.toHost(v)); return self; };
    const api = {
      toString() { return 'DataValidationBuilder'; },
      requireCheckbox: req('CHECKBOX'),
      requireValueInList: req('VALUE_IN_LIST'),
      requireValueInRange(range, show) { b.criteria = 'VALUE_IN_RANGE'; b.values = [range.$info().a1, show !== false]; return self; },
      requireNumberBetween: req('NUMBER_BETWEEN'),
      requireNumberGreaterThan: req('NUMBER_GREATER_THAN'),
      requireNumberGreaterThanOrEqualTo: req('NUMBER_GREATER_THAN_OR_EQUAL_TO'),
      requireNumberLessThan: req('NUMBER_LESS_THAN'),
      requireNumberLessThanOrEqualTo: req('NUMBER_LESS_THAN_OR_EQUAL_TO'),
      requireFormulaSatisfied: req('CUSTOM_FORMULA'),
      requireTextIsEmail: req('TEXT_IS_VALID_EMAIL'),
      requireTextIsUrl: req('TEXT_IS_VALID_URL'),
      requireDate: req('DATE_IS_VALID_DATE'),
      setAllowInvalid(v) { b.allowInvalid = !!v; return self; },
      setHelpText(t) { b.helpText = String(t); return self; },
      build() {
        if (!b.criteria) throw err('Exception: Data validation rule must have criteria.');
        const snap = JSON.parse(JSON.stringify(b));
        return stub({
          toString() { return 'DataValidation'; },
          $rule() { return JSON.parse(JSON.stringify(snap)); },
          getCriteriaType() { return snap.criteria; },
          getCriteriaValues() { return realm.toVm(snap.values); },
          getAllowInvalid() { return snap.allowInvalid; },
          getHelpText() { return snap.helpText; },
          copy() { return dataValidationBuilder(snap); },
        }, 'DataValidation');
      },
    };
    self = stub(api, 'DataValidationBuilder');
    return self;
  }

  // ---------------------------------------------------------------- UI
  const BUTTON_SETS = ['OK', 'OK_CANCEL', 'YES_NO', 'YES_NO_CANCEL'];
  /** Ui.alert/prompt overloads: (prompt), (prompt, buttons), (title, prompt, buttons). */
  function dialogArgs(method, args) {
    const a = Array.prototype.slice.call(args);
    const bad = () => err('Exception: The parameters (' + a.map((x) => typeof x).join(',') + ") don't match the method signature for Ui." + method + '.');
    if (a.length === 1) return { title: null, message: String(a[0]), buttons: 'OK' };
    if (a.length === 2) {
      if (!BUTTON_SETS.includes(a[1])) throw bad();
      return { title: null, message: String(a[0]), buttons: a[1] };
    }
    if (a.length === 3) {
      if (!BUTTON_SETS.includes(a[2])) throw bad();
      return { title: String(a[0]), message: String(a[1]), buttons: a[2] };
    }
    throw bad();
  }

  function makeUi() {
    if (h.ui.available === false) throw err('Exception: Cannot call SpreadsheetApp.getUi() from this context.');
    function menu(caption) {
      const items = [];
      let self;
      self = stub({
        toString() { return 'Menu'; },
        $menu() { return { caption, items }; },
        addItem(label, fn) { items.push({ caption: String(label), functionName: String(fn) }); return self; },
        addSeparator() { items.push({ separator: true }); return self; },
        addSubMenu(sub) { items.push({ submenu: sub.$menu() }); return self; },
        addToUi() {
          const m = JSON.parse(JSON.stringify({ caption, items }));
          const i = h.ui.menus.findIndex((x) => x.caption === caption);
          if (i >= 0) h.ui.menus[i] = m; else h.ui.menus.push(m);
        },
      }, 'Menu');
      return self;
    }
    return stub({
      toString() { return 'Ui'; },
      Button: ButtonEnum,
      ButtonSet,
      alert(a, b, c) {
        const entry = dialogArgs('alert', arguments);
        h.ui.alerts.push(entry);
        const q = h.ui.alertResponses.shift();
        return q || (entry.buttons === 'YES_NO' || entry.buttons === 'YES_NO_CANCEL' ? 'YES' : 'OK');
      },
      prompt(a, b, c) {
        const entry = dialogArgs('prompt', arguments);
        h.ui.prompts.push(entry);
        const q = h.ui.promptResponses.shift() || { text: '', button: 'CANCEL' };
        const text = typeof q === 'string' ? q : q.text;
        const button = typeof q === 'string' ? 'OK' : (q.button || 'OK');
        return stub({ getResponseText() { return text; }, getSelectedButton() { return button; } }, 'PromptResponse');
      },
      createMenu: menu,
      createAddonMenu() { return menu('Add-ons'); },
    }, 'Ui');
  }

  // ---------------------------------------------------------------- spreadsheet
  function nextDefaultName() {
    let n = ss.sheets.length + 1;
    while (ss.sheets.some((s) => s.name === 'Sheet' + n)) n++;
    return 'Sheet' + n;
  }

  const ssApi = {
    toString() { return 'Spreadsheet'; },
    getId() { return ss.id; },
    getName() { return ss.name; },
    rename(n) { ss.name = String(n); },
    getUrl() { return 'https://docs.google.com/spreadsheets/d/' + ss.id + '/edit'; },
    getSpreadsheetTimeZone() { return ss.tz; },
    setSpreadsheetTimeZone(tz) { ss.tz = String(tz); },
    getSpreadsheetLocale() { return 'en_US'; },
    getSheets() { return realm.arr(ss.sheets.map((s) => s.proxy)); },
    getNumSheets() { return ss.sheets.length; },
    getSheetByName(n) { const s = ss.sheets.find((x) => x.name === String(n)); return s ? s.proxy : null; },
    getSheetById(id) { const s = ss.sheets.find((x) => x.id === id); return s ? s.proxy : null; },
    getActiveSheet() { return ss.active ? ss.active.proxy : null; },
    setActiveSheet(sheet) { ss.active = sheet.$state(); return sheet; },
    insertSheet(a, b) {
      let name = null;
      let index = null;
      if (typeof a === 'string') { name = a; if (typeof b === 'number') index = b; } else if (typeof a === 'number') index = a;
      if (name === null) name = nextDefaultName();
      if (ss.sheets.some((s) => s.name.toLowerCase() === name.toLowerCase())) {
        throw err('Exception: A sheet with the name "' + name + '" already exists. Please enter another name.');
      }
      if (index !== null && (index < 0 || index > ss.sheets.length)) throw err('Exception: Invalid argument: sheetIndex');
      const st = makeSheet(name);
      const at = index !== null ? index : (ss.active ? ss.sheets.indexOf(ss.active) + 1 : ss.sheets.length);
      ss.sheets.splice(at, 0, st);
      ss.active = st;
      return st.proxy;
    },
    deleteSheet(sheet) {
      const st = sheet.$state();
      const i = ss.sheets.indexOf(st);
      if (i < 0) throw err('Exception: The sheet has already been deleted.');
      if (ss.sheets.length === 1) throw err("Exception: You can't remove all the sheets in a document.");
      ss.sheets.splice(i, 1);
      if (ss.active === st) ss.active = ss.sheets[0];
    },
    deleteActiveSheet() { const s = ss.active; ssApi.deleteSheet(s.proxy); return ss.active.proxy; },
    moveActiveSheet(pos) {
      if (!Number.isInteger(pos) || pos < 1 || pos > ss.sheets.length) throw err('Exception: Invalid argument: pos');
      const st = ss.active;
      ss.sheets.splice(ss.sheets.indexOf(st), 1);
      ss.sheets.splice(pos - 1, 0, st);
    },
    renameActiveSheet(n) { ss.active.proxy.setName(n); },
    getRange(a1) {
      const p = A1.parseA1(a1, 1e7, 1e4);
      if (!p) throw err('Exception: Range not found');
      const st = p.sheetName ? ss.sheets.find((s) => s.name === p.sheetName) : ss.active;
      if (!st) throw err('Exception: Range not found');
      return st.proxy.getRange(String(a1).slice(String(a1).lastIndexOf('!') + 1));
    },
    getRangeByName() { return null; },
    getActiveRange() { return null; },
    toast(msg, title, timeout) {
      h.toasts.push({ message: msg === undefined ? '' : String(msg), title: title === undefined ? null : String(title), timeoutSec: timeout === undefined ? 5 : timeout });
    },
  };
  ss.proxy = stub(ssApi, 'Spreadsheet');

  const first = makeSheet('Sheet1');
  ss.sheets.push(first);
  ss.active = first;

  const SpreadsheetApp = stub({
    toString() { return 'SpreadsheetApp'; },
    BooleanCriteria,
    DataValidationCriteria,
    WrapStrategy: enumOf('SpreadsheetApp.WrapStrategy', ['WRAP', 'OVERFLOW', 'CLIP']),
    BorderStyle: enumOf('SpreadsheetApp.BorderStyle', ['DOTTED', 'DASHED', 'SOLID', 'SOLID_MEDIUM', 'SOLID_THICK', 'DOUBLE']),
    Dimension: enumOf('SpreadsheetApp.Dimension', ['COLUMNS', 'ROWS']),
    SheetType: enumOf('SpreadsheetApp.SheetType', ['GRID', 'OBJECT', 'DATASOURCE']),
    getActive() { return ss.proxy; },
    getActiveSpreadsheet() { return ss.proxy; },
    getActiveSheet() { return ss.active.proxy; },
    openById(id) { if (id !== ss.id) throw err('Exception: Unexpected error while getting the method or property openById on object SpreadsheetApp.'); return ss.proxy; },
    flush() {},
    getUi: makeUi,
    newConditionalFormatRule() { return condRuleBuilder(null); },
    newDataValidation() { return dataValidationBuilder(null); },
  }, 'SpreadsheetApp');

  const Charts = stub({
    toString() { return 'Charts'; },
    ChartType: enumOf('Charts.ChartType', ['AREA', 'BAR', 'BUBBLE', 'CANDLESTICK', 'COLUMN', 'COMBO', 'GAUGE', 'GEO',
      'HISTOGRAM', 'LINE', 'ORG', 'PIE', 'RADAR', 'SCATTER', 'SCORECARD', 'SPARKLINE', 'STEPPED_AREA', 'TABLE',
      'TIMELINE', 'TREEMAP', 'WATERFALL']),
    LegendPosition: enumOf('Charts.LegendPosition', ['BOTTOM', 'LEFT', 'NONE', 'RIGHT', 'TOP']),
    CurveStyle: enumOf('Charts.CurveStyle', ['NORMAL', 'SMOOTH']),
    PointStyle: enumOf('Charts.PointStyle', ['NONE', 'TINY', 'MEDIUM', 'LARGE', 'HUGE']),
    ChartMergeStrategy: enumOf('Charts.ChartMergeStrategy', ['MERGE_COLUMNS', 'MERGE_ROWS']),
    ChartHiddenDimensionStrategy: enumOf('Charts.ChartHiddenDimensionStrategy', ['IGNORE_BOTH', 'IGNORE_ROWS', 'IGNORE_COLUMNS', 'SHOW_BOTH']),
    Position: enumOf('Charts.Position', ['TOP', 'RIGHT', 'BOTTOM', 'NONE']),
    TextAlignment: enumOf('Charts.TextAlignment', ['CENTER', 'LEFT', 'RIGHT']),
  }, 'Charts');

  // ------------------------------------------------------------- host views
  function hostCell(cell) { return !cell || cell.f ? '' : (isDate(cell.v) ? new Date(timeOf(cell.v)) : cell.v); }

  function sheetView(name) {
    const st = ss.sheets.find((s) => s.name === name);
    if (!st) throw new Error('No sheet named "' + name + '". Sheets: ' + ss.sheets.map((s) => s.name).join(', '));
    const values = () => {
      const lr = lastRowOf(st);
      const lc = lastColOf(st);
      const out = [];
      for (let r = 1; r <= lr; r++) {
        const row = [];
        for (let c = 1; c <= lc; c++) row.push(hostCell(cellAt(st, r, c)));
        out.push(row);
      }
      return out;
    };
    const headers = () => {
      const lc = lastColOf(st);
      const out = [];
      for (let c = 1; c <= lc; c++) out.push(hostCell(cellAt(st, 1, c)));
      while (out.length && out[out.length - 1] === '') out.pop();
      return out;
    };
    const cellInfo = (a1) => {
      const p = A1.parseA1(a1, st.maxRows, st.maxCols);
      const cell = cellAt(st, p.r, p.c);
      return {
        value: hostCell(cell), formula: cell && cell.f ? cell.f : '', note: cell ? cell.note : '',
        format: Object.assign({}, cell && cell.fmt), validation: cell && cell.dv ? cell.dv.$rule() : null,
        display: cell && !cell.f ? A1.displayOf(cell.v, cell.fmt && cell.fmt.numberFormat, ss.tz) : '',
      };
    };
    return {
      name,
      sheet: st.proxy,
      values,
      headers,
      /** Row objects keyed by the row-1 headers; fully blank rows are skipped. */
      rows() {
        const all = values();
        const hdr = all.length ? all[0] : [];
        const out = [];
        for (let i = 1; i < all.length; i++) {
          const row = all[i];
          if (row.every((v) => v === '')) continue;
          const o = {};
          hdr.forEach((hd, j) => { if (hd !== '') o[hd] = row[j] === undefined ? '' : row[j]; });
          out.push(o);
        }
        return out;
      },
      formulas() {
        const out = [];
        for (let r = 1; r <= st.grid.length; r++) {
          const row = st.grid[r - 1];
          if (!row) continue;
          row.forEach((cell, j) => { if (cell && cell.f) out.push({ a1: A1.toA1(r, j + 1, 1, 1), formula: cell.f }); });
        }
        return out;
      },
      cell: cellInfo,
      numberFormat(a1) { return cellInfo(a1).format.numberFormat || 'General'; },
      lastRow() { return lastRowOf(st); },
      lastColumn() { return lastColOf(st); },
      maxRows() { return st.maxRows; },
      maxColumns() { return st.maxCols; },
      frozenRows() { return st.frozenRows; },
      frozenColumns() { return st.frozenCols; },
      hiddenColumns() { return [...st.hiddenCols].sort((a, b) => a - b); },
      columnWidths() { return Object.fromEntries(st.colWidths); },
      tabColor() { return st.tabColor; },
      hiddenGridlines() { return st.hiddenGridlines; },
      merges() { return st.merges.map((m) => A1.toA1(m.r, m.c, m.nr, m.nc)); },
      charts() { return chartsOf(name); },
      conditionalFormats() {
        return st.condRules.map((rule) => {
          const x = rule.$rule();
          return Object.assign(x, { ranges: x.ranges.map((r) => r.a1), sheetRanges: x.ranges.map((r) => A1.quoteSheet(r.sheet) + '!' + r.a1) });
        });
      },
    };
  }

  function chartsOf(name) {
    const st = ss.sheets.find((s) => s.name === name);
    if (!st) throw new Error('No sheet named "' + name + '"');
    return st.charts.map((ch) => ({
      id: ch.id,
      type: ch.type,
      ranges: ch.ranges.map((r) => r.a1),
      sheetRanges: ch.ranges.map((r) => A1.quoteSheet(r.sheet) + '!' + r.a1),
      options: JSON.parse(JSON.stringify(ch.options)),
      position: ch.position ? Object.assign({}, ch.position) : null,
      numHeaders: ch.numHeaders,
      mergeStrategy: ch.mergeStrategy,
      transpose: ch.transpose,
      hiddenDimensionStrategy: ch.hiddenDimensionStrategy,
    }));
  }

  return {
    SpreadsheetApp,
    Charts,
    spreadsheet: ss.proxy,
    sheetNames: () => ss.sheets.map((s) => s.name),
    sheetView,
    chartsOf,
  };
}

module.exports = { createSpreadsheetService, FORMAT_KEYS };
