'use strict';
/**
 * Time-zone helpers shared by Utilities.formatDate and the Sheet display layer.
 * Uses Intl only; an invalid zone falls back to GMT like Java's TimeZone.getTimeZone.
 */
const fmtCache = new Map();
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function safeZone(tz) {
  const z = tz ? String(tz) : 'UTC';
  if (/^(GMT|UTC|Z)$/i.test(z)) return 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return z; } catch (e) { return 'UTC'; }
}

function formatter(zone) {
  let f = fmtCache.get(zone);
  if (!f) {
    f = {
      parts: new Intl.DateTimeFormat('en-US', {
        timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short',
      }),
      shortName: new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' }),
      longName: new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'long' }),
    };
    fmtCache.set(zone, f);
  }
  return f;
}

const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** -> {year, month(1-12), day, hour(0-23), minute, second, ms, weekday(0=Sun), offsetMin, zone} */
function partsOf(ms, tz) {
  const zone = safeZone(tz);
  const f = formatter(zone);
  const p = {};
  for (const x of f.parts.formatToParts(new Date(ms))) p[x.type] = x.value;
  const out = {
    year: +p.year, month: +p.month, day: +p.day, hour: +p.hour % 24, minute: +p.minute, second: +p.second,
    ms: ((ms % 1000) + 1000) % 1000, weekday: WD[p.weekday], zone,
  };
  const asUtc = Date.UTC(out.year, out.month - 1, out.day, out.hour, out.minute, out.second);
  out.offsetMin = Math.round((asUtc - (ms - out.ms)) / 60000);
  return out;
}

function zoneName(ms, tz, long) {
  const f = formatter(safeZone(tz));
  const part = (long ? f.longName : f.shortName).formatToParts(new Date(ms)).find((x) => x.type === 'timeZoneName');
  const name = part ? part.value : 'GMT';
  return name === 'UTC' ? 'GMT' : name;
}

const pad = (n, w) => String(Math.abs(n)).padStart(w, '0');

function offsetStr(min, colon, hoursOnly) {
  const sign = min < 0 ? '-' : '+';
  const a = Math.abs(min);
  const hh = pad(Math.floor(a / 60), 2);
  const mm = pad(a % 60, 2);
  if (hoursOnly) return sign + hh;
  return sign + hh + (colon ? ':' : '') + mm;
}

/** Java SimpleDateFormat subset, as used by Apps Script Utilities.formatDate. */
function formatJava(ms, tz, pattern, makeError) {
  const p = partsOf(ms, tz);
  let out = '';
  let i = 0;
  const s = String(pattern);
  while (i < s.length) {
    const ch = s[i];
    if (ch === "'") {
      if (s[i + 1] === "'") { out += "'"; i += 2; continue; }
      const end = s.indexOf("'", i + 1);
      if (end < 0) throw makeError('Invalid argument: pattern (unterminated quote)');
      out += s.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (!/[A-Za-z]/.test(ch)) { out += ch; i++; continue; }
    let n = 1;
    while (s[i + n] === ch) n++;
    i += n;
    switch (ch) {
      case 'y': out += n === 2 ? pad(p.year % 100, 2) : pad(p.year, n); break;
      case 'M': out += n >= 4 ? MONTHS[p.month - 1] : n === 3 ? MONTHS[p.month - 1].slice(0, 3) : pad(p.month, n); break;
      case 'd': out += pad(p.day, n); break;
      case 'H': out += pad(p.hour, n); break;
      case 'k': out += pad(p.hour === 0 ? 24 : p.hour, n); break;
      case 'K': out += pad(p.hour % 12, n); break;
      case 'h': out += pad(p.hour % 12 === 0 ? 12 : p.hour % 12, n); break;
      case 'm': out += pad(p.minute, n); break;
      case 's': out += pad(p.second, n); break;
      case 'S': out += pad(p.ms, Math.max(n, 3)).slice(0, Math.max(n, 3)); break;
      case 'E': out += n >= 4 ? DAYS[p.weekday] : DAYS[p.weekday].slice(0, 3); break;
      case 'u': out += String(p.weekday === 0 ? 7 : p.weekday); break;
      case 'a': out += p.hour < 12 ? 'AM' : 'PM'; break;
      case 'z': out += zoneName(ms, tz, n >= 4); break;
      case 'Z': out += offsetStr(p.offsetMin, false); break;
      case 'X':
        out += p.offsetMin === 0 ? 'Z' : offsetStr(p.offsetMin, n >= 3, n === 1);
        break;
      default:
        throw makeError("Invalid argument: pattern (Illegal pattern character '" + ch + "')");
    }
  }
  return out;
}

/** Google Sheets number-format date subset (yyyy, mm, dd, hh, ss, am/pm, ddd, mmm). */
function formatSheetsDate(ms, tz, fmt) {
  const p = partsOf(ms, tz);
  const s = String(fmt);
  const toks = [];
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    const ampm = /^(am\/pm|AM\/PM|a\/p|A\/P)/.exec(rest);
    if (ampm) { toks.push({ t: 'ampm', v: ampm[0] }); i += ampm[0].length; continue; }
    const ch = s[i];
    if (ch === '"') { const e = s.indexOf('"', i + 1); toks.push({ t: 'lit', v: s.slice(i + 1, e < 0 ? s.length : e) }); i = e < 0 ? s.length : e + 1; continue; }
    if (ch === '\\') { toks.push({ t: 'lit', v: s[i + 1] || '' }); i += 2; continue; }
    const lc = ch.toLowerCase();
    if ('ymdhs'.includes(lc)) {
      let n = 1;
      while (s[i + n] && s[i + n].toLowerCase() === lc) n++;
      toks.push({ t: lc, n });
      i += n;
      continue;
    }
    toks.push({ t: 'lit', v: ch });
    i++;
  }
  const has12 = toks.some((t) => t.t === 'ampm');
  // 'm' means minutes right after an hour token or right before a seconds token.
  const sig = toks.map((t, idx) => ({ t, idx })).filter((x) => x.t.t !== 'lit');
  for (let k = 0; k < sig.length; k++) {
    const t = sig[k].t;
    if (t.t !== 'm' || t.n > 2) continue;
    const prev = sig[k - 1] && sig[k - 1].t.t;
    const next = sig[k + 1] && sig[k + 1].t.t;
    if (prev === 'h' || next === 's') t.minutes = true;
  }
  let out = '';
  for (const t of toks) {
    switch (t.t) {
      case 'lit': out += t.v; break;
      case 'y': out += t.n <= 2 ? pad(p.year % 100, 2) : String(p.year); break;
      case 'm':
        if (t.minutes) out += pad(p.minute, t.n);
        else out += t.n >= 4 ? MONTHS[p.month - 1] : t.n === 3 ? MONTHS[p.month - 1].slice(0, 3) : pad(p.month, t.n);
        break;
      case 'd': out += t.n >= 4 ? DAYS[p.weekday] : t.n === 3 ? DAYS[p.weekday].slice(0, 3) : pad(p.day, t.n); break;
      case 'h': {
        const h = has12 ? (p.hour % 12 === 0 ? 12 : p.hour % 12) : p.hour;
        out += pad(h, t.n);
        break;
      }
      case 's': out += pad(p.second, t.n); break;
      case 'ampm': {
        const am = p.hour < 12;
        const v = t.v;
        out += v.length === 3 ? (am ? v[0] : v[2]) : (am ? v.slice(0, 2) : v.slice(3, 5));
        break;
      }
      default: break;
    }
  }
  return out;
}

module.exports = { partsOf, formatJava, formatSheetsDate, safeZone, zoneName };
