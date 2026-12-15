/**
 * Prospector backend: Google Apps Script web app (V8 runtime) used by the Prospector Chrome extension.
 *
 * WHAT THIS SCRIPT CAN TOUCH
 *   - Writes ONLY to the "Tracker" tab of your Tracker spreadsheet (TRACKER_ID). Every write goes through
 *     write_(), which throws for any other spreadsheet or tab and never writes the header row.
 *   - Optionally reads a pipeline spreadsheet (PIPELINE_ID, tab PIPELINE_TAB) for duplicate checks.
 *     It is only opened to read display values. Nothing is ever written there.
 *   - Nothing else: no email, no Drive files, no calendar, no web requests, no other spreadsheets.
 *   Google's consent screen says "See, edit, create and delete all your Google Sheets spreadsheets" because that is
 *   the only permission that lets a script open a spreadsheet by id. The code above is what limits it.
 *
 * DEPLOY (about 3 minutes; easiest from Prospector's Settings > Setup guide, whose Copy button fills in
 * TOKEN, TRACKER_ID and PIPELINE_ID for you)
 *   1. Go to https://script.google.com > New project. Name it "Prospector backend".
 *   2. Delete the sample code in Code.gs and paste this whole file. Save (Cmd+S).
 *   3. If you copied the file by hand: set TOKEN to a long random secret and TRACKER_ID to your sheet's id
 *      (the long part of its link between /d/ and /edit). Save.
 *   4. Optional check: choose checkSetup in the function menu > Run. Approve the permissions (Advanced >
 *      Go to Prospector backend > Allow; it is your own script). The log lists the columns it found. It writes nothing.
 *   5. Deploy > New deployment > gear icon > Web app. Execute as: Me. Who has access: Anyone. Click Deploy.
 *   6. Copy the Web app URL (it ends in /exec).
 *   7. Prospector settings: paste the URL as Apps Script URL (and the same secret as Token if you set it by hand).
 *   After changing this code: Deploy > Manage deployments > pencil > Version: New version > Deploy (URL stays the same).
 *   "Anyone" is needed because the extension calls the URL without a Google login; the TOKEN keeps others out.
 *   To switch it off: Deploy > Manage deployments > Archive.
 *   Dates use the Tracker's own time zone, so the project time zone does not matter.
 *
 * API (POST JSON {token, action, ...}; JSON out): meta, due, log, update, index. See ARCHITECTURE.md "Backend API".
 */

// ---------------- Settings ----------------
var TOKEN = 'CHANGE-ME'; // <- replace with your own secret. Every call fails while this starts with CHANGE-ME.

// ---------------- Sheets (do not change) ----------------
var TRACKER_ID = 'PASTE-TRACKER-SHEET-ID'; // your Tracker spreadsheet: read + write
var TRACKER_TAB = 'Tracker';               // the only tab that is ever written
var PIPELINE_ID = '';                      // optional pipeline spreadsheet, READ ONLY, for duplicate checks
var PIPELINE_TAB = '';                     // its tab; empty = the first tab

// Tracker headers (columns are found by header name, never by letter).
var H = {
  owner: 'SDR Owner', company: 'Company name', person: 'Person name', designation: 'Designation',
  linkedin: 'LinkedIn', phone: 'Phone', email: 'Email', city: 'City', created: 'Create Date', stage: 'Lead Stage',
  next: 'Next Touch Date', meeting: 'Meeting Date', calls: 'Call', emails: 'Email/ Linkedin', comments: 'Comments'
};
// Pipeline headers.
var PH = { owner: 'Sales AE', company: 'Company name', person: 'Person name', email: 'Work Email', linkedin: 'LinkedIn', site: 'Domains', stage: 'Deal Stage' };

var DATE_HEADERS = [H.created, H.next, H.meeting];
var SETTABLE = [H.stage, H.next, H.meeting];
var COUNTERS = [H.calls, H.emails];
var CLOSED_STAGES = ['Not Interested', 'Irrelevant', 'Won', 'Wrong Person']; // same as shared.js
var FREE_MAIL = /^(gmail|googlemail|yahoo|ymail|outlook|hotmail|live|msn|icloud|me|mac|aol|proton|protonmail|gmx|zoho|yandex|mail)\./; // same as shared.js
var DATE_FORMAT = 'dd/MM/yyyy';
var MAX_DUE = 300;
var CELL_LIMIT = 50000;
var BUSY = 'The Tracker is busy with another update. Try again in a few seconds.';
var REASONS = [['e', 'same email'], ['l', 'same LinkedIn'], ['de', 'same email domain'], ['ds', 'same website'], ['c', 'same company']];

/* ======================= Web app entry ======================= */

