// Integration E2E (QA). The real extension (bg.js + popup.js) against the real mock backend: test/mock-backend.js runs
// the real apps-script.gs on in-memory copies of the Tracker and the Sales Pipeline. Every check reads the backend's
// state (GET /__state, plus the raw fake cells for formats) as well as what the UI shows.
// Run: node test/e2e/integration.spec.js   (exit code 0 = every check passed; one PASS/FAIL line per check)
// Nothing leaves the machine: the harness answers every non-local request, the fixture shops are served by routes at
// reserved .test domains, and the backend is a local HTTP server started in this process.
'use strict';
const H = require('../harness');
const MB = require('../mock-backend');
const fs = require('fs'), path = require('path'), assert = require('assert');

const TRACKER_ID = 'test-tracker-id';
const PIPELINE_ID = 'test-pipeline-id';
const SHOP = 'wrenwool.test';       // new prospect: Shopify + Gorgias, in neither sheet
const PIPE = 'ospreyoutdoor.test';  // a Sales Pipeline deal (row seeded below)
const NOWHERE = 999999;             // popup bound to a tab id that does not exist: no page context
const STICKY = { source: 'Organic', subsource: 'Calls', leadType: 'MQL' };
// Fixture rows due for Manas today (owner match ignores case/space, Next Touch Date <= today, stage not closed), oldest first.
// Excluded on purpose: 7 (future), 8/9/19 (closed stages), 10/11 (no date), 14/15 (Alex), 18 (no owner).
const DUE_ROWS = [20, 13, 2, 12, 4, 6, 17, 21, 3];

const results = [];
const report = (name, ok, detail) => { results.push(ok); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + detail : '')); };
async function check(name, fn) {
  try { const note = await fn(); report(name, true, typeof note === 'string' ? note : ''); }
  catch (e) { report(name, false, String((e && e.message) || e).replace(/\s+/g, ' ').trim().slice(0, 600)); }
}
const wait = ms => new Promise(r => setTimeout(r, ms));
const dmy = ymd => String(ymd).split('-').reverse().join('/');
const rowsOf = range => (String(range).match(/\d+/g) || []).map(Number);

/* ---------------- Backend (real apps-script.gs on fake sheets) ---------------- */
const trackerFix = JSON.parse(fs.readFileSync(path.join(H.FIX, 'tracker.json'), 'utf8'));
const pipeline = JSON.parse(fs.readFileSync(path.join(H.FIX, 'pipeline.json'), 'utf8'));
pipeline.sheets[0].rows.push({ 'Source': 'Organic', 'Sales AE': 'Sam Placeholder', 'Company name': 'Osprey Outdoor', 'Domains': PIPE,
  'Person name': 'Olly Example', 'Work Email': 'olly@' + PIPE, 'Deal Stage': 'Negotiation' });
