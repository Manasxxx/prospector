// Prospector settings page. Loads the sync settings into the form, validates them, saves with the Save button or
// Cmd/Ctrl+S, tests the Apps Script connection, previews templates, tidies the do-not-contact list, exports and
// imports settings and clears cached data. Page, file and sheet data only ever reach the DOM through textContent.
'use strict';

const $ = id => document.getElementById(id);
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const KEYS = Object.keys(DEFAULTS);
const ITEM_MAX = 8192;     // chrome.storage.sync QUOTA_BYTES_PER_ITEM (key + JSON value)
const TOTAL_MAX = 102400;  // chrome.storage.sync QUOTA_BYTES
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const BOOL = ['remind', 'autoscan'];
const PLACEHOLDERS = ['first', 'company', 'me', 'link'];
const LABELS = {
  trackerUrl: 'Tracker sheet link', pipelineUrl: 'Pipeline sheet link', pipelineTab: 'Pipeline tab',
  endpoint: 'Apps Script URL', token: 'Token', owner: 'SDR Owner', me: 'Name used in templates', link: 'Booking link',
  remind: 'Daily reminder', remindAt: 'Reminder time', callHours: 'Calling hours', cadence: 'Call cadence', autoscan: 'Toolbar badge',
  templates: 'Templates', dnc: 'Do-not-contact list', notes: 'Competitor notes'
};
// Message key -> inputs it marks invalid (in page order; the first invalid one gets focus).
const INPUTS = {
  trackerUrl: ['trackerUrl'], pipelineUrl: ['pipelineUrl'], pipelineTab: ['pipelineTab'],
  endpoint: ['endpoint'], token: ['token'], owner: ['owner'], me: ['me'], link: ['link'], remindAt: ['remindAt'],
  callHours: ['callFrom', 'callTo'], cadence: ['cadence'], templates: ['templates'], dnc: ['dnc'], notes: ['notes']
};
const LOCAL_CACHE = ['meta', 'due', 'index', 'people', 'stats'];

let base = { ...DEFAULTS };   // settings as stored when this page last loaded or saved them
let lists = FALLBACK_LISTS;   // Tracker dropdown values (live copy once "meta" has run)
let savedAt = null;
let showAll = false;          // after a save attempt every error shows, before that only for fields the user left
const touched = new Set();

/* ---------------- small helpers ---------------- */
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
const plural = (n, one, many = one + 's') => n.toLocaleString('en-US') + ' ' + (n === 1 ? one : many);
const enc = new TextEncoder();
// Size Chrome counts against QUOTA_BYTES_PER_ITEM: key + JSON of the value (Chrome writes "<" as <).
function itemBytes(k, v) {
  const j = JSON.stringify(v === undefined ? null : v);
  return enc.encode(k + j).length + 5 * (j.split('<').length - 1);
}
const kb = n => (n / 1024).toFixed(1);
const tidy = s => String(s || '').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function setMsg(node, text, kind) {
  node = typeof node === 'string' ? $(node) : node;
  node.textContent = text || '';
  node.className = node.classList.contains('banner') ? 'banner ' + (kind || 'info') : 'msg ' + (kind || '');
  node.hidden = !text;
}

function send(msg, ms = 20000) {
  const timeout = new Promise(resolve => setTimeout(() => resolve({ ok: false, error: 'No answer after ' + ms / 1000 + ' seconds. Check your internet connection and try again.' }), ms));
  const ask = chrome.runtime.sendMessage(msg).then(
    r => r || { ok: false, error: 'Prospector’s background worker did not answer. Reload Prospector at chrome://extensions and try again.' },
    e => ({ ok: false, error: 'Prospector’s background worker is not running (' + (e && e.message || e) + '). Reload Prospector at chrome://extensions and try again.' }));
  return Promise.race([ask, timeout]);
}

async function copyText(s) {
  try { await navigator.clipboard.writeText(s); return true; } catch (_) { /* fall back below */ }
  const ta = el('textarea'); ta.value = s; document.body.append(ta); ta.select();
  const ok = document.execCommand('copy'); ta.remove(); return ok;
}