function doPost(e) {
  var out;
  try {
    out = route_(e);
  } catch (err) {
    out = fail_('Backend error: ' + errText_(err));
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function route_(e) {
  var req = null;
  try { req = JSON.parse(e && e.postData ? e.postData.contents : ''); } catch (err) { req = null; }
  if (!req || typeof req !== 'object' || Array.isArray(req)) return fail_('Bad request: send a JSON object');
  if (!tokenReady_()) return fail_('TOKEN is not set: open the Apps Script, change TOKEN, save and deploy a new version');
  if (!tokenOk_(req.token)) return fail_('Wrong token');
  var action = String(req.action || '');
  if (action === 'meta') return meta_();
  if (action === 'due') return due_(req);
  if (action === 'log') return log_(req);
  if (action === 'update') return update_(req);
  if (action === 'index') return index_();
  return fail_('Unknown action "' + action + '"');
}

function tokenReady_() { return typeof TOKEN === 'string' && TOKEN.length >= 8 && TOKEN.indexOf('CHANGE-ME') !== 0; }

function tokenOk_(t) {
  if (typeof t !== 'string' || t.length !== TOKEN.length) return false;
  var diff = 0;
  for (var i = 0; i < t.length; i++) diff |= t.charCodeAt(i) ^ TOKEN.charCodeAt(i);
  return diff === 0;
}

/* ======================= Actions ======================= */

// meta -> {ok, lists: {header: [values]}, gid, headers}. Lists come live from the dropdowns under the header row.
function meta_() {
  var c = tracker_();
  var lastCol = c.sh.getLastColumn();
  if (lastCol < 1) return fail_('The Tracker tab has no header row');
  var headers = c.sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return str_(h, c.tz); });
  var lists = {};
  var n = Math.min(5, c.sh.getMaxRows() - 1); // row 2, falling back to the next rows if row 2 has no rule
  if (n >= 1) {
    var rules = c.sh.getRange(2, 1, n, lastCol).getDataValidations();
    for (var col = 0; col < lastCol; col++) {
      var h = headers[col];
      if (!h || has_(lists, h)) continue;
      for (var r = 0; r < n; r++) {
        var vals = rules[r] && rules[r][col] ? ruleValues_(rules[r][col]) : null;
        if (vals) { lists[h] = vals; break; }
      }
    }
  }
  return { ok: true, lists: lists, gid: c.gid, headers: headers.filter(function (h) { return !!h; }) };
}

// due {owner} -> owner's open rows with Next Touch Date <= today, oldest first, plus the owner's people.
function due_(req) {
  var owner = clean_(req.owner);
  if (!owner) return fail_('No owner: set your name (SDR Owner) in Prospector settings');
  var c = tracker_();
  var t = readTable_(c.sh, false);
  var x = cols_(t, H);
  if (x.owner < 0 || x.next < 0) return fail_(missing_(t, [H.owner, H.next]));
  var today = Utilities.formatDate(new Date(), c.tz, 'yyyy-MM-dd');
  var me = owner.toLowerCase(), items = [], people = [], seen = {};
  for (var r = 2; r <= t.lastRow; r++) {
    var row = t.rows[r - 1];
    if (str_(row[x.owner], c.tz).toLowerCase() !== me) continue;
    var rec = trackerRow_(row, x, c.tz);
    addPeople_(people, seen, rec);
    if (!rec.next || rec.next > today || isClosed_(rec.stage)) continue;
    items.push({ row: r, company: rec.company, person: rec.person, designation: rec.designation, email: rec.email, phone: rec.phone,
      linkedin: rec.linkedin, city: rec.city, stage: rec.stage, next: rec.next, calls: rec.calls, emails: rec.emails });
  }
  items.sort(function (a, b) { return a.next < b.next ? -1 : a.next > b.next ? 1 : a.row - b.row; });
  return { ok: true, items: items.slice(0, MAX_DUE), people: people, gid: c.gid };
}

// log {row: {header: value}, force} -> added or exists (duplicate check unless force).
function log_(req) {
  var input = req.row;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return fail_('Nothing to log: "row" must be an object of Tracker headers');
  var c = tracker_();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return fail_(BUSY);
  try {
    var t = readTable_(c.sh, false);
    if (!t.lastCol) return fail_('The Tracker tab has no header row');
    var byCol = {}, skipped = [];
    Object.keys(input).forEach(function (k) {
      var i = t.col[norm_(k)];
      if (i === undefined) skipped.push(k); else byCol[i] = input[k];
    });
    var val = function (h) { var i = t.col[norm_(h)]; return i === undefined || !has_(byCol, i) ? '' : clean_(byCol[i]); };
    var keys = keysOf_(val(H.email), val(H.company), val(H.linkedin), websitesIn_(val(H.comments)));
    if (!keys.all.length && !val(H.person) && !val(H.phone)) return fail_('Add a company, person, email, phone, LinkedIn or website before logging');

    var warning = '';
    if (!req.force) {
      var p = pipeline_();
      warning = p.error || '';
      var dup = findDuplicate_(keys, [trackerRecords_(t, c.tz), p.table ? pipelineRecords_(p.table) : []]);
      if (dup) return withWarning_({ ok: true, status: 'exists', match: dup, gid: c.gid }, warning);
    }

    var values = [], plain = [], formats = [];
    for (var i = 0; i < t.lastCol; i++) { values.push(''); plain.push(''); }
    for (var k in byCol) {
      if (!has_(byCol, k)) continue;
      var conv = toCell_(t.headers[k], byCol[k], c.tz);
      if (conv.error) return fail_(conv.error);
      values[k] = conv.value; plain[k] = conv.plain;
      if (conv.format) formats.push([+k + 1, conv.format]);
    }
    var target = t.lastRow + 1; // next empty row = getLastRow() + 1
    var maxRows = c.sh.getMaxRows();
    var bad = checkLists_(c.sh, Math.max(2, Math.min(target, maxRows)), values, plain, t.headers);
    if (bad) return fail_(bad);
    if (target > maxRows) write_(c.sh, 'insertRowsAfter', maxRows, 0, target - maxRows);
    for (var f = 0; f < formats.length; f++) write_(c.sh, 'format', target, formats[f][0], formats[f][1]);
    write_(c.sh, 'values', target, 1, [values]);
    SpreadsheetApp.flush();
    return withWarning_({ ok: true, status: 'added', row: target, gid: c.gid, skipped: skipped }, warning);
  } finally {
    lock.releaseLock();
  }
}

