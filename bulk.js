// Prospector bulk fit check. Fetches each prospect's homepage from this extension page (host permissions, no
// cookies), detects platform and helpdesks, reads contacts and asks the background for Tracker/Pipeline matches
// from the local index. Read-only: it never writes to any sheet. Page data reaches the DOM only via textContent.
'use strict';

const MAX_DOMAINS = 200, CONCURRENCY = 4, TIMEOUT_MS = 10000, MAX_BYTES = 1024 * 1024;
const $ = id => document.getElementById(id);
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const FIT_RANK = { fit: 3, maybe: 2, none: 1 };
const FIT_TEXT = { fit: 'Fit', maybe: 'Maybe', none: 'No fit' };
const COLUMNS = ['Domain', 'Company', 'Platform', 'Helpdesk', 'Fit', 'Emails', 'Phones', 'In Tracker', 'Do not contact', 'Note'];
const INPUT_KEY = 'prospector.bulk.input';

let rows = [];       // one per domain: {i, domain, state: queued|running|done|error|skipped, ...result}
let job = null;      // the run in progress: {stop, controllers, settings, tracker, started}
let lastJob = null;
let sortFit = false;
let gid = null;      // Tracker sheet gid, for row links

/* ---------------- helpers ---------------- */
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
const plural = (n, one, many = one + 's') => n + ' ' + (n === 1 ? one : many);
const fail = reason => Object.assign(new Error(reason), { reason });

