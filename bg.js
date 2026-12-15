// Prospector background service worker (MV3, classic). Owns network-based platform detection, the toolbar badge,
// page context and enrichment, the Apps Script client, the local Tracker/Pipeline index, the due list, alarms,
// quick-log, notifications and today's counters. Contracts: ARCHITECTURE.md. Helpers: shared.js.
importScripts('shared.js');

/* ---------------- Constants and state ---------------- */
const local = chrome.storage.local, session = chrome.storage.session;
// Badge colours are the ui/base.css tokens --bad, --info, --ok, --warn (light theme values).
const COLOR = { dnc: '#c62828', known: '#0b6bcb', shop: '#1a7f37', store: '#9a6700' };
const NO_ENDPOINT = 'Connect your Tracker in Settings first.';
const NOT_JSON = 'The Apps Script replied with a web page instead of data. Check the deployment allows "Anyone" and the URL ends in /exec.';
const HOUR = 36e5, DAY = 24 * HOUR, MAX_SITES = 3000;
const CONTACT_PATHS = ['/pages/contact', '/contact', '/contact-us'];
let apiTimeout = 25000;      // ms; a let so tests can shorten it
let settingsP = null;        // cached getSettings() promise, dropped on every sync change
let sites = null;            // {host: {p, k, h[]}} detection results, mirrored to storage.session
let idx;                     // local index {at, map}; undefined = not loaded yet, null = none stored
const tabHosts = new Map();  // tabId -> host of the tab's committed URL

/* ---------------- Listeners: registered synchronously so every event can wake the worker ---------------- */
chrome.webRequest.onBeforeRequest.addListener(onRequest, { urls: VENDORS.flatMap(v => v.p) });
chrome.tabs.onUpdated.addListener(onTabUpdated);
chrome.tabs.onRemoved.addListener(tabId => { tabHosts.delete(tabId); });
chrome.tabs.onReplaced.addListener((added, removed) => { tabHosts.delete(removed); badgeSoon(added); });
chrome.runtime.onMessage.addListener(onMessage);
chrome.runtime.onInstalled.addListener(onInstalled);
chrome.runtime.onStartup.addListener(() => { scheduleDue(); warmUp(); });
chrome.alarms.onAlarm.addListener(onAlarm);
chrome.notifications.onClicked.addListener(onNotificationClick);
chrome.commands.onCommand.addListener((command, tab) => { if (command === 'quick-log') quickLog(tab); });
chrome.storage.onChanged.addListener(onStorageChanged);

/* ---------------- Small utilities ---------------- */
const settings = () => settingsP || (settingsP = getSettings());
let queue = Promise.resolve();
// Storage read-modify-write steps run one at a time. Never call serial() from inside a serial step.
function serial(fn) { const p = queue.then(fn); queue = p.catch(() => {}); return p; }
// Read local[key], let fn return the new value (undefined = leave it), write it back.
const mutate = (key, fn) => serial(async () => {
  const next = fn((await local.get(key))[key]);
  if (next !== undefined) await local.set({ [key]: next });
  return next;
});
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('timeout')), ms))]);
const sameDay = at => !!at && today(new Date(at)) === today();
const str = v => (v == null ? '' : String(v).trim());
const errorText = e => 'Something went wrong in Prospector (' + ((e && e.message) || String(e)) + ').';
const activeTab = async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];

/* ---------------- Detection (network signals only; the filter keeps other requests away) ---------------- */
async function onRequest(d) {
  if (d.tabId < 0) return;
  const v = vendorFor(d.url);
  if (!v) return;
  let host = d.type === 'main_frame' ? hostname(d.url) : d.frameId === 0 && d.initiator ? hostname(d.initiator) : '';
  if (!host) host = await hostOfTab(d.tabId);
  if (!host) return;
  if (!sites) await sitesReady;
  const s = sites[host] || (sites[host] = { p: '', k: '', h: [] });
  if (!addSignal(s, v)) return;
  saveSitesSoon();
  badgeSoon(d.tabId);
  for (const [id, h] of tabHosts) if (h === host && id !== d.tabId) badgeSoon(id);
}

async function hostOfTab(tabId) {
  if (tabHosts.has(tabId)) return tabHosts.get(tabId);
  try { return hostname((await chrome.tabs.get(tabId)).url || ''); } catch { return ''; }
}

let saveTimer = 0;
function saveSitesSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const hosts = Object.keys(sites);
    hosts.slice(0, Math.max(0, hosts.length - MAX_SITES)).forEach(h => delete sites[h]); // oldest first
    session.set({ sites }).catch(() => {});
  }, 500);
}

