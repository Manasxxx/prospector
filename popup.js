// Prospector popup: site card, draft prospect bound to chrome.storage.local `draft`, logging to the Tracker
// (through bg.js), contacts, and the follow-ups due list with call/touch outcomes.
// Uses the globals of shared.js (loaded first as a classic script). Page, sheet and backend data only ever
// reach the DOM through textContent / DOM building, never innerHTML.

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const DAY_MS = 864e5;
const FIELDS = ['company', 'person', 'designation', 'email', 'phone', 'linkedin', 'city', 'size', 'source', 'subsource', 'leadType', 'stage', 'next', 'comments'];
const ALL_KEYS = [...FIELDS, 'site', 'stack'];
const LOOKUP_KEYS = ['email', 'company', 'linkedin', 'site'];
const CONTENT_KEYS = ['company', 'person', 'designation', 'email', 'phone', 'linkedin', 'city', 'comments', 'site'];

const S = {
  tabId: null,
  settings: { ...DEFAULTS },
  configured: false,
  draft: freshDraft(),
  sticky: {},
  lists: FALLBACK_LISTS,
  gid: null,
  ctx: null,          // context response (see ARCHITECTURE.md)
  shop: null,         // enrich: {name, city, country, products}
  more: null,         // enrich: {emails[], phones[]}
  enrich: 'idle',     // idle | loading | done | error
  offer: null,        // {label, d} from mergeCtx
  auto: {},           // values this popup filled in from the tab (replaceable by better data, never typed text)
  siteMatch: null,
  draftMatch: null,
  due: null,          // {items, gid, at}
  dueState: 'idle',   // idle | loading | done | error
  dueError: '',
  view: 'prospect',
  scroll: { prospect: 0, due: 0 },
  logging: false,
  touchedView: false
};

/* ---------------- Small DOM helpers ---------------- */
function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'dataset') Object.assign(e.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat(3)) if (c != null && c !== false && c !== '') e.append(c instanceof Node ? c : String(c));
  return e;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  gear: [['path', 'M9.84 4.92L10.09 2.18L13.91 2.18L14.16 4.92L15.47 5.47L17.59 3.71L20.29 6.41L18.53 8.53L19.08 9.84L21.82 10.09L21.82 13.91L19.08 14.16L18.53 15.47L20.29 17.59L17.59 20.29L15.47 18.53L14.16 19.08L13.91 21.82L10.09 21.82L9.84 19.08L8.53 18.53L6.41 20.29L3.71 17.59L5.47 15.47L4.92 14.16L2.18 13.91L2.18 10.09L4.92 9.84L5.47 8.53L3.71 6.41L6.41 3.71L8.53 5.47Z'], ['circle', 12, 12, 3.2]],
  mail: [['path', 'M3.5 6.5h17v11h-17z'], ['path', 'M4 7l8 6 8-6']],
  phone: [['path', 'M8.5 2.5h7a1.5 1.5 0 0 1 1.5 1.5v16a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 20V4a1.5 1.5 0 0 1 1.5-1.5z'], ['path', 'M11 18h2']],
  linkedin: [['path', 'M5 3.5h14a1.5 1.5 0 0 1 1.5 1.5v14a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 19V5A1.5 1.5 0 0 1 5 3.5z'], ['path', 'M8 10.5v6M8 7.5v.01M12 16.5v-6M12 13.5a2.5 2.5 0 0 1 5 0v3']],
  open: [['path', 'M14 4h6v6M20 4l-9 9'], ['path', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5']],
  copy: [['path', 'M9 9h10.5v11.5H9z'], ['path', 'M15 9V4.5H4.5V15H9']],
  x: [['path', 'M6 6l12 12M18 6L6 18']],
  check: [['path', 'M5 12.5l4.5 4.5L19 7.5']],
  clock: [['circle', 12, 12, 8.5], ['path', 'M12 7.5V12l3 2']],
  chevron: [['path', 'M6 9.5l6 6 6-6']],
  refresh: [['path', 'M19.5 12a7.5 7.5 0 1 1-2.2-5.3'], ['path', 'M19.5 4.5v4h-4']],
  info: [['circle', 12, 12, 8.5], ['path', 'M12 11v5M12 8v.01']],
  alert: [['path', 'M12 3.5l9 16H3z'], ['path', 'M12 10v4M12 17v.01']],
  ban: [['circle', 12, 12, 8.5], ['path', 'M6 6l12 12']]
};
function icon(name) {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('class', 'i');
  s.setAttribute('aria-hidden', 'true');
  for (const [tag, ...a] of ICONS[name] || []) {
    const n = document.createElementNS(SVG_NS, tag);
    if (tag === 'path') n.setAttribute('d', a[0]);
    else { n.setAttribute('cx', a[0]); n.setAttribute('cy', a[1]); n.setAttribute('r', a[2]); }
    s.append(n);
  }
  return s;
}

// Only http(s) links ever become hrefs (page data could carry javascript: URLs).
function safeHttp(u) {
  u = String(u || '').trim();
  if (!u) return '';
  if (!/^[a-z][a-z0-9+.-]*:/i.test(u)) u = 'https://' + u.replace(/^\/+/, '');
  try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : ''; } catch { return ''; }
}
function extLink(href, text, props = {}) {
  const url = safeHttp(href);
  return url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', ...props }, text) : null;
}
// Text with http(s) URLs turned into links (DOM nodes only).
function linkify(text) {
  const frag = document.createDocumentFragment(), re = /https?:\/\/[^\s<>"'`]+/gi;
  let last = 0, m;
  text = String(text || '');
  while ((m = re.exec(text))) {
    const url = m[0].replace(/[.,;:!?)\]]+$/, '');
    frag.append(text.slice(last, m.index));
    const a = extLink(url, url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, ''), { title: url });
    frag.append(a || url);
    last = m.index + url.length;
    re.lastIndex = last;
  }
  frag.append(text.slice(last));
  return frag;
}
// Banner: icon, first line (with the actions on its right, or in a row below the text when `below`), more lines.
function banner(kind, lines, acts, { below = false } = {}) {
  const ic = { ok: 'check', warn: 'alert', bad: 'ban', info: 'info' }[kind] || 'info';
  const [first, ...rest] = [].concat(lines).filter(Boolean).map(l => (l instanceof Node ? l : h('span', {}, l)));
  const a = [].concat(acts || []).filter(Boolean);
  const actsEl = a.length ? h('span', { class: 'acts' }, a) : null;
  return h('div', { class: 'banner ' + kind }, icon(ic),
    h('div', { class: 'msg' },
      h('div', { class: 'line1' }, h('span', { class: 'grow' }, first), below ? null : actsEl),
      rest,
      below ? actsEl : null));
}
function show(el, node) {
  el.textContent = '';
  if (node) el.append(node);
  el.hidden = !node;
}