const PIPE_ROW = pipeline.sheets[0].rows.length + 1;
let mb, h;
const getState = async () => (await fetch(mb.url + '/__state')).json();
const post = async body => (await fetch(mb.url + '/exec', { method: 'POST', headers: { 'content-type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) })).json();
const rowOf = (st, r) => st.tracker.rows.find(x => x._row === r);
const othersJson = (st, skip) => JSON.stringify(st.tracker.rows.filter(x => !skip.includes(x._row)));
const rawCell = (r, header) => mb.backend.tracker().at(r, header) || {}; // fake cell {v, f, q (apostrophe), fx (formula)}

/* ---------------- Extension helpers ---------------- */
const pages = [];
const expectCount = { logged: 0, calls: 0 };
async function closeAll() { while (pages.length) { const p = pages.pop(); if (!p.isClosed()) await p.close(); } }
async function popup(tabId) {
  const p = await h.popup(tabId);
  pages.push(p);
  await p.waitForFunction(() => !document.querySelector('#siteBody .skeleton'), null, { timeout: 10000 });
  return p;
}
// chrome.runtime.sendMessage from an extension page (the same path popup/options/bulk use).
async function send(msg) {
  const p = await h.context.newPage();
  try { await p.goto(h.url('popup.html?tab=' + NOWHERE)); return await p.evaluate(m => chrome.runtime.sendMessage(m), msg); }
  finally { await p.close(); }
}
const textOf = (p, sel) => p.$eval(sel, e => e.innerText.replace(/\s+/g, ' ').trim()).catch(() => '(missing ' + sel + ')');
async function untilText(p, sel, re, ms = 15000) {
  try {
    await p.waitForFunction(([s, src, fl]) => { const e = document.querySelector(s); return !!e && new RegExp(src, fl).test(e.innerText.replace(/\s+/g, ' ').trim()); }, [sel, re.source, re.flags], { timeout: ms });
  } catch (e) { throw new Error(sel + ' never matched ' + re + '; shows "' + (await textOf(p, sel)).slice(0, 200) + '"'); }
  return textOf(p, sel);
}
async function untilVal(p, sel, v, ms = 10000) {
  try { await p.waitForFunction(([s, v]) => { const e = document.querySelector(s); return !!e && e.value === v; }, [sel, v], { timeout: ms }); }
  catch (e) { throw new Error(sel + ' never became "' + v + '"; is "' + (await p.$eval(sel, e => e.value).catch(() => '?')) + '"'); }
}
async function untilStored(key, pred, ms = 8000) {
  const end = Date.now() + ms; let v;
  while (Date.now() < end) { v = (await h.storage('local'))[key]; if (v && pred(v)) return v; await wait(150); }
  throw new Error('local.' + key + ' never matched: ' + JSON.stringify(v).slice(0, 200));
}
const badge = tabId => h.sw.evaluate(async id => ({
  text: await chrome.action.getBadgeText({ tabId: id }), color: (await chrome.action.getBadgeBackgroundColor({ tabId: id })).join(),
  title: await chrome.action.getTitle({ tabId: id })
}), tabId);
async function untilBadge(tabId, pred, ms = 8000) {
  const end = Date.now() + ms; let b;
  while (Date.now() < end) { b = await badge(tabId); if (pred(b)) return b; await wait(150); }
  throw new Error('badge is ' + JSON.stringify(b));
}
async function untilDetected(host, kind, helpdesk = '') {
  const ok = await h.sw.evaluate(async ([host, kind, hd]) => {
    for (let i = 0; i < 80; i++) {
      const s = (await chrome.storage.session.get('sites')).sites || {};
      if (s[host] && s[host].k === kind && (!hd || (s[host].h || []).includes(hd))) return true;
      await new Promise(r => setTimeout(r, 100));
    }
    return false;
  }, [host, kind, helpdesk]);
  if (!ok) throw new Error(host + ' was not detected as ' + kind + (helpdesk ? ' + ' + helpdesk : ''));
}
// A fixture site at https://host/ : '/' = html, json paths as JSON, *.js empty, anything else 404.
async function site(host, html, json = {}) {
  await h.context.route(`https://${host}/**`, r => {
    const u = new URL(r.request().url());
    if (json[u.pathname]) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json[u.pathname]) });
    if (u.pathname === '/') return r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (/\.js$/.test(u.pathname)) return r.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    return r.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
  });
}
const SHOP_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Merino Hiking Socks | Wren Wool</title>
<meta property="og:site_name" content="Wren Wool">
<script async src="https://cdn.shopify.com/s/files/1/0001/t/1/assets/theme.js"></script>
<script async src="https://config.gorgias.chat/bundle-loader/wren.js"></script></head>
<body><h1>Wren Wool</h1><p>Questions? <a href="mailto:hello@wrenwool.test">hello@wrenwool.test</a> or <a href="tel:+1-512-555-0142">+1 512-555-0142</a>.</p></body></html>`;
const PIPE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Osprey Outdoor | Packs and tents</title>
<meta property="og:site_name" content="Osprey Outdoor"><script async src="/cdn/shop/t/2/theme.js"></script></head>
<body><h1>Osprey Outdoor</h1></body></html>`;

/* ======================= Checks ======================= */
async function run(tabs) {
  const start = await getState();
  const pipelineAtStart = JSON.stringify(start.pipeline.rows);
  const extToday = await h.sw.evaluate(() => today());
  if (extToday !== mb.backend.ymd(0)) console.log('NOTE extension date ' + extToday + ' != Tracker (Asia/Kolkata) date ' + mb.backend.ymd(0) + ': due-list expectations may shift');

  /* ---- A. Configure ---- */
  await check('configure: endpoint + token + owner in sync settings; bg fetches the live dropdown lists from the backend', async () => {
    await h.storage('sync', { endpoint: mb.url + '/exec', token: 'test-token', owner: 'Manas', me: 'Manas' });
    const r = await send({ type: 'meta', refresh: true });
    assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200));
    assert.ok(r.lists['Lead Stage'].includes('No Show - Meeting Booked') && r.lists['SDR Owner'].join() === 'Manas,Alex', 'lists: ' + JSON.stringify(r.lists).slice(0, 150));
    const meta = (await h.storage('local')).meta;
    assert.ok(meta && meta.lists && meta.at > 0, 'meta not cached in local storage');
  });
  await check('configure: a wrong token is refused ("Wrong token") and nothing is written', async () => {
    const before = (await getState()).writes.length;
    await h.storage('sync', { token: 'not-the-token' });
    const r = await send({ type: 'meta', refresh: true });
    await h.storage('sync', { token: 'test-token' });
    assert.equal(r.ok, false); assert.match(String(r.error), /Wrong token/);
    assert.equal((await getState()).writes.length, before);
  });
  await check('configure: index refresh loads Tracker + Pipeline keys (Pipeline owner = Sales AE, stage = Deal Stage)', async () => {
    const r = await send({ type: 'index', refresh: true });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(r.count >= 20, 'count ' + r.count);
    const map = (await h.storage('local')).index.map;
    assert.deepEqual(map['d:' + PIPE].slice(0, 4), ['Pipeline', PIPE_ROW, 'Sam Placeholder', 'Negotiation']);
    assert.deepEqual(map['e:ben@brambletea.com'].slice(0, 4), ['Tracker', 3, 'Manas', 'Tried Contacting']);
  });

  /* ---- B. Due list ---- */
  let p = await popup(NOWHERE);
  await check('due list: shows exactly the owner\'s open rows with Next Touch Date <= today, oldest first (not Alex\'s, not closed, not future)', async () => {
    await p.click('#tabDue');
    await p.waitForFunction(n => document.querySelectorAll('.due-item').length >= n && document.querySelector('#dueStatus').textContent !== 'Refreshing…', DUE_ROWS.length, { timeout: 15000 })
      .catch(() => {});
    assert.deepEqual(await p.$$eval('.due-item', es => es.map(e => +e.dataset.row)), DUE_ROWS);
    assert.equal((await textOf(p, '#dueCount')), String(DUE_ROWS.length));
    assert.match(await textOf(p, '.due-item[data-row="3"]'), /Bramble Tea Co/);
  });

  /* ---- C. Outcome buttons (UI) ---- */
  await check('outcome "No answer" (UI) on row 3: stage Tried Contacting, next +2 business days, Call +1, dated note; nothing else changes', async () => {
    const before = await getState(), w0 = before.writes.length, b = rowOf(before, 3);
    await p.click('.due-item[data-row="3"] .out');
    await p.click('.due-item[data-row="3"] [data-outcome="noanswer"]');
    await untilText(p, '.due-item[data-row="3"] .due-note', /^No answer saved/);
    expectCount.calls++;
    const after = await getState(), a = rowOf(after, 3);
    const next = dmy(await h.sw.evaluate(() => addBusinessDays(2)));
    const note = (b['Comments'] ? b['Comments'] + ' | ' : '') + mb.backend.dmy(0) + ': No answer';
    assert.deepEqual([a['Lead Stage'], a['Next Touch Date'], a['Call'], a['Email/ Linkedin'], a['Comments']],
      ['Tried Contacting', next, String((+b['Call'] || 0) + 1), b['Email/ Linkedin'], note]);
    for (const k of Object.keys(b)) if (!['Lead Stage', 'Next Touch Date', 'Call', 'Comments'].includes(k)) assert.equal(a[k], b[k], 'row 3 ' + k + ' changed');
    assert.equal(othersJson(after, [3]), othersJson(before, [3]), 'another row changed');
    const ws = after.writes.slice(w0);
    assert.ok(ws.length && ws.every(w => w.id === TRACKER_ID && w.sheet === 'Tracker' && w.locked && rowsOf(w.range).every(r => r === 3)), JSON.stringify(ws));
    assert.equal(rawCell(3, 'Next Touch Date').f, 'dd/MM/yyyy', 'Next Touch Date is not a dd/MM/yyyy date cell');
  });
  await check('outcome "Emailed" (UI) on row 2: stage kept, next +3 business days, Email/ Linkedin +1, Call unchanged', async () => {
    const before = await getState(), b = rowOf(before, 2);
    await p.click('.due-item[data-row="2"] .out');
    await p.click('.due-item[data-row="2"] [data-outcome="emailed"]');
    await untilText(p, '.due-item[data-row="2"] .due-note', /^Emailed saved/);
    const after = await getState(), a = rowOf(after, 2);
    const next = dmy(await h.sw.evaluate(() => addBusinessDays(3)));
    assert.deepEqual([a['Lead Stage'], a['Next Touch Date'], a['Call'], a['Email/ Linkedin'], a['Comments']],
      [b['Lead Stage'], next, b['Call'], String((+b['Email/ Linkedin'] || 0) + 1), b['Comments'] + ' | ' + mb.backend.dmy(0) + ': Emailed']);
    assert.equal(othersJson(after, [2]), othersJson(before, [2]), 'another row changed');
  });
  await closeAll();

  /* ---- D. Owner guard ---- */
  await check('owner guard: an outcome for Alex\'s row 14 is refused; no write, sheet unchanged, calls counter not bumped', async () => {
    const before = await getState(), calls0 = (await send({ type: 'stats' })).calls;
    const r = await send({ type: 'update', item: { row: 14, email: 'leo@lumenpet.com', company: 'Lumen Pet Supply', linkedin: 'https://www.linkedin.com/in/leo-example' }, outcome: 'connected' });
    assert.equal(r.ok, false, JSON.stringify(r)); assert.match(String(r.error), /Row 14 belongs to Alex, not Manas/);
    const after = await getState();
    assert.equal(after.writes.length, before.writes.length, 'a write happened');
    assert.equal(JSON.stringify(after.tracker.rows), JSON.stringify(before.tracker.rows));
    assert.equal((await send({ type: 'stats' })).calls, calls0);
  });
  await check('owner guard: a stale row number is re-found by key among the owner\'s rows (17), never Alex\'s row 14', async () => {
    const before = await getState();
    const r = await send({ type: 'update', item: { row: 14, email: 'arlo@acme-socks.com', company: 'Acme Socks', stage: 'New' }, outcome: 'noanswer' });
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.row, 17);
    expectCount.calls++;
    const after = await getState();
    assert.deepEqual(rowOf(after, 14), rowOf(before, 14));
    assert.equal(rowOf(after, 17)['Lead Stage'], 'Tried Contacting');
    assert.ok(after.writes.slice(before.writes.length).every(w => rowsOf(w.range).every(x => x === 17)), 'wrote outside row 17');
  });

  /* ---- E. Log a new prospect from the popup on a fixture shop ---- */
  let row1 = 0;
  await h.storage('local', { draft: { stage: 'New' } });
  p = await popup(tabs.shop);
  await check('log: the shop tab fills the draft (company, Website + stack, city from /meta.json) and shows the fit', async () => {
    await untilVal(p, '#f-company', 'Wren Wool');
    await untilVal(p, '#f-city', 'Austin, Texas');
    await untilStored('draft', d => d.site === SHOP && d.stack === 'Shopify, Gorgias');
    assert.equal(await textOf(p, '#fit'), 'Shopify store');
    await untilText(p, '#siteHint', /Website: wrenwool\.test \(Shopify, Gorgias\)/);
  });
  const next1 = await h.sw.evaluate(() => addBusinessDays(1));
  await check('log: Cmd+Enter adds the row; every value lands under its Tracker header (by name), owner/dates/stage/Website set', async () => {
    const before = await getState();
    await p.fill('#f-person', 'Wanda Wren');
    await p.fill('#f-designation', 'Founder');
    await p.fill('#f-email', 'wanda@' + SHOP);
    await p.fill('#f-phone', '+1 512-555-0142');
    await p.fill('#f-linkedin', 'https://www.linkedin.com/in/wanda-wren/');
    await p.selectOption('#f-size', '$5 million - $10 million');
    await p.selectOption('#f-source', 'Organic');
    await p.selectOption('#f-subsource', 'Calls');
    await p.selectOption('#f-leadType', 'MQL');
    await p.fill('#f-next', next1);
    await p.fill('#f-comments', 'Met at eTail');
    await p.focus('#f-comments');
    await p.keyboard.press('Meta+Enter');
    const res = await untilText(p, '#result', /Logged to Tracker, row \d+/);
    row1 = +res.match(/row (\d+)/)[1];
    expectCount.logged++;
    assert.equal(row1, before.tracker.lastRow + 1, 'not the next empty row');
    const st = await getState(), r = rowOf(st, row1);
    const want = {
      'Source': 'Organic', 'Sub source': 'Calls', 'Lead Type': 'MQL', 'SDR Owner': 'Manas', 'AE (if any)': '', 'Company name': 'Wren Wool',
      'Person name': 'Wanda Wren', 'Designation': 'Founder', 'Size of the customer': '$5 million - $10 million',
      'LinkedIn': 'https://www.linkedin.com/in/wanda-wren/', 'Phone': '+1 512-555-0142', 'Email': 'wanda@' + SHOP, 'City': 'Austin, Texas',
      'Create Date': dmy(extToday), 'Lead Stage': 'New', 'Next Touch Date': dmy(next1), 'Meeting Date': '', 'Call': '', 'Email/ Linkedin': '',
      'Comments': 'Met at eTail | Website: wrenwool.test (Shopify, Gorgias)'
    };
    assert.deepEqual(r, { _row: row1, ...want });
    const cd = rawCell(row1, 'Create Date'), ph = rawCell(row1, 'Phone');
    assert.ok(typeof cd.v === 'number' && cd.f === 'dd/MM/yyyy', 'Create Date is not a real date formatted dd/MM/yyyy: ' + JSON.stringify(cd));
    assert.ok(typeof ph.v === 'string' && ph.f === '@', 'Phone is not plain text: ' + JSON.stringify(ph));
    assert.equal(othersJson(st, [row1]), othersJson(before, []), 'an existing row changed');
    const ws = st.writes.slice(before.writes.length);
    assert.ok(ws.length && ws.every(w => w.locked && w.id === TRACKER_ID && w.sheet === 'Tracker' && rowsOf(w.range).every(x => x === row1)), JSON.stringify(ws));
    assert.equal(await p.$eval('#f-company', e => e.value), '', 'draft not cleared after logging');
  });
  await closeAll();

  /* ---- F. Duplicate + force ---- */
  await check('duplicate: the same company again is flagged before and at log time (same company); nothing written; "Log anyway" adds it', async () => {
    const before = await getState();
    p = await popup(NOWHERE);
    await p.click('#tabProspect'); // no website + follow-ups due: the popup starts on the Due tab by design
    await p.fill('#f-company', 'Wren Wool');
    await p.fill('#f-person', 'Sam Second');
    await untilText(p, '#draftMatch', new RegExp('Matches Tracker row ' + row1));
    await p.click('#log');
    await untilText(p, '#result', new RegExp('^Already in Tracker, row ' + row1 + ' \\(same company\\)'));
    const mid = await getState();
    assert.equal(mid.tracker.lastRow, before.tracker.lastRow, 'a row was added');
    assert.equal(mid.writes.length, before.writes.length, 'a write happened');
    await p.click('#logAnyway');
    const res = await untilText(p, '#result', /Logged to Tracker, row \d+/);
    expectCount.logged++;
    const row2 = +res.match(/row (\d+)/)[1], after = await getState(), r = rowOf(after, row2);
    assert.equal(row2, before.tracker.lastRow + 1);
    assert.deepEqual([r['Company name'], r['Person name'], r['SDR Owner'], r['Lead Stage'], r['Source']], ['Wren Wool', 'Sam Second', 'Manas', 'New', 'Organic']);
    assert.equal(othersJson(after, [row2]), othersJson(before, []), 'an existing row changed');
  });
  await closeAll();

  /* ---- G. Pipeline match ---- */
  await check('pipeline: a Pipeline deal\'s site gets the blue badge; tooltip names the AE and deal stage', async () => {
    await untilDetected(PIPE, 'shop');
    const b = await untilBadge(tabs.pipe, b => b.text === '✓' && b.color === '11,107,203,255');
    assert.match(b.title, /In Pipeline: Sam Placeholder · Negotiation/);
  });
  await h.storage('local', { draft: { stage: 'New', ...STICKY } });
  p = await popup(tabs.pipe);
  await check('pipeline: the popup flags "Already in the Sales Pipeline"; logging is reported as a Pipeline duplicate and writes nothing', async () => {
    await untilText(p, '#siteMatch', /Already in the Sales Pipeline.*Sam Placeholder/);
    await untilVal(p, '#f-company', 'Osprey Outdoor');
    const before = await getState();
    await p.click('#log');
    await untilText(p, '#result', new RegExp('^Already in the Sales Pipeline, row ' + PIPE_ROW + ' \\(same website\\)'));
    const after = await getState();
    assert.equal(after.writes.length, before.writes.length); assert.equal(after.tracker.lastRow, before.tracker.lastRow);
    assert.equal(JSON.stringify(after.pipeline.rows), pipelineAtStart, 'the Pipeline changed');
  });
  await closeAll();

  /* ---- H. Do-not-contact ---- */
  await check('DNC: a do-not-contact site gets the red "!" badge and a red "Do not contact" banner in the popup', async () => {
    await h.storage('sync', { dnc: [SHOP] });
    const b = await untilBadge(tabs.shop, b => b.text === '!');
    assert.equal(b.color, '198,40,40,255'); assert.match(b.title, /Do not contact/);
    p = await popup(tabs.shop);
    await untilText(p, '#siteDnc', /Do not contact wrenwool\.test is on your do-not-contact list/);
    await closeAll();
  });
  await check('DNC: quick-log (Cmd+Shift+L handler) refuses a do-not-contact site and writes nothing', async () => {
    await h.storage('local', { draft: {} });
    const before = await getState();
    const r = await h.sw.evaluate(async id => quickLog(await chrome.tabs.get(id)), tabs.shop);
    assert.equal(r.ok, false, JSON.stringify(r)); assert.equal(r.reason, 'dnc');
    const after = await getState();
    assert.equal(after.writes.length, before.writes.length); assert.equal(after.tracker.lastRow, before.tracker.lastRow);
  });
  await check('DNC: a do-not-contact email in the popup draft shows a warning; Log still adds the row with a DNC note (warn-only)', async () => {
    await h.storage('sync', { dnc: [SHOP, 'vireovintage.test'] });
    await h.storage('local', { draft: { stage: 'New', ...STICKY } });
    p = await popup(NOWHERE);
    await p.click('#tabProspect');
    await p.fill('#f-company', 'Vireo Vintage');
    await p.fill('#f-email', 'vic@vireovintage.test');
    await untilText(p, '#draftDnc', /On your do-not-contact list vic@vireovintage\.test/);
    await p.click('#log');
    await untilText(p, '#result', /Not logged yet\. vic@vireovintage\.test is on your do-not-contact list\./);
    await p.click('#logDnc');
    const res = await untilText(p, '#result', /Logged to Tracker, row \d+/);
    expectCount.logged++;
    assert.match(res, /Note: vic@vireovintage\.test is on your do-not-contact list/);
    await closeAll();
    return 'observed: the popup asks before logging a DNC prospect, and notes it after logging';
  });

  /* ---- I. Write guard ---- */
  await check('write guard: strict dropdowns: a value outside the list is refused (no write); a case slip is corrected to the list value', async () => {
    const before = await getState();
    const bad = await send({ type: 'log', draft: { company: 'Strict Dropdown Co', ...STICKY, stage: 'Bogus Stage' }, quiet: true });
    assert.equal(bad.ok, false); assert.match(String(bad.error), /"Bogus Stage" is not an allowed Lead Stage/);
    assert.equal((await getState()).writes.length, before.writes.length);
    const ok = await send({ type: 'log', draft: { company: 'Strict Dropdown Co', source: 'organic', subsource: 'CALLS', leadType: 'mql', stage: 'new' }, quiet: true });
    assert.equal(ok.status, 'added', JSON.stringify(ok));
    expectCount.logged++;
    const r = rowOf(await getState(), ok.row);
    assert.deepEqual([r['Source'], r['Sub source'], r['Lead Type'], r['Lead Stage']], ['Organic', 'Calls', 'MQL', 'New']);
  });
  await check('write guard: page text that looks like a formula (= + @) is stored as plain text, never as a formula', async () => {
    const r = await send({ type: 'log', draft: { company: '=HYPERLINK("http://evil.test","x")', person: '+Plus Person', email: 'eve@formula.test', comments: '@everyone -1' }, quiet: true });
    assert.equal(r.status, 'added', JSON.stringify(r));
    expectCount.logged++;
    for (const [hd, v] of [['Company name', '=HYPERLINK("http://evil.test","x")'], ['Person name', '+Plus Person'], ['Comments', '@everyone -1']]) {
      const c = rawCell(r.row, hd);
      assert.ok(c.q === true && !c.fx && c.v === v, hd + ': ' + JSON.stringify(c));
    }
  });
  await check('write guard: the backend refuses other headers, the header row, another owner\'s row, bad counters and a wrong token; nothing changes', async () => {
    const before = await getState(), T = 'test-token';
    const out = [
      [await post({ token: T, action: 'update', row: 3, owner: 'Manas', set: { 'SDR Owner': 'Alex' } }), /Only Lead Stage, Next Touch Date, Meeting Date can be set/],
      [await post({ token: T, action: 'update', row: 1, owner: 'Manas', set: { 'Lead Stage': 'Won' } }), /Row 1 is not in the Tracker/],
      [await post({ token: T, action: 'update', row: 15, owner: 'Manas', set: { 'Lead Stage': 'Won' } }), /Row 15 belongs to Alex/],
      [await post({ token: T, action: 'update', row: 3, owner: 'Manas', inc: 'Comments' }), /inc must be/],
      [await post({ token: 'wrong-token', action: 'log', row: { 'Company name': 'Nope Co' } }), /Wrong token/],
      [await post({ token: T, action: 'log', row: { 'Company name': 'Bad Date Co', 'Create Date': '31/02/2026' } }), /Create Date must be a date/]
    ];
    for (const [r, re] of out) { assert.equal(r.ok, false, JSON.stringify(r)); assert.match(String(r.error), re); }
    const after = await getState();
    assert.equal(after.writes.length, before.writes.length, 'a write happened');
    assert.equal(JSON.stringify(after.tracker.rows), JSON.stringify(before.tracker.rows));
  });
  await check('write guard (whole run): every write hit TRACKER_ID tab "Tracker", under the lock, below the header; Pipeline read, never written', async () => {
    const st = await getState();
    assert.ok(st.writes.length > 0, 'no writes recorded');
    const bad = st.writes.filter(w => w.id !== TRACKER_ID || w.sheet !== 'Tracker' || !w.locked || (w.range && rowsOf(w.range).some(r => r < 2)));
    assert.deepEqual(bad, []);
    assert.ok(st.opens.includes(PIPELINE_ID), 'the Pipeline was never opened (dedup did not read it)');
    assert.ok(!st.writes.some(w => w.id === PIPELINE_ID), 'Pipeline written');
    assert.deepEqual(st.tracker.headers, trackerFix.sheets[0].headers, 'header row changed');
    assert.equal(JSON.stringify(st.pipeline.rows), pipelineAtStart, 'Pipeline rows changed');
    const ops = {}; st.writes.forEach(w => { ops[w.op] = (ops[w.op] || 0) + 1; });
    return st.writes.length + ' writes ' + JSON.stringify(ops) + ', opens: ' + [...new Set(st.opens)].map(id => id === TRACKER_ID ? 'Tracker' : id === PIPELINE_ID ? 'Pipeline' : id).join(', ');
  });

  /* ---- J. Today counters ---- */
  await check('today counters: logged and calls equal what this run did; the popup header shows them', async () => {
    const s = await send({ type: 'stats' });
    assert.deepEqual([s.logged, s.calls], [expectCount.logged, expectCount.calls]);
    p = await popup(NOWHERE);
    await untilText(p, '#stats', new RegExp('^' + s.logged + ' logged · ' + s.calls + ' calls?$'));
    await closeAll();
  });

  /* ---- K. Service-worker restart (last: the worker handle h.sw is not used after this) ---- */
  await check('service-worker restart: after Chrome stops the worker, a fresh one answers from storage (index match, due cache, counters)', async () => {
    const ask = pg => pg.evaluate(async pipe => ({
      stats: await chrome.runtime.sendMessage({ type: 'stats' }),
      lookup: await chrome.runtime.sendMessage({ type: 'lookup', draft: { site: pipe } }),
      due: await chrome.runtime.sendMessage({ type: 'due' })
    }), PIPE);
    const pg = await h.context.newPage(); pages.push(pg);
    await pg.goto(h.url('popup.html?tab=' + NOWHERE));
    const before = await ask(pg);
    const cdp = await h.context.newCDPSession(pg), seen = [];
    cdp.on('ServiceWorker.workerVersionUpdated', e => e.versions.forEach(v => seen.push(v.runningStatus)));
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    for (let i = 0; i < 50 && !seen.includes('stopped'); i++) await wait(100);
    assert.ok(seen.includes('stopped'), 'the worker was not stopped: ' + seen.join(','));
    const after = await ask(pg);
    assert.ok(seen.includes('starting') || seen.lastIndexOf('running') > seen.indexOf('stopped'), 'no fresh worker: ' + seen.join(','));
    assert.deepEqual(after.stats, before.stats);
    assert.deepEqual(after.lookup, before.lookup);
    assert.equal(after.lookup.match && after.lookup.match.sheet, 'Pipeline');
    assert.deepEqual(after.due.items.map(i => i.row), before.due.items.map(i => i.row));
    await cdp.detach();
    await closeAll();
    return 'worker states: ' + [...new Set(seen)].join(' > ');
  });
}