function send(msg, ms = 10000) {
  const timeout = new Promise(resolve => setTimeout(() => resolve({ ok: false, error: 'no answer from Prospector’s background worker' }), ms));
  const ask = chrome.runtime.sendMessage(msg).then(
    r => r || { ok: false, error: 'no answer from Prospector’s background worker' },
    () => ({ ok: false, error: 'Prospector’s background worker is not running' }));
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

function setBanner(id, text, kind) {
  const b = $(id);
  b.textContent = text || '';
  if (kind) b.className = 'banner ' + kind;
  b.hidden = !text;
}

/* ---------------- input ---------------- */
// "acme.com", "https://www.acme.com/x", "jane@acme.com" -> "acme.com"; '' when the token is not a domain.
function domainOf(token) {
  const d = siteKey(token.replace(/^[<("']+|[>)"',;.]+$/g, '').replace(/^[*.@]+/, ''));
  return /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(d) ? d : '';
}

function parseInput(text) {
  const seen = new Set(), domains = [], skipped = [];
  let dupes = 0;
  for (const line of String(text || '').split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    const d = s.split(/[\s,;|]+/).map(domainOf).find(Boolean); // a pasted sheet row: first cell that is a domain
    if (!d) { skipped.push(s); continue; }
    if (seen.has(d)) { dupes++; continue; }
    seen.add(d);
    domains.push(d);
  }
  return { domains: domains.slice(0, MAX_DOMAINS), extra: Math.max(0, domains.length - MAX_DOMAINS), dupes, skipped };
}

function renderInputInfo() {
  const p = parseInput($('input').value);
  const parts = [];
  if (p.domains.length) parts.push(plural(p.domains.length, 'domain') + ' to check');
  if (p.dupes) parts.push(plural(p.dupes, 'duplicate') + ' removed');
  if (p.skipped.length) parts.push(plural(p.skipped.length, 'line') + ' skipped (not a domain: ' + p.skipped.slice(0, 2).map(s => s.slice(0, 30)).join(', ') + (p.skipped.length > 2 ? ', …' : '') + ')');
  if (p.extra) parts.push(`only the first ${MAX_DOMAINS} are checked, ${p.extra} left out`);
  $('parseInfo').textContent = parts.length ? parts.join(' · ') : 'Paste domains above, one per line.';
  $('run').disabled = !!job || !p.domains.length;
  return p;
}

// A .txt/.csv/.tsv file: its lines are added below what is already pasted (the first domain-like cell of each row counts).
async function importFile(file) {
  if (!file) return;
  if (file.size > 2 * 1024 * 1024) { $('parseInfo').textContent = `“${file.name}” is too large (over 2 MB).`; return; }
  const text = (await file.text()).replace(/\r\n?/g, '\n').trim();
  const ta = $('input');
  ta.value = ta.value.trim() ? ta.value.replace(/\s+$/, '') + '\n' + text : text;
  ta.dispatchEvent(new Event('input'));
}

/* ---------------- fetching ---------------- */

async function fetchPage(url, run) {
  const ac = new AbortController();
  run.controllers.add(ac);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ac.signal, credentials: 'omit', redirect: 'follow', referrerPolicy: 'no-referrer', cache: 'no-store' });
    if (!res.ok) { if (res.body) res.body.cancel().catch(() => {}); throw fail('HTTP ' + res.status); }
    return { url: res.url || url, html: await readCapped(res, MAX_BYTES) };
  } catch (e) {
    if (e.reason) throw e;
    throw fail(timedOut ? 'timeout' : run.stop ? 'stopped' : 'unreachable');
  } finally {
    clearTimeout(timer);
    run.controllers.delete(ac);
  }
}

// https://domain/ first; https://www.domain/ when the bare domain does not answer at all.
async function fetchHome(domain, run) {
  let last;
  for (const url of ['https://' + domain + '/', 'https://www.' + domain + '/']) {
    try { return await fetchPage(url, run); } catch (e) {
      last = e;
      if (e.reason !== 'unreachable' || run.stop) break;
    }
  }
  throw last;
}

/* ---------------- Tracker ---------------- */
// The background's Tracker/Pipeline index (it loads the index from the Apps Script first if it has none yet).
async function trackerReady(settings) {
  if (!settings.endpoint) return { ok: false, why: 'In Tracker shows — because the Tracker is not connected yet (Settings > Connection).' };
  const r = await send({ type: 'index' }, 60000);
  if (r.ok && r.count > 0) return { ok: true };
  if (r.ok) return { ok: false, why: 'In Tracker shows — because the duplicate check is empty. Use Refresh duplicate check in Settings.' };
  return { ok: false, why: 'In Tracker shows — because the Tracker could not be checked: ' + r.error };
}

function normMatch(m) {
  if (!m) return null;
  if (Array.isArray(m)) { const [sheet, row, owner, stage, next, person, company] = m; return { sheet, row, owner, stage, next, person, company }; }
  return typeof m === 'object' ? m : null;
}

async function lookup(r, run) {
  const t = await run.tracker;
  if (!t.ok) return undefined;
  for (const site of [r.domain, r.redirect].filter(Boolean)) {
    const res = await send({ type: 'lookup', draft: { site } }, 8000);
    if (!res || res.ok === false) return undefined;
    if (res.match) return normMatch(res.match);
  }
  return null;
}

/* ---------------- checking ---------------- */
// The same number often appears as a tel: link and as text ("+1-310-709-2393", "+1 310 709 2393").
function uniqPhones(list) {
  const seen = new Set();
  return (list || []).filter(p => { const k = p.replace(/\D/g, '').slice(-10); return !seen.has(k) && seen.add(k); });
}

async function checkRow(r, run) {
  try {
    const page = await fetchHome(r.domain, run);
    const site = detectHtml(page.html);
    const doc = new DOMParser().parseFromString(page.html, 'text/html'); // inert: no scripts run, nothing loads
    const og = doc.querySelector('meta[property="og:site_name" i], meta[name="og:site_name" i]');
    const host = hostname(page.url) || r.domain;
    if (host !== r.domain) r.redirect = host;
    const c = contactsFrom(htmlText(page.html));
    Object.assign(r, { site, fit: fitOf(site), company: companyFrom(doc.title || '', og ? og.getAttribute('content') || '' : '', host), emails: c.emails, phones: uniqPhones(c.phones) });
    r.state = 'done';
  } catch (e) {
    r.state = 'error';
    r.error = e.reason || 'unreachable';
  }
  const dnc = run.settings.dnc || [];
  r.dnc = [r.domain, r.redirect, ...(r.emails || [])].some(x => x && dncHit(dnc, x));
  if (r.error !== 'stopped') r.match = await lookup(r, run);
}

async function start() {
  if (job) return;
  const { domains } = renderInputInfo();
  if (!domains.length) return;
  const settings = await getSettings();
  const local = await chrome.storage.local.get(['meta', 'due']);
  gid = (local.meta && local.meta.gid) ?? (local.due && local.due.gid) ?? null;
  const run = job = { stop: false, controllers: new Set(), settings, started: Date.now() };
  run.tracker = trackerReady(settings);
  run.tracker.then(t => { if (job === run || lastJob === run) setBanner('trackerNote', t.ok ? '' : t.why); });
  lastJob = run;
  rows = domains.map((domain, i) => ({ i, domain, state: 'queued' }));
  $('results').hidden = false;
  setBanner('copyMsg', '');
  setBanner('trackerNote', '');
  updateButtons();
  render();
  let next = 0;
  const worker = async () => {
    while (!run.stop && next < rows.length) {
      const r = rows[next++];
      r.state = 'running';
      schedule();
      await checkRow(r, run);
      schedule();
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, rows.length) }, worker));
  for (const r of rows) if (r.state === 'queued') r.state = 'skipped';
  run.finished = Date.now();
  job = null;
  updateButtons();
  render();
}

