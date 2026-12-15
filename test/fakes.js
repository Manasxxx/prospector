'use strict';
// In-memory fakes of the Apps Script services apps-script.gs uses (SpreadsheetApp, ContentService, LockService,
// Session, Utilities, Logger) and createBackend(), which runs the REAL apps-script.gs in a Node vm against them.
// Shared by test/mock-backend.js and test/unit/apps-script.test.js. Synthetic data only; nothing touches Google.
const fs = require('fs'), path = require('path'), vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const DAY = 86400000, EPOCH = 25569; // Sheets serial number of 1970-01-01
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const NUM_RE = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
const isDate = v => Object.prototype.toString.call(v) === '[object Date]';
const pad = (n, w = 2) => String(n).padStart(w, '0');

/* ---------------- time zones ---------------- */
const dtf = new Map();
function zparts(ms, tz) {
  let f = dtf.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short' });
    dtf.set(tz, f);
  }
  const o = {};
  for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
  return { y: +o.year, M: +o.month, d: +o.day, H: +o.hour % 24, m: +o.minute, s: +o.second, E: o.weekday };
}
function zonedToMs(y, M, d, H, m, s, tz) {
  const guess = Date.UTC(y, M - 1, d, H, m, s);
  const off = at => { const p = zparts(at, tz); return Date.UTC(p.y, p.M - 1, p.d, p.H, p.m, p.s) - Math.floor(at / 1000) * 1000; };
  let t = guess - off(guess);
  const o2 = off(t);
  if (guess - o2 !== t) t = guess - o2;
  return t;
}
const serialOf = (ms, tz) => { const p = zparts(ms, tz); return Date.UTC(p.y, p.M - 1, p.d, p.H, p.m, p.s) / DAY + EPOCH; };
const wall = serial => { const u = new Date(Math.round((serial - EPOCH) * DAY)); return { y: u.getUTCFullYear(), M: u.getUTCMonth() + 1, d: u.getUTCDate(), H: u.getUTCHours(), m: u.getUTCMinutes(), s: u.getUTCSeconds(), E: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][u.getUTCDay()] }; };
const msOfSerial = (serial, tz) => { const w = wall(serial); return zonedToMs(w.y, w.M, w.d, w.H, w.m, w.s, tz); };
const todaySerial = tz => { const p = zparts(Date.now(), tz); return Date.UTC(p.y, p.M - 1, p.d) / DAY + EPOCH; };

// Utilities.formatDate (Java SimpleDateFormat subset).
function formatJava(date, tz, pattern) {
  const ms = date.getTime(), p = zparts(ms, tz);
  return String(pattern).replace(/'([^']*)'|y+|M+|d+|H+|h+|m+|s+|E+|a|Z/g, (t, lit) => {
    if (lit !== undefined) return lit;
    switch (t[0]) {
      case 'y': return t.length === 2 ? pad(p.y % 100) : pad(p.y, t.length);
      case 'M': return t.length >= 3 ? MON[p.M - 1] : pad(p.M, t.length);
      case 'd': return pad(p.d, t.length);
      case 'H': return pad(p.H, t.length);
      case 'h': return pad(p.H % 12 || 12, t.length);
      case 'm': return pad(p.m, t.length);
      case 's': return pad(p.s, t.length);
      case 'E': return p.E;
      case 'a': return p.H < 12 ? 'AM' : 'PM';
      default: { // Z
        const off = Math.round((Date.UTC(p.y, p.M - 1, p.d, p.H, p.m, p.s) - Math.floor(ms / 1000) * 1000) / 60000);
        return (off < 0 ? '-' : '+') + pad(Math.floor(Math.abs(off) / 60)) + pad(Math.abs(off) % 60);
      }
    }
  });
}
// Utilities.parseDate (yyyy MM dd HH mm ss tokens; lenient like Java: 2026-02-31 rolls over).
function parseJava(str, tz, pattern) {
  const fields = [];
  const src = String(pattern).replace(/yyyy|MM|dd|HH|mm|ss|[.*+?^${}()|[\]\\]/g, t => {
    if (/^[yMdHms]/.test(t)) { fields.push(t[0]); return t === 'yyyy' ? '(\\d{4})' : '(\\d{1,2})'; }
    return '\\' + t;
  });
  const m = new RegExp('^' + src + '$').exec(String(str));
  if (!m) throw new Error('Unparseable date: "' + str + '"');
  const v = { y: 1970, M: 1, d: 1, H: 0, m: 0, s: 0 };
  fields.forEach((f, i) => { v[f] = +m[i + 1]; });
  const u = new Date(Date.UTC(v.y, v.M - 1, v.d, v.H, v.m, v.s));
  return new Date(zonedToMs(u.getUTCFullYear(), u.getUTCMonth() + 1, u.getUTCDate(), u.getUTCHours(), u.getUTCMinutes(), u.getUTCSeconds(), tz));
}