/* ---------------- Formatting ---------------- */
const isYmd = v => /^\d{4}-\d{2}-\d{2}/.test(String(v || ''));
// Accepts YYYY-MM-DD (contract) and DD/MM/YYYY (Tracker display), returns YYYY-MM-DD or ''.
function ymd(v) {
  v = String(v || '').trim();
  if (isYmd(v)) return v.slice(0, 10);
  const m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? m[3] + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0') : '';
}
const dmy = v => (ymd(v) ? ddmm(ymd(v)) : String(v || ''));      // DD/MM/YYYY
const shortDate = v => (ymd(v) && ymd(v).slice(0, 4) === today().slice(0, 4) ? dm(v) : dmy(v));
const dm = v => (ymd(v) ? ymd(v).slice(8, 10) + '/' + ymd(v).slice(5, 7) : String(v || '')); // DD/MM
const sentence = s => { s = String(s || '').trim(); return s && !/[.!?]$/.test(s) ? s + '.' : s; };
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
const hasContent = d => CONTENT_KEYS.some(k => d && String(d[k] || '').trim());
const draftFrom = v => (v && typeof v === 'object' && Object.keys(v).some(k => v[k]) ? { ...v } : freshDraft(S.sticky));
const canon = o => JSON.stringify(Object.keys(o || {}).sort().reduce((a, k) => { a[k] = o[k]; return a; }, {}));
const clockText = at => { try { return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch { return ''; } };
const isTracker = m => !/pipeline/i.test(String((m && m.sheet) || ''));
const sameOwner = o => String(o || '').trim().toLowerCase() === String(S.settings.owner || '').trim().toLowerCase();
const digits = s => { const d = String(s || '').replace(/\D/g, ''); return d.length === 11 && d[0] === '1' ? d.slice(1) : d; };

// Context `match` and lookup `match` may be an index entry array or an object; normalize to an object.
function normMatch(m) {
  if (!m) return null;
  if (Array.isArray(m)) {
    if (/^[edcl]:/.test(String(m[0]))) m = m.slice(1);
    const [sheet, row, owner, stage, next, person, company] = m;
    return { sheet, row, owner, stage, next, person, company };
  }
  return typeof m === 'object' ? m : null;
}
const sameRow = (a, b) => !!(a && b && String(a.row) === String(b.row) && isTracker(a) === isTracker(b));

/* ---------------- Messaging ---------------- */
function friendly(e) {
  const m = String((e && e.message) || e || '');
  if (/Receiving end does not exist|Could not establish connection/i.test(m)) return 'Prospector’s background script is not running. Reload the extension and try again.';
  return m || 'Something went wrong.';
}
// One request to bg.js. Never throws: failures come back as {ok:false, error}.
async function ask(msg, ms = 20000) {
  let timer;
  try {
    const res = await Promise.race([
      chrome.runtime.sendMessage(msg),
      new Promise(resolve => { timer = setTimeout(() => resolve({ ok: false, timeout: true, error: 'Prospector did not answer in time. Check your connection and try again.' }), ms); })
    ]);
    return res == null ? { ok: false, error: 'No answer from Prospector’s background script.' } : res;
  } catch (e) {
    return { ok: false, error: friendly(e) };
  } finally {
    clearTimeout(timer);
  }
}
const failed = r => !r || r.ok === false;

/* ---------------- Draft storage ---------------- */
let saveTimer = 0;
const recentWrites = [];
function saveSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 250); }
function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  const v = { ...S.draft };
  recentWrites.push(canon(v));
  if (recentWrites.length > 20) recentWrites.shift();
  return chrome.storage.local.set({ draft: v }).catch(() => {});
}
function flushSave() { if (saveTimer) saveNow(); }

function fieldEl(k) { return document.getElementById('f-' + k); }
function listFor(k) {
  const header = LIST_FIELDS[k];
  const live = S.lists && S.lists[header];
  return Array.isArray(live) && live.length ? live.map(String) : FALLBACK_LISTS[header] || [];
}
function fillSelect(el, k) {
  const cur = String(S.draft[k] || '');
  const vals = listFor(k);
  const unknown = cur && !vals.includes(cur);
  const sig = JSON.stringify([vals, unknown ? cur : '']);
  if (el.dataset.sig !== sig) {
    el.textContent = '';
    if (k !== 'stage') el.append(h('option', { value: '' }, '—'));
    if (unknown) el.append(h('option', { value: cur, title: 'Not in the Tracker list' }, cur + ' (not in list)'));
    for (const v of vals) el.append(h('option', { value: v }, v));
    el.dataset.sig = sig;
  }
  el.value = cur || (k === 'stage' ? (vals.includes('New') ? 'New' : vals[0] || '') : '');
}
function renderFields(keys = FIELDS) {
  for (const k of keys) {
    const el = fieldEl(k);
    if (!el) continue;
    if (el.tagName === 'SELECT') fillSelect(el, k);
    else if (el.value !== String(S.draft[k] || '')) el.value = String(S.draft[k] || '');
  }
}
// Keep every dependent piece of UI in step with the draft keys that changed.
function draftChanged(keys) {
  const has = k => keys.includes(k);
  if (LOOKUP_KEYS.some(has)) scheduleLookup();
  if (has('city')) renderClock();
  if (has('email') || has('site')) renderDraftDnc();
  if (has('email') || has('phone')) markContacts();
  if (has('site') || has('stack')) renderSiteHint();
  if ((has('company') || has('person')) && (S.draft.company || S.draft.person)) clearInvalid();
}
function setDraft(d, { save = true } = {}) {
  S.draft = { ...d };
  if (save) saveNow();
  renderFields();
  draftChanged(ALL_KEYS);
}
function onField(el, commit) {
  const k = el.dataset.k, v = el.value;
  if (String(S.draft[k] || '') === v) { if (commit) flushSave(); return; }
  S.draft[k] = v;
  if (commit) saveNow(); else saveSoon();
  draftChanged([k]);
}

/* ---------------- Context, merge, enrich ---------------- */
// Apply mergeCtx; with replaceAuto, values this popup filled in earlier (not typed) may be replaced by
// better data (e.g. the store name from enrich instead of the page-title guess).
function applyMerge(replaceAuto) {
  if (!S.ctx) return;
  const ctx = S.shop ? { ...S.ctx, shop: S.shop } : S.ctx;
  let base = S.draft;
  if (replaceAuto) {
    base = { ...S.draft };
    for (const k of ['company', 'city']) if (base[k] && base[k] === S.auto[k]) delete base[k];
  }
  let r = mergeCtx(base, ctx);
  if (r.offer && base !== S.draft) r = mergeCtx(S.draft, ctx);
  const changed = Object.keys(r.d).filter(k => String(r.d[k] || '') !== String(S.draft[k] || ''));
  if (changed.length) {
    for (const k of changed) { S.draft[k] = r.d[k]; S.auto[k] = r.d[k]; }
    saveNow();
    renderFields(changed.filter(k => FIELDS.includes(k)));
    draftChanged(changed);
  }
  S.offer = r.offer || null;
  renderOffer();
}