function stop() {
  if (!job) return;
  job.stop = true;
  for (const ac of job.controllers) ac.abort();
  $('stop').disabled = true;
  $('progress').textContent = 'Stopping…';
}

/* ---------------- rendering ---------------- */
function ordered() {
  if (!sortFit) return rows;
  const rank = r => (r.state === 'done' ? FIT_RANK[r.fit.level] : 0);
  return rows.slice().sort((a, b) => rank(b) - rank(a) || a.i - b.i);
}

function listCell(items, max) {
  const td = el('td');
  if (!items || !items.length) { td.append(el('span', 'faint', '—')); return td; }
  const box = el('div', 'cell-list');
  for (const x of items.slice(0, max)) box.append(el('span', '', x));
  if (items.length > max) { const more = el('span', 'xs muted', '+' + (items.length - max) + ' more'); more.title = items.slice(max).join('\n'); box.append(more); }
  td.append(box);
  return td;
}

function textCell(text) {
  const td = el('td');
  td.append(text ? document.createTextNode(text) : el('span', 'faint', '—'));
  return td;
}

function fitCell(r) {
  const td = el('td');
  if (r.state === 'done') { const p = el('span', 'pill ' + r.fit.level, FIT_TEXT[r.fit.level]); p.title = r.fit.label; td.append(p); }
  else if (r.state === 'error') td.append(el('span', 'err-text', r.error));
  else td.append(el('span', r.state === 'running' ? 'muted' : 'faint', { queued: 'Queued', running: 'Checking…', skipped: 'Not checked' }[r.state]));
  return td;
}

function trackerCell(r) {
  const td = el('td');
  const m = r.match;
  if (m === undefined) td.append(el('span', 'faint', r.state === 'queued' || r.state === 'running' ? '' : '—'));
  else if (m === null) td.append(el('span', 'faint', 'No'));
  else {
    const box = el('div', 'cell-list');
    const pill = el('span', 'pill tracker', /pipeline/i.test(m.sheet || '') ? 'Pipeline' : 'Tracker');
    box.append(el('span')); box.lastChild.append(pill);
    const who = [m.owner, m.stage].filter(Boolean).join(' · ');
    if (who) box.append(el('span', 'small', who));
    if (!/pipeline/i.test(m.sheet || '') && m.row && gid != null) {
      const a = el('a', 'xs', 'row ' + m.row);
      a.href = rowUrl(gid, Number(m.row));
      a.target = '_blank'; a.rel = 'noopener';
      box.append(a);
    }
    td.append(box);
  }
  return td;
}

function rowEl(r, n) {
  const tr = el('tr', r.state);
  tr.dataset.domain = r.domain;
  tr.append(el('td', 'num', String(n + 1)));
  const td = el('td');
  const a = el('a', '', r.domain);
  a.href = 'https://' + r.domain + '/'; // domain passed the strict pattern in domainOf
  a.target = '_blank'; a.rel = 'noopener noreferrer';
  td.append(a);
  if (r.redirect) td.append(el('div', 'xs faint', '→ ' + r.redirect));
  if (r.dnc) { const d = el('div'); d.append(el('span', 'pill dnc', 'Do not contact')); td.append(d); }
  tr.append(td,
    textCell(r.company),
    textCell(r.site && r.site.p),
    textCell(r.site && r.site.h.join(', ')),
    fitCell(r),
    listCell(r.emails, 3),
    listCell(r.phones, 2),
    trackerCell(r));
  return tr;
}

function renderProgress() {
  const total = rows.length;
  const finished = rows.filter(r => r.state === 'done' || (r.state === 'error' && r.error !== 'stopped')).length; // stopped rows were not checked
  $('barFill').style.width = (total ? Math.round(finished / total * 100) : 0) + '%';
  $('bar').setAttribute('aria-valuenow', String(total ? Math.round(finished / total * 100) : 0));
  const count = lvl => rows.filter(r => r.state === 'done' && r.fit.level === lvl).length;
  const errors = rows.filter(r => r.state === 'error' && r.error !== 'stopped').length;
  const stats = [count('fit') + ' fit', count('maybe') + ' maybe', count('none') + ' no fit'];
  if (errors) stats.push(errors + ' could not be checked');
  const run = job || lastJob;
  let head;
  if (job) head = job.stop ? 'Stopping…' : `Checking ${finished} of ${total}…`;
  else if (run && run.stop) head = `Stopped after ${finished} of ${total}`;
  else {
    const secs = run && run.finished ? Math.max(1, Math.round((run.finished - run.started) / 1000)) : 0;
    head = `Checked ${finished} of ${total}` + (secs ? ' in ' + (secs >= 60 ? Math.floor(secs / 60) + ' min ' + (secs % 60) + ' s' : secs + ' s') : '');
  }
  $('progress').textContent = head + ' · ' + stats.join(' · ');
}