function download(name, text, type) {
  const a = el('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

function ago(t) {
  const d = new Date(t);
  if (!t || isNaN(d)) return '';
  const s = (Date.now() - d) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (today(d) === today()) return 'today at ' + time;
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' at ' + time;
}

/* ---------------- form <-> settings ---------------- */
function textOf(k, v) {
  if (k === 'dnc') return Array.isArray(v) ? v.join('\n') : String(v || '');
  if (BOOL.includes(k)) return String(!!v);
  return String(v == null ? '' : v);
}
function fieldText(k) {
  if (BOOL.includes(k)) return String($(k).checked);
  if (k === 'callHours') return $('callFrom').value + '-' + $('callTo').value;
  return $(k).value;
}
function setField(k, v) {
  if (BOOL.includes(k)) $(k).checked = !!v;
  else if (k === 'callHours') {
    const [a = '', b = ''] = String(v || '').split('-');
    $('callFrom').value = a.trim(); $('callTo').value = b.trim();
  } else $(k).value = textOf(k, v);
}
const dirtyKeys = () => KEYS.filter(k => fieldText(k) !== textOf(k, base[k]));

// Do-not-contact textarea -> normalised, de-duplicated entries plus the lines that are not an email or a domain.
function parseDnc(text) {
  const seen = new Set(), bad = [];
  String(text || '').split('\n').forEach((line, i) => {
    const raw = line.trim();
    if (!raw) return;
    const v = normDnc(raw.replace(/^[*.@]+(?=[a-z0-9])/i, ''));
    if (v && (v.includes('@') || /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v))) seen.add(v);
    else bad.push({ line: i + 1, raw });
  });
  return { list: [...seen], bad };
}

function readForm() {
  const v = {};
  for (const k of ['trackerUrl', 'pipelineUrl', 'pipelineTab', 'endpoint', 'token', 'owner', 'me', 'link']) v[k] = $(k).value.trim();
  v.endpoint = v.endpoint.replace(/\/exec\/$/, '/exec');
  v.remind = $('remind').checked;
  v.remindAt = $('remindAt').value;
  v.callHours = $('callFrom').value + '-' + $('callTo').value;
  v.cadence = $('cadence').value.trim();
  v.autoscan = $('autoscan').checked;
  v.templates = tidy($('templates').value);
  v.notes = tidy($('notes').value);
  const d = parseDnc($('dnc').value);
  v.dnc = d.list;
  return { v, dncBad: d.bad };
}

/* ---------------- validation ---------------- */
const ownerList = () => (lists && lists['SDR Owner']) || FALLBACK_LISTS['SDR Owner'];
const isWebUrl = s => { try { const u = new URL(s); return /^https?:$/.test(u.protocol) && u.hostname.includes('.'); } catch (_) { return false; } };

function endpointProblem(u) {
  if (!u) return '';
  let x;
  try { x = new URL(u); } catch (_) { return 'This is not a web address. Paste the Web app URL from Apps Script (Deploy > Manage deployments); it ends in /exec.'; }
  const local = x.hostname === 'localhost' || x.hostname === '127.0.0.1';
  if (x.protocol !== 'https:' && !(local && x.protocol === 'http:')) return 'The URL must start with https://';
  if (/\/dev\/?$/.test(x.pathname)) return 'This is the test URL (it ends in /dev) and only works inside the script editor. Use the Web app URL that ends in /exec (Deploy > Manage deployments).';
  if (/\/home\/projects\/|\/edit$/.test(x.pathname)) return 'This is the link to the script editor. Use the Web app URL from Deploy > Manage deployments; it ends in /exec.';
  if (!/\/exec$/.test(x.pathname)) return 'The URL must end in /exec. Copy the Web app URL from Deploy > Manage deployments.';
  return '';
}

// Warnings about the templates text: dropped blocks, unknown placeholders, duplicate names, {link} without a link.
function templateIssues(text, link) {
  const out = [], names = new Set(), dupes = new Set(), unknown = new Map(), usesLink = [];
  let n = 0;
  text.split(/^===\s*$/m).forEach(block => {
    if (!block.trim()) return;
    n++;
    const t = parseTemplates(block)[0];
    if (!t) {
      const first = block.trim().split('\n')[0].trim();
      out.push(`Template ${n} (“${first.slice(0, 40)}”) has no body, so it is skipped.`);
      return;
    }
    if (names.has(t.name.toLowerCase())) dupes.add(t.name); else names.add(t.name.toLowerCase());
    const all = t.subject + '\n' + t.body;
    for (const m of all.matchAll(/\{([^{}\n]{1,30})\}/g)) {
      if (!PLACEHOLDERS.includes(m[1])) unknown.set('{' + m[1] + '}', t.name);
    }
    if (all.includes('{link}')) usesLink.push(t.name);
  });
  for (const [ph, name] of unknown) out.push(`${ph} in “${name}” is not a placeholder Prospector fills (use {first}, {company}, {me} or {link}).`);
  for (const d of dupes) out.push(`Two templates are called “${d}”.`);
  if (usesLink.length && !link) out.push(`{link} is used in ${usesLink.map(x => '“' + x + '”').join(', ')}, but Booking link is empty.`);
  if (!n) out.push('No templates yet. The Templates button in Gmail will have nothing to insert.');
  return out;
}

const KNOWN_VENDORS = VENDORS.map(v => v.name);
// Edit distance with transpositions, to spot typos such as "Zendeks".
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i].concat(Array(b.length).fill(0)));
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}
function noteIssues(text) {
  const out = [];
  const key = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  text.split('\n').forEach((line, i) => {
    const s = line.trim();
    if (!s) return;
    if (KNOWN_VENDORS.some(k => s.toLowerCase().startsWith(k.toLowerCase() + ':') && s.slice(k.length + 1).trim())) return; // "Re:amaze: …"
    const at = s.indexOf(':');
    if (at < 1 || !s.slice(at + 1).trim()) { out.push(`Line ${i + 1} needs the form “Helpdesk: note”.`); return; }
    const name = key(s.slice(0, at));
    if (KNOWN_VENDORS.some(k => key(k) === name)) return;
    const near = KNOWN_VENDORS.find(k => distance(name, key(k)) <= (name.length > 4 ? 2 : 1));
    if (near) out.push(`Line ${i + 1}: did you mean “${near}”? Notes only show for names Prospector detects.`);
  });
  return out;
}