// update {row, key: {email, company, linkedin}, owner, set, inc, note} -> {ok, row, stage, next, calls, emails}
function update_(req) {
  var owner = clean_(req.owner);
  if (!owner) return fail_('No owner: set your name (SDR Owner) in Prospector settings');
  var set = req.set && typeof req.set === 'object' && !Array.isArray(req.set) ? req.set : {};
  var changes = [];
  var setKeys = Object.keys(set);
  for (var s = 0; s < setKeys.length; s++) {
    var h = canonical_(setKeys[s], SETTABLE);
    if (!h) return fail_('Only ' + SETTABLE.join(', ') + ' can be set (not "' + setKeys[s] + '")');
    var v = set[setKeys[s]];
    if (isDateHeader_(h) && clean_(v) && !parseYmd_(v)) return fail_(h + ' must be a date like 2026-12-15 (got "' + clean_(v) + '")');
    changes.push([h, v]);
  }
  var incList = req.inc === undefined || req.inc === null || req.inc === '' ? [] : (Array.isArray(req.inc) ? req.inc : [req.inc]);
  var incs = [];
  for (var n = 0; n < incList.length; n++) {
    var ih = canonical_(incList[n], COUNTERS);
    if (!ih) return fail_('inc must be "' + COUNTERS.join('" or "') + '"');
    if (incs.indexOf(ih) < 0) incs.push(ih);
  }
  var note = clean_(req.note);

  var c = tracker_();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return fail_(BUSY);
  try {
    var t = readTable_(c.sh, false);
    var need = [H.owner].concat(changes.map(function (x) { return x[0]; }), incs, note ? [H.comments] : []);
    var miss = need.filter(function (x) { return ci_(t, x) < 0; });
    if (miss.length) return fail_(missing_(t, miss));
    var found = locate_(t, req.row, req.key || {}, owner, c.tz);
    if (found.error) return fail_(found.error);
    var r = found.row, row = t.rows[r - 1];
    var writes = [];
    for (var j = 0; j < changes.length; j++) {
      var col = ci_(t, changes[j][0]), raw = changes[j][1];
      if (isDateHeader_(changes[j][0])) {
        if (!clean_(raw)) writes.push({ col: col, value: '', plain: '' });
        else writes.push({ col: col, value: toDate_(parseYmd_(raw), c.tz), plain: '', format: DATE_FORMAT });
      } else {
        var st = clean_(raw);
        writes.push({ col: col, value: protect_(st), plain: st });
      }
    }
    for (var m = 0; m < incs.length; m++) {
      var ic = ci_(t, incs[m]);
      writes.push({ col: ic, value: num_(row[ic]) + 1 });
    }
    if (note) {
      var cc = ci_(t, H.comments), old = str_(row[cc], c.tz);
      var entry = Utilities.formatDate(new Date(), c.tz, 'dd/MM/yyyy') + ': ' + note;
      var text = old ? old + ' | ' + entry : entry;
      if (text.length > CELL_LIMIT) return fail_('The Comments cell of row ' + r + ' is full');
      writes.push({ col: cc, value: protect_(text), plain: text });
    }
    var stageCol = ci_(t, H.stage);
    var stageWrite = writes.filter(function (w) { return w.col === stageCol && w.plain; })[0];
    if (stageWrite) {
      var vals = [], pl = [];
      for (var q = 0; q < t.lastCol; q++) { vals.push(q === stageCol ? stageWrite.value : ''); pl.push(q === stageCol ? stageWrite.plain : ''); }
      var bad = checkLists_(c.sh, r, vals, pl, t.headers);
      if (bad) return fail_(bad);
      stageWrite.value = vals[stageCol]; stageWrite.plain = pl[stageCol];
    }
    for (var a = 0; a < writes.length; a++) if (writes[a].format) write_(c.sh, 'format', r, writes[a].col + 1, writes[a].format);
    for (var b = 0; b < writes.length; b++) write_(c.sh, 'values', r, writes[b].col + 1, [[writes[b].value]]);
    if (writes.length) SpreadsheetApp.flush();
    var after = row.slice();
    writes.forEach(function (w) { after[w.col] = w.plain !== undefined && w.plain !== '' ? w.plain : w.value; });
    var x = cols_(t, H);
    return { ok: true, row: r, stage: x.stage < 0 ? '' : str_(after[x.stage], c.tz), next: x.next < 0 ? '' : ymdOf_(after[x.next], c.tz),
      calls: x.calls < 0 ? 0 : num_(after[x.calls]), emails: x.emails < 0 ? 0 : num_(after[x.emails]) };
  } finally {
    lock.releaseLock();
  }
}