async function loadContext() {
  if (S.tabId == null) S.ctx = { host: '' };
  else {
    const c = await ask({ type: 'context', tabId: S.tabId }, 15000);
    S.ctx = failed(c) && !(c && c.host) ? { host: '', error: (c && c.error) || 'Unknown error.' } : c;
  }
  S.siteMatch = normMatch(S.ctx.match);
  renderSite();
  applyMerge(false);
  lookupNow();
  maybeStartOnDue();
  const p = S.ctx.page || {};
  if (p.kind === 'site' && S.ctx.host) runEnrich();
}

async function runEnrich() {
  const p = S.ctx.page || {};
  S.enrich = 'loading';
  renderStore(); renderContacts();
  const r = await ask({ type: 'enrich', host: S.ctx.host, origin: S.ctx.origin, needContacts: (p.emails || []).length === 0 }, 30000);
  if (failed(r) && !(r && (r.shop || r.more))) {
    S.enrich = 'error';
  } else {
    S.enrich = 'done';
    S.shop = r.shop || null;
    S.more = r.more || null;
  }
  renderStore(); renderContacts();
  if (S.shop && (S.shop.name || S.shop.city)) applyMerge(true);
}

// After a successful log the bg updates its index; refresh the site's match line.
async function refreshSiteMatch() {
  if (!S.ctx || !S.ctx.host || S.tabId == null) return;
  const c = await ask({ type: 'context', tabId: S.tabId }, 15000);
  if (failed(c) || c.host !== S.ctx.host) return;
  S.ctx.match = c.match;
  S.siteMatch = normMatch(c.match);
  renderSiteMatch();
  renderDraftMatch();
}

/* ---------------- Site card ---------------- */
function renderSite() {
  const body = $('#siteBody'), c = S.ctx;
  body.textContent = '';
  if (!c) { body.append(h('div', { class: 'skeleton', 'aria-label': 'Reading this tab' })); return; }
  const p = c.page || {};
  if (c.error && !c.host) {
    body.append(banner('bad', [h('b', {}, 'Could not read this tab.'), sentence(c.error)]));
  } else if (!c.host) {
    body.append(h('div', { class: 'small muted' }, 'No website in this tab. The draft below still works.'));
  } else if (p.kind === 'linkedin') {
    const slug = liSlug(p.linkedin);
    body.append(h('div', { class: 'site-head' },
      h('span', { class: 'host ellipsis', title: c.url || c.host }, c.host),
      h('span', { class: 'pill none' }, 'LinkedIn profile')));
    const person = h('div', { class: 'person', id: 'liPerson' },
      h('b', { class: 'ellipsis' }, p.person || 'Name not found on this page'),
      ...[[p.designation, p.company].filter(Boolean).join(' · '), p.city].filter(Boolean)
        .map(t => h('span', { class: 'small muted ellipsis', title: t }, t)));
    const link = p.linkedin ? extLink(p.linkedin, 'linkedin.com/in/' + (slug || '…'), { class: 'small ellipsis', title: p.linkedin }) : null;
    if (link) person.append(link);
    body.append(person);
  } else {
    const site = c.site || {}, fit = c.fit && c.fit.level ? c.fit : fitOf(site);
    const level = ['fit', 'maybe', 'none'].includes(fit.level) ? fit.level : 'none';
    body.append(h('div', { class: 'site-head' },
      h('span', { class: 'host ellipsis', id: 'host', title: c.url || c.host }, c.host),
      h('span', { class: 'pill ' + level, id: 'fit', title: 'Fit check' }, fit.label || '')));
    const helpdesks = (site.h || []).filter(Boolean);
    if (site.p || helpdesks.length) {
      body.append(h('div', { class: 'meta ellipsis', id: 'stack', title: [site.p, ...helpdesks].filter(Boolean).join(', ') },
        h('span', { class: 'k' }, 'Platform'), ' ', site.p || 'not seen',
        h('span', { class: 'sep' }, ' · '),
        h('span', { class: 'k' }, helpdesks.length > 1 ? 'Helpdesks' : 'Helpdesk'), ' ', helpdesks.join(', ') || 'none seen'));
    }
  }
  renderStore();
  renderClock();
  renderSiteMatch();
  renderSiteDnc();
  renderNotes();
  renderContacts();
}

function renderStore() {
  const el = $('#store'), c = S.ctx;
  if (!c || !c.host || (c.page || {}).kind !== 'site') { show(el, null); return; }
  if (S.enrich === 'loading' && !S.shop) { show(el, h('span', { class: 'faint' }, 'Checking store details…')); return; }
  const s = S.shop;
  if (!s) { show(el, null); return; }
  const where = [s.city, s.country].filter(Boolean).join(', ');
  let products = '';
  if (typeof s.products === 'number' || /^\d+$/.test(String(s.products || ''))) products = plural(Number(s.products), 'product', 'products');
  else if (Array.isArray(s.products) && s.products.length) products = 'Sells ' + s.products.slice(0, 3).map(x => (x && x.title) || x).join(', ');
  else if (typeof s.products === 'string') products = s.products;
  const parts = [s.name, where, products].filter(Boolean);
  if (!parts.length) { show(el, null); return; }
  const node = h('span', { title: parts.join(' · ') }, h('span', { class: 'k' }, 'Store'), ' ');
  parts.forEach((x, i) => { if (i) node.append(h('span', { class: 'sep' }, ' · ')); node.append(String(x)); });
  show(el, node);
}

function renderClock() {
  const el = $('#clock'), city = String(S.draft.city || '').trim();
  const tz = zoneFor(city);
  if (!tz) { show(el, null); el.className = 'clock'; return; }
  const hours = S.settings.callHours || DEFAULTS.callHours;
  const good = inCallWindow(tz, hours);
  el.textContent = '';
  el.append(icon('clock'), h('span', {}, localTime(tz) + ' · '),
    h('span', { class: good ? 'good' : 'off' }, good ? 'good time to call' : 'outside calling hours'));
  el.title = 'Prospect’s local time (' + city + '). Calling hours ' + hours + ', Monday to Friday.';
  el.hidden = false;
}