/* ---------------- Sheets display formats ---------------- */
const isDateFmt = f => { const s = String(f || '').replace(/"[^"]*"|\\./g, ''); return /[dy]/i.test(s) || (/h/i.test(s) && /:/.test(s)); };
const general = v => (Number.isInteger(v) ? String(v) : String(+v.toPrecision(10)));
function sheetsDate(serial, fmt) {
  const P = wall(serial);
  const toks = String(fmt).match(/"[^"]*"|\\.|yyyy|yy|m+|d+|h+|s+|am\/pm|./gi) || [];
  let out = '', afterHour = false;
  toks.forEach((t, i) => {
    const l = t.toLowerCase();
    if (t[0] === '"') out += t.slice(1, -1);
    else if (t[0] === '\\') out += t[1];
    else if (l === 'yyyy') out += pad(P.y, 4);
    else if (l === 'yy') out += pad(P.y % 100);
    else if (/^m+$/.test(l)) {
      const nextTok = toks.slice(i + 1).find(x => /^[a-z]/i.test(x));
      const minute = afterHour || (nextTok && /^s/i.test(nextTok));
      if (minute) out += l.length >= 2 ? pad(P.m) : String(P.m);
      else out += l.length >= 3 ? MON[P.M - 1] : l.length === 2 ? pad(P.M) : String(P.M);
    } else if (/^d+$/.test(l)) out += l.length >= 3 ? P.E : l.length === 2 ? pad(P.d) : String(P.d);
    else if (/^h+$/.test(l)) out += l.length >= 2 ? pad(P.H) : String(P.H);
    else if (/^s+$/.test(l)) out += l.length >= 2 ? pad(P.s) : String(P.s);
    else if (l === 'am/pm') out += P.H < 12 ? 'AM' : 'PM';
    else out += t;
    if (/^h+$/i.test(t)) afterHour = true; else if (/^[a-z]/i.test(t) && !/^m+$/i.test(t)) afterHour = false;
  });
  return out;
}
function sheetsNumber(v, fmt) {
  const f = String(fmt).split(';')[0];
  const lit = s => s.replace(/"([^"]*)"/g, '$1').replace(/\[\$([^\]-]*)[^\]]*\]/g, '$1');
  const m = f.match(/^([^#0.,%]*)([#0.,]+)(%?)(.*)$/);
  if (!m) return general(v);
  const pct = m[3] === '%', x = pct ? v * 100 : v;
  const dec = (m[2].split('.')[1] || '').replace(/[^0#]/g, '').length;
  let s = Math.abs(x).toFixed(dec);
  if (m[2].includes(',')) { const [i, d] = s.split('.'); s = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (d ? '.' + d : ''); }
  return (x < 0 ? '-' : '') + lit(m[1]) + s + (pct ? '%' : '') + lit(m[4]);
}
function display(cell, fmt) {
  if (!cell) return '';
  if (cell.fx) return '#ERROR!';
  const v = cell.v;
  if (v === '' || v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (!fmt || fmt === 'General' || fmt === '@') return general(v);
  return isDateFmt(fmt) ? sheetsDate(v, fmt) : sheetsNumber(v, fmt);
}
const hasContent = c => !!c && (c.fx || (c.v !== '' && c.v !== null && c.v !== undefined));
const colName = n => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const colNum = s => s.toUpperCase().split('').reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0);

/* ---------------- SpreadsheetApp fakes ---------------- */
class FakeRule {
  constructor(ss, spec) {
    this.ss = ss;
    this.type = spec.range ? 'VALUE_IN_RANGE' : 'VALUE_IN_LIST';
    this.values = spec.list || spec.values || [];
    this.rangeA1 = spec.range || '';
    this.allowInvalid = !!spec.allowInvalid;
  }
  getCriteriaType() { return this.type; }
  getCriteriaValues() {
    if (this.type === 'VALUE_IN_LIST') return [this.values.slice(), true];
    const [tab, a1] = this.rangeA1.split('!');
    return [this.ss.getSheetByName(tab.replace(/^'|'$/g, '')).getRange(a1), true];
  }
  getAllowInvalid() { return this.allowInvalid; }
  getHelpText() { return ''; }
}

class FakeRange {
  constructor(sh, row, col, nr, nc) {
    if (!(nr >= 1)) throw new Error('The number of rows in the range must be at least 1.');
    if (!(nc >= 1)) throw new Error('The number of columns in the range must be at least 1.');
    if (row < 1 || col < 1 || row + nr - 1 > sh.maxRows || col + nc - 1 > sh.maxCols) throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
    Object.assign(this, { sh, row, col, nr, nc });
  }
  grid(fn) { const out = []; for (let r = 0; r < this.nr; r++) { const line = []; for (let c = 0; c < this.nc; c++) line.push(fn(this.row + r, this.col + c)); out.push(line); } return out; }
  getRow() { return this.row; }
  getColumn() { return this.col; }
  getNumRows() { return this.nr; }
  getNumColumns() { return this.nc; }
  getSheet() { return this.sh; }
  getA1Notation() { const a = colName(this.col) + this.row, b = colName(this.col + this.nc - 1) + (this.row + this.nr - 1); return a === b ? a : a + ':' + b; }
  getValues() { this.sh.note('getValues'); return this.grid((r, c) => this.sh.valueAt(r, c)); }
  getDisplayValues() { this.sh.note('getDisplayValues'); return this.grid((r, c) => display(this.sh.cell(r, c), this.sh.formatAt(r, c))); }
  getValue() { return this.getValues()[0][0]; }
  getDisplayValue() { return this.getDisplayValues()[0][0]; }
  getNumberFormat() { return this.sh.formatAt(this.row, this.col); }
  getNumberFormats() { return this.grid((r, c) => this.sh.formatAt(r, c)); }
  getDataValidations() { this.sh.note('getDataValidations'); return this.grid((r, c) => this.sh.ruleAt(r, c)); }
  getDataValidation() { return this.getDataValidations()[0][0]; }
  setValues(vals) {
    if (!Array.isArray(vals) || vals.length !== this.nr) throw new Error('The number of rows in the data does not match the number of rows in the range.');
    vals.forEach(line => { if (!Array.isArray(line) || line.length !== this.nc) throw new Error('The number of columns in the data does not match the number of columns in the range.'); });
    this.sh.app.logWrite(this.sh, 'setValues', this, { values: vals.map(l => l.map(v => (isDate(v) ? { date: v.toISOString() } : v))) });
    vals.forEach((line, r) => line.forEach((v, c) => this.sh.put(this.row + r, this.col + c, v)));
    return this;
  }
  setValue(v) { return this.setValues([[v]]); }
  setNumberFormat(f) {
    this.sh.app.logWrite(this.sh, 'setNumberFormat', this, { format: f });
    this.grid((r, c) => { this.sh.ensure(r, c).f = f; });
    return this;
  }
}

class FakeSheet {
  constructor(ss, app, name, gid, maxRows, maxCols) {
    Object.assign(this, { ss, app, name, gid, maxRows, maxCols });
    this.data = []; this.colFormats = []; this.colRules = []; this.calls = [];
  }
  note(m) { this.calls.push(m); }
  getName() { return this.name; }
  getSheetId() { return this.gid; }
  getParent() { return this.ss; }
  getMaxRows() { return this.maxRows; }
  getMaxColumns() { return this.maxCols; }
  getLastRow() { this.note('getLastRow'); return this.lastRow(); }
  getLastColumn() { this.note('getLastColumn'); return this.lastCol(); }
  lastRow() { for (let r = this.data.length; r >= 1; r--) if ((this.data[r - 1] || []).some(hasContent)) return r; return 0; }
  lastCol() { let n = 0; for (const row of this.data) if (row) for (let i = row.length; i > n; i--) if (hasContent(row[i - 1])) { n = i; break; } return n; }
  getRange(a, b, c, d) {
    this.note('getRange');
    if (typeof a === 'string') {
      const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/i.exec(a);
      if (!m) throw new Error('Range not found');
      const c1 = colNum(m[1]), r1 = +m[2], c2 = m[3] ? colNum(m[3]) : c1, r2 = m[4] ? +m[4] : r1;
      return new FakeRange(this, r1, c1, r2 - r1 + 1, c2 - c1 + 1);
    }
    return new FakeRange(this, a, b, c === undefined ? 1 : c, d === undefined ? 1 : d);
  }
  insertRowsAfter(after, n) {
    this.app.logWrite(this, 'insertRowsAfter', null, { after, n });
    if (after < this.data.length) this.data.splice(after, 0, ...Array.from({ length: n }, () => undefined));
    this.maxRows += n;
    return this;
  }
  insertRowAfter(after) { return this.insertRowsAfter(after, 1); }
  cell(r, c) { const row = this.data[r - 1]; return row ? row[c - 1] : undefined; }
  ensure(r, c) {
    const row = this.data[r - 1] || (this.data[r - 1] = []);
    return row[c - 1] || (row[c - 1] = { v: '' });
  }
  formatAt(r, c) { const x = this.cell(r, c); if (x && x.f !== undefined) return x.f; return r >= 2 ? this.colFormats[c - 1] || '' : ''; }
  ruleAt(r, c) { return r >= 2 ? this.colRules[c - 1] || null : null; }
  valueAt(r, c) {
    const x = this.cell(r, c);
    if (!x) return '';
    if (x.fx) return '#ERROR!';
    if (typeof x.v === 'number' && isDateFmt(this.formatAt(r, c))) return new Date(msOfSerial(x.v, this.ss.tz));
    return x.v === null || x.v === undefined ? '' : x.v;
  }
  // Like Sheets: a string is read as typed unless the cell is plain text ('@'); a leading apostrophe forces text.
  put(r, c, v) {
    const x = this.ensure(r, c), fmt = this.formatAt(r, c);
    delete x.fx; delete x.q;
    if (v === null || v === undefined || v === '') { x.v = ''; return; }
    if (isDate(v)) { x.v = serialOf(v.getTime(), this.ss.tz); if (!fmt) x.f = 'dd/MM/yyyy HH:mm:ss'; return; }
    if (typeof v === 'number' || typeof v === 'boolean') { x.v = v; return; }
    const s = String(v);
    if (fmt === '@') { x.v = s; return; }
    if (s[0] === "'") { x.v = s.slice(1); x.q = true; return; }
    if (/^[=+\-@]/.test(s) && !NUM_RE.test(s)) { x.v = s; x.fx = s; return; } // would become a formula
    x.v = NUM_RE.test(s.trim()) ? Number(s) : s;
  }
  // Test helpers (not Apps Script API).
  display(r, c) { return display(this.cell(r, c), this.formatAt(r, c)); }
  headerIndex(h) { const row = this.data[0] || []; return row.findIndex(x => x && x.v === h) + 1; }
  at(r, header) { return this.cell(r, this.headerIndex(header)); }
  shown(r, header) { return this.display(r, this.headerIndex(header)); }
  dump() {
    const lastCol = this.lastCol(), heads = [];
    for (let c = 1; c <= lastCol; c++) heads.push(this.display(1, c));
    const rows = [];
    for (let r = 2; r <= this.lastRow(); r++) {
      const o = { _row: r };
      heads.forEach((h, i) => { o[h || colName(i + 1)] = this.display(r, i + 1); });
      rows.push(o);
    }
    return { id: this.ss.id, sheet: this.name, gid: this.gid, lastRow: this.lastRow(), headers: heads, rows };
  }
}

class FakeSpreadsheet {
  constructor(app, id, name, tz) { Object.assign(this, { app, id, name, tz }); this.sheets = []; }
  getId() { return this.id; }
  getName() { return this.name; }
  getSpreadsheetTimeZone() { return this.tz; }
  getSheets() { return this.sheets.slice(); }
  getSheetByName(n) { return this.sheets.find(s => s.name === n) || null; }
  addSheet(name, gid, maxRows, maxCols) { const s = new FakeSheet(this, this.app, name, gid, maxRows, maxCols); this.sheets.push(s); return s; }
}

// Fixture sheet: {name, gid, maxRows, maxCols, headers, formats: {header: fmt}, validation: {header: [values] | {list|range, allowInvalid}},
// rows: [{header: value}]}. Values: plain string/number/boolean; {date: n} = a date n days from today;
// {text: n, pattern} = that date as text ('dd/mm/yyyy' by default); {value, format} = value with its own number format.
function seedSheet(ss, def) {
  const headers = def.headers || [];
  const rows = def.rows || [];
  const sh = ss.addSheet(def.name, def.gid === undefined ? 0 : def.gid, def.maxRows || Math.max(1000, rows.length + 2), def.maxCols || Math.max(26, headers.length));
  const today = todaySerial(ss.tz);
  headers.forEach((h, i) => { sh.ensure(1, i + 1).v = h; });
  const idx = h => { const i = headers.indexOf(h); if (i < 0) throw new Error('Fixture header not found: ' + h); return i + 1; };
  Object.entries(def.formats || {}).forEach(([h, f]) => { sh.colFormats[idx(h) - 1] = f; });
  Object.entries(def.validation || {}).forEach(([h, spec]) => { sh.colRules[idx(h) - 1] = new FakeRule(ss, Array.isArray(spec) ? { list: spec } : spec); });
  rows.forEach((row, i) => {
    if (!row) return;
    Object.entries(row).forEach(([h, v]) => {
      const x = sh.ensure(i + 2, idx(h));
      if (v && typeof v === 'object') {
        if ('date' in v) { x.v = today + v.date; if (v.format) x.f = v.format; } else if ('text' in v) x.v = sheetsDate(today + v.text, v.pattern || 'dd/mm/yyyy');
        else { x.v = v.value; if (v.format !== undefined) x.f = v.format; }
      } else x.v = v;
    });
  });
  return sh;
}

// All services for one run. globals go into the vm; the rest is for tests.
function createServices({ tz = 'Asia/Kolkata', spreadsheetTz } = {}) {
  const books = new Map(), writes = [], opens = [], logs = [];
  const lock = { held: false, busy: false };
  const app = {
    logWrite(sh, op, range, extra) {
      writes.push(Object.assign({ id: sh.ss.id, sheet: sh.name, op, range: range ? range.getA1Notation() : '', locked: lock.held }, extra));
    }
  };
  const SpreadsheetApp = {
    openById(id) {
      opens.push(id);
      const ss = books.get(id);
      if (!ss) throw new Error('You do not have permission to access the requested document.');
      return ss;
    },
    flush() {},
    DataValidationCriteria: { VALUE_IN_LIST: 'VALUE_IN_LIST', VALUE_IN_RANGE: 'VALUE_IN_RANGE', CHECKBOX: 'CHECKBOX', DATE_IS_VALID_DATE: 'DATE_IS_VALID_DATE', CUSTOM_FORMULA: 'CUSTOM_FORMULA' }
  };
  const textOutput = content => ({
    content, mime: 'TEXT',
    getContent() { return this.content; },
    setMimeType(m) { this.mime = m; return this; },
    getMimeType() { return this.mime; }
  });
  const ContentService = { createTextOutput: s => textOutput(String(s)), MimeType: { JSON: 'JSON', TEXT: 'TEXT', CSV: 'CSV' } };
  const LockService = {
    getScriptLock: () => ({
      tryLock() { if (lock.busy) return false; lock.held = true; return true; },
      waitLock() { if (lock.busy) throw new Error('Lock timeout'); lock.held = true; },
      releaseLock() { lock.held = false; },
      hasLock() { return lock.held; }
    })
  };
  const Session = { getScriptTimeZone: () => tz };
  const Utilities = { formatDate: (d, z, p) => formatJava(d, z, p), parseDate: (s, z, p) => parseJava(s, z, p), sleep() {} };
  const Logger = { log: (...a) => { logs.push(a.join(' ')); } };
  function addBook(id, name, fixture) {
    const ss = new FakeSpreadsheet(app, id, name, (fixture && fixture.timeZone) || spreadsheetTz || tz);
    for (const def of fixture.sheets || []) seedSheet(ss, def);
    books.set(id, ss);
    return ss;
  }
  return { globals: { SpreadsheetApp, ContentService, LockService, Session, Utilities, Logger }, books, writes, opens, logs, lock, addBook };
}

const loadFixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));
const SCRIPT = path.join(ROOT, 'apps-script.gs');

// Runs the real apps-script.gs in a vm against fresh fakes seeded from fixtures (or opts.tracker / opts.pipeline).
// opts.token: TOKEN injected into the script ('test-token' by default; null keeps the script's placeholder).
function createBackend(opts = {}) {
  const env = {};
  const build = () => {
    const svc = createServices({ tz: opts.tz, spreadsheetTz: opts.spreadsheetTz });
    const ctx = vm.createContext(Object.assign({ console }, svc.globals));
    vm.runInContext(fs.readFileSync(SCRIPT, 'utf8'), ctx, { filename: 'apps-script.gs' });
    if (opts.token !== null) ctx.TOKEN = opts.token || 'test-token';
    // The script ships with placeholders; tests use fixed ids for the two in-memory spreadsheets.
    ctx.TRACKER_ID = 'test-tracker-id'; ctx.PIPELINE_ID = 'test-pipeline-id'; ctx.PIPELINE_TAB = 'Pipeline';
    svc.addBook(ctx.TRACKER_ID, 'Tracker (test copy)', opts.tracker || loadFixture('tracker.json'));
    svc.addBook(ctx.PIPELINE_ID, 'Pipeline (test copy)', opts.pipeline || loadFixture('pipeline.json'));
    Object.assign(env, { svc, ctx });
  };
  build();
  const api = {
    get ctx() { return env.ctx; },
    get svc() { return env.svc; },
    get writes() { return env.svc.writes; },
    book: which => env.svc.books.get(which === 'pipeline' ? env.ctx.PIPELINE_ID : env.ctx.TRACKER_ID),
    tracker: () => api.book('tracker').getSheetByName(env.ctx.TRACKER_TAB),
    pipeline: () => api.book('pipeline').getSheetByName(env.ctx.PIPELINE_TAB),
    doPost: e => env.ctx.doPost(e),
    call: body => env.ctx.doPost({ postData: { contents: body, type: 'application/json', length: Buffer.byteLength(body) }, parameter: {} }).getContent(),
    post: obj => JSON.parse(api.call(JSON.stringify(Object.assign({ token: 'test-token' }, obj)))),
    reset: more => { if (more) Object.assign(opts, more); build(); },
    // today + n days in the Tracker's time zone: 'YYYY-MM-DD' and 'DD/MM/YYYY'
    ymd: (n = 0) => { const w = wall(todaySerial(api.book('tracker').tz) + n); return w.y + '-' + pad(w.M) + '-' + pad(w.d); },
    dmy: (n = 0) => { const w = wall(todaySerial(api.book('tracker').tz) + n); return pad(w.d) + '/' + pad(w.M) + '/' + w.y; },
    state: () => ({ tracker: api.tracker().dump(), pipeline: api.pipeline().dump(), writes: env.svc.writes, opens: env.svc.opens })
  };
  return api;
}

module.exports = { createBackend, createServices, seedSheet, loadFixture, formatJava, parseJava, display, serialOf, msOfSerial, todaySerial, wall, FakeRule };