function onTabUpdated(tabId, info) {
  if (info.url !== undefined) tabHosts.set(tabId, hostname(info.url));
  if (info.url !== undefined || info.status === 'complete') badgeSoon(tabId);
}

/* ---------------- Badge and tooltip ---------------- */
const badgeTimers = new Map();
function badgeSoon(tabId) {
  clearTimeout(badgeTimers.get(tabId));
  badgeTimers.set(tabId, setTimeout(() => { badgeTimers.delete(tabId); badgeTab(tabId); }, 50));
}

async function badgeTab(tabId, url) {
  try {
    if (url === undefined) url = (await chrome.tabs.get(tabId)).url || '';
    const host = hostname(url);
    tabHosts.set(tabId, host);
    const b = await badgeFor(host);
    const a = chrome.action;
    await Promise.all([
      a.setBadgeText({ tabId, text: b.text }),
      b.color && a.setBadgeBackgroundColor({ tabId, color: b.color }),
      b.color && a.setBadgeTextColor && a.setBadgeTextColor({ tabId, color: '#ffffff' }),
      a.setTitle({ tabId, title: b.title })
    ]);
  } catch { /* the tab closed or is not a normal tab */ }
}

// Priority: DNC red ! > in Tracker/Pipeline blue (✓ store, • otherwise) > Shopify green ✓ > other store amber ✓ > none.
async function badgeFor(host) {
  const s = await settings();
  if (!s.autoscan || !host) return { text: '', color: null, title: 'Prospector' };
  if (!sites) await sitesReady;
  const site = sites[host] || {};
  const m = await lookupKeys(keysFor({ site: host }));
  const dnc = dncHit(s.dnc, host);
  const store = site.k === 'shop' || site.k === 'store';
  const title = ['Prospector',
    dnc && 'Do not contact',
    site.k && fitOf(site).label,
    site.h && site.h.length && 'Helpdesk: ' + site.h.join(', '),
    m && 'In ' + (m.sheet || 'Tracker') + ': ' + ([m.owner, m.stage].filter(Boolean).join(' · ') || 'row ' + m.row)
  ].filter(Boolean).join('\n');
  const [text, color] = dnc ? ['!', COLOR.dnc] : m ? [store ? '✓' : '•', COLOR.known]
    : site.k === 'shop' ? ['✓', COLOR.shop] : site.k === 'store' ? ['✓', COLOR.store] : ['', null];
  return { text, color, title };
}

// Re-apply the badge on every tab passing filter (all tabs by default).
async function rebadge(filter = () => true) {
  let tabs = [];
  try { tabs = await chrome.tabs.query({}); } catch { /* none */ }
  await Promise.all(tabs.filter(filter).map(t => badgeTab(t.id, t.url || '')));
}
let rebadgeTimer = 0;
function rebadgeSoon() { clearTimeout(rebadgeTimer); rebadgeTimer = setTimeout(() => rebadge(), 100); }

/* ---------------- Messages ---------------- */
const HANDLERS = {
  context: m => pageContext(m.tabId),
  enrich: m => enrich(m),
  log: m => logDraft(m),
  meta: m => getMeta(m),
  due: m => getDue(m),
  update: m => updateRow(m),
  lookup: async m => { const keys = keysFor((m && m.draft) || {}); return { ok: true, match: await lookupKeys(keys), team: await teamFor(keys) }; },
  index: m => getIndexInfo(m),
  dnc: m => addDnc(m),
  stats: () => getStats()
};
const EXT_ORIGIN = chrome.runtime.getURL('');
function onMessage(msg, sender, reply) {
  // Only the extension's own pages (popup, settings, bulk check) may ask; content scripts may not.
  if (!sender || sender.id !== chrome.runtime.id || !String(sender.url || '').startsWith(EXT_ORIGIN)) return false;
  const fn = msg && Object.prototype.hasOwnProperty.call(HANDLERS, msg.type) ? HANDLERS[msg.type] : null;
  if (!fn) { reply({ ok: false, error: 'Prospector does not understand that request.' }); return false; }
  Promise.resolve().then(() => fn(msg, sender))
    .then(r => reply(r && typeof r === 'object' ? r : { ok: true }), e => reply({ ok: false, error: errorText(e) }));
  return true; // reply asynchronously
}