// index -> {ok, at, entries: [[key, sheet, row, owner, stage, next, person, company]]}; one entry per key per sheet
// (the bottom-most row wins), Tracker entries first. A company or domain key shared by several rows also gets one
// entry per other row (up to 14), after that sheet's first entries, so the extension can list everyone at a company.
function index_() {
  var c = tracker_();
  var t = readTable_(c.sh, false);
  var entries = [];
  pushEntries_(entries, trackerRecords_(t, c.tz));
  var p = pipeline_();
  if (p.table) pushEntries_(entries, pipelineRecords_(p.table));
  return withWarning_({ ok: true, at: new Date().getTime(), entries: entries }, p.error || '');
}

// Run this once from the editor to check access and headers. It only reads.
function checkSetup() {
  var lines = [];
  var c = tracker_();
  var lastCol = Math.max(1, c.sh.getLastColumn());
  var th = c.sh.getRange(1, 1, 1, lastCol).getValues()[0];
  var tmiss = Object.keys(H).map(function (k) { return H[k]; }).filter(function (h) { return !th.some(function (x) { return norm_(x) === norm_(h); }); });
  lines.push('Tracker: ' + c.sh.getLastRow() + ' rows, time zone ' + c.tz + '. ' + (tmiss.length ? 'Missing columns: ' + tmiss.join(', ') : 'All columns found.'));
  if (!PIPELINE_ID) lines.push('Pipeline: not set (optional); duplicate checks use the Tracker only.');
  else try {
    var psh = pipelineSheet_();
    if (!psh) lines.push('Pipeline: tab "' + PIPELINE_TAB + '" not found (duplicate checks will skip it).');
    else {
      var ph = psh.getRange(1, 1, 1, Math.max(1, psh.getLastColumn())).getDisplayValues()[0];
      var pmiss = Object.keys(PH).map(function (k) { return PH[k]; }).filter(function (h) { return !ph.some(function (x) { return norm_(x) === norm_(h); }); });
      lines.push('Pipeline: ' + psh.getLastRow() + ' rows. ' + (pmiss.length ? 'Missing columns: ' + pmiss.join(', ') : 'All columns found.'));
    }
  } catch (err) {
    lines.push('Pipeline: cannot open (' + errText_(err) + '); duplicate checks will skip it.');
  }
  lines.push(tokenReady_() ? 'TOKEN is set.' : 'TOKEN is still the placeholder: change it before deploying.');
  Logger.log(lines.join('\n'));
  return lines.join('\n');
}

function pipelineSheet_() {
  var ss = SpreadsheetApp.openById(PIPELINE_ID);
  return PIPELINE_TAB ? ss.getSheetByName(PIPELINE_TAB) : ss.getSheets()[0];
}

/* ======================= The only write path ======================= */

// Every write in this file goes through here. Throws unless the sheet is the "Tracker" tab of TRACKER_ID.
function write_(sh, op, row, col, arg) {
  var ss = sh && sh.getParent ? sh.getParent() : null;
  var id = ss ? ss.getId() : '', name = sh && sh.getName ? sh.getName() : '';
  if (id !== TRACKER_ID || name !== TRACKER_TAB) {
    throw new Error('Write blocked: Prospector only writes to the "' + TRACKER_TAB + '" tab of your Tracker spreadsheet (attempted "' + name + '")');
  }
  if (op === 'insertRowsAfter') { sh.insertRowsAfter(row, arg); return; }
  if (!(row >= 2)) throw new Error('Write blocked: the header row is never written');
  if (op === 'values') { sh.getRange(row, col, arg.length, arg[0].length).setValues(arg); return; }
  if (op === 'format') { sh.getRange(row, col).setNumberFormat(arg); return; }
  throw new Error('Write blocked: unknown write "' + op + '"');
}

/* ======================= Sheet access ======================= */

function tracker_() {
  if (!TRACKER_ID || /^PASTE-/.test(TRACKER_ID)) throw new Error('TRACKER_ID is not set at the top of the script');
  var ss = SpreadsheetApp.openById(TRACKER_ID);
  var sh = ss.getSheetByName(TRACKER_TAB);
  if (!sh) throw new Error('tab "' + TRACKER_TAB + '" not found in your Tracker spreadsheet');
  var tz = '';
  try { tz = ss.getSpreadsheetTimeZone(); } catch (err) { tz = ''; }
  return { sh: sh, tz: tz || Session.getScriptTimeZone() || 'Etc/GMT', gid: sh.getSheetId() };
}

// Pipeline: opened only to read display values. Missing tab or no access -> {error} and checks go on without it.
function pipeline_() {
  try {
    if (!PIPELINE_ID) return {}; // optional: not set, so duplicate checks use the Tracker only
    var sh = pipelineSheet_();
    if (!sh) return { error: 'Pipeline not checked: tab "' + PIPELINE_TAB + '" not found' };
    return { table: readTable_(sh, true) };
  } catch (err) {
    return { error: 'Pipeline not checked: ' + errText_(err) };
  }
}

// One bulk read of a whole sheet. rows[r - 1] is sheet row r; rows[0] is the header row.
function readTable_(sh, display) {
  var lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
  if (lastRow < 1 || lastCol < 1) return { headers: [], col: {}, rows: [], lastRow: 0, lastCol: 0 };
  var range = sh.getRange(1, 1, lastRow, lastCol);
  var rows = display ? range.getDisplayValues() : range.getValues();
  var headers = rows[0].map(function (h) { return String(h === null || h === undefined ? '' : h).trim(); });
  var col = {};
  for (var i = 0; i < headers.length; i++) { var k = norm_(headers[i]); if (k && !has_(col, k)) col[k] = i; }
  return { headers: headers, col: col, rows: rows, lastRow: lastRow, lastCol: lastCol };
}

