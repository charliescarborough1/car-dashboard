'use strict';
/** A1 notation helpers and cell display formatting for the fake Sheets. */
const { formatSheetsDate } = require('./tz');
const { isDate, timeOf } = require('../realm');

function colToLetters(c) {
  let s = '';
  while (c > 0) {
    const m = (c - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    c = Math.floor((c - 1) / 26);
  }
  return s;
}

function lettersToCol(s) {
  let n = 0;
  for (const ch of s.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

/**
 * Parses 'A1', 'A1:C3', 'A:C', '2:4', 'A2:C', "'My Sheet'!A1:B2".
 * -> {sheetName|null, r, c, nr, nc} (open ends resolved against maxRows/maxCols).
 */
function parseA1(a1, maxRows, maxCols) {
  let s = String(a1).trim();
  let sheetName = null;
  const bang = s.lastIndexOf('!');
  if (bang >= 0) {
    sheetName = s.slice(0, bang).replace(/^'(.*)'$/, '$1').replace(/''/g, "'");
    s = s.slice(bang + 1);
  }
  s = s.replace(/\$/g, '');
  const parts = s.split(':');
  if (parts.length > 2 || !s) return null;
  const re = /^([A-Za-z]*)(\d*)$/;
  const a = re.exec(parts[0]);
  const b = parts.length === 2 ? re.exec(parts[1]) : a;
  if (!a || !b || (!a[1] && !a[2]) || (!b[1] && !b[2])) return null;
  const c1 = a[1] ? lettersToCol(a[1]) : 1;
  const r1 = a[2] ? +a[2] : 1;
  const c2 = b[1] ? lettersToCol(b[1]) : maxCols;
  const r2 = b[2] ? +b[2] : maxRows;
  const r = Math.min(r1, r2);
  const c = Math.min(c1, c2);
  return { sheetName, r, c, nr: Math.abs(r2 - r1) + 1, nc: Math.abs(c2 - c1) + 1 };
}

function toA1(r, c, nr, nc) {
  const tl = colToLetters(c) + r;
  if (nr === 1 && nc === 1) return tl;
  return tl + ':' + colToLetters(c + nc - 1) + (r + nr - 1);
}

function quoteSheet(name) {
  return /^[A-Za-z0-9_]+$/.test(name) ? name : "'" + name.replace(/'/g, "''") + "'";
}

const DATE_FMT_RE = /(^|[^"\\])(y+|d+|h+|s+|am\/pm)/i;

/** What getDisplayValue() shows for a stored value and number format. */
function displayOf(v, fmt, tz) {
  if (v === '' || v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (isDate(v)) {
    const f = fmt && fmt !== 'General' && DATE_FMT_RE.test(fmt) ? fmt : 'M/d/yyyy H:mm:ss';
    return formatSheetsDate(timeOf(v), tz, f);
  }
  if (typeof v === 'number') {
    if (!fmt || fmt === 'General' || fmt === '@') return String(v);
    const pct = fmt.includes('%');
    const x = pct ? v * 100 : v;
    const dec = /\.([0#]+)/.exec(fmt);
    const minDec = dec ? (dec[1].match(/0/g) || []).length : 0;
    const maxDec = dec ? dec[1].length : 0;
    let s = x.toFixed(maxDec);
    if (maxDec > minDec) s = s.replace(new RegExp('0{1,' + (maxDec - minDec) + '}$'), '').replace(/\.$/, '');
    if (fmt.includes(',')) {
      const [i, f] = s.split('.');
      s = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (f !== undefined ? '.' + f : '');
    }
    return s + (pct ? '%' : '');
  }
  return String(v);
}

module.exports = { colToLetters, lettersToCol, parseA1, toA1, quoteSheet, displayOf };