function matchLines(m) {
  const details = [m.person, m.company,
    m.owner ? (sameOwner(m.owner) ? 'Owner: you' : 'Owner: ' + m.owner) : '',
    m.stage || '',
    m.next ? 'next touch ' + shortDate(m.next) : ''
  ].filter(Boolean).join(' · ');
  return details ? [details] : [];
}
function openRowLink(gid, row, label = 'Open row') {
  return h('a', { class: 'btn sm', href: rowUrl(gid, row), target: '_blank', rel: 'noopener noreferrer', title: 'Open row ' + row + ' in the Tracker' }, label);
}
function renderSiteMatch() {
  const m = S.siteMatch, el = $('#siteMatch');
  if (!m || !S.ctx || !S.ctx.host) { show(el, null); return; }
  const t = isTracker(m);
  show(el, banner('info', [h('b', {}, t ? 'Already in Tracker' + (m.row ? ', row ' + m.row : '') : 'Already in the Sales Pipeline'), ...matchLines(m)],
    t && m.row ? openRowLink(m.gid != null ? m.gid : S.gid, m.row) : null));
  renderDraftMatch();
}
function renderSiteDnc() {
  const c = S.ctx, el = $('#siteDnc');
  if (!c || !c.host || !c.dnc) { show(el, null); return; }
  const what = typeof c.dnc === 'string' ? c.dnc : c.host;
  show(el, banner('bad', [h('b', {}, 'Do not contact'), what + ' is on your do-not-contact list.']));
  renderDraftDnc();
}
function renderNotes() {
  const el = $('#notes'), notes = (S.ctx && S.ctx.host && S.ctx.notes) || [];
  el.textContent = '';
  for (const n of notes) {
    const text = typeof n === 'string' ? n : [n.name || n.vendor || n.helpdesk || n.h, n.note || n.text].filter(Boolean).join(': ');
    if (!text) continue;
    const m = text.match(/^([^:]{1,40}):\s*([\s\S]*)$/);
    el.append(h('div', { class: 'note' }, m ? [h('b', {}, m[1]), ': ', linkify(m[2])] : linkify(text)));
  }
  el.hidden = !el.childElementCount;
}

function contactList() {
  const p = (S.ctx && S.ctx.page) || {}, m = S.more || {};
  const emails = [], phones = [], seenE = new Set(), seenP = new Set();
  for (const e of [...(p.emails || []), ...(m.emails || [])]) {
    const v = String(e || '').trim().toLowerCase();
    if (v && !seenE.has(v)) { seenE.add(v); emails.push(v); }
  }
  for (const t of [...(p.phones || []), ...(m.phones || [])]) {
    const v = String(t || '').trim(), k = digits(v);
    if (v && k && !seenP.has(k)) { seenP.add(k); phones.push(v); }
  }
  return { emails, phones };
}
function contactChip(kind, value) {
  const label = kind === 'email' ? 'Email' : 'Phone';
  return h('span', { class: 'contact', dataset: { kind, value } },
    h('button', { type: 'button', class: 'use ellipsis', title: 'Use as ' + label + ' in the draft', onclick: () => useContact(kind, value) }, value),
    h('button', { type: 'button', class: 'icon-btn cp', title: 'Copy ' + value, 'aria-label': 'Copy ' + value, onclick: () => copyValue(value) }, icon('copy')));
}
function renderContacts() {
  const el = $('#contacts'), c = S.ctx;
  if (!c || !c.host || (c.page || {}).kind !== 'site') { show(el, null); return; }
  const { emails, phones } = contactList();
  el.textContent = '';
  for (const e of emails) el.append(contactChip('email', e));
  for (const t of phones) el.append(contactChip('phone', t));
  if (S.enrich === 'loading') el.append(h('span', { class: 'xs faint' }, emails.length + phones.length ? 'Looking for more…' : 'Looking for contacts…'));
  else if (!emails.length && !phones.length) el.append(h('span', { class: 'xs faint' }, 'No emails or phone numbers found on this site.'));
  el.hidden = false;
  markContacts();
}
function markContacts() {
  for (const c of $$('#contacts .contact')) {
    const k = c.dataset.kind, v = c.dataset.value, cur = String(S.draft[k] || '').trim();
    c.classList.toggle('on', k === 'email' ? cur.toLowerCase() === v : !!cur && digits(cur) === digits(v));
  }
}
function useContact(kind, value) {
  S.draft[kind] = value;
  saveNow();
  renderFields([kind]);
  draftChanged([kind]);
}

/* ---------------- Draft banners ---------------- */
function renderOffer() {
  const el = $('#offer'), o = S.offer;
  if (!o) { show(el, null); return; }
  const cur = [S.draft.company || S.draft.site, S.draft.person].filter(Boolean).join(' · ') || 'another prospect';
  show(el, banner('info', [h('span', { class: 'ellipsis' }, 'Current draft: ' + cur)], [
    h('button', { type: 'button', class: 'btn sm', id: 'offerBtn', title: 'Replace the draft with what this tab shows', onclick: applyOffer }, o.label),
    h('button', { type: 'button', class: 'icon-btn', title: 'Keep the current draft', 'aria-label': 'Keep the current draft', onclick: () => { S.offer = null; renderOffer(); } }, icon('x'))
  ]));
}
function applyOffer() {
  if (!S.offer) return;
  const prev = { ...S.draft }, next = { ...S.offer.d };
  S.auto = {};
  for (const k of ['company', 'city', 'person', 'designation', 'linkedin']) if (next[k] && next[k] !== prev[k]) S.auto[k] = next[k];
  S.offer = null;
  renderOffer();
  setDraft(next);
  undoable('Draft replaced.', prev);
}
function renderDraftMatch() {
  renderTeam();
  const m = S.draftMatch, el = $('#draftMatch');
  if (!m || sameRow(m, S.siteMatch)) { show(el, null); return; }
  const t = isTracker(m);
  show(el, banner('info', [h('b', {}, t ? 'Matches Tracker' + (m.row ? ' row ' + m.row : '') : 'Matches the Sales Pipeline'), ...matchLines(m)],
    t && m.row ? openRowLink(m.gid != null ? m.gid : S.gid, m.row) : null));
}
function dncHits() {
  const list = S.settings.dnc || [], d = S.draft, hits = [];
  if (d.email && dncHit(list, d.email)) hits.push(String(d.email).trim().toLowerCase());
  if (d.site && dncHit(list, d.site)) hits.push(d.site);
  return hits;
}
function renderDraftDnc() {
  const el = $('#draftDnc'), c = S.ctx;
  // The site card already shows a red banner for this site; only repeat what it does not cover.
  const hits = dncHits().filter(x => !(c && c.dnc && x === c.host));
  show(el, hits.length ? banner('warn', [h('b', {}, 'On your do-not-contact list'), hits.join(', ') + '. You can still log it, but do not reach out.']) : null);
}
function renderSiteHint() {
  const el = $('#siteHint'), d = S.draft;
  if (!d.site) { show(el, null); return; }
  const text = 'Website: ' + d.site + (d.stack ? ' (' + d.stack + ')' : '');
  el.textContent = '';
  el.append(h('span', { class: 'grow ellipsis', title: 'Added to Comments when you log: ' + text }, 'Adds “' + text + '” to Comments'),
    h('button', { type: 'button', class: 'icon-btn', title: 'Do not add the website', 'aria-label': 'Do not add the website', onclick: () => { S.draft.site = ''; S.draft.stack = ''; saveNow(); draftChanged(['site', 'stack']); } }, icon('x')));
  el.hidden = false;
}