function norm_(h) { return String(h === null || h === undefined ? '' : h).replace(/\s+/g, '').toLowerCase(); }
function ci_(t, name) { var i = t.col[norm_(name)]; return i === undefined ? -1 : i; }
function cols_(t, map) { var o = {}; Object.keys(map).forEach(function (k) { o[k] = ci_(t, map[k]); }); return o; }
function at_(row, i) { return i < 0 || !row ? '' : row[i]; }
function missing_(t, names) {
  var miss = names.filter(function (n) { return ci_(t, n) < 0; });
  return 'The Tracker has no column named ' + miss.map(function (n) { return '"' + n + '"'; }).join(', ');
}
function canonical_(name, list) {
  for (var i = 0; i < list.length; i++) if (norm_(list[i]) === norm_(name)) return list[i];
  return '';
}

// Allowed values of a dropdown rule (deduplicated, blanks dropped), or null when the rule is not a list.
function ruleValues_(rule) {
  var type = rule.getCriteriaType(), args = rule.getCriteriaValues() || [];
  var C = SpreadsheetApp.DataValidationCriteria || {};
  var raw;
  if (type === C.VALUE_IN_LIST || String(type) === 'VALUE_IN_LIST') raw = args[0] || [];
  else if (type === C.VALUE_IN_RANGE || String(type) === 'VALUE_IN_RANGE') raw = args[0] && args[0].getDisplayValues ? [].concat.apply([], args[0].getDisplayValues()) : [];
  else return null;
  var out = [], seen = {};
  for (var i = 0; i < raw.length; i++) {
    var v = String(raw[i] === null || raw[i] === undefined ? '' : raw[i]), k = v.trim();
    if (!k || has_(seen, k)) continue;
    seen[k] = 1; out.push(v);
  }
  return out;
}

// Strict dropdowns reject other values: fix the case ("organic" -> "Organic") or return an error sentence.
function checkLists_(sh, row, values, plain, headers) {
  var rules = sh.getRange(row, 1, 1, values.length).getDataValidations()[0] || [];
  for (var i = 0; i < values.length; i++) {
    var p = plain[i];
    if (!rules[i] || typeof p !== 'string' || p === '') continue;
    var allowed = ruleValues_(rules[i]);
    if (!allowed || allowed.indexOf(p) >= 0) continue;
    var hit = allowed.filter(function (a) { return a.trim().toLowerCase() === p.trim().toLowerCase(); })[0];
    if (hit !== undefined) { values[i] = protect_(hit); plain[i] = hit; continue; }
    var strict = typeof rules[i].getAllowInvalid === 'function' ? !rules[i].getAllowInvalid() : true;
    if (strict) return '"' + p + '" is not an allowed ' + headers[i] + ' in the Tracker. Refresh the lists in Prospector settings and pick one.';
  }
  return '';
}

/* ======================= Records and keys ======================= */

function trackerRow_(row, x, tz) {
  return {
    owner: str_(at_(row, x.owner), tz), company: str_(at_(row, x.company), tz), person: str_(at_(row, x.person), tz),
    designation: str_(at_(row, x.designation), tz), email: str_(at_(row, x.email), tz), phone: str_(at_(row, x.phone), tz),
    linkedin: str_(at_(row, x.linkedin), tz), city: str_(at_(row, x.city), tz), stage: str_(at_(row, x.stage), tz),
    next: ymdOf_(at_(row, x.next), tz), calls: num_(at_(row, x.calls)), emails: num_(at_(row, x.emails)),
    comments: str_(at_(row, x.comments), tz)
  };
}

// Tracker rows with keys; site comes from Comments "Website: x".
function trackerRecords_(t, tz) {
  var x = cols_(t, H), out = [];
  for (var r = 2; r <= t.lastRow; r++) {
    var rec = trackerRow_(t.rows[r - 1], x, tz);
    var keys = keysOf_(rec.email, rec.company, rec.linkedin, websitesIn_(rec.comments));
    if (!keys.all.length) continue;
    out.push({ sheet: 'Tracker', row: r, owner: rec.owner, stage: rec.stage, next: rec.next, person: rec.person, company: rec.company, keys: keys });
  }
  return out;
}

// Pipeline rows (display values): owner = Sales AE, stage = Deal Stage, email = Work Email, site = Domains.
function pipelineRecords_(t) {
  var x = cols_(t, PH), out = [];
  for (var r = 2; r <= t.lastRow; r++) {
    var row = t.rows[r - 1], g = function (i) { return String(at_(row, i)).trim(); };
    var keys = keysOf_(g(x.email), g(x.company), g(x.linkedin), sitesIn_(g(x.site)));
    if (!keys.all.length) continue;
    out.push({ sheet: 'Pipeline', row: r, owner: g(x.owner), stage: g(x.stage), next: '', person: g(x.person), company: g(x.company), keys: keys });
  }
  return out;
}