function quotaText(k, bytes) {
  const fix = k === 'templates' ? 'Shorten or remove a template.'
    : k === 'dnc' ? 'Remove entries you no longer need (one domain covers every address at it).' : 'Shorten it.';
  return `${LABELS[k]} is ${kb(bytes)} KB. Chrome sync stores at most 8 KB per setting, so it cannot be saved. ${fix}`;
}

function validate(v, dncBad) {
  const err = {}, warn = {};
  const ep = endpointProblem(v.endpoint);
  if (ep) err.endpoint = ep;
  else if (v.endpoint) {
    const host = new URL(v.endpoint).hostname;
    if (!/^(script\.google\.com|script\.googleusercontent\.com|localhost|127\.0\.0\.1)$/.test(host)) warn.endpoint = 'This does not look like an Apps Script address (script.google.com). Check that you copied the Web app URL.';
  }
  if (v.trackerUrl && !sheetId(v.trackerUrl)) err.trackerUrl = 'Paste the link of a Google Sheet (https://docs.google.com/spreadsheets/d/…).';
  if (v.pipelineUrl && !sheetId(v.pipelineUrl)) err.pipelineUrl = 'Paste the link of a Google Sheet, or leave this empty.';
  if (/[\s'"`\\]/.test(v.token)) err.token = 'The token cannot contain spaces, quotes or backslashes.';
  else if (v.endpoint && !v.token) err.token = 'Enter the token you set in apps-script.gs, or generate one and put it in the script.';
  else if (v.token && v.token.length < 16) warn.token = 'Short tokens are easy to guess. Generate token makes a 32-character one.';
  if (!v.owner) err.owner = 'Enter your name exactly as it appears in the Tracker’s SDR Owner column.';
  else if (!ownerList().includes(v.owner)) warn.owner = `“${v.owner}” is not in the Tracker’s SDR Owner list (${ownerList().join(', ')}). The sheet may refuse rows with this owner.`;
  if (!v.me) err.me = 'Enter the name to sign emails with.';
  if (v.link && !isWebUrl(v.link)) err.link = 'Enter a full link that starts with https://';
  if (v.remind && !HHMM.test(v.remindAt)) err.remindAt = 'Pick a time for the daily reminder.';
  const [a, b] = v.callHours.split('-');
  if (!HHMM.test(a) || !HHMM.test(b)) err.callHours = 'Pick a start and an end time.';
  else if (a >= b) err.callHours = 'The start time must be before the end time.';
  if (v.cadence && !parseCadence(v.cadence)) err.cadence = 'Write at least two day numbers, like 1, 2, 4, 7. Leave it empty to use 2 business days every time.';
  if (dncBad.length) {
    const shown = dncBad.slice(0, 3).map(x => `line ${x.line} (“${x.raw.slice(0, 40)}”)`).join(', ');
    err.dnc = `Not an email address or domain: ${shown}${dncBad.length > 3 ? ' and ' + (dncBad.length - 3) + ' more' : ''}. Fix or delete ${dncBad.length === 1 ? 'it' : 'them'}.`;
  }
  const t = templateIssues(v.templates, v.link);
  if (t.length) warn.templates = t.join(' ');
  const n = noteIssues(v.notes);
  if (n.length) warn.notes = n.join(' ');
  let total = 0;
  for (const k of KEYS) {
    const bytes = itemBytes(k, v[k]);
    total += bytes;
    if (bytes > ITEM_MAX) err[k in INPUTS ? k : 'templates'] = quotaText(k, bytes);
  }
  if (total > TOTAL_MAX && !Object.keys(err).length) err.templates = `All settings together are ${kb(total)} KB; Chrome sync stores at most 100 KB. Shorten templates, notes or the do-not-contact list.`;
  return { err, warn };
}

function showMessages(err, warn) {
  for (const [k, ids] of Object.entries(INPUTS)) {
    const show = showAll || ids.some(id => touched.has(id));
    const e = show ? err[k] : '';
    setMsg(k + '-msg', e || warn[k] || '', e ? 'err' : 'warn');
    for (const id of ids) $(id).setAttribute('aria-invalid', e ? 'true' : 'false');
  }
}

function check() {
  const { v, dncBad } = readForm();
  const { err, warn } = validate(v, dncBad);
  showMessages(err, warn);
  return { v, err };
}

/* ---------------- live previews ---------------- */
function renderTemplates() {
  const text = $('templates').value;
  const list = parseTemplates(text);
  const box = $('tplList');
  box.replaceChildren();
  for (const t of list) {
    const item = el('div', 'item');
    const left = el('div', 'grow');
    left.append(el('div', 'tpl-name ellipsis', t.name), el('div', 'small muted ellipsis', t.subject ? 'Subject: ' + t.subject : 'No subject line'));
    const ph = el('div', 'row wrap tpl-ph');
    const used = placeholdersIn(t.subject + '\n' + t.body);
    if (!used.length) ph.append(el('span', 'xs faint', 'no placeholders'));
    for (const p of used) ph.append(el('code', '', p));
    item.append(left, ph);
    box.append(item);
  }
  $('tplCount').textContent = plural(list.length, 'template');
  $('tplSize').textContent = kb(itemBytes('templates', tidy(text))) + ' of 8 KB';
}

function renderDnc() {
  const { list } = parseDnc($('dnc').value);
  $('dncCount').textContent = plural(list.length, 'entry', 'entries') + ' · ' + kb(itemBytes('dnc', list)) + ' of 8 KB';
}

function renderLive() {
  renderTemplates();
  renderDnc();
  updateState();
}

function updateState() {
  const n = dirtyKeys().length;
  const s = $('state');
  if (n) { s.textContent = 'Unsaved changes'; s.className = 'small warn-text'; }
  else if (savedAt) { s.textContent = 'Saved at ' + savedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); s.className = 'small ok-text'; }
  else { s.textContent = ''; s.className = 'small muted'; }
}

function fillOwners() {
  const dl = $('owners');
  dl.replaceChildren(...ownerList().map(o => { const opt = el('option'); opt.value = o; return opt; }));
}

async function renderSync() {
  const { meta, due, index } = await chrome.storage.local.get(['meta', 'due', 'index']);
  const lines = [];
  if (meta && meta.at) lines.push(`Dropdown lists read ${ago(meta.at)}` + (meta.lists ? ` (${plural(Object.keys(meta.lists).length, 'list')})` : ''));
  if (due && due.at) lines.push(`${plural((due.items || []).length, 'follow-up')} due, checked ${ago(due.at)}`);
  if (index && index.at) {
    const rows = new Set(Object.values(index.map || {}).map(e => Array.isArray(e) ? e[0] + ':' + e[1] : e && e.sheet + ':' + e.row));
    lines.push(`Duplicate check: ${plural(rows.size, 'record')} from the Tracker and Pipeline, loaded ${ago(index.at)}`);
  }
  if (!lines.length) lines.push(base.endpoint ? 'Nothing read from the Tracker yet.' : 'Not connected yet.');
  $('syncInfo').replaceChildren(...lines.map(l => el('div', '', l)));
  $('refreshIndex').hidden = !base.endpoint;
}

async function renderShortcuts() {
  let cmds = [];
  try { cmds = await chrome.commands.getAll(); } catch (_) { /* commands API unavailable */ }
  const mac = s => IS_MAC && /^[⌃⌥⇧⌘]+.+$/.test(s) ? ['⌘', '⌃', '⌥', '⇧'].filter(m => s.includes(m)).join('') + s.replace(/[⌃⌥⇧⌘]/g, '') : s;
  const rows = [
    ['_execute_action', 'Open the Prospector popup', IS_MAC ? '⌘⇧K' : 'Ctrl+Shift+K'],
    ['quick-log', 'Log the current draft to the Tracker (quick-log)', IS_MAC ? '⌘⇧L' : 'Ctrl+Shift+L'],
    [null, 'Log from the open popup', IS_MAC ? '⌘↵' : 'Ctrl+Enter']
  ];
  $('shortcutList').replaceChildren(...rows.map(([name, label, fallback]) => {
    const c = name && cmds.find(x => x.name === name);
    const key = c ? mac(c.shortcut || '') : fallback;
    const item = el('div', 'item');
    item.append(el('span', 'grow', label), key ? el('kbd', '', key) : el('span', 'small warn-text', 'Not set'));
    return item;
  }));
}

/* ---------------- save ---------------- */
function storageError(e) {
  const m = String((e && e.message) || e);
  if (/QUOTA_BYTES_PER_ITEM/.test(m)) return 'Not saved: Chrome sync stores at most 8 KB per setting and one setting is larger. Templates and the do-not-contact list are the usual cause: shorten them and save again.';
  if (/QUOTA_BYTES/.test(m)) return 'Not saved: Chrome sync stores at most 100 KB of settings in total. Shorten templates, notes or the do-not-contact list and save again.';
  if (/MAX_WRITE_OPERATIONS/.test(m)) return 'Not saved: Chrome limits how often settings can be saved. Wait a minute, then save again.';
  if (/MAX_ITEMS/.test(m)) return 'Not saved: Chrome sync has too many stored items. Clear Prospector’s data at chrome://extensions and try again.';
  return 'Not saved: ' + m;
}

async function save() {
  showAll = true;
  const { v, err } = check();
  const bad = Object.keys(INPUTS).filter(k => err[k]);
  if (bad.length) {
    setMsg('saveBanner', 'Not saved. Fix ' + (bad.length === 1 ? 'this field: ' : 'these fields: ') + bad.map(k => LABELS[k]).join(', ') + '.', 'bad');
    $(INPUTS[bad[0]][0]).focus();
    return false;
  }
  // Entries added elsewhere (Gmail removal requests, popup) since this page loaded are kept.
  const cur = await chrome.storage.sync.get({ dnc: [] });
  const added = (Array.isArray(cur.dnc) ? cur.dnc : []).filter(x => !(base.dnc || []).includes(x) && !v.dnc.includes(x));
  if (added.length) v.dnc = v.dnc.concat(added);
  const changes = {};
  for (const k of KEYS) if (!sameValue(v[k], base[k])) changes[k] = v[k];
  if (Object.keys(changes).length) {
    try { await chrome.storage.sync.set(changes); } catch (e) {
      setMsg('saveBanner', storageError(e), 'bad');
      return false;
    }
  }
  base = { ...base, ...changes };
  for (const k of KEYS) if (fieldText(k) !== textOf(k, base[k])) setField(k, base[k]);
  savedAt = new Date();
  setMsg('saveBanner', added.length ? `Saved. Kept ${plural(added.length, 'do-not-contact entry', 'do-not-contact entries')} added from Gmail or the popup while this page was open.` : '', 'ok');
  if (!added.length) $('saveBanner').hidden = true;
  renderLive();
  check();
  renderSync();
  return true;
}

/* ---------------- connection ---------------- */
async function testConnection() {
  const btn = $('test');
  const { v } = readForm();
  touched.add('endpoint'); touched.add('token');
  if (!v.endpoint || !v.token) {
    check();
    setMsg('testResult', !v.endpoint ? 'Paste the Apps Script URL first (see the setup guide above).' : 'Enter the token first.', 'bad');
    $(!v.endpoint ? 'endpoint' : 'token').focus();
    return;
  }
  if (!(await save())) { setMsg('testResult', 'Fix the fields marked in red, then test again.', 'bad'); return; }
  btn.disabled = true;
  setMsg('testResult', 'Testing the connection…', 'info');
  const r = await send({ type: 'meta', refresh: true }, 60000);
  btn.disabled = false;
  if (r && r.ok) {
    const n = Object.keys(r.lists || {}).length;
    setMsg('testResult', `Connected: ${n} dropdown ${n === 1 ? 'list' : 'lists'} read from the Tracker`, 'ok');
    if (n) { lists = { ...FALLBACK_LISTS, ...r.lists }; fillOwners(); check(); }
  } else {
    setMsg('testResult', (r && r.error) || 'The connection test failed.', 'bad');
  }
  renderSync();
}

async function refreshIndex() {
  const btn = $('refreshIndex');
  btn.disabled = true; btn.textContent = 'Refreshing…';
  const r = await send({ type: 'index', refresh: true }, 120000);
  btn.disabled = false; btn.textContent = 'Refresh duplicate check';
  if (r && r.ok) setMsg('testResult', `Duplicate check refreshed: ${plural(r.count || 0, 'record')}.`, 'ok');
  else setMsg('testResult', (r && r.error) || 'Could not refresh the duplicate check.', 'bad');
  renderSync();
}

/* ---------------- token ---------------- */
function makeToken(n = 32) {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  while (out.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) if (b < 248 && out.length < n) out += abc[b % 62]; // 248 = 4 * 62, no modulo bias
  }
  return out;
}
function setTokenVisible(on) {
  $('token').type = on ? 'text' : 'password';
  $('showToken').textContent = on ? 'Hide' : 'Show';
  $('showToken').setAttribute('aria-pressed', String(on));
}
function generateToken() {
  const had = $('token').value.trim();
  const t = makeToken();
  $('token').value = t;
  setTokenVisible(true);
  setMsg('tokenNote', 'New token generated. Click Copy the script in the Setup guide so the script gets the same token, then Save here.' +
    (had ? ' This replaces your old token: the connection stops working until the script has the new one.' : ''), 'info');
  onEdit();
}
async function copyToken() {
  const t = $('token').value.trim();
  if (!t) { setMsg('tokenNote', 'There is no token to copy yet. Click Generate token.', 'info'); return; }
  setMsg('tokenNote', (await copyText(t)) ? 'Token copied.' : 'Could not copy. Click Show and copy it by hand.', 'info');
}