/* ---------------- Lookup (already in Tracker / Pipeline?) ---------------- */
let lookupTimer = 0, lookupSeq = 0;
function scheduleLookup(ms = 400) { clearTimeout(lookupTimer); lookupTimer = setTimeout(lookupNow, ms); }
async function lookupNow() {
  clearTimeout(lookupTimer);
  const seq = ++lookupSeq, d = { ...S.draft };
  if (!LOOKUP_KEYS.some(k => String(d[k] || '').trim())) { S.draftMatch = null; renderDraftMatch(); return; }
  const r = await ask({ type: 'lookup', draft: d }, 10000);
  if (seq !== lookupSeq) return;
  S.draftMatch = failed(r) ? null : normMatch(r.match);
  S.team = failed(r) || !Array.isArray(r.team) ? [] : r.team;
  renderDraftMatch();
}
// Others already logged at this company (multi-threading): name, owner, stage. The matched row itself is left out.
function renderTeam() {
  const el = $('#team');
  const list = (S.team || []).filter(t => !sameRow(t, S.draftMatch) && !sameRow(t, S.siteMatch) && !(isTracker(t) && String(t.person || '').trim().toLowerCase() === String(S.draft.person || '').trim().toLowerCase() && t.person));
  if (!list.length) { el.hidden = true; el.textContent = ''; return; }
  const who = t => (t.person || 'Row ' + t.row) + ' (' + [isTracker(t) ? (sameOwner(t.owner) ? 'you' : t.owner) : 'Pipeline' + (t.owner ? ', ' + t.owner : ''), t.stage].filter(Boolean).join(', ') + ')';
  el.textContent = 'Also at this company: ' + list.slice(0, 6).map(who).join(' · ') + (list.length > 6 ? ' and ' + (list.length - 6) + ' more' : '');
  el.title = list.map(who).join('\n');
  el.hidden = false;
}

/* ---------------- Result area, copy, clear ---------------- */
let resultTimer = 0;
function setResult(node, transientMs) {
  clearTimeout(resultTimer);
  show($('#result'), node);
  if (node && transientMs) resultTimer = setTimeout(() => { if ($('#result').firstChild === node) show($('#result'), null); }, transientMs);
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back below */ }
  const active = document.activeElement, t = h('textarea', { class: 'offscreen', 'aria-hidden': 'true' });
  t.value = text;
  document.body.append(t);
  t.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  t.remove();
  if (active && active.focus) active.focus();
  return ok;
}
async function copyValue(v) {
  const ok = await copyText(v);
  setResult(ok ? banner('ok', 'Copied ' + v) : banner('bad', 'Could not copy to the clipboard.'), 2500);
}
async function copySummary() {
  const s = summaryLine(S.draft);
  if (!s) { setResult(banner('warn', 'Nothing to copy yet. Fill in the draft first.'), 3000); return; }
  const ok = await copyText(s);
  setResult(ok ? banner('ok', [h('b', {}, 'Summary copied'), h('span', { class: 'ellipsis', id: 'copied', title: s }, s)]) : banner('bad', 'Could not copy to the clipboard.'), 4000);
}
function undoable(msg, prev) {
  const btn = h('button', { type: 'button', class: 'btn sm', title: 'Bring back the previous draft', onclick: () => { S.auto = {}; setDraft(prev); applyMerge(false); setResult(banner('info', 'Draft restored.'), 2000); } }, 'Undo');
  setResult(banner('info', msg, btn), 8000);
}
function clearDraft() {
  const prev = { ...S.draft };
  S.auto = {};
  S.offer = null;
  renderOffer();
  setDraft(freshDraft(S.sticky));
  undoable('Draft cleared.', prev);
  fieldEl('company').focus();
}
function markInvalid() {
  for (const k of ['company', 'person']) fieldEl(k).setAttribute('aria-invalid', 'true');
}
function clearInvalid() {
  for (const k of ['company', 'person']) fieldEl(k).removeAttribute('aria-invalid');
}

/* ---------------- Log to Tracker ---------------- */
function settingsButton(label = 'Settings') {
  return h('button', { type: 'button', class: 'btn sm', title: 'Open Prospector settings', onclick: openSettings }, label);
}
function setLogBusy(busy, label) {
  const b = $('#log');
  b.disabled = busy;
  b.setAttribute('aria-busy', String(busy));
  $('#logLabel').textContent = busy ? label : 'Log to Tracker';
}
async function logDraft(force = false, dncOk = false) {
  if (S.logging) return;
  showView('prospect');
  flushSave();
  const d = { ...S.draft };
  if (!String(d.company || '').trim() && !String(d.person || '').trim()) {
    markInvalid();
    setResult(banner('warn', 'Add a company or a person first.'));
    fieldEl('company').focus();
    return;
  }
  if (!S.configured) {
    setResult(banner('bad', [h('b', {}, 'Not logged.'), 'Connect your Tracker in Settings first.'], settingsButton()));
    return;
  }
  const dnc = dncHits();
  if (dnc.length && !dncOk) { // needs a deliberate second click, never a one-key ⌘↵ log
    setResult(banner('bad', [h('b', {}, 'Not logged yet.'), dnc.join(', ') + (dnc.length > 1 ? ' are' : ' is') + ' on your do-not-contact list.'], [
      h('button', { type: 'button', class: 'btn sm danger', id: 'logDnc', title: 'Add the row anyway', onclick: () => logDraft(force, true) }, 'Log anyway')
    ], { below: true }));
    return;
  }
  S.logging = true;
  setLogBusy(true, force ? 'Logging anyway…' : 'Logging…');
  setResult(h('div', { class: 'progress' }, force ? 'Adding the row even though it may be a duplicate…' : 'Checking for duplicates and adding the row…'));
  const r = await ask({ type: 'log', draft: d, force, quiet: true }, 60000);
  S.logging = false;
  setLogBusy(false);
  if (!failed(r) && r.status === 'added') return onAdded(r, d, dnc);
  if (!failed(r) && r.status === 'exists') return onExists(r);
  const err = failed(r) ? r && r.error : 'Unexpected answer from the Tracker.';
  setResult(banner('bad', [h('b', {}, 'Not logged.'), sentence(err) || 'Unknown error.']));
}
function onAdded(r, d, dnc) {
  if (r.gid != null) S.gid = r.gid;
  const sticky = Object.fromEntries(STICKY.filter(k => d[k]).map(k => [k, d[k]]));
  S.sticky = sticky;
  chrome.storage.local.set({ sticky }).catch(() => {});
  S.auto = {};
  S.offer = null;
  renderOffer();
  S.draftMatch = null;
  setDraft(freshDraft(d));
  const lines = [h('b', {}, 'Logged to Tracker' + (r.row ? ', row ' + r.row : ''))];
  if (Array.isArray(r.skipped) && r.skipped.length) lines.push('Skipped (no such column in the sheet): ' + r.skipped.join(', '));
  if (dnc.length) lines.push('Note: ' + dnc.join(', ') + (dnc.length > 1 ? ' are' : ' is') + ' on your do-not-contact list.');
  setResult(banner('ok', lines, r.row ? openRowLink(r.gid != null ? r.gid : S.gid, r.row) : null));
  refreshStats();
  refreshSiteMatch();
}
function onExists(r) {
  if (r.gid != null) S.gid = r.gid;
  const m = normMatch(r.match) || {}, t = isTracker(m);
  const why = String(m.why || '').trim();
  const head = (t ? 'Already in Tracker' + (m.row ? ', row ' + m.row : '') : 'Already in the Sales Pipeline' + (m.row ? ', row ' + m.row : '')) +
    (why ? ' (' + (/^(same|matched)\b/i.test(why) ? why : 'same ' + why) + ')' : '');
  setResult(banner('warn', [h('b', {}, head), ...matchLines(m)], [
    t && m.row ? openRowLink(r.gid != null ? r.gid : S.gid, m.row) : null,
    h('button', { type: 'button', class: 'btn sm', id: 'logAnyway', title: 'Add a new row even though it looks like a duplicate', onclick: () => logDraft(true) }, 'Log anyway')
  ], { below: true }));
}