/* ======================= Main ======================= */
(async () => {
  mb = await MB.start({ port: 0, pipeline });
  h = await H.launch();
  const extErrors = [];
  h.context.on('weberror', e => { const u = (e.page() && e.page().url()) || ''; if (u.startsWith('chrome-extension://')) extErrors.push(u.split('/').pop() + ': ' + e.error().message); });
  h.context.on('console', m => { const u = (m.page() && m.page().url()) || ''; if (m.type() === 'error' && u.startsWith('chrome-extension://')) extErrors.push(u.split('/').pop() + ': ' + m.text()); });

  await site(SHOP, SHOP_HTML, { '/meta.json': { name: 'Wren Wool', city: 'Austin', province: 'Texas', country: 'US', published_products_count: 42 } });
  await site(PIPE, PIPE_HTML, { '/meta.json': { name: 'Osprey Outdoor', city: 'Denver', province: 'Colorado', country: 'US' } });
  // Network log (registered last, so it sees every request first, then falls back to the routes above).
  const net = [];
  await h.context.route(/^https?:\/\//, r => {
    const q = r.request(); let sw = false, from = '';
    try { sw = !!q.serviceWorker(); } catch (_) { /* older Playwright */ }
    if (!sw) { try { from = q.frame().url(); } catch (_) { sw = true; } }
    net.push({ url: q.url(), method: q.method(), sw, from });
    return r.fallback();
  });

  const tabs = {};
  try {
    // bg.js must have run its top level (webRequest listener registered) before the first fixture navigation: right
    // after a fresh install the first page's requests can be missed (popup.spec reloads its sites for the same reason).
    for (let i = 0; i < 30; i++) {
      const r = await send({ type: 'stats' }).catch(() => null);
      if (r && 'date' in r) break;
      await wait(200);
    }
    for (const [k, host, kind, hd] of [['shop', SHOP, 'shop', 'Gorgias'], ['pipe', PIPE, 'shop', '']]) {
      const pg = await h.context.newPage();
      await pg.goto('https://' + host + '/');
      try { await untilDetected(host, kind, hd); } catch (e) {
        console.log('NOTE ' + host + ' was not detected on its first load; reloading once (fresh-install race)');
        await pg.reload(); await untilDetected(host, kind, hd);
      }
      tabs[k] = await h.tabId(pg);
    }
    await run(tabs);
  } catch (e) {
    report('spec ran to the end', false, e && e.stack);
  }

  await check('network: the service worker only called the Apps Script endpoint and the prospect sites (/meta.json, contact pages); extension pages made no web requests', async () => {
    const mockHost = new URL(mb.url).host;
    const sw = net.filter(n => n.sw);
    const okSite = u => [SHOP, PIPE].includes(u.hostname) && ['/meta.json', '/pages/contact', '/contact', '/contact-us'].includes(u.pathname);
    const bad = sw.filter(n => { const u = new URL(n.url); return !(u.host === mockHost && u.pathname === '/exec' && n.method === 'POST') && !okSite(u); });
    assert.deepEqual(bad.map(n => n.method + ' ' + n.url), []);
    assert.ok(sw.some(n => new URL(n.url).host === mockHost), 'no backend call seen from the worker (logger not attached?)');
    assert.deepEqual(net.filter(n => !n.sw && n.from.startsWith('chrome-extension://')).map(n => n.url), []);
    const seen = {}; sw.forEach(n => { const u = new URL(n.url); const k = n.method + ' ' + (u.host === mockHost ? '<endpoint>' : u.host) + u.pathname; seen[k] = (seen[k] || 0) + 1; });
    return JSON.stringify(seen);
  });
  report('no errors in extension pages', extErrors.length === 0, extErrors.slice(0, 3).join(' | '));
  await closeAll().catch(() => {});
  await h.close();
  await mb.close();
  const failed = results.filter(x => !x).length;
  console.log(`\nintegration.spec.js: ${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