// The spreadsheet id inside a Google Sheets link ('' if it is not one).
const sheetId = u => (/\/spreadsheets\/d\/([\w-]{20,})/.exec(String(u || '')) || [])[1] || '';
// Sets `var NAME = '…'` in the script to a JSON-quoted value (safe for any tab name).
const setVar = (code, name, val) => code.replace(new RegExp('^(\\s*var\\s+' + name + '\\s*=\\s*)([\'"])[^\'"\\n]*\\2', 'm'), (m, start) => start + JSON.stringify(String(val)));

async function copyScript() {
  const trackerId = sheetId($('trackerUrl').value);
  if (!trackerId) {
    setMsg('copyScriptMsg', 'Paste your Tracker sheet link under Connection first.', 'err');
    $('trackerUrl').focus();
    return;
  }
  let code;
  try {
    const r = await fetch(chrome.runtime.getURL('apps-script.gs'));
    if (!r.ok) throw new Error(r.status);
    code = await r.text();
  } catch (_) {
    setMsg('copyScriptMsg', 'apps-script.gs is missing from the Prospector folder. Download Prospector again.', 'err');
    return;
  }
  if (!$('token').value.trim() || /[\s'"`\\]/.test($('token').value)) generateToken();
  const fills = { TOKEN: $('token').value.trim(), TRACKER_ID: trackerId, PIPELINE_ID: sheetId($('pipelineUrl').value), PIPELINE_TAB: $('pipelineTab').value.trim() };
  for (const [name, val] of Object.entries(fills)) code = setVar(code, name, val);
  if (!(await copyText(code))) { setMsg('copyScriptMsg', 'Could not copy. Open apps-script.gs in a text editor and copy it from there.', 'err'); return; }
  setMsg('copyScriptMsg', 'Copied, with your token and sheet IDs filled in. Click Save on this page so Prospector keeps the same token.', 'ok');
}

/* ---------------- templates ---------------- */
function resetTemplates() {
  $('templates').value = DEFAULT_TEMPLATES;
  onEdit();
  setMsg('templates-msg', 'Default templates restored in the editor. Save to keep them.', 'info');
}

/* ---------------- export / import ---------------- */
async function exportSettings() {
  const s = await getSettings();
  delete s.token;
  const data = { app: 'Prospector', kind: 'settings', version: 1, exported: new Date().toISOString(), settings: s };
  download(`prospector-settings-${today()}.json`, JSON.stringify(data, null, 2) + '\n', 'application/json');
  setMsg('dataMsg', 'Settings exported (without the token).' + (dirtyKeys().length ? ' Unsaved changes on this page are not included.' : ''), 'ok');
}

async function importSettings(file) {
  if (!file) return;
  const fail = text => setMsg('dataMsg', text, 'bad');
  if (file.size > 1024 * 1024) return fail('This file is too large to be a Prospector settings export.');
  let data;
  try { data = JSON.parse(await file.text()); } catch (_) { return fail(`“${file.name}” is not a Prospector settings file (it is not valid JSON).`); }
  const src = data && typeof data === 'object' && !Array.isArray(data) ? (data.settings && typeof data.settings === 'object' ? data.settings : data) : null;
  if (!src) return fail(`“${file.name}” is not a Prospector settings file.`);
  const ok = {}, wrong = [], ignored = [];
  for (const [k, val] of Object.entries(src)) {
    if (k === 'token' || !(k in DEFAULTS)) { if (!['app', 'kind', 'version', 'exported'].includes(k)) ignored.push(k); continue; }
    const good = k === 'dnc' ? Array.isArray(val) && val.every(x => typeof x === 'string') : typeof val === typeof DEFAULTS[k];
    if (good) ok[k] = val; else wrong.push(k);
  }
  const keys = Object.keys(ok);
  if (!keys.length) return fail(`No Prospector settings found in “${file.name}”.` + (wrong.length ? ' Wrong type: ' + wrong.join(', ') + '.' : ''));
  let addedDnc = 0;
  for (const k of keys) {
    if (k === 'dnc') {
      const mine = $('dnc').value.split('\n').map(s => s.trim()).filter(Boolean);
      const have = new Set(parseDnc(mine.join('\n')).list);
      const extra = parseDnc(ok.dnc.join('\n')).list.filter(x => !have.has(x));
      addedDnc = extra.length;
      $('dnc').value = mine.concat(extra).join('\n');
    } else setField(k, ok[k]);
  }
  showAll = true;
  onEdit();
  const parts = [`Loaded ${plural(keys.length, 'setting')} from “${file.name}”: ${keys.map(k => LABELS[k]).join(', ')}.`];
  if (ok.dnc) parts.push(`${plural(addedDnc, 'new do-not-contact entry', 'new do-not-contact entries')} added to yours.`);
  if (wrong.length) parts.push('Skipped because of a wrong type: ' + wrong.join(', ') + '.');
  if (ignored.length) parts.push('Ignored: ' + ignored.join(', ') + (ignored.includes('token') ? ' (tokens are never imported)' : '') + '.');
  parts.push('Check the fields, then Save.');
  setMsg('dataMsg', parts.join(' '), 'info');
}

/* ---------------- cached data ---------------- */
async function clearCache() {
  const local = LOCAL_CACHE.concat($('clearDraft').checked ? ['draft'] : []);
  await chrome.storage.local.remove(local);
  const session = await chrome.storage.session.get(null);
  await chrome.storage.session.remove(Object.keys(session).filter(k => k === 'sites' || k.startsWith('x:')));
  setMsg('dataMsg', 'Cached data cleared' + ($('clearDraft').checked ? ', including the draft' : ' (your draft is kept)') + '. Prospector reads it again when needed.', 'ok');
  $('clearDraft').checked = false;
  renderSync();
}

/* ---------------- events ---------------- */
function onEdit() {
  renderLive();
  check();
}

function bind() {
  $('save').addEventListener('click', save);
  document.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
  });
  for (const node of document.querySelectorAll('main input, main textarea')) {
    if (['importFile', 'clearDraft'].includes(node.id)) continue;
    node.addEventListener('input', onEdit);
    node.addEventListener('change', () => { touched.add(node.id); onEdit(); });
  }
  $('test').addEventListener('click', testConnection);
  $('refreshIndex').addEventListener('click', refreshIndex);
  $('showToken').addEventListener('click', () => setTokenVisible($('token').type === 'password'));
  $('copyToken').addEventListener('click', copyToken);
  $('genToken').addEventListener('click', generateToken);

  $('copyScript').addEventListener('click', copyScript);
  $('resetTpl').addEventListener('click', resetTemplates);
  $('openShortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
  $('export').addEventListener('click', exportSettings);
  $('import').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', async e => { await importSettings(e.target.files[0]); e.target.value = ''; });
  $('clearCache').addEventListener('click', clearCache);
  window.addEventListener('beforeunload', e => { if (dirtyKeys().length) { e.preventDefault(); e.returnValue = ''; } });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync') {
      for (const [k, c] of Object.entries(changes)) {
        if (!(k in DEFAULTS)) continue;
        const v = c.newValue === undefined ? DEFAULTS[k] : c.newValue;
        // Untouched fields follow the stored value; edited fields keep the user's text (dnc is merged on save).
        if (fieldText(k) === textOf(k, base[k])) { base[k] = v; if (fieldText(k) !== textOf(k, v)) setField(k, v); }
      }
      renderLive();
      check();
    }
    if (area === 'local' && (changes.meta || changes.due || changes.index)) {
      if (changes.meta && changes.meta.newValue && changes.meta.newValue.lists) { lists = { ...FALLBACK_LISTS, ...changes.meta.newValue.lists }; fillOwners(); check(); }
      renderSync();
    }
  });
}

async function init() {
  $('saveKey').textContent = IS_MAC ? '⌘S' : 'Ctrl+S';
  for (const n of document.querySelectorAll('.kbd-save')) n.textContent = IS_MAC ? '⌘S' : 'Ctrl+S';
  $('trackerLink').href = TRACKER_URL || 'https://docs.google.com/spreadsheets/';
  $('version').textContent = 'Prospector ' + chrome.runtime.getManifest().version;
  $('notesKnown').textContent = 'Helpdesks Prospector detects: ' + VENDORS.filter(v => v.kind === 'help').map(v => v.name).join(', ') + '.';
  const [s, local] = await Promise.all([getSettings(), chrome.storage.local.get('meta')]);
  if (local.meta && local.meta.lists) lists = { ...FALLBACK_LISTS, ...local.meta.lists };
  base = { ...DEFAULTS, ...s };
  for (const k of KEYS) setField(k, base[k]);
  fillOwners();
  $('guide').open = !base.endpoint;
  bind();
  renderLive();
  check();
  renderSync();
  renderShortcuts();
  document.body.dataset.ready = '1';
}

init();