/* ---------------- Context: what the tab shows ---------------- */
async function pageContext(tabId) {
  let tab = null;
  try { tab = tabId != null ? await chrome.tabs.get(+tabId) : await activeTab(); } catch { /* closed */ }
  const url = (tab && tab.url) || '';
  const host = hostname(url);
  if (!host) return { host: '' };
  const [s, info] = await Promise.all([settings(), pageInfo(tab.id), sitesReady]);
  const rec = sites[host] || {};
  const site = { p: rec.p || '', k: rec.k || '', h: [...(rec.h || [])] };
  if (info && Array.isArray(info.res)) {
    let added = false;
    for (const u of info.res) { const v = typeof u === 'string' && vendorFor(u); if (v && addSignal(site, v)) added = true; }
    if (added) {
      const r = sites[host] || (sites[host] = { p: '', k: '', h: [] });
      r.p = site.p; r.k = site.k; r.h = [...site.h];
      saveSitesSoon(); badgeSoon(tab.id);
    }
  }
  const page = pageFrom(info, host);
  const keys = page.kind === 'linkedin' ? keysFor({ linkedin: page.linkedin }) : keysFor({ site: host });
  return {
    host, origin: new URL(url).origin, url, site, fit: fitOf(site), dnc: dncHit(s.dnc, host), page,
    match: await lookupKeys(keys), notes: notesFor(s.notes, site.h)
  };
}

async function pageInfo(tabId) {
  try {
    const run = chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', injectImmediately: true, func: scrapePage });
    const [r] = await withTimeout(run, 5000);
    return r && r.result && typeof r.result === 'object' ? r.result : null;
  } catch { return null; } // chrome:// pages, the Web Store, error pages, closed tabs
}

// Runs inside the page (isolated world): plain values only.
function scrapePage() {
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
  const q = s => document.querySelector(s);
  const links = [...document.querySelectorAll('a[href^="mailto:" i], a[href^="tel:" i]')].slice(0, 50).map(a => a.getAttribute('href'));
  const lines = el => String((el && el.innerText) || '').split('\n').map(s => clean(s).slice(0, 300)).filter(Boolean).slice(0, 80);
  let li = null;
  if (/(^|\.)linkedin\.com$/i.test(location.hostname) && /^\/in\//i.test(location.pathname)) {
    // Top card: climb from the name until the block holds "Contact info" (or reaches <main>).
    const main = q('main') || document.body;
    let card = q('main h1') || q('h1');
    while (card && card !== main && card.parentElement && !/\bcontact info\b/i.test(card.innerText || '')) card = card.parentElement;
    const anchor = document.getElementById('experience');
    const exp = (anchor && anchor.closest('section')) ||
      [...document.querySelectorAll('main section')].slice(0, 40).find(s => /^experience/i.test(clean((s.querySelector('h2') || {}).textContent)));
    const cur = q('[aria-label*="current company" i]');
    li = { card: lines(card), exp: lines(exp).slice(0, 40), cur: cur ? cur.getAttribute('aria-label') : '',
      desc: ((q('meta[name="description"]') || {}).content || '').slice(0, 500) };
  }
  return {
    url: location.href,
    title: document.title,
    og: ((q('meta[property="og:site_name"]') || {}).content || '').trim(),
    h1: clean((q('main h1') || q('h1') || {}).textContent),
    headline: clean((q('main .text-body-medium') || {}).textContent),
    li,
    text: links.join(' ') + ' ' + String((document.body && document.body.innerText) || '').slice(0, 100000),
    // URLs the page loaded: a fallback when the network listener saw nothing (tab open before install,
    // requests made by the store's own service worker, or a missed race).
    res: [...new Set([...performance.getEntriesByType('resource').map(e => e.name), ...[...document.scripts].map(s => s.src)])].filter(Boolean).slice(0, 500)
  };
}