/* ---------------- Header: stats, settings ---------------- */
function renderStats(st) {
  const fresh = st && (!st.date || st.date === today());
  const n = fresh ? Number(st.logged) || 0 : 0, c = fresh ? Number(st.calls) || 0 : 0;
  $('#stats').textContent = n + ' logged · ' + plural(c, 'call', 'calls');
}
async function copyReport() {
  const { stats } = await chrome.storage.local.get('stats').catch(() => ({}));
  const s = statsReport(stats);
  const ok = await copyText(s);
  setResult(ok ? banner('ok', [h('b', {}, 'Numbers copied'), h('span', { class: 'ellipsis', id: 'copied', title: s }, s.split('\n')[0])]) : banner('bad', 'Could not copy to the clipboard.'), 4000);
}
async function refreshStats() {
  const r = await ask({ type: 'stats' }, 8000);
  if (!failed(r) && ('logged' in r || 'calls' in r)) renderStats(r);
}
function openSettings() {
  try { const p = chrome.runtime.openOptionsPage(); if (p && p.catch) p.catch(() => {}); } catch { /* ignore */ }
}
function renderSetup() {
  $('#setup').hidden = S.configured;
}

/* ---------------- Lists (Tracker dropdowns) ---------------- */
async function loadLists(meta) {
  if (meta && meta.lists) S.lists = meta.lists;
  renderFields(Object.keys(LIST_FIELDS));
  const at = meta && meta.at ? new Date(meta.at).getTime() : NaN;
  if (!S.configured || Date.now() - at < DAY_MS) return;
  const r = await ask({ type: 'meta', refresh: true }, 60000);
  if (failed(r) || !r.lists) return;
  S.lists = r.lists;
  if (r.gid != null) S.gid = r.gid;
  renderFields(Object.keys(LIST_FIELDS));
}

/* ---------------- Follow-ups due ---------------- */
const UI = new Map(); // per-item UI state, keyed so it survives list refreshes
const itemKey = it => [it.row, it.email || it.linkedin || it.company || it.person].join('|');
const ui = it => { const k = itemKey(it); if (!UI.has(k)) UI.set(k, {}); return UI.get(k); };
const isDue = it => !!ymd(it.next) && ymd(it.next) <= today() && !CLOSED_STAGES.includes(it.stage);