let timer = null;
function schedule() { if (!timer) timer = setTimeout(() => { timer = null; render(); }, 60); }

function render() {
  const list = ordered();
  $('tbody').replaceChildren(...list.map(rowEl));
  if (!list.length) { const tr = el('tr'); const td = el('td', 'empty muted', 'No results yet.'); td.colSpan = 9; tr.append(td); $('tbody').append(tr); }
  renderProgress();
}

function updateButtons() {
  $('stop').disabled = !job;
  $('copyTsv').disabled = $('downloadCsv').disabled = !rows.length;
  $('input').readOnly = $('importBtn').disabled = !!job;
  renderInputInfo();
}

/* ---------------- export ---------------- */
function trackerText(m) {
  if (m === undefined) return '';
  if (m === null) return 'No';
  const where = /pipeline/i.test(m.sheet || '') ? 'Pipeline' : 'Tracker';
  const who = [m.owner, m.stage].filter(Boolean).join(', ');
  return who ? where + ': ' + who : where;
}

function exportRows() {
  return ordered().map(r => [
    r.domain, r.company || '', (r.site && r.site.p) || '', ((r.site && r.site.h) || []).join(', '),
    r.state === 'done' ? FIT_TEXT[r.fit.level] : '',
    (r.emails || []).join(', '), (r.phones || []).join(', '),
    trackerText(r.match), r.dnc ? 'yes' : '',
    [r.state === 'error' ? r.error : r.state === 'skipped' ? 'not checked' : '', r.redirect ? 'redirects to ' + r.redirect : ''].filter(Boolean).join('; ')
  ]);
}
// A leading = + - @ would turn a cell into a formula in Sheets or Excel; an apostrophe keeps it text.
const safeCell = v => { v = String(v == null ? '' : v); return /^[=+\-@]/.test(v) ? "'" + v : v; };
const toTsv = () => [COLUMNS, ...exportRows()].map(row => row.map(v => safeCell(v).replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n') + '\n';
const toCsv = () => '﻿' + [COLUMNS, ...exportRows()].map(row => row.map(v => {
  v = safeCell(v);
  return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}).join(',')).join('\r\n') + '\r\n';

async function copyTsv() {
  const ok = await copyText(toTsv());
  setBanner('copyMsg', ok ? `Copied ${plural(rows.length, 'row')} with a header row. Paste into a sheet.` : 'Could not copy. Use Download CSV instead.', ok ? 'ok' : 'bad');
}

function downloadCsv() {
  download(`prospector-fit-check-${today()}.csv`, toCsv(), 'text/csv;charset=utf-8');
  setBanner('copyMsg', `Downloaded ${plural(rows.length, 'row')} as CSV.`, 'ok');
}

/* ---------------- init ---------------- */
function init() {
  $('runKey').textContent = IS_MAC ? '⌘↵' : 'Ctrl+Enter';
  try { $('input').value = sessionStorage.getItem(INPUT_KEY) || ''; } catch (_) { /* storage blocked */ }
  $('input').addEventListener('input', () => {
    try { sessionStorage.setItem(INPUT_KEY, $('input').value); } catch (_) { /* storage blocked */ }
    renderInputInfo();
  });
  $('input').addEventListener('keydown', e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); start(); } });
  $('importBtn').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', async e => { await importFile(e.target.files[0]); e.target.value = ''; });
  $('run').addEventListener('click', start);
  $('stop').addEventListener('click', stop);
  $('copyTsv').addEventListener('click', copyTsv);
  $('downloadCsv').addEventListener('click', downloadCsv);
  $('sortFit').addEventListener('click', () => {
    sortFit = !sortFit;
    $('sortFit').setAttribute('aria-pressed', String(sortFit));
    $('sortFit').title = sortFit ? 'Back to the order you entered' : 'Sort by fit';
    $('sortFit').querySelector('.arrow').textContent = sortFit ? '↓' : '↕';
    render();
  });
  $('openSettings').addEventListener('click', e => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
  window.addEventListener('beforeunload', e => { if (job) { e.preventDefault(); e.returnValue = ''; } });
  renderInputInfo();
  document.body.dataset.ready = '1';
}

init();