function pageFrom(info, host) {
  if (!info) return { kind: 'other' };
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
    const m = String(info.url || '').match(/^https?:\/\/[^/]+\/in\/([^/?#]+)/i);
    if (!m) return { kind: 'other' };
    const person = (info.h1 || String(info.title || '').split('|')[0].replace(/^\s*\(\d+\)\s*/, '').trim()).slice(0, 100);
    const pr = liProfile({ person, headline: info.headline, ...(info.li || {}) });
    return { kind: 'linkedin', person, designation: pr.designation, company: pr.company, city: pr.city, linkedin: 'https://www.linkedin.com/in/' + m[1] + '/' };
  }
  const c = contactsFrom(info.text);
  return { kind: 'site', company: companyFrom(info.title, info.og, host), emails: c.emails, phones: c.phones };
}

// Lines "Name: text" of the notes setting whose Name is a detected helpdesk (case-insensitive).
function notesFor(notes, helpdesks) {
  const res = helpdesks.map(h => new RegExp('^' + h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*:', 'i'));
  return String(notes || '').split('\n').map(l => l.trim()).filter(l => l && res.some(r => r.test(l)));
}

/* ---------------- Enrich: Shopify /meta.json and contact pages (cached per host for the session) ---------------- */
async function enrich({ host, origin, needContacts } = {}) {
  let o;
  try { o = new URL(origin || 'https://' + host); } catch { return { shop: null, more: null }; }
  host = hostname(o.href);
  if (!host) return { shop: null, more: null };
  if (!sites) await sitesReady;
  const key = 'x:' + host, c = (await session.get(key))[key] || {}, jobs = [];
  if (!('shop' in c) && (sites[host] || {}).k === 'shop') jobs.push(shopMeta(o.origin).then(v => { c.shop = v; }));
  if (needContacts && !('more' in c)) jobs.push(contactPages(o.origin).then(v => { c.more = v; }));
  if (jobs.length) { await Promise.all(jobs); await session.set({ [key]: c }); }
  return { shop: c.shop || null, more: c.more || null };
}

async function shopMeta(origin) {
  try {
    const r = await fetch(origin + '/meta.json', { credentials: 'omit', signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    const j = JSON.parse(await readCapped(r, 65536));
    if (!j || typeof j !== 'object') return null;
    const n = j.published_products_count;
    const v = { name: str(j.name), city: [str(j.city), str(j.province)].filter(Boolean).join(', '), country: str(j.country), products: n == null || n === '' || isNaN(n) ? null : +n };
    return v.name || v.city || v.country || v.products != null ? v : null;
  } catch { return null; }
}

async function contactPages(origin) {
  for (const p of CONTACT_PATHS) {
    try {
      const r = await fetch(origin + p, { credentials: 'omit', signal: AbortSignal.timeout(5000) });
      if (!r.ok) continue;
      const c = contactsFrom(htmlText(await readCapped(r, 1e6)));
      if (c.emails.length || c.phones.length) return c;
    } catch { /* try the next page */ }
  }
  return null;
}

/* ---------------- Apps Script client ---------------- */
async function api(action, payload = {}) {
  const s = await settings();
  if (!str(s.endpoint)) return { ok: false, error: NO_ENDPOINT };
  if (!endpointOk(str(s.endpoint))) return { ok: false, error: 'The Tracker address in Settings is not an Apps Script web app URL ending in /exec.' };
  const timeoutMsg = 'The Tracker did not answer within ' + Math.round(apiTimeout / 1000) + ' seconds. Try again in a minute.';
  let res, text;
  try {
    res = await fetch(str(s.endpoint), {
      method: 'POST', redirect: 'follow', credentials: 'omit', signal: AbortSignal.timeout(apiTimeout),
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // a simple request: no CORS preflight
      body: JSON.stringify({ token: s.token, action, ...payload })
    });
    text = await res.text();
  } catch (e) {
    return { ok: false, error: e && e.name === 'TimeoutError' ? timeoutMsg : "Couldn't reach the Tracker. Check your internet connection and the web app URL in Settings." };
  }
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: NOT_JSON };
  return data;
}

/* ---------------- Log a draft ---------------- */
async function logDraft({ draft, force, quiet } = {}) {
  if (!draft || typeof draft !== 'object') return { ok: false, error: 'There is no draft to log.' };
  if (!['company', 'person', 'email', 'linkedin', 'site'].some(k => str(draft[k]))) return { ok: false, error: 'Add a company or a person before logging.' };
  const s = await settings();
  const row = toRow(draft, s);
  const r = await api('log', { row, force: !!force });
  const name = str(draft.company) || str(draft.person) || str(draft.site);
  if (r.ok && r.status === 'added') {
    await bump('logged');
    if (str(draft.email)) await mergePeople([[draft.email, draft.person, draft.company]]);
    const keys = keysFor(draft);
    await addToIndex(keys, ['Tracker', r.row, s.owner, row['Lead Stage'], str(draft.next), str(draft.person), str(draft.company)]);
    await rebadge(t => t.active || keys.includes('d:' + hostname(t.url || '')));
    if (!quiet) notify(rowId(r.gid, r.row), 'Logged to Tracker', [name, 'row ' + r.row].filter(Boolean).join(' · '));
  } else if (r.ok && r.status === 'exists' && !quiet) {
    const m = r.match || {};
    const inTracker = !m.sheet || m.sheet === 'Tracker';
    notify(inTracker ? rowId(r.gid, m.row) : 'exists', 'Already in ' + (m.sheet || 'Tracker'),
      [m.owner, m.stage].filter(Boolean).join(' · ') || str(m.company) || str(m.person) || name);
  }
  return r;
}

/* ---------------- Due list and outcomes ---------------- */
async function getDue({ refresh } = {}) {
  const [{ due: c }, s] = await Promise.all([local.get('due'), settings()]);
  const cached = c && { items: Array.isArray(c.items) ? c.items : [], gid: c.gid ?? null, at: c.at || 0 };
  // Cached copy unless asked to refresh; yesterday's copy is refreshed when a Tracker is connected.
  if (!refresh && cached && (sameDay(cached.at) || !str(s.endpoint))) return { ok: true, ...cached, ...(sameDay(cached.at) ? {} : { stale: true }) };
  const r = await refreshDue();
  if (r.ok || !cached) return r;
  return refresh ? { ok: false, error: r.error, ...cached } : { ok: true, stale: true, error: r.error, ...cached };
}

async function refreshDue() {
  const s = await settings();
  const r = await api('due', { owner: s.owner });
  if (!r.ok) return r;
  const v = { items: Array.isArray(r.items) ? r.items : [], gid: r.gid ?? null, at: Date.now() };
  await serial(() => local.set({ due: v }));
  if (Array.isArray(r.people)) await mergePeople(r.people);
  return { ok: true, ...v };
}

async function updateRow({ item, outcome, meetingDate } = {}) {
  const o = OUTCOMES.find(x => x.id === outcome);
  if (!o) return { ok: false, error: 'Pick an outcome first.' };
  if (!item || !item.row) return { ok: false, error: 'This follow-up has no Tracker row to update.' };
  let md = '';
  if (o.id === 'booked' && str(meetingDate)) {
    md = ymdOf(meetingDate);
    if (!md) return { ok: false, error: 'The meeting date should look like 2026-12-18.' };
  }
  const s = await settings();
  const set = {};
  if (o.stage) set['Lead Stage'] = o.stage;
  set['Next Touch Date'] = o.days === null ? '' : addBusinessDays(o.cadence ? cadenceGap(s.cadence, item.calls, o.days) : o.days);
  if (md) set['Meeting Date'] = md;
  const note = o.label + (md ? ' for ' + ddmm(md) : '');
  const r = await api('update', {
    row: item.row, key: { email: str(item.email), company: str(item.company), linkedin: str(item.linkedin) },
    owner: s.owner, set, inc: o.inc, note
  });
  if (!r.ok) return r;
  const next = set['Next Touch Date'], stage = o.stage || r.stage || item.stage || '';
  const drop = !next || next > today() || CLOSED_STAGES.includes(stage);
  await mutate('due', c => c && Array.isArray(c.items) ? {
    ...c,
    items: c.items.flatMap(it => String(it.row) !== String(item.row) ? [it] : drop ? [] :
      [{ ...it, stage, next, ...(r.calls != null && { calls: r.calls }), ...(r.emails != null && { emails: r.emails }) }])
  } : undefined);
  if (o.counts && o.counts.length) await bump(o.counts, o.counts.includes('calls') ? personKey(item) : '');
  return r;
}

// "2026-12-18" or "18/12/2026" -> "2026-12-18"; '' when not a real date.
function ymdOf(v) {
  const s = str(v);
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s), y, mo, d;
  if (m) [, y, mo, d] = m;
  else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) [, d, mo, y] = m;
  else return '';
  const t = new Date(+y, +mo - 1, +d);
  return t.getFullYear() === +y && t.getMonth() === +mo - 1 && t.getDate() === +d ? today(t) : '';
}

/* ---------------- Meta (dropdown lists, cached 24 h) ---------------- */
async function getMeta({ refresh } = {}) {
  const { meta: c } = await local.get('meta');
  if (!refresh && c && c.lists && Date.now() - (c.at || 0) < DAY) return { ok: true, lists: c.lists, gid: c.gid ?? null };
  const r = await api('meta', {});
  if (r.ok && r.lists && typeof r.lists === 'object') {
    const v = { lists: r.lists, gid: r.gid ?? null, at: Date.now(), ...(r.headers && { headers: r.headers }) };
    await serial(() => local.set({ meta: v }));
    return { ok: true, lists: v.lists, gid: v.gid, ...(r.headers && { headers: r.headers }) };
  }
  const error = r.ok ? 'The Tracker sent its dropdown lists in an unexpected format.' : r.error;
  if (c && c.lists && !refresh) return { ok: true, stale: true, error, lists: c.lists, gid: c.gid ?? null };
  return { ok: false, error, lists: (c && c.lists) || FALLBACK_LISTS, gid: c ? c.gid ?? null : null };
}

/* ---------------- Local index of Tracker + Pipeline keys ---------------- */
async function getIndex() {
  if (idx === undefined) {
    const { index } = await local.get('index');
    if (idx === undefined) idx = index && index.map ? index : null;
  }
  return idx;
}
const KEY_ORDER = { e: 0, l: 1, d: 2, c: 3 }; // same order as the backend's dedup
const WHY = { e: 'same email', l: 'same LinkedIn', d: 'same domain', c: 'same company name' };
// First index hit for these keys -> {sheet, row, owner, stage, next, person, company, why, key} or null.
async function lookupKeys(keys) {
  if (!keys || !keys.length) return null;
  const i = await getIndex();
  const map = (i && i.map) || {};
  const k = keys.slice().sort((a, b) => (KEY_ORDER[a[0]] ?? 9) - (KEY_ORDER[b[0]] ?? 9)).find(x => Array.isArray(map[x]));
  if (!k) return null;
  const [sheet, row, owner, stage, next, person, company] = map[k];
  return { sheet, row, owner, stage, next, person, company, why: WHY[k[0]] || '', key: k };
}
// One key, several rows: a Pipeline deal beats a Tracker row; otherwise the newest (highest) row wins.
const better = (a, b) => (a[0] === 'Pipeline') !== (b[0] === 'Pipeline') ? a[0] === 'Pipeline' : (+a[1] || 0) > (+b[1] || 0);
const countRows = map => new Set(Object.values(map).map(v => v[0] + ':' + v[1])).size;

// Everyone logged at one company, for multi-threading. index.team = {company or domain key: [[sheet, row, owner,
// stage, person]]}, kept only for keys with two rows or more (most companies have one row; the map already has it).
const TEAM_KEY = /^[cd]:/, TEAM_MAX = 15;
const rowOf = v => v[0] + ':' + v[1];
const member = v => [v[0], v[1], v[2], v[3], v[5]]; // index entry -> team entry
function teamAdd(team, k, t) {
  const list = team[k] || (team[k] = []);
  if (list.length < TEAM_MAX && !list.some(x => rowOf(x) === rowOf(t))) list.push(t);
}
// Rows at the company these keys point to -> [{sheet, row, owner, stage, person}], newest first.
async function teamFor(keys) {
  const i = await getIndex();
  if (!i || !keys) return [];
  const out = new Map();
  for (const k of keys.filter(x => TEAM_KEY.test(x))) {
    const list = (i.team && i.team[k]) || (i.map[k] ? [member(i.map[k])] : []);
    for (const t of list) if (!out.has(rowOf(t))) out.set(rowOf(t), { sheet: t[0], row: t[1], owner: t[2], stage: t[3], person: t[4] });
  }
  return [...out.values()].sort((a, b) => (+b.row || 0) - (+a.row || 0)).slice(0, TEAM_MAX);
}

async function refreshIndex() {
  const r = await api('index', {});
  if (!r.ok) return r;
  if (!Array.isArray(r.entries)) return { ok: false, error: 'The Tracker sent its index in an unexpected format.' };
  const map = {}, all = {}, team = {};
  for (const e of r.entries) {
    if (!Array.isArray(e) || typeof e[0] !== 'string' || !e[0]) continue;
    const v = e.slice(1, 8), cur = map[e[0]];
    if (!cur || better(v, cur)) map[e[0]] = v;
    if (TEAM_KEY.test(e[0])) teamAdd(all, e[0], member(v));
  }
  for (const [k, list] of Object.entries(all)) if (list.length > 1) team[k] = list;
  const v = { at: Date.now(), map, team };
  await serial(async () => { idx = v; await local.set({ index: v }); });
  return { ok: true, count: countRows(map), keys: Object.keys(map).length, at: v.at };
}

async function getIndexInfo({ refresh } = {}) {
  if (!refresh) {
    const i = await getIndex();
    if (i) return { ok: true, count: countRows(i.map), keys: Object.keys(i.map).length, at: i.at || 0 };
  }
  return refreshIndex();
}

const addToIndex = (keys, entry) => keys.length && serial(async () => {
  const i = (await getIndex()) || { at: 0, map: {} };
  for (const k of keys) {
    const cur = i.map[k];
    if (TEAM_KEY.test(k) && cur && rowOf(cur) !== rowOf(entry)) {
      i.team = i.team || {};
      if (!i.team[k]) teamAdd(i.team, k, member(cur));
      teamAdd(i.team, k, member(entry));
    }
    if (!cur || better(entry, cur)) i.map[k] = entry;
  }
  idx = i;
  await local.set({ index: i });
});

/* ---------------- People, counters, do-not-contact ---------------- */
// rows: [[email, person, company]] -> people {email: [first, company]}
function mergePeople(rows) {
  const add = {};
  for (const [email, person, company] of rows || []) {
    const e = str(email).toLowerCase();
    if (e.includes('@')) add[e] = [firstName(person, e), str(company)];
  }
  if (!Object.keys(add).length) return Promise.resolve();
  return mutate('people', cur => ({ ...(cur && typeof cur === 'object' ? cur : {}), ...add }));
}

// keys: STAT_KEYS to +1. who: personKey of a dialled prospect, counted once a day.
const bump = (keys, who) => mutate('stats', c => {
  const s = rollStats(c);
  for (const k of [].concat(keys)) s[k] += 1;
  if (who && !s.people.includes(who)) s.people.push(who);
  return s;
});

async function getStats() {
  const s = rollStats((await local.get('stats')).stats);
  return { date: s.date, logged: s.logged, calls: s.calls };
}

async function addDnc({ value } = {}) {
  const v = normDnc(value);
  if (!v) return { ok: false, error: "That doesn't look like an email address or a website." };
  return serial(async () => {
    const { dnc } = await chrome.storage.sync.get({ dnc: [] });
    const list = Array.isArray(dnc) ? dnc : [];
    if (list.includes(v)) return { ok: true, list };
    const next = [...list, v];
    try { await chrome.storage.sync.set({ dnc: next }); } catch {
      return { ok: false, error: 'Chrome could not save the do-not-contact list (sync storage is full). Remove old entries in Settings.' };
    }
    return { ok: true, list: next };
  });
}

/* ---------------- Notifications ---------------- */
function notify(id, title, message) {
  try {
    const p = chrome.notifications.create(id, { type: 'basic', iconUrl: 'icons/128.png', title: String(title), message: String(message || '') });
    if (p && p.catch) p.catch(() => {});
  } catch { /* notifications unavailable */ }
}
const rowId = (gid, row) => 'row:' + (gid ?? '') + ':' + (row ?? '');

// Opens a Tracker link, or Settings while the Tracker's address is not known.
const openTracker = url => (url ? chrome.tabs.create({ url }) : chrome.runtime.openOptionsPage());
async function onNotificationClick(id) {
  chrome.notifications.clear(id);
  if (id === 'due') {
    try { await chrome.action.openPopup(); return; } catch { /* not allowed here: open the Tracker instead */ }
    const [{ due }] = await Promise.all([local.get('due'), settings()]);
    openTracker(due && due.gid != null && due.gid !== '' ? rowUrl(due.gid) : TRACKER_URL);
  } else if (id.startsWith('row:')) {
    const [, gid, row] = id.split(':');
    await settings();
    openTracker(gid ? rowUrl(gid, +row || 0) : TRACKER_URL);
  }
}

/* ---------------- Alarms: daily due reminder, index refresh every 6 h ---------------- */
// Next local time HH:MM strictly after `from`, as a timestamp.
function nextAt(hhmm, from = Date.now()) {
  let m = /^(\d{1,2}):(\d{2})$/.exec(str(hhmm));
  if (!m || +m[1] > 23 || +m[2] > 59) m = /^(\d{1,2}):(\d{2})$/.exec(DEFAULTS.remindAt);
  const t = new Date(from);
  t.setHours(+m[1], +m[2], 0, 0);
  if (t.getTime() <= from) t.setDate(t.getDate() + 1);
  return t.getTime();
}

async function scheduleDue(from) {
  const s = await settings();
  if (!s.remind) return chrome.alarms.clear('due');
  return chrome.alarms.create('due', { when: nextAt(s.remindAt, from) });
}

function onInstalled(d) {
  chrome.alarms.create('index', { periodInMinutes: 360 });
  chrome.alarms.create('files', { periodInMinutes: 5 });
  scheduleDue();
  warmUp();
  const v = chrome.runtime.getManifest().version;
  if (d && d.reason === 'update' && d.previousVersion && d.previousVersion !== v) {
    notify('updated', 'Prospector updated to ' + v, 'Reload open Gmail tabs to use the new version there.');
  }
}

/* ---------------- Self-update ---------------- */
// An unpacked extension runs the files on disk, and tools/mac-autoupdate.sh replaces them with each new release.
// When the manifest on disk names another version, reload, but only while no popup or Prospector tab is open,
// so nothing the user is doing gets cut off. Returns true when it reloads.
async function checkFiles() {
  let v = '';
  try { v = str((await (await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' })).json()).version); } catch { return false; }
  if (!v || v === chrome.runtime.getManifest().version) return false;
  const open = await chrome.runtime.getContexts({ contextTypes: ['POPUP', 'TAB'] }).catch(() => null);
  if (!open || open.length) return false;
  chrome.runtime.reload();
  return true;
}

async function ensureAlarms() {
  try {
    const [d, i, f, s] = await Promise.all([chrome.alarms.get('due'), chrome.alarms.get('index'), chrome.alarms.get('files'), settings()]);
    if (!i) chrome.alarms.create('index', { periodInMinutes: 360 });
    if (!f) chrome.alarms.create('files', { periodInMinutes: 5 });
    if (s.remind && !d) scheduleDue();
    if (!s.remind && d) chrome.alarms.clear('due');
  } catch { /* retried on the next start */ }
}

async function onAlarm(alarm) {
  if (alarm.name === 'files') { await checkFiles(); return; }
  const s = await settings();
  if (alarm.name === 'index') { if (str(s.endpoint)) await refreshIndex(); return; }
  if (alarm.name !== 'due') return;
  await scheduleDue(Math.max(Date.now(), alarm.scheduledTime || 0) + 60000); // tomorrow, even if this fired early
  if (!s.remind || !str(s.endpoint)) return;
  const r = await refreshDue();
  const n = r.ok ? r.items.length : 0;
  if (!n) return;
  const names = r.items.slice(0, 3).map(i => str(i.company) || str(i.person)).filter(Boolean).join(', ');
  notify('due', n + (n === 1 ? ' follow-up due' : ' follow-ups due'), names + (n > 3 ? ' and ' + (n - 3) + ' more' : ''));
}

async function warmUp() {
  rebadge();
  const s = await settings();
  if (!str(s.endpoint)) return;
  const i = await getIndex();
  if (!i || Date.now() - (i.at || 0) > 6 * HOUR) refreshIndex();
}

/* ---------------- Settings and storage changes ---------------- */
let endpointTimer = 0;
function onStorageChanged(ch, area) {
  if (area === 'sync') {
    settingsP = null;
    if (ch.dnc || ch.autoscan) rebadgeSoon();
    if (ch.remind || ch.remindAt) scheduleDue();
    if (ch.endpoint || ch.token) {
      clearTimeout(endpointTimer); // settings may be saved field by field: wait until they settle
      endpointTimer = setTimeout(async () => { if (str((await settings()).endpoint)) refreshIndex(); }, 2000);
    }
  } else if (area === 'local' && ch.index) {
    idx = ch.index.newValue && ch.index.newValue.map ? ch.index.newValue : null;
    rebadgeSoon();
  } else if (area === 'session' && ch.sites && ch.sites.newValue === undefined && sites) {
    sites = {}; // cleared from Settings: forget detections too, or the next save would bring them back
    rebadgeSoon();
  }
}

/* ---------------- Quick-log (Cmd+Shift+L) ---------------- */
async function quickLog(tab) {
  try {
    if (!tab || tab.id == null) tab = await activeTab();
    const st = await local.get(['draft', 'sticky']);
    const base = st.draft && typeof st.draft === 'object' && Object.keys(st.draft).length ? st.draft : freshDraft(st.sticky || {});
    const ctx = tab ? await pageContext(tab.id) : { host: '' };
    if (ctx.host) { const x = (await session.get('x:' + ctx.host))['x:' + ctx.host]; if (x && x.shop) ctx.shop = x.shop; }
    const { d, offer } = mergeCtx(base, ctx);
    if (offer) {
      const x = str(base.company) || str(base.person) || str(base.site) || 'another prospect';
      notify('quick', 'Not logged', 'Draft is for ' + x + '. Open Prospector to choose.');
      return { ok: false, reason: 'offer', error: 'Draft is for ' + x + '. Open Prospector to choose.' };
    }
    const s = await settings();
    const hit = [d.email, d.site, ctx.page && ctx.page.kind === 'site' ? ctx.host : ''].find(a => str(a) && dncHit(s.dnc, a));
    if (hit) {
      notify('quick', 'Not logged', hit + ' is on your do-not-contact list.');
      return { ok: false, reason: 'dnc', error: hit + ' is on your do-not-contact list.' };
    }
    if (!str(d.company) && !str(d.person)) {
      notify('quick', 'Nothing to log yet', 'Open Prospector to add a company or a person.');
      return { ok: false, reason: 'empty', error: 'Nothing to log yet.' };
    }
    const r = await logDraft({ draft: d, force: false, quiet: false });
    if (r.ok && r.status === 'added') await serial(() => local.set({ draft: freshDraft(d), sticky: pick(d, STICKY) }));
    else if (!r.ok) notify('quick', 'Not logged', r.error || 'The Tracker did not accept the row.');
    return r;
  } catch (e) {
    notify('quick', 'Not logged', errorText(e));
    return { ok: false, error: errorText(e) };
  }
}

/* ---------------- Start (after every declaration above is initialised) ---------------- */
const sitesReady = session.get('sites').then(r => { sites = r.sites || {}; }, () => { sites = {}; });
ensureAlarms();