function updateDueCount() {
  const items = (S.configured && S.due && S.due.items) || [];
  const n = items.filter(it => !ui(it).done).length;
  $('#dueCount').textContent = n ? String(n) : '';
  $('#tabDue').title = n ? plural(n, 'follow-up', 'follow-ups') + ' due today or overdue' : 'Follow-ups due today and overdue';
}
function renderDueStatus() {
  const el = $('#dueStatus');
  let text = '';
  if (!S.configured) text = '';
  else if (S.dueState === 'loading') text = 'Refreshing…';
  else if (S.dueState === 'error' && S.due) text = 'Could not refresh · saved ' + clockText(S.due.at);
  else if (S.due && S.due.at) text = 'Updated ' + clockText(S.due.at);
  el.textContent = text;
  el.title = S.dueState === 'error' ? S.dueError : text;
  $('#dueRefresh').disabled = !S.configured || S.dueState === 'loading';
}
function renderDue() {
  const list = $('#dueList');
  const fkey = document.activeElement && list.contains(document.activeElement) ? document.activeElement.dataset.fkey : '';
  list.textContent = '';
  renderDueStatus();
  updateDueCount();
  if (!S.configured) {
    list.append(h('div', { class: 'empty' }, h('span', {}, 'Connect your Tracker in Settings to see the follow-ups due today.'), settingsButton('Open settings')));
    return;
  }
  const items = S.due && S.due.items;
  if (!items) {
    list.append(h('div', { class: 'empty' }, S.dueState === 'error'
      ? [banner('bad', [h('b', {}, 'Could not load follow-ups.'), sentence(S.dueError)]), h('button', { type: 'button', class: 'btn sm', onclick: refreshDue, title: 'Try again' }, 'Try again')]
      : h('span', {}, 'Loading follow-ups…')));
    return;
  }
  if (S.dueState === 'error') list.append(banner('warn', [h('b', {}, 'Could not refresh.'), sentence(S.dueError) + ' Showing the list saved at ' + clockText(S.due.at) + '.']));
  if (!items.length) { list.append(h('div', { class: 'empty', id: 'dueEmpty' }, 'Nothing due today')); return; }
  for (const it of items) list.append(dueItem(it));
  if (fkey) { const el = list.querySelector('[data-fkey="' + CSS.escape(fkey) + '"]'); if (el) el.focus(); }
}
function rerenderItem(it, focusSel) {
  const old = $('#dueList').querySelector('[data-key="' + CSS.escape(itemKey(it)) + '"]');
  if (!old) return;
  const fresh = dueItem(it);
  old.replaceWith(fresh);
  updateDueCount();
  if (focusSel) { const f = fresh.querySelector(focusSel); if (f) f.focus(); }
}
function outcomeTitle(o, it) {
  const n = o.cadence ? cadenceGap(S.settings.cadence, it && it.calls, o.days) : o.days;
  const days = o.days == null ? 'clears the next touch date' : 'next touch in ' + plural(n, 'business day', 'business days');
  return [o.stage ? 'Stage: ' + o.stage : 'Stage unchanged', days, o.inc ? '+1 ' + (o.inc === 'Call' ? 'call' : 'email/LinkedIn touch') : ''].filter(Boolean).join(' · ');
}
function dueItem(it) {
  const st = ui(it), key = itemKey(it), n = ymd(it.next), name = it.company || it.person || it.email || 'Row ' + it.row;
  const tz = zoneFor(it.city), hours = S.settings.callHours || DEFAULTS.callHours;
  const counts = [Number(it.calls) ? plural(Number(it.calls), 'call', 'calls') : '', Number(it.emails) ? plural(Number(it.emails), 'email/LinkedIn touch', 'email/LinkedIn touches') : ''].filter(Boolean);
  const good = tz ? inCallWindow(tz, hours) : false;
  const infoTitle = [it.stage || 'No stage', ...counts, tz ? localTime(tz) + ' in ' + it.city + (good ? ' (calling hours)' : ' (outside calling hours)') : ''].filter(Boolean).join(' · ');
  const info = h('span', { class: 'due-info ellipsis', title: infoTitle }, it.stage || 'No stage',
    tz ? [h('span', { class: 'sep' }, ' · '), h('span', { class: 'due-time ' + (good ? 'good' : 'off') }, localTime(tz))] : null);
  const gid = S.due && S.due.gid != null ? S.due.gid : S.gid;
  const act = (cond, href, ic, title, fkey) => cond
    ? h('a', { class: 'icon-btn', href, target: href.startsWith('tel:') ? null : '_blank', rel: 'noopener noreferrer', title, 'aria-label': title, dataset: { fkey: key + '|' + fkey } }, icon(ic))
    : h('span', { class: 'icon-btn', 'aria-disabled': 'true', 'aria-hidden': 'true' }, icon(ic));
  const li = safeHttp(it.linkedin), tel = String(it.phone || '').replace(/[^\d+]/g, '');
  const outBtn = h('button', { type: 'button', class: 'btn sm out', 'aria-expanded': String(!!st.open), title: 'Record the outcome of this touch', disabled: st.pending ? true : null,
    dataset: { fkey: key + '|out' }, onclick: () => { st.open = !st.open; st.askDate = false; rerenderItem(it, '.out'); } }, 'Outcome', icon('chevron'));
  const date = h('span', { class: 'due-date' + (n && n < today() ? ' overdue' : ''), title: n ? 'Next touch ' + dmy(n) + (n < today() ? ' (overdue)' : '') : 'No next touch date' }, n ? dm(n) : '—');
  const el = h('div', { class: 'due-item' + (st.done ? ' done' : ''), dataset: { key, row: it.row } },
    h('div', { class: 'due-l1' },
      h('span', { class: 'due-co ellipsis', title: name }, name),
      h('span', { class: 'due-person ellipsis', title: [it.person, it.designation].filter(Boolean).join(', ') }, it.company && it.person ? it.person + (it.designation ? ', ' + it.designation : '') : ''),
      h('span', { class: 'due-acts' },
        act(!!it.email, 'https://mail.google.com/mail/?view=cm&fs=1&to=' + encodeURIComponent(String(it.email || '').trim()), 'mail', 'Email ' + (it.email || '') + ' in Gmail', 'mail'),
        act(!!li, li, 'linkedin', 'Open LinkedIn profile', 'li'),
        act(!!tel, 'tel:' + tel, 'phone', 'Call ' + (it.phone || ''), 'tel'),
        act(it.row != null && it.row !== '', rowUrl(gid, it.row), 'open', 'Open row ' + it.row + ' in the Tracker', 'row'))),
    h('div', { class: 'due-l2' }, info, date, outBtn));
  if (st.open && !st.askDate) {
    el.append(h('div', { class: 'outcomes', role: 'group', 'aria-label': 'Outcome for ' + name },
      OUTCOMES.map(o => h('button', { type: 'button', class: 'btn sm', title: outcomeTitle(o, it), dataset: { outcome: o.id, fkey: key + '|o-' + o.id }, disabled: st.pending ? true : null,
        onclick: () => (o.id === 'booked' ? (st.askDate = true, rerenderItem(it, 'input[type=date]')) : sendOutcome(it, o, '')) }, o.label))));
  }
  if (st.open && st.askDate) {
    const date = h('input', { type: 'date', 'aria-label': 'Meeting date (optional)', min: today(), dataset: { fkey: key + '|date' } });
    const booked = OUTCOMES.find(o => o.id === 'booked');
    el.append(h('div', { class: 'askdate' },
      h('label', { class: 'field' }, 'Meeting date (optional)', date),
      h('button', { type: 'button', class: 'btn sm primary', title: 'Save Meeting booked', disabled: st.pending ? true : null, onclick: () => sendOutcome(it, booked, date.value) }, 'Save'),
      h('button', { type: 'button', class: 'btn sm ghost', title: 'Back to outcomes', onclick: () => { st.askDate = false; rerenderItem(it, '[data-outcome=booked]'); } }, 'Cancel')));
  }
  if (st.note) el.append(h('div', { class: 'due-note ' + (st.noteKind || ''), role: st.noteKind === 'bad' ? 'alert' : null }, st.noteKind === 'ok' ? icon('check') : null, h('span', {}, st.note)));
  return el;
}
async function sendOutcome(it, o, meetingDate) {
  const st = ui(it);
  if (st.pending) return;
  const oldKey = itemKey(it);
  st.pending = true;
  st.note = 'Saving ' + o.label.toLowerCase() + '…';
  st.noteKind = '';
  rerenderItem(it);
  const r = await ask({ type: 'update', item: { ...it }, outcome: o.id, meetingDate: meetingDate || '' }, 60000);
  st.pending = false;
  if (!failed(r)) {
    if (r.stage) it.stage = r.stage;
    if ('next' in r) it.next = r.next || '';
    if (r.row) it.row = r.row;
    if (r.calls != null) it.calls = r.calls;
    if (r.emails != null) it.emails = r.emails;
    UI.set(itemKey(it), st); // the row number (and so the key) may have changed
    st.done = !isDue(it);
    st.open = false;
    st.askDate = false;
    st.noteKind = 'ok';
    st.note = o.label + ' saved' + (ymd(it.next) ? ' · next touch ' + dm(it.next) : o.days == null ? ' · next touch cleared' : '') +
      (o.id === 'booked' && meetingDate ? ' · meeting ' + dm(meetingDate) : '');
    if (o.inc === 'Call') refreshStats();
  } else {
    st.noteKind = 'bad';
    st.note = 'Not saved: ' + (sentence(r && r.error) || 'unknown error.');
  }
  const old = $('#dueList').querySelector('[data-key="' + CSS.escape(oldKey) + '"]');
  if (!old) { renderDue(); return; }
  const fresh = dueItem(it);
  const lostFocus = !document.activeElement || document.activeElement === document.body || old.contains(document.activeElement);
  old.replaceWith(fresh);
  updateDueCount();
  if (lostFocus) { const f = fresh.querySelector('.out'); if (f) f.focus({ preventScroll: true }); }
}
async function refreshDue() {
  if (!S.configured) { renderDue(); return; }
  S.dueState = 'loading';
  renderDueStatus();
  const r = await ask({ type: 'due', refresh: true }, 60000);
  if (!failed(r) && Array.isArray(r.items)) {
    // Items updated here a moment ago keep their local state even if this answer was computed before.
    const local = new Map(((S.due && S.due.items) || []).filter(it => ui(it).done).map(it => [itemKey(it), it]));
    const items = r.items.map(it => local.get(itemKey(it)) || it);
    S.due = { items, gid: r.gid != null ? r.gid : S.due && S.due.gid, at: r.at || Date.now() };
    if (S.gid == null && r.gid != null) S.gid = r.gid;
    S.dueState = 'done';
  } else {
    S.dueState = 'error';
    S.dueError = (r && r.error) || 'Unknown error.';
  }
  renderDue();
}

