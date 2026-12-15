// E2E: bulk fit check (bulk.html). Run: node test/e2e/bulk.spec.js   (exit 0 = all checks passed)
// Prospect sites are local fixtures served at real-looking origins (h.fake and routes; no redirects, because Chromium
// follows a fulfilled redirect without consulting the routes). The Tracker/Pipeline index comes from
// test/mock-backend.js through the real background worker. Nothing leaves the machine.
const H = require('../harness');
const MB = require('../mock-backend');
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');

const COLUMNS = ['Domain', 'Company', 'Platform', 'Helpdesk', 'Fit', 'Emails', 'Phones', 'In Tracker', 'Do not contact', 'Note'];
const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log('PASS ' + name); }
  catch (e) { results.push(false); console.log('FAIL ' + name + '\n     ' + String((e && e.stack) || e).split('\n').slice(0, 3).join('\n     ')); }
}

(async () => {
  const h = await H.launch();
  const mb = await MB.start({ port: 0 });
  const endpoint = mb.url + '/exec';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prospector-bulk-'));
  const trackerGid = require('../fixtures/tracker.json').sheets[0].gid;

  // Settings and caches as a connected user would have them. DNC: one domain, one address.
  await h.storage('sync', { endpoint, token: 'test-token', trackerUrl: 'https://docs.google.com/spreadsheets/d/test-tracker-id/edit', dnc: ['wickandwax.co', 'studio@plainstudio.io'] });
  await h.storage('local', { meta: { lists: {}, gid: trackerGid, at: Date.now() } });

  // Prospect sites.
  const hits = [];
  h.context.on('request', r => { const u = new URL(r.url()); if (u.protocol === 'https:') hits.push(u.hostname); });
  const backendActions = [];
  h.context.on('request', r => { if (r.url().startsWith(mb.url) && r.method() === 'POST') { try { backendActions.push(JSON.parse(r.postData()).action); } catch (_) { /* not JSON */ } } });
  await h.fake('https://acme-socks.com/', 'bulk-shopify.html');
  await h.fake('https://wickandwax.co/', 'bulk-woo.html');
  await h.fake('https://plainstudio.io/', 'bulk-plain.html');
  await h.fake('https://kestrelcoffee.com/', 'bulk-kestrel.html');
  await h.context.route('https://broken-store.com/', r => r.fulfill({ status: 500, contentType: 'text/html', body: '<h1>Internal error</h1>' }));
  await h.context.route(/^https:\/\/(www\.)?gone-store\.com\//, r => r.abort('namenotresolved'));
  await h.context.route('https://apex-dead.com/', r => r.abort('connectionrefused'));
  await h.fake('https://www.apex-dead.com/', 'bulk-plain.html');
  await h.context.route(/^https:\/\/(slow-store|hang-\d)\.com\//, () => { /* never answers */ });

  const page = await h.context.newPage();
  const consoleErrors = [];
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push({ text: m.text(), url: m.location().url || '' }); });
  page.on('pageerror', e => consoleErrors.push({ text: 'pageerror: ' + e.message, url: '' }));
  page.on('dialog', d => d.accept());
  await page.goto(h.url('bulk.html'));
  await page.waitForSelector('body[data-ready="1"]');
  const text = sel => page.textContent(sel).then(s => s.trim());
  const table = () => page.$$eval('#tbody tr', trs => trs.map(tr => {
    const c = [...tr.children].map(td => td.innerText.trim());
    return { domain: tr.dataset.domain, company: c[2], platform: c[3], helpdesk: c[4], fit: c[5], emails: c[6], phones: c[7], tracker: c[8],
      dnc: !!tr.querySelector('.pill.dnc'), link: (tr.children[8].querySelector('a') || {}).href || '' };
  }));
  const byDomain = async () => Object.fromEntries((await table()).map(r => [r.domain, r]));
  const lookup = d => page.evaluate(site => chrome.runtime.sendMessage({ type: 'lookup', draft: { site } }), d);

  await check('Run stays disabled until a domain is pasted', async () => {
    assert.ok(await page.isDisabled('#run'));
    assert.ok(await page.isDisabled('#stop'));
    assert.equal(await text('#parseInfo'), 'Paste domains above, one per line.');
    assert.ok(await page.isHidden('#results'));
  });

  await check('pasted lines are normalised (URLs, emails, case), de-duplicated and capped at 200', async () => {
    await page.fill('#input', 'acme-socks.com\nhttps://www.Acme-Socks.com/collections/all\njane@acme-socks.com\nnot a domain\nAcme Socks\tacme-socks.com\n\nwickandwax.co');
    assert.equal(await text('#parseInfo'), '2 domains to check · 3 duplicates removed · 1 line skipped (not a domain: not a domain)');
    assert.ok(await page.isEnabled('#run'));
    await page.fill('#input', Array.from({ length: 205 }, (_, i) => 'shop' + i + '.com').join('\n') + '\nshop1.com');
    assert.equal(await text('#parseInfo'), '200 domains to check · 1 duplicate removed · only the first 200 are checked, 5 left out');
  });

  await check('Import file adds the domains from a .csv below the pasted ones', async () => {
    await page.fill('#input', 'acme-socks.com');
    const file = path.join(tmp, 'list.csv');
    fs.writeFileSync(file, 'Company,Website\r\nWick & Wax,wickandwax.co\r\n"Plain, Studio",https://plainstudio.io/about\r\nacme,acme-socks.com\r\n');
    await page.setInputFiles('#importFile', file);
    await page.waitForFunction(() => document.getElementById('input').value.includes('Company,Website'));
    assert.equal(await page.inputValue('#input'), 'acme-socks.com\nCompany,Website\nWick & Wax,wickandwax.co\n"Plain, Studio",https://plainstudio.io/about\nacme,acme-socks.com');
    assert.equal(await text('#parseInfo'), '3 domains to check · 1 duplicate removed · 1 line skipped (not a domain: Company,Website)');
  });

  const domains = ['acme-socks.com', 'wickandwax.co', 'plainstudio.io', 'kestrelcoffee.com', 'broken-store.com', 'gone-store.com', 'apex-dead.com', 'slow-store.com'];
  await page.fill('#input', domains.join('\n'));
  const started = Date.now();
  await page.click('#run');
  const ran = await page.waitForFunction(() => /^Checked 8 of 8/.test(document.getElementById('progress').textContent), null, { timeout: 45000 }).then(() => true, () => false);
  const elapsed = Date.now() - started;

  await check('run: one row per domain with company, platform, helpdesk, fit and contacts', async () => {
    assert.ok(ran, 'run finished');
    const t = await byDomain();
    assert.deepEqual((await table()).map(r => r.domain), domains, 'input order kept');
    const a = t['acme-socks.com'];
    assert.deepEqual([a.company, a.platform, a.helpdesk, a.fit], ['Acme Socks', 'Shopify', 'Gorgias', 'Fit']);
    assert.equal(a.emails, 'hello@acmesocks.com\nwholesale@acmesocks.com');
    assert.equal(a.phones, '+1-310-709-2393\n(512) 555-0199', 'tel: link and the same number as text count once');
    const w = t['wickandwax.co'];
    assert.deepEqual([w.company, w.platform, w.helpdesk, w.fit, w.emails], ['Wick & Wax', 'WooCommerce', '—', 'Maybe', 'orders@wickandwax.co']);
    const p = t['plainstudio.io'];
    assert.deepEqual([p.company, p.platform, p.helpdesk, p.fit, p.emails, p.phones], ['Plain Studio', '—', '—', 'No fit', 'studio@plainstudio.io', '—']);
    const k = t['kestrelcoffee.com'];
    assert.deepEqual([k.company, k.platform, k.helpdesk, k.fit, k.emails], ['Kestrel Coffee', 'Shopify', 'Zendesk', 'Fit', 'trade@kestrelcoffee.com']);
    assert.equal(t['apex-dead.com'].fit, 'No fit', 'https://www.<domain>/ is tried when the bare domain does not answer');
    assert.equal(await page.$eval('tr[data-domain="acme-socks.com"] .pill.fit', e => e.title), 'Shopify store');
  });

  await check('errors are shown per row: HTTP 500, unreachable, timeout (10 s)', async () => {
    const t = await byDomain();
    assert.equal(t['broken-store.com'].fit, 'HTTP 500');
    assert.equal(t['gone-store.com'].fit, 'unreachable');
    assert.equal(t['slow-store.com'].fit, 'timeout');
    assert.ok(elapsed >= 9500 && elapsed < 30000, 'the hanging site was given up after about 10 s (run took ' + elapsed + ' ms)');
    const n = host => hits.filter(x => x === host).length;
    assert.deepEqual([n('broken-store.com'), n('www.broken-store.com'), n('gone-store.com'), n('www.gone-store.com'), n('slow-store.com'), n('www.slow-store.com')], [1, 0, 1, 1, 1, 0]);
    assert.equal(await page.$eval('tr[data-domain="slow-store.com"] td:nth-child(6) span', e => e.className), 'err-text');
  });

  await check('Tracker and Pipeline matches come from the index the background loaded from the backend', async () => {
    const t = await byDomain();
    const ma = (await lookup('acme-socks.com')).match, mk = (await lookup('kestrelcoffee.com')).match;
    assert.ok(ma && ma.sheet === 'Tracker', 'acme-socks.com is a Tracker row in the mock data');
    assert.ok(mk && mk.sheet === 'Pipeline', 'kestrelcoffee.com is a Pipeline deal in the mock data');
    assert.equal(t['acme-socks.com'].tracker, ['Tracker', [ma.owner, ma.stage].filter(Boolean).join(' · '), 'row ' + ma.row].join('\n'));
    assert.ok(t['acme-socks.com'].link.endsWith('#gid=' + trackerGid + '&range=A' + ma.row), t['acme-socks.com'].link);
    assert.equal(t['kestrelcoffee.com'].tracker, ['Pipeline', [mk.owner, mk.stage].filter(Boolean).join(' · ')].filter(Boolean).join('\n'));
    for (const d of ['wickandwax.co', 'plainstudio.io', 'broken-store.com', 'slow-store.com']) assert.equal(t[d].tracker, 'No', d);
    assert.ok(await page.isHidden('#trackerNote'));
  });

  await check('do-not-contact rows are flagged (listed domain or listed address on the page)', async () => {
    const t = await byDomain();
    assert.deepEqual(domains.filter(d => t[d].dnc), ['wickandwax.co', 'plainstudio.io', 'apex-dead.com']);
  });

  await check('progress line summarises the run', async () => {
    assert.match(await text('#progress'), /^Checked 8 of 8 in (\d+ min )?\d+ s · 2 fit · 1 maybe · 2 no fit · 3 could not be checked$/);
    assert.equal(await page.$eval('#barFill', e => e.style.width), '100%');
    assert.ok(await page.isEnabled('#run'));
    assert.ok(await page.isDisabled('#stop'));
  });

  await check('sort by fit: fit, maybe, no fit, then errors; clicking again restores the input order', async () => {
    await page.click('#sortFit');
    assert.equal(await page.getAttribute('#sortFit', 'aria-pressed'), 'true');
    assert.deepEqual((await table()).map(r => r.domain), ['acme-socks.com', 'kestrelcoffee.com', 'wickandwax.co', 'plainstudio.io', 'apex-dead.com', 'broken-store.com', 'gone-store.com', 'slow-store.com']);
    await page.click('#sortFit');
    assert.deepEqual((await table()).map(r => r.domain), domains);
  });

  let tsv = '';
  await check('Copy as TSV gives paste-ready rows with a header and formula-safe cells', async () => {
    await page.evaluate(() => { window.__clip = []; navigator.clipboard.writeText = async t => { window.__clip.push(t); }; });
    await page.click('#copyTsv');
    tsv = await page.evaluate(() => window.__clip[0] || '');
    const lines = tsv.split('\n');
    assert.equal(lines.length, 10, 'header + 8 rows + final newline');
    assert.equal(lines[0], COLUMNS.join('\t'));
    assert.ok(lines.slice(0, 9).every(l => l.split('\t').length === 10), 'every row has 10 cells');
    const ma = (await lookup('acme-socks.com')).match;
    assert.equal(lines[1], ['acme-socks.com', 'Acme Socks', 'Shopify', 'Gorgias', 'Fit', 'hello@acmesocks.com, wholesale@acmesocks.com',
      "'+1-310-709-2393, (512) 555-0199", 'Tracker: ' + [ma.owner, ma.stage].filter(Boolean).join(', '), '', ''].join('\t'));
    assert.equal(lines[2], ['wickandwax.co', 'Wick & Wax', 'WooCommerce', '', 'Maybe', 'orders@wickandwax.co', '', 'No', 'yes', ''].join('\t'));
    assert.equal(lines[5], ['broken-store.com', '', '', '', '', '', '', 'No', '', 'HTTP 500'].join('\t'));
    assert.ok(lines[8].startsWith('slow-store.com\t') && lines[8].endsWith('\ttimeout'));
    assert.match(await text('#copyMsg'), /^Copied 8 rows with a header row/);
  });

  await check('Download CSV: same rows, quoted where needed, UTF-8 BOM for Excel', async () => {
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#downloadCsv')]);
    assert.match(dl.suggestedFilename(), /^prospector-fit-check-\d{4}-\d{2}-\d{2}\.csv$/);
    const csv = fs.readFileSync(await dl.path(), 'utf8');
    assert.ok(csv.startsWith('﻿' + COLUMNS.join(',') + '\r\n'));
    const lines = csv.slice(1).split('\r\n');
    assert.equal(lines.length, 10);
    assert.ok(lines[1].startsWith('acme-socks.com,Acme Socks,Shopify,Gorgias,Fit,"hello@acmesocks.com, wholesale@acmesocks.com","\'+1-310-709-2393, (512) 555-0199",'), lines[1]);
    assert.equal(lines[2], 'wickandwax.co,Wick & Wax,WooCommerce,,Maybe,orders@wickandwax.co,,No,yes,');
  });

  await check('screenshot test/screens/bulk.png', async () => {
    await page.click('#sortFit');
    await page.waitForTimeout(300); // progress bar transition
    const cdp = await h.context.newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1240, height: 860, deviceScaleFactor: 2, mobile: false });
    fs.mkdirSync(path.join(H.ROOT, 'test', 'screens'), { recursive: true });
    await page.screenshot({ path: path.join(H.ROOT, 'test', 'screens', 'bulk.png'), fullPage: true });
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await page.click('#sortFit');
  });

  await check('Stop aborts the checks in flight and leaves the rest unchecked', async () => {
    const hang = Array.from({ length: 7 }, (_, i) => 'hang-' + (i + 1) + '.com');
    await page.fill('#input', hang.join('\n'));
    await page.click('#run');
    await page.waitForFunction(() => [...document.querySelectorAll('#tbody tr')].filter(tr => tr.innerText.includes('Checking…')).length === 4);
    assert.ok(await page.isEnabled('#stop'));
    await page.click('#stop');
    await page.waitForFunction(() => /^Stopped after 0 of 7/.test(document.getElementById('progress').textContent), null, { timeout: 5000 });
    const t = await table();
    assert.deepEqual(t.map(r => r.fit), ['stopped', 'stopped', 'stopped', 'stopped', 'Not checked', 'Not checked', 'Not checked']);
    await page.waitForTimeout(300);
    assert.deepEqual(hang.map(d => hits.filter(x => x === d).length), [1, 1, 1, 1, 0, 0, 0], 'nothing fetched after Stop');
    assert.equal(hits.filter(x => /^www\.hang-/.test(x)).length, 0);
    assert.ok(await page.isEnabled('#run'));
    assert.ok(await page.isDisabled('#stop'));
    assert.equal(await page.getAttribute('#input', 'readonly'), null);
  });

  await check('read-only: the backend wrote nothing and was only asked to read', async () => {
    const state = await (await fetch(mb.url + '/__state')).json();
    assert.deepEqual(state.writes, []);
    assert.ok(backendActions.every(a => a === 'index' || a === 'meta'), 'backend actions: ' + backendActions.join(', '));
  });

  await check('no console errors (Chrome logs failed loads of the deliberately broken test sites; nothing else)', async () => {
    const expected = /^https:\/\/(www\.)?(broken-store|gone-store|apex-dead|slow-store|hang-\d)\.com\//;
    const other = consoleErrors.filter(e => !(/^Failed to load resource/.test(e.text) && expected.test(e.url)));
    assert.deepEqual(other, [], 'console errors: ' + JSON.stringify(other));
  });

  await page.close();
  await h.close();
  await mb.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  const failed = results.filter(r => !r).length;
  console.log(`\nbulk.spec.js: ${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