// Keys grouped by kind. For one email and one site, keys.all equals shared.js keysFor({email, company, linkedin, site}).
// A cell holding several emails or domains gives the keys of each one.
function keysOf_(emailCell, company, linkedin, sites) {
  var g = { e: [], de: [], ds: [], c: [], l: [] };
  var emails = emailsIn_(emailCell);
  for (var i = 0; i < emails.length; i++) {
    add_(g.e, 'e:' + emails[i]);
    var d = emailDomain_(emails[i]);
    if (d) add_(g.de, 'd:' + d);
  }
  for (var j = 0; j < sites.length; j++) { var h = siteKey_(sites[j]); if (h) add_(g.ds, 'd:' + h); }
  var ck = companyKey_(company); if (ck) g.c.push('c:' + ck);
  var sl = liSlug_(linkedin); if (sl) g.l.push('l:' + sl);
  var all = [];
  [g.e, g.de, g.ds, g.c, g.l].forEach(function (list) { list.forEach(function (k) { add_(all, k); }); });
  g.all = all;
  return g;
}

function findDuplicate_(keys, sheets) {
  var maps = sheets.map(keyMap_);
  for (var i = 0; i < REASONS.length; i++) {
    var ks = keys[REASONS[i][0]];
    for (var s = 0; s < maps.length; s++) {
      for (var j = 0; j < ks.length; j++) {
        var rec = maps[s][ks[j]];
        if (rec) return { sheet: rec.sheet, row: rec.row, why: REASONS[i][1], person: rec.person, company: rec.company, owner: rec.owner, stage: rec.stage, next: rec.next };
      }
    }
  }
  return null;
}

function keyMap_(recs) {
  var map = Object.create(null);
  for (var i = 0; i < recs.length; i++) for (var j = 0; j < recs[i].keys.all.length; j++) map[recs[i].keys.all[j]] = recs[i];
  return map;
}

function pushEntries_(entries, recs) {
  var map = keyMap_(recs), done = Object.create(null), extra = Object.create(null), more = [];
  for (var i = 0; i < recs.length; i++) {
    for (var j = 0; j < recs[i].keys.all.length; j++) {
      var k = recs[i].keys.all[j];
      if (/^[cd]:/.test(k) && map[k] !== recs[i] && (extra[k] = (extra[k] || 0) + 1) <= 14) more.push(entry_(k, recs[i]));
      if (done[k]) continue;
      done[k] = true;
      entries.push(entry_(k, map[k]));
    }
  }
  for (var m = 0; m < more.length; m++) entries.push(more[m]);
}
function entry_(k, r) { return [k, r.sheet, r.row, r.owner, r.stage, r.next, r.person, r.company]; }

function addPeople_(people, seen, rec) {
  var emails = emailsIn_(rec.email);
  for (var i = 0; i < emails.length; i++) {
    var p = seen[emails[i]];
    if (p) { if (rec.person) p[1] = rec.person; if (rec.company) p[2] = rec.company; continue; }
    p = [emails[i], rec.person, rec.company];
    seen[emails[i]] = p;
    people.push(p);
  }
}

// Finds the row to update: the owner's row matching the key (email, then LinkedIn, then company), nearest to the
// given row number. Refuses rows of other owners.
function locate_(t, rowNum, key, owner, tz) {
  var x = cols_(t, H), me = owner.toLowerCase();
  rowNum = Math.floor(Number(rowNum)) || 0;
  var k = { emails: emailsIn_(clean_(key.email)), slug: liSlug_(clean_(key.linkedin)), ck: companyKey_(clean_(key.company)) };
  var ownerOf = function (r) { return str_(at_(t.rows[r - 1], x.owner), tz); };
  if (!k.emails.length && !k.slug && !k.ck) {
    if (rowNum < 2 || rowNum > t.lastRow) return { error: 'Row ' + rowNum + ' is not in the Tracker' };
    var o = ownerOf(rowNum);
    if (o.toLowerCase() !== me) return { error: refuse_(rowNum, o, owner) };
    return { row: rowNum };
  }
  var best = null, other = null;
  for (var r = 2; r <= t.lastRow; r++) {
    var row = t.rows[r - 1];
    var strength = sameRecord_(k, { emails: emailsIn_(str_(at_(row, x.email), tz)), slug: liSlug_(str_(at_(row, x.linkedin), tz)), ck: companyKey_(str_(at_(row, x.company), tz)) });
    if (!strength) continue;
    var cand = { row: r, s: strength, d: Math.abs(r - rowNum), owner: ownerOf(r) };
    var better = function (a, b) { return !b || a.s > b.s || (a.s === b.s && a.d < b.d); };
    if (cand.owner.toLowerCase() === me) { if (better(cand, best)) best = cand; } else if (better(cand, other)) other = cand;
  }
  if (best) return { row: best.row };
  if (other) return { error: refuse_(other.row, other.owner, owner) };
  return { error: 'Could not find this lead in the Tracker (it may have been deleted or edited)' };
}

function refuse_(row, rowOwner, owner) {
  return 'Row ' + row + ' belongs to ' + (rowOwner || 'nobody') + ', not ' + owner + '. Prospector only updates your own rows.';
}

// 3 = same email, 2 = same LinkedIn, 1 = same company, 0 = different. Compares at the first level both sides have.
function sameRecord_(a, b) {
  if (a.emails.length && b.emails.length) return a.emails.some(function (e) { return b.emails.indexOf(e) >= 0; }) ? 3 : 0;
  if (a.slug && b.slug) return a.slug === b.slug ? 2 : 0;
  if (a.ck && b.ck) return a.ck === b.ck ? 1 : 0;
  return 0;
}