/* ---------------- Views ---------------- */
function showView(v) {
  if (S.view === v) return;
  S.scroll[S.view] = $('#main').scrollTop;
  S.view = v;
  const p = v === 'prospect';
  $('#tabProspect').setAttribute('aria-selected', String(p));
  $('#tabDue').setAttribute('aria-selected', String(!p));
  $('#tabProspect').tabIndex = p ? 0 : -1;
  $('#tabDue').tabIndex = p ? -1 : 0;
  $('#viewProspect').hidden = !p;
  $('#viewDue').hidden = p;
  $('#footer').hidden = !p;
  $('#main').scrollTop = S.scroll[v] || 0;
}
// On a tab without a website, an empty draft and follow-ups waiting, start on the follow-ups.
function maybeStartOnDue() {
  if (S.touchedView || !S.ctx || S.ctx.host || hasContent(S.draft)) return;
  if (S.configured && S.due && (S.due.items || []).some(it => !ui(it).done)) showView('due');
}

/* ---------------- Wiring ---------------- */
function wire() {
  for (const el of $$('[data-icon]')) el.prepend(icon(el.dataset.icon));
  for (const el of $$('[data-k]')) {
    el.addEventListener('input', () => onField(el, el.tagName === 'SELECT'));
    el.addEventListener('change', () => onField(el, true));
  }
  for (const b of $$('[data-next]')) {
    b.addEventListener('click', () => {
      const n = b.dataset.next;
      let v;
      if (n === '1w') { const d = new Date(); d.setDate(d.getDate() + 7); v = today(d); } else v = addBusinessDays(parseInt(n, 10));
      fieldEl('next').value = v;
      onField(fieldEl('next'), true);
    });
  }
  $('#settings').addEventListener('click', openSettings);
  $('#stats').addEventListener('click', copyReport);
  $('#setupBtn').addEventListener('click', openSettings);
  $('#log').addEventListener('click', () => logDraft(false));
  $('#copy').addEventListener('click', copySummary);
  $('#clear').addEventListener('click', clearDraft);
  $('#dueRefresh').addEventListener('click', refreshDue);
  $('#tabProspect').addEventListener('click', () => { S.touchedView = true; showView('prospect'); });
  $('#tabDue').addEventListener('click', () => { S.touchedView = true; showView('due'); });
  $('.tabs').addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    S.touchedView = true;
    showView(S.view === 'prospect' ? 'due' : 'prospect');
    (S.view === 'prospect' ? $('#tabProspect') : $('#tabDue')).focus();
  });
  document.addEventListener('keydown', e => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.shiftKey && !e.altKey && e.key === 'Enter') { e.preventDefault(); logDraft(false); }
    else if (mod && e.shiftKey && !e.altKey && (e.code === 'KeyC' || e.key.toLowerCase() === 'c')) { e.preventDefault(); copySummary(); }
  });
  // Save before the popup closes.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSave(); });
  window.addEventListener('pagehide', flushSave);
  chrome.storage.onChanged.addListener(onStorage);
  setInterval(renderClock, 30000);
}
// Other parts of Prospector (Gmail "add sender", quick-log, settings) may change storage while we are open.
function onStorage(changes, area) {
  if (area === 'local' && changes.draft) {
    const nv = changes.draft.newValue, key = canon(nv || {});
    if (saveTimer || recentWrites.includes(key) || key === canon(S.draft)) return;
    S.draft = draftFrom(nv);
    renderFields();
    draftChanged(ALL_KEYS);
  }
  if (area === 'local' && changes.stats) renderStats(changes.stats.newValue);
  if (area === 'local' && changes.sticky) S.sticky = changes.sticky.newValue || {};
  if (area === 'sync') {
    for (const [k, c] of Object.entries(changes)) if (k in DEFAULTS) S.settings[k] = c.newValue === undefined ? DEFAULTS[k] : c.newValue;
    const was = S.configured;
    S.configured = !!String(S.settings.endpoint || '').trim();
    renderSetup();
    renderClock();
    renderDraftDnc();
    if (was !== S.configured) { renderDue(); if (S.configured) refreshDue(); }
  }
}

async function activeTabId() {
  try { const [t] = await chrome.tabs.query({ active: true, currentWindow: true }); return t ? t.id : null; } catch { return null; }
}

async function init() {
  wire();
  const param = new URLSearchParams(location.search).get('tab');
  const [settings, local, tabId] = await Promise.all([
    getSettings().catch(() => ({ ...DEFAULTS })),
    chrome.storage.local.get(['draft', 'sticky', 'meta', 'due', 'stats']).catch(() => ({})),
    param && /^\d+$/.test(param) ? Number(param) : activeTabId()
  ]);
  S.settings = { ...DEFAULTS, ...settings };
  S.configured = !!String(S.settings.endpoint || '').trim();
  S.tabId = tabId;
  S.sticky = local.sticky || {};
  S.gid = (local.meta && local.meta.gid != null ? local.meta.gid : local.due && local.due.gid != null ? local.due.gid : null);
  renderSetup();
  renderStats(local.stats);
  refreshStats();

  S.draft = draftFrom(local.draft);
  if (local.meta && local.meta.lists) S.lists = local.meta.lists;
  renderFields();
  renderClock();
  renderDraftDnc();
  renderSiteHint();

  if (S.configured && local.due && Array.isArray(local.due.items)) S.due = { items: local.due.items, gid: local.due.gid, at: local.due.at };
  renderDue();

  loadContext();
  loadLists(local.meta);
  refreshDue();
}

init().catch(e => {
  setResult(banner('bad', [h('b', {}, 'Prospector could not start.'), friendly(e)]));
});