/* ---- key helpers: same results as shared.js emailDomain, companyKey, liSlug, siteKey ---- */

function emailDomain_(e) {
  var d = String(e || '').toLowerCase().trim().split('@')[1] || '';
  return d && !FREE_MAIL.test(d) ? d : '';
}

function companyKey_(s) {
  var k = String(s || '').toLowerCase()
    .replace(/[,.]?\s+(inc|llc|l\.l\.c|ltd|limited|corp|corporation|co|company)\.?$/, '')
    .replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
  return k.length >= 3 ? k : '';
}

function liSlug_(u) {
  var m = String(u || '').match(/linkedin\.com\/in\/([^\/?#\s]+)/i);
  if (!m) return '';
  try { return decodeURIComponent(m[1]).toLowerCase(); } catch (err) { return m[1].toLowerCase(); }
}

function siteKey_(u) {
  u = u === null || u === undefined ? '' : String(u);
  return u ? hostname_(/^https?:/i.test(u) ? u : 'https://' + u) : '';
}

// Same result as shared.js hostname(): new URL(u).hostname without "www.", or '' when the URL is invalid.
// Apps Script has no URL class, so this follows the WHATWG URL host rules for http(s) URLs.
// Not emulated (returns ''): IPv6 literals and non-ASCII (internationalised) host names.
function hostname_(input) {
  var s = String(input).replace(/^[\u0000- ]+|[\u0000- ]+$/g, '').replace(/[\t\n\r]/g, '');
  var m = /^https?:/i.exec(s);
  if (!m) return '';
  var rest = s.slice(m[0].length).replace(/^[\/\\]*/, '');
  var end = rest.search(/[\/\\?#]/);
  var auth = end < 0 ? rest : rest.slice(0, end);
  var atSign = auth.lastIndexOf('@');
  if (atSign >= 0) { auth = auth.slice(atSign + 1); if (!auth) return ''; }
  if (/[\[\]]/.test(auth)) return '';
  var colon = auth.indexOf(':');
  var host = colon < 0 ? auth : auth.slice(0, colon);
  if (colon >= 0) {
    var port = auth.slice(colon + 1);
    if (!/^[0-9]*$/.test(port) || (port && Number(port) > 65535)) return '';
  }
  if (!host) return '';
  try { host = decodeURIComponent(host); } catch (err) { return ''; }
  if (/[^\u0000-\u007f]/.test(host)) return '';
  host = host.toLowerCase();
  if (/[\u0000- #%\/:<>?@\[\\\]^|\u007f]/.test(host)) return '';
  if (endsInNumber_(host)) { host = ipv4_(host); if (!host) return ''; }
  return host.replace(/^www\./, '');
}

function endsInNumber_(host) {
  var parts = host.split('.');
  if (parts[parts.length - 1] === '') { if (parts.length === 1) return false; parts.pop(); }
  var last = parts[parts.length - 1];
  if (last !== '' && /^[0-9]+$/.test(last)) return true;
  return ipv4Number_(last) !== null;
}

function ipv4Number_(s) {
  if (s === '') return null;
  var radix = 10;
  if (/^0[xX]/.test(s)) { s = s.slice(2); radix = 16; } else if (s.length > 1 && s.charAt(0) === '0') { s = s.slice(1); radix = 8; }
  if (s === '') return 0;
  var ok = radix === 16 ? /^[0-9a-fA-F]+$/ : radix === 8 ? /^[0-7]+$/ : /^[0-9]+$/;
  return ok.test(s) ? parseInt(s, radix) : null;
}

function ipv4_(host) {
  var parts = host.split('.');
  if (parts[parts.length - 1] === '' && parts.length > 1) parts.pop();
  if (parts.length > 4) return '';
  var nums = [];
  for (var i = 0; i < parts.length; i++) { var n = ipv4Number_(parts[i]); if (n === null) return ''; nums.push(n); }
  for (var j = 0; j < nums.length - 1; j++) if (nums[j] > 255) return '';
  var last = nums[nums.length - 1];
  if (last >= Math.pow(256, 5 - nums.length)) return '';
  var ip = last;
  for (var k = 0; k < nums.length - 1; k++) ip += nums[k] * Math.pow(256, 3 - k);
  var out = [];
  for (var b = 3; b >= 0; b--) out.push(Math.floor(ip / Math.pow(256, b)) % 256);
  return out.join('.');
}

// Email addresses in a cell (lowercase). A cell without "@" has none.
function emailsIn_(cell) {
  var m = String(cell || '').toLowerCase().match(/[^\s,;<>()\[\]":]+@[^\s,;<>()\[\]":]+/g) || [];
  var out = [];
  for (var i = 0; i < m.length; i++) add_(out, m[i].replace(/\.+$/, ''));
  return out;
}

// "Website: acme.com (Shopify)" -> ['acme.com'] (every "Website:" in a Comments cell).
function websitesIn_(text) {
  var out = [], re = /website\s*:\s*([^\s|,;()<>"']+)/gi, m;
  var s = String(text || '');
  while ((m = re.exec(s))) { var w = m[1].replace(/\.+$/, ''); if (w) add_(out, w); }
  return out;
}

// Pipeline Domains cell: one value as is; several values split on spaces, commas, semicolons or bars.
function sitesIn_(cell) {
  var s = String(cell || '').trim();
  if (!s) return [];
  var parts = s.split(/[\s,;|]+/).filter(function (p) { return !!p; });
  return parts.length <= 1 ? [s] : parts.filter(function (p) { return p.indexOf('.') > 0; });
}

/* ======================= Values and dates ======================= */

function isDate_(v) { return Object.prototype.toString.call(v) === '[object Date]'; }
function isDateHeader_(h) { return !!canonical_(h, DATE_HEADERS); }
function isClosed_(stage) {
  var s = String(stage || '').trim().toLowerCase();
  return CLOSED_STAGES.some(function (c) { return c.toLowerCase() === s; });
}

function clean_(v) {
  if (v === null || v === undefined) return '';
  return (typeof v === 'object' && !isDate_(v) ? JSON.stringify(v) : String(v)).trim();
}

// Cell value -> trimmed text (numbers in text columns become text, dates become dd/MM/yyyy).
function str_(v, tz) {
  if (v === null || v === undefined) return '';
  if (isDate_(v)) return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, tz, 'dd/MM/yyyy');
  return String(v).trim();
}

function num_(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  var s = String(v === null || v === undefined ? '' : v).trim();
  return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : 0;
}

// Leading = + - @ (or ') would make Sheets read text as a formula: prefix an apostrophe (Sheets hides it).
function protect_(s) { return typeof s === 'string' && /^[=+\-@']/.test(s) ? "'" + s : s; }

function phone_(v) { return clean_(v).replace(/[^0-9+().\- ]+/g, ' ').replace(/\s+/g, ' ').trim(); }

// Incoming value for a Tracker header -> {value, plain, format} or {error}.
function toCell_(header, v, tz) {
  if (isDateHeader_(header)) {
    if (!clean_(v)) return { value: '', plain: '' };
    var p = parseYmd_(v);
    if (!p) return { error: header + ' must be a date like 2026-12-15 (got "' + clean_(v) + '")' };
    return { value: toDate_(p, tz), plain: '', format: DATE_FORMAT };
  }
  if (norm_(header) === norm_(H.phone)) {
    var ph = phone_(v);
    return ph ? { value: ph, plain: ph, format: '@' } : { value: '', plain: '' };
  }
  if (typeof v === 'number' && isFinite(v)) return { value: v, plain: String(v) };
  if (canonical_(header, COUNTERS) && /^-?\d+(\.\d+)?$/.test(clean_(v))) return { value: Number(clean_(v)), plain: clean_(v) };
  var s = clean_(v).slice(0, CELL_LIMIT);
  return { value: protect_(s), plain: s };
}

// 'YYYY-MM-DD' (or 'DD/MM/YYYY') -> {y, m, d}, or null when it is not a real date.
function parseYmd_(v) {
  var s = clean_(v), m;
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s))) return validYmd_(+m[1], +m[2], +m[3]);
  if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) return validYmd_(+m[3], +m[2], +m[1]);
  return null;
}

function validYmd_(y, m, d) {
  if (y < 1900 || y > 9999 || m < 1 || m > 12 || d < 1) return null;
  var days = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  return d > days ? null : { y: y, m: m, d: d };
}

function ymdText_(p) { return p.y + '-' + (p.m < 10 ? '0' : '') + p.m + '-' + (p.d < 10 ? '0' : '') + p.d; }

// Midnight of that day in the Tracker's time zone, so the cell shows exactly that date.
function toDate_(p, tz) { return Utilities.parseDate(ymdText_(p), tz, 'yyyy-MM-dd'); }

var MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// A date cell as read by getValues -> 'YYYY-MM-DD' or ''. Handles Date objects, date serial numbers (cells with a
// number or percent format) and text dates such as '15/12/2026', '5/1/2027', '15-12-26', '15 Dec 2026', '2026-12-15'.
function ymdOf_(v, tz) {
  if (v === null || v === undefined || v === '') return '';
  if (isDate_(v)) return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  if (typeof v === 'number') {
    if (!(v >= 36526 && v < 73051)) return ''; // 2000-01-01 .. 2099-12-31 as Sheets serial numbers
    var d = new Date(Math.round((Math.floor(v) - 25569) * 86400000));
    return ymdText_({ y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() });
  }
  var s = String(v).trim(), m, p = null;
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[\sT].*)?$/.exec(s))) p = validYmd_(+m[1], +m[2], +m[3]);
  else if ((m = /^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4}|\d{2})(?:\s.*)?$/.exec(s))) p = validYmd_(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[2], +m[1]);
  else if ((m = /^(\d{1,2})[\s\-\/]+([a-z]{3})[a-z]*\.?[\s\-\/,]+(\d{4}|\d{2})$/i.exec(s)) && MONTHS.indexOf(m[2].toLowerCase()) >= 0) {
    p = validYmd_(m[3].length === 2 ? 2000 + +m[3] : +m[3], MONTHS.indexOf(m[2].toLowerCase()) + 1, +m[1]);
  }
  return p ? ymdText_(p) : '';
}

/* ======================= Small helpers ======================= */

function has_(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
function add_(list, v) { if (list.indexOf(v) < 0) list.push(v); }
function fail_(msg) { return { ok: false, error: msg }; }
function withWarning_(out, warning) { if (warning) out.warning = warning; return out; }
function errText_(err) { return err && err.message ? err.message : String(err); }
