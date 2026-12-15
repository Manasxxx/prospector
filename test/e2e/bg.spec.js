// E2E tests for bg.js: detection, badge, context, enrich, the Apps Script client and its flows (log, update, due,
// meta, index, lookup, dnc, stats), quick-log, alarms and notifications.
// Run: node test/e2e/bg.spec.js   Prints PASS/FAIL per check; exit code 0 = everything passed.
// Backend: test/mock-backend.js when it exists and answers; otherwise the contract stub at the bottom of this file.
const H = require('../harness');
const fs = require('fs'), path = require('path'), http = require('http'), vm = require('vm');
const { spawn } = require('child_process');

const TOKEN = 'test-token';
const NO_ENDPOINT = 'Connect your Tracker in Settings first.';
const NOT_JSON = 'The Apps Script replied with a web page instead of data. Check the deployment allows "Anyone" and the URL ends in /exec.';
const GREEN = [26, 127, 55, 255], AMBER = [154, 103, 0, 255], BLUE = [11, 107, 203, 255], RED = [198, 40, 40, 255];

/* ---------------- tiny test kit ---------------- */
const results = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(actual, expected, what = 'value') {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(what + ': expected ' + e + ', got ' + a);
}
// chrome.storage hands objects back with sorted keys: compare those without caring about key order.
const sortKeys = v => JSON.parse(JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));
const same = (actual, expected, what) => eq(sortKeys(actual), sortKeys(expected), what);
async function check(name, fn) {
  try { await fn(); results.push(true); console.log('PASS ' + name); }
  catch (e) { results.push(false); console.log('FAIL ' + name + ' :: ' + ((e && e.message) || e)); }
}
async function until(fn, what, ms = 6000) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error('timed out waiting for ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
    await sleep(100);
  }
}

// shared.js in Node (same helpers the extension uses), for expected values and the stub backend.
const TEST_TRACKER = 'https://docs.google.com/spreadsheets/d/test-tracker-id/edit';
const S = (() => {
  const ctx = { chrome: {}, console, URL, Intl, Date, decodeURIComponent };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(H.ROOT, 'shared.js'), 'utf8'), ctx);
  vm.runInContext(`TRACKER_URL = ${JSON.stringify(TEST_TRACKER)}`, ctx); // what getSettings() sets in the extension
  return new Proxy({}, { get: (_, k) => vm.runInContext(String(k), ctx) });
})();

async function post(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) });
  return r.json();
}

async function startBackend() {
  const file = path.join(H.ROOT, 'test', 'mock-backend.js');
  if (!fs.existsSync(file)) { console.log('NOTE test/mock-backend.js is missing: using the stub backend in bg.spec.js'); return startStub(); }
  const child = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const url = await new Promise((resolve, reject) => {
      let buf = '';
      const t = setTimeout(() => reject(new Error('no MOCK_BACKEND line within 8 s')), 8000);
      child.stdout.on('data', d => { buf += d; const m = buf.match(/MOCK_BACKEND (\S+)/); if (m) { clearTimeout(t); resolve(m[1]); } });
      child.on('exit', code => { clearTimeout(t); reject(new Error('exited with code ' + code)); });
    });
    const probe = await post(url, { token: TOKEN, action: 'meta' });
    if (!probe || !probe.ok || !probe.lists) throw new Error('meta answered ' + JSON.stringify(probe).slice(0, 160));
    return { kind: 'mock', url, stop: () => child.kill() };
  } catch (e) {
    child.kill();
    console.log('NOTE test/mock-backend.js did not work (' + e.message + '): using the stub backend in bg.spec.js');
    return startStub();
  }
}

// Redirect (like Apps Script's 302 to googleusercontent) and a never-answering endpoint for the timeout check.
function startHelper() {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      if (req.url.startsWith('/exec')) { req.resume(); res.writeHead(302, { location: '/echo?user_content_key=x' }).end(); return; }
      if (req.url.startsWith('/echo')) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, lists: { 'Lead Stage': ['New'] }, gid: 7, method: req.method })); return; }
      if (req.url.startsWith('/slow')) { req.resume(); return; } // never answers
      res.writeHead(404).end();
    });
    srv.listen(0, '127.0.0.1', () => resolve({ url: 'http://127.0.0.1:' + srv.address().port, stop: () => { srv.closeAllConnections(); srv.close(); } }));
  });
}

(async () => {
  const backend = await startBackend();
  const helper = await startHelper();
  console.log('backend: ' + backend.kind + ' ' + backend.url);
  const h = await H.launch();
  const rnd = Math.random().toString(36).slice(2, 7);
  try {
    const client = await h.context.newPage(); // extension page: sends runtime messages like the popup does
    await client.goto(h.url('test/fixtures/bg-blank.html'));
    const send = msg => client.evaluate(m => chrome.runtime.sendMessage(m), msg);
    const sw = (fn, arg) => h.sw.evaluate(fn, arg);
    const badge = tabId => sw(async tabId => ({
      text: await chrome.action.getBadgeText({ tabId }),
      color: await chrome.action.getBadgeBackgroundColor({ tabId }),
      title: await chrome.action.getTitle({ tabId })
    }), tabId);
    const open = async url => {
      const page = await h.context.newPage();
      await page.goto(url);
      return { page, id: await until(() => h.tabId(page), 'the tab id of ' + url) };
    };
    const local = () => h.storage('local');
    const setSync = v => h.storage('sync', { owner: 'Manas', me: 'Manas', trackerUrl: TEST_TRACKER, ...v }); // defaults ship without these
    const stats = async () => (await local()).stats || { logged: 0, calls: 0 };
    // Capture notifications and the JSON bodies bg posts to the backend.
    await sw(() => {
      self.__notes = [];
      const create = chrome.notifications.create.bind(chrome.notifications);
      chrome.notifications.create = (id, opt) => { self.__notes.push({ id, title: opt.title, message: opt.message, iconUrl: opt.iconUrl, type: opt.type }); return create(id, opt); };
      self.__posts = [];
      const realFetch = self.fetch;
      self.fetch = (u, o) => { if (o && o.method === 'POST') { try { self.__posts.push(JSON.parse(o.body)); } catch { /* not JSON */ } } return realFetch(u, o); };
    });
    const notes = () => sw(() => self.__notes.splice(0));
    const posts = () => sw(() => self.__posts.splice(0));

    /* ======== Alarms after install ======== */
    await check('alarm "index" repeats every 360 minutes', async () => {
      const a = await until(() => sw(() => chrome.alarms.get('index')), 'the index alarm');
      eq(a.periodInMinutes, 360, 'periodInMinutes');
    });
    await check('alarm "files" repeats every 5 minutes; files on disk = running version: no reload', async () => {
      const a = await until(() => sw(() => chrome.alarms.get('files')), 'the files alarm');
      eq([a.periodInMinutes, await sw(() => checkFiles())], [5, false], '[periodInMinutes, reloaded]');
    });
    await check('a new version on disk waits while a Prospector page is open', async () => {
      const p = await h.context.newPage();
      await p.goto(h.url('options.html'));
      const r = await sw(async () => {
        const f = self.fetch;
        self.fetch = async () => new Response('{"version":"9.9.9"}');
        try { return await checkFiles(); } finally { self.fetch = f; }
      });
      await p.close();
      eq(r, false, 'reloaded');
    });
    await check('update install notifies the new version; reloading the same version does not', async () => {
      await notes();
      const v = await sw(() => { onInstalled({ reason: 'update', previousVersion: '0.9.0' }); onInstalled({ reason: 'update', previousVersion: chrome.runtime.getManifest().version }); return chrome.runtime.getManifest().version; });
      eq((await notes()).map(n => [n.id, n.title]), [['updated', 'Prospector updated to ' + v]], 'notifications');
    });
    await check('alarm "due" is scheduled at the next 12:30 local time (remind on by default)', async () => {
      const a = await until(() => sw(() => chrome.alarms.get('due')), 'the due alarm');
      const t = await sw(ts => { const d = new Date(ts); return [d.getHours(), d.getMinutes(), ts > Date.now(), ts - Date.now() <= 864e5]; }, a.scheduledTime);
      eq(t, [12, 30, true, true], '[hour, minute, future, within 24 h]');
    });

    /* ======== Detection and badge ======== */
    const shop = await open(h.base + '/bg-shop.html'); // host 127.0.0.1: /cdn/shop/ script + routed config.gorgias.chat
    await check('detects Shopify (/cdn/shop/) and Gorgias (routed config.gorgias.chat) for the page host', async () => {
      const s = await until(() => sw(() => sites && sites['127.0.0.1']).then(s => s && s.p && s.h.length && s), 'detection');
      eq([s.p, s.k, s.h], ['Shopify', 'shop', ['Gorgias']], '[p, k, h]');
    });
    await check('Shopify badge: green ✓, tooltip with platform and helpdesk', async () => {
      const b = await until(() => badge(shop.id).then(b => b.text && b), 'the badge');
      eq([b.text, b.color], ['✓', GREEN], '[text, color]');
      assert(b.title.includes('Shopify store') && b.title.includes('Helpdesk: Gorgias'), 'title was ' + JSON.stringify(b.title));
    });
    await check('detections are persisted to chrome.storage.session (sites)', async () => {
      const s = await until(() => h.storage('session').then(x => x.sites && x.sites['127.0.0.1']), 'session sites');
      eq(s.p, 'Shopify', 'p');
    });

    await h.fake('https://plainpage.test/', 'bg-plain.html');
    const plain = await open('https://plainpage.test/');
    await check('no badge and the default tooltip on a plain page', async () => {
      await sleep(600);
      const b = await badge(plain.id);
      eq([b.text, b.title], ['', 'Prospector'], '[text, title]');
    });

    await h.fake('https://bigstore.test/', 'bg-store.html');
    const store = await open('https://bigstore.test/');
    await check('other store platform (BigCommerce): amber ✓', async () => {
      const b = await until(() => badge(store.id).then(b => b.text && b), 'the badge');
      eq([b.text, b.color], ['✓', AMBER], '[text, color]');
      assert(b.title.includes('Ecommerce on BigCommerce'), 'title was ' + JSON.stringify(b.title));
    });

    await setSync({ dnc: ['dncbrand.test'] });
    await h.fake('https://www.dncbrand.test/', 'bg-shop.html');
    const dnc = await open('https://www.dncbrand.test/');
    await check('do-not-contact site: red ! beats the Shopify badge', async () => {
      // The DNC "!" shows at once; the Shopify part of the title follows when the store's requests are seen.
      const b = await until(() => badge(dnc.id).then(b => b.text === '!' && b.title.includes('Shopify store') && b), 'the DNC badge with the Shopify title');
      eq(b.color, RED, 'color');
      assert(b.title.includes('Do not contact') && b.title.includes('Shopify store'), 'title was ' + JSON.stringify(b.title));
    });
    await check('changing the DNC list re-badges open tabs', async () => {
      await setSync({ dnc: ['dncbrand.test', 'plainpage.test'] });
      await until(() => badge(plain.id).then(b => b.text === '!'), 'plain page turning red');
      await setSync({ dnc: ['dncbrand.test'] });
      await until(() => badge(plain.id).then(b => b.text === ''), 'plain page badge cleared');
    });
    await check('autoscan off clears badges; on brings them back', async () => {
      await setSync({ autoscan: false });
      await until(() => badge(shop.id).then(b => b.text === '' && b.title === 'Prospector'), 'badge cleared');
      await setSync({ autoscan: true });
      await until(() => badge(shop.id).then(b => b.text === '✓'), 'badge back');
    });

    await h.fake('https://knownco.test/', 'bg-plain.html');
    await h.fake('https://pipeco.test/', 'bg-plain.html');
    await h.storage('local', { index: { at: Date.now(), map: {
      'd:knownco.test': ['Tracker', 12, 'Manas', 'In Progress', '2026-12-20', 'Jane Roe', 'Known Co'],
      'd:pipeco.test': ['Pipeline', 3, 'Ravi', 'Demo', '', 'Pat Lee', 'Pipe Co'],
      'd:127.0.0.1': ['Tracker', 40, 'Alex', 'New', '', '', 'Local Shop']
    } } });
    const known = await open('https://knownco.test/');
    await check('site in the Tracker index: blue •, tooltip with owner and stage', async () => {
      const b = await until(() => badge(known.id).then(b => b.text && b), 'the badge');
      eq([b.text, b.color], ['•', BLUE], '[text, color]');
      assert(b.title.includes('In Tracker: Manas · In Progress'), 'title was ' + JSON.stringify(b.title));
    });
    await check('store in the index: blue ✓ (seeding the index re-badged the open Shopify tab)', async () => {
      const b = await until(() => badge(shop.id).then(b => b.color[2] === 203 && b), 'blue badge');
      eq([b.text, b.color], ['✓', BLUE], '[text, color]');
      assert(b.title.includes('In Tracker: Alex · New'), 'title was ' + JSON.stringify(b.title));
    });
    const pipe = await open('https://pipeco.test/');
    await check('site in the Sales Pipeline: blue •, tooltip "In Pipeline"', async () => {
      const b = await until(() => badge(pipe.id).then(b => b.text && b), 'the badge');
      eq(b.text, '•', 'text');
      assert(b.title.includes('In Pipeline: Ravi · Demo'), 'title was ' + JSON.stringify(b.title));
    });
    await check('context.match comes from the local index', async () => {
      const c = await send({ type: 'context', tabId: known.id });
      eq([c.match && c.match.sheet, c.match && c.match.row, c.match && c.match.owner, c.match && c.match.stage, c.match && c.match.why], ['Tracker', 12, 'Manas', 'In Progress', 'same domain'], 'match');
    });
    await check('lookup {draft} finds index hits by keysFor, email before domain', async () => {
      const r = await send({ type: 'lookup', draft: { company: 'Something Else', site: 'https://www.knownco.test/about' } });
      eq([r.match && r.match.row, r.match && r.match.company], [12, 'Known Co'], 'match');
      const none = await send({ type: 'lookup', draft: { company: 'Nobody Here Inc' } });
      eq(none.match, null, 'no match');
    });
    await check('removing the index restores the plain Shopify badge', async () => {
      await sw(() => chrome.storage.local.remove('index'));
      await until(() => badge(shop.id).then(b => JSON.stringify(b.color) === JSON.stringify([26, 127, 55, 255])), 'green again');
    });

    /* ======== Context ======== */
    await h.fake('https://www.acme-outdoor.test/', 'bg-site.html');
    const site = await open('https://www.acme-outdoor.test/');
    await check('context for a site: host, origin, company (og:site_name), emails and phones', async () => {
      const c = await send({ type: 'context', tabId: site.id });
      eq([c.host, c.origin, c.url], ['acme-outdoor.test', 'https://www.acme-outdoor.test', 'https://www.acme-outdoor.test/'], '[host, origin, url]');
      eq(c.page.kind, 'site', 'kind');
      eq(c.page.company, 'Acme Outdoor', 'company');
      eq(c.page.emails.slice().sort(), ['press@acme-outdoor.test', 'sales@acme-outdoor.test'], 'emails');
      eq(c.page.phones.slice().sort(), ['(512) 555-0142', '+1-737-555-0100'].sort(), 'phones');
      eq([c.site, c.fit.level, c.dnc, c.match, c.notes], [{ p: '', k: '', h: [] }, 'none', false, null, []], '[site, fit, dnc, match, notes]');
    });

    await setSync({ notes: 'Gorgias: Battlecard: https://example.com/compare/gorgias\nZendesk: Comparison page: https://example.com/compare/zendesk-ai\ngorgias : second note' });
    await h.fake('https://www.brightsocks.test/', 'bg-shop.html');
    const bright = await open('https://www.brightsocks.test/');
    await check('context for a Shopify store: site record, fit, company from title + domain, helpdesk notes', async () => {
      await until(() => sw(() => sites['brightsocks.test'] && sites['brightsocks.test'].h.length), 'detection');
      const c = await send({ type: 'context', tabId: bright.id });
      eq([c.site.p, c.site.k, c.site.h, c.fit.level], ['Shopify', 'shop', ['Gorgias'], 'fit'], '[p, k, h, fit]');
      eq(c.page.company, 'Bright Socks', 'company');
      eq(c.page.emails, ['hello@brightsocks.test'], 'emails');
      eq(c.page.phones, ['+1 (512) 555-0199'], 'phones');
      eq(c.notes, ['Gorgias: Battlecard: https://example.com/compare/gorgias', 'gorgias : second note'], 'notes');
    });

    await h.fake('https://www.linkedin.com/in/anne-test/**', 'bg-linkedin.html');
    const anne = await open('https://www.linkedin.com/in/anne-test/');
    await check('context for a LinkedIn profile: person, title and company of the current role, city, canonical URL', async () => {
      const c = await send({ type: 'context', tabId: anne.id });
      eq(c.host, 'linkedin.com', 'host');
      eq(c.page, { kind: 'linkedin', person: 'Anne Test', designation: 'Head of CX', company: 'Lumen Threads', city: 'Austin, Texas', linkedin: 'https://www.linkedin.com/in/anne-test/' }, 'page');
    });
    await h.fake('https://www.linkedin.com/in/cara-test/**', 'bg-linkedin3.html');
    const cara = await open('https://www.linkedin.com/in/cara-test/');
    await check('LinkedIn with unknown class names: headline, company and city from the visible text', async () => {
      const c = await send({ type: 'context', tabId: cara.id });
      eq(c.page, { kind: 'linkedin', person: 'Cara Test', designation: 'Founder', company: 'Kestrel Goods', city: 'Brooklyn, New York', linkedin: 'https://www.linkedin.com/in/cara-test/' }, 'page');
    });
    await h.fake('https://www.linkedin.com/in/bob-test/**', 'bg-linkedin2.html');
    const bob = await open('https://www.linkedin.com/in/bob-test/details/experience/');
    await check('LinkedIn without h1: person from the title without "(12) "; designation cut to 120 characters', async () => {
      const c = await send({ type: 'context', tabId: bob.id });
      eq([c.page.kind, c.page.person, c.page.linkedin], ['linkedin', 'Bob Test', 'https://www.linkedin.com/in/bob-test/'], '[kind, person, linkedin]');
      assert(c.page.designation.length <= 120 && c.page.designation.startsWith('VP Operations and Customer Support'), 'designation was ' + JSON.stringify(c.page.designation));
    });
    await h.fake('https://www.linkedin.com/company/acme/**', 'bg-linkedin.html');
    const liCo = await open('https://www.linkedin.com/company/acme/');
    await check('other LinkedIn pages are kind "other"', async () => {
      const c = await send({ type: 'context', tabId: liCo.id });
      eq(c.page, { kind: 'other' }, 'page');
    });
    await check('non-http tabs and unknown tab ids give {host: ""}', async () => {
      const clientId = await h.tabId(client);
      eq(await send({ type: 'context', tabId: clientId }), { host: '' }, 'extension page');
      eq(await send({ type: 'context', tabId: 987654321 }), { host: '' }, 'closed tab');
    });

    /* ======== Enrich ======== */
    const hits = {};
    const count = (url, respond) => h.context.route(url, r => { hits[url] = (hits[url] || 0) + 1; return respond(r); });
    await count('https://www.brightsocks.test/meta.json', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'Bright Socks', city: 'Austin', province: 'Texas', country: 'US', published_products_count: 42, currency: 'USD' }) }));
    await count('https://www.brightsocks.test/pages/contact', r => r.fulfill({ status: 200, contentType: 'text/html', body: fs.readFileSync(path.join(H.FIX, 'bg-contact.html'), 'utf8') }));
    await check('enrich (Shopify): /meta.json -> {name, city "City, Province", country, products}', async () => {
      const r = await send({ type: 'enrich', host: 'brightsocks.test', origin: 'https://www.brightsocks.test', needContacts: false });
      eq(r, { shop: { name: 'Bright Socks', city: 'Austin, Texas', country: 'US', products: 42 }, more: null }, 'enrich');
    });
    await check('enrich needContacts: /pages/contact parsed with contactsFrom(htmlText)', async () => {
      const r = await send({ type: 'enrich', host: 'brightsocks.test', origin: 'https://www.brightsocks.test', needContacts: true });
      eq(r.more, { emails: ['support@brightsocks.test'], phones: ['+1 512 555 0123'] }, 'more');
      eq(r.shop && r.shop.name, 'Bright Socks', 'shop.name');
    });
    await check('enrich results are cached per host in session storage (no refetch)', async () => {
      const r = await send({ type: 'enrich', host: 'brightsocks.test', origin: 'https://www.brightsocks.test', needContacts: true });
      eq([hits['https://www.brightsocks.test/meta.json'], hits['https://www.brightsocks.test/pages/contact']], [1, 1], 'fetch counts');
      eq(r.shop.products, 42, 'cached products');
      const x = (await h.storage('session'))['x:brightsocks.test'];
      assert(x && x.shop && x.more, 'x:brightsocks.test was ' + JSON.stringify(x));
    });
    await count('https://www.acme-outdoor.test/meta.json', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{"name":"wrong"}' }));
    await count('https://www.acme-outdoor.test/pages/contact', r => r.fulfill({ status: 404, contentType: 'text/html', body: 'not found' }));
    await count('https://www.acme-outdoor.test/contact', r => r.fulfill({ status: 200, contentType: 'text/html', body: '<p>Call +44 20 7946 0958 or write to <a href="mailto:hi@acme-outdoor.test">us</a></p>' }));
    await count('https://www.acme-outdoor.test/contact-us', r => r.fulfill({ status: 200, contentType: 'text/html', body: '<p>never@acme-outdoor.test</p>' }));
    await check('enrich (not Shopify): no /meta.json; contact pages tried in order, stopping at the first with results', async () => {
      const r = await send({ type: 'enrich', host: 'acme-outdoor.test', origin: 'https://www.acme-outdoor.test', needContacts: true });
      eq(r, { shop: null, more: { emails: ['hi@acme-outdoor.test'], phones: ['+44 20 7946 0958'] } }, 'enrich');
      eq([hits['https://www.acme-outdoor.test/meta.json'], hits['https://www.acme-outdoor.test/pages/contact'], hits['https://www.acme-outdoor.test/contact'], hits['https://www.acme-outdoor.test/contact-us']], [undefined, 1, 1, undefined], 'fetch counts');
    });
    await check('enrich failures give nulls (meta.json answering HTML, no contacts anywhere)', async () => {
      const r = await send({ type: 'enrich', host: 'dncbrand.test', origin: 'https://www.dncbrand.test', needContacts: true });
      eq(r, { shop: null, more: null }, 'enrich');
    });

    /* ======== Apps Script client ======== */
    await check('no endpoint: "Connect your Tracker in Settings first." (meta falls back to FALLBACK_LISTS)', async () => {
      await setSync({ endpoint: '', token: '' });
      const m = await send({ type: 'meta', refresh: true });
      eq([m.ok, m.error, Object.keys(m.lists).length], [false, NO_ENDPOINT, Object.keys(S.FALLBACK_LISTS).length], '[ok, error, lists]');
      const d = await send({ type: 'due', refresh: true });
      eq([d.ok, d.error], [false, NO_ENDPOINT], 'due');
      const l = await send({ type: 'log', draft: { company: 'X Co' } });
      eq([l.ok, l.error], [false, NO_ENDPOINT], 'log');
    });
    await check('a web page instead of JSON gives the deployment hint', async () => {
      await setSync({ endpoint: h.base + '/bg-plain.html', token: TOKEN });
      const m = await send({ type: 'meta', refresh: true });
      eq([m.ok, m.error], [false, NOT_JSON], '[ok, error]');
    });
    await check('follows the Apps Script style 302 redirect (POST, then GET on the new location)', async () => {
      await setSync({ endpoint: helper.url + '/exec', token: TOKEN });
      const m = await send({ type: 'meta', refresh: true });
      eq([m.ok, m.gid], [true, 7], '[ok, gid]');
      const body = (await posts()).pop();
      eq([body.token, body.action], [TOKEN, 'meta'], 'posted body');
    });
    await check('a backend that never answers times out with a plain sentence', async () => {
      await setSync({ endpoint: helper.url + '/slow' });
      await sw(() => { apiTimeout = 400; });
      const m = await send({ type: 'meta', refresh: true });
      await sw(() => { apiTimeout = 25000; });
      eq(m.ok, false, 'ok');
      assert(/did not answer/.test(m.error), 'error was ' + JSON.stringify(m.error));
    });
    await check('backend errors pass through (wrong token)', async () => {
      await setSync({ endpoint: backend.url, token: 'nope' });
      const m = await send({ type: 'index', refresh: true });
      eq([m.ok, m.error], [false, 'Wrong token'], '[ok, error]');
    });
    await check('unknown message types get {ok:false, error}', async () => {
      const r = await send({ type: 'nope' });
      eq(r.ok, false, 'ok');
      assert(typeof r.error === 'string' && r.error.length > 5, 'error was ' + JSON.stringify(r.error));
    });

    /* ======== Tracker flows against the backend ======== */
    await setSync({ endpoint: backend.url, token: TOKEN });
    await posts(); await notes();
    await check('meta: lists from the backend, cached 24 h in local meta {lists, gid, at}', async () => {
      const m = await send({ type: 'meta', refresh: true });
      assert(m.ok && Array.isArray(m.lists['Lead Stage']), 'meta was ' + JSON.stringify(m).slice(0, 200));
      const at = (await local()).meta.at;
      assert(typeof at === 'number' && Date.now() - at < 60000, 'meta.at was ' + at);
      await posts();
      const again = await send({ type: 'meta' });
      eq([again.ok, (await local()).meta.at, (await posts()).length], [true, at, 0], '[ok, at unchanged, no backend call]');
    });

    const zeta = { company: 'Zeta Bags ' + rnd, person: 'Zoe Quinn', designation: 'Founder', email: 'zoe@zeta' + rnd + '.test', site: 'zeta' + rnd + '.test', stack: 'Shopify, Gorgias', source: 'Organic', subsource: 'Calls', leadType: 'MQL', stage: 'New', next: S.today(), city: 'Austin, TX', comments: 'met at Amplify' };
    await h.fake('https://zeta' + rnd + '.test/', 'bg-plain.html');
    const zetaTab = await open('https://zeta' + rnd + '.test/');
    let zetaRow = 0;
    const before = await stats();
    await check('log: posts toRow(draft) and returns status "added" with a row', async () => {
      const r = await send({ type: 'log', draft: zeta, force: false, quiet: false });
      assert(r.ok && r.status === 'added' && r.row > 1, 'log answered ' + JSON.stringify(r));
      zetaRow = r.row;
      const body = (await posts()).find(p => p.action === 'log');
      eq(body.row, S.toRow(zeta, { owner: 'Manas' }), 'posted row');
      eq([body.token, body.force], [TOKEN, false], '[token, force]');
    });
    await check('log added: stats.logged +1, people[email] = [first, company], index gets the draft keys', async () => {
      const st = await stats();
      eq([st.date, st.logged], [S.today(), (before.logged || 0) + 1], '[date, logged]');
      const l = await local();
      eq(l.people[zeta.email], ['Zoe', zeta.company], 'people');
      const keys = S.keysFor(zeta);
      for (const k of keys) eq(l.index.map[k], ['Tracker', zetaRow, 'Manas', 'New', S.today(), 'Zoe Quinn', zeta.company], 'index ' + k);
    });
    await check('log added: notification "Logged to Tracker", "<company> · row N"', async () => {
      const n = (await notes()).find(x => x.title === 'Logged to Tracker');
      assert(n, 'no notification');
      eq([n.message, n.type, n.iconUrl], [zeta.company + ' · row ' + zetaRow, 'basic', 'icons/128.png'], '[message, type, icon]');
    });
    await check('log added: the open tab of that site turns blue', async () => {
      const b = await until(() => badge(zetaTab.id).then(b => b.text === '•' && b), 'blue badge');
      eq(b.color, BLUE, 'color');
    });
    await check('log duplicate: status "exists" and notification "Already in Tracker" / owner · stage', async () => {
      const r = await send({ type: 'log', draft: zeta, force: false, quiet: false });
      assert(r.ok && r.status === 'exists' && r.match, 'log answered ' + JSON.stringify(r));
      const n = (await notes()).find(x => x.title === 'Already in Tracker');
      assert(n, 'no notification');
      eq(n.message, [r.match.owner, r.match.stage].filter(Boolean).join(' · '), 'message');
      eq((await stats()).logged, (before.logged || 0) + 1, 'logged unchanged');
    });
    await check('log quiet: no notification', async () => {
      const r = await send({ type: 'log', draft: zeta, quiet: true });
      eq(r.status, 'exists', 'status');
      eq((await notes()).length, 0, 'notifications');
    });
    await check('lookup: the logged person is found by email', async () => {
      const r = await send({ type: 'lookup', draft: { email: zeta.email.toUpperCase() } });
      eq([r.match && r.match.row, r.match && r.match.why], [zetaRow, 'same email'], 'match');
    });
    await check('log refuses an empty draft without calling the backend', async () => {
      await posts();
      const r = await send({ type: 'log', draft: { stage: 'New', source: 'Organic' } });
      eq(r.ok, false, 'ok');
      eq((await posts()).length, 0, 'backend calls');
    });

    let dueItem = null;
    await check('due refresh: items from the backend (owner Manas), cached in local due {items, gid, at}', async () => {
      const r = await send({ type: 'due', refresh: true });
      assert(r.ok && Array.isArray(r.items), 'due answered ' + JSON.stringify(r).slice(0, 200));
      dueItem = r.items.find(i => i.company === zeta.company);
      assert(dueItem && dueItem.row === zetaRow, 'logged row not in due items');
      const body = (await posts()).find(p => p.action === 'due');
      eq(body.owner, 'Manas', 'owner sent');
      const c = (await local()).due;
      eq([c.items.length, c.gid, c.at], [r.items.length, r.gid, r.at], 'cache');
    });
    await check('due without refresh answers from the cache', async () => {
      const at = (await local()).due.at;
      const r = await send({ type: 'due' });
      eq([r.ok, r.at, (await posts()).length], [true, at, 0], '[ok, at, backend calls]');
    });
    await check('due response people are merged into local people', async () => {
      const l = await local();
      assert(l.people[zeta.email], 'people lost the logged person');
      const items = l.due.items.filter(i => i.email);
      for (const i of items) for (const e of String(i.email).toLowerCase().split(/\s*,\s*/).filter(Boolean)) assert(Array.isArray(l.people[e]), 'people missing ' + e); // a cell can hold two addresses
    });
    await check('update (No answer): set/inc/note sent, row dropped from the cached due list, calls +1', async () => {
      const { calls = 0, connects = 0 } = await stats();
      const r = await send({ type: 'update', item: dueItem, outcome: 'noanswer' });
      assert(r.ok, 'update answered ' + JSON.stringify(r));
      const body = (await posts()).find(p => p.action === 'update');
      eq(body.row, zetaRow, 'row');
      eq(body.key, { email: zeta.email, company: zeta.company, linkedin: '' }, 'key');
      eq([body.owner, body.inc, body.note], ['Manas', 'Call', 'No answer'], '[owner, inc, note]');
      eq(body.set, { 'Lead Stage': 'Tried Contacting', 'Next Touch Date': S.addBusinessDays(2) }, 'set');
      const c = (await local()).due;
      assert(!c.items.some(i => i.row === zetaRow), 'row still in the due cache');
      const st = await stats();
      eq([st.calls, st.connects, st.people.includes(zeta.email.toLowerCase())], [calls + 1, connects, true], '[calls, connects, person counted]');
    });
    const yak = { company: 'Yak Gear ' + rnd, person: 'Yuri Park', email: 'yuri@yak' + rnd + '.test', stage: 'New', next: S.today() };
    await check('update (Meeting booked + date): Meeting Date set, next cleared, note "... for DD/MM/YYYY"', async () => {
      const l = await send({ type: 'log', draft: yak, quiet: true });
      assert(l.status === 'added', 'log answered ' + JSON.stringify(l));
      const d = await send({ type: 'due', refresh: true });
      const item = d.items.find(i => i.company === yak.company);
      assert(item, 'not due');
      await posts();
      const before = await stats();
      const r = await send({ type: 'update', item, outcome: 'booked', meetingDate: '2026-12-18' });
      assert(r.ok, 'update answered ' + JSON.stringify(r));
      const body = (await posts()).find(p => p.action === 'update');
      eq(body.set, { 'Lead Stage': 'Meeting Booked', 'Next Touch Date': '', 'Meeting Date': '2026-12-18' }, 'set');
      eq(body.note, 'Meeting booked for 18/12/2026', 'note');
      assert(!(await local()).due.items.some(i => i.company === yak.company), 'row still in the due cache');
      const st = await stats();
      eq([st.calls - before.calls, st.connects - before.connects, st.booked - before.booked, st.people.length - before.people.length], [1, 1, 1, 1], 'stats +[calls, connects, booked, people]');
    });
    await check('update (Emailed): no stage change, inc "Email/ Linkedin", calls unchanged', async () => {
      const { calls, touches } = await stats();
      const r = await send({ type: 'update', item: { row: zetaRow, company: zeta.company, email: zeta.email }, outcome: 'emailed' });
      assert(r.ok, 'update answered ' + JSON.stringify(r));
      const body = (await posts()).find(p => p.action === 'update');
      eq([body.set, body.inc, body.note], [{ 'Next Touch Date': S.addBusinessDays(3) }, 'Email/ Linkedin', 'Emailed'], '[set, inc, note]');
      eq([(await stats()).calls, (await stats()).touches], [calls, touches + 1], '[calls, touches]');
    });
    await check('update rejects unknown outcomes and bad meeting dates without calling the backend', async () => {
      const a = await send({ type: 'update', item: dueItem, outcome: 'party' });
      const b = await send({ type: 'update', item: dueItem, outcome: 'booked', meetingDate: '31/02/2026' });
      eq([a.ok, b.ok, (await posts()).length], [false, false, 0], '[ok, ok, backend calls]');
    });

    await check('index refresh: entries -> local index {at, map}, {ok, count, at}', async () => {
      const r = await send({ type: 'index', refresh: true });
      assert(r.ok && r.count >= 2 && typeof r.at === 'number', 'index answered ' + JSON.stringify(r));
      const i = (await local()).index;
      eq(i.at, r.at, 'at');
      const e = i.map['e:' + zeta.email];
      eq([e && e[0], e && e[1]], ['Tracker', zetaRow], 'zeta entry');
      const again = await send({ type: 'index' });
      eq([again.count, again.at], [r.count, r.at], 'cached answer');
    });
    await check('lookup after index refresh: by company name', async () => {
      const r = await send({ type: 'lookup', draft: { company: yak.company } });
      eq([r.match && r.match.company, r.match && r.match.why], [yak.company, 'same company name'], 'match');
    });

    await check('dnc {value}: adds normDnc(value) to sync dnc and returns the list', async () => {
      const r = await send({ type: 'dnc', value: 'Jay G <JayG@DncBrand2.test>' });
      eq(r, { ok: true, list: ['dncbrand.test', 'jayg@dncbrand2.test'] }, 'answer');
      eq((await h.storage('sync')).dnc, ['dncbrand.test', 'jayg@dncbrand2.test'], 'sync dnc');
      eq((await send({ type: 'dnc', value: 'jayg@dncbrand2.test' })).list.length, 2, 'no duplicates');
      eq((await send({ type: 'dnc', value: '  ' })).ok, false, 'empty value');
    });
    await check('lookup team: everyone logged at the company, newest first; kept after an index refresh', async () => {
      const co = 'Team Co ' + rnd, mail = n => n + '@teamco' + rnd + '.test';
      const a1 = await send({ type: 'log', draft: { company: co, person: 'Ana One', email: mail('ana') }, quiet: true });
      const a2 = await send({ type: 'log', draft: { company: co, person: 'Ben Two', email: mail('ben') }, quiet: true, force: true });
      eq([a1.status, a2.status], ['added', 'added'], 'logged');
      const people = async () => (await send({ type: 'lookup', draft: { company: co } })).team.map(t => t.person);
      eq(await people(), ['Ben Two', 'Ana One'], 'after logging');
      eq((await send({ type: 'index', refresh: true })).ok, true, 'index refresh');
      eq(await people(), ['Ben Two', 'Ana One'], 'after an index refresh');
      eq((await send({ type: 'lookup', draft: { company: 'Nobody Here ' + rnd } })).team, [], 'unknown company');
    });
    await check('cadence: No answer / Voicemail follow the call cadence; empty = 2 business days', async () => {
      await h.storage('sync', { cadence: '1, 2, 4, 7' });
      await posts();
      await send({ type: 'update', item: { ...dueItem, calls: 1 }, outcome: 'noanswer' });   // third call: day 4, 2 days after day 2
      await send({ type: 'update', item: { ...dueItem, calls: 9 }, outcome: 'voicemail' });  // past the end: last gap, 3 days
      await send({ type: 'update', item: { ...dueItem, calls: 1 }, outcome: 'connected' });  // not a cadence outcome: 3 days
      const next = (await posts()).filter(p => p.action === 'update').map(p => p.set['Next Touch Date']);
      eq(next, [S.addBusinessDays(2), S.addBusinessDays(3), S.addBusinessDays(3)], 'next touch dates');
      await h.storage('sync', { cadence: '' });
    });
    await check('stats: {date, logged, calls} for today; reset when the date changes', async () => {
      const r = await send({ type: 'stats' });
      const st = await stats();
      eq(r, { date: S.today(), logged: st.logged, calls: st.calls }, 'stats');
      await h.storage('local', { stats: { date: '2020-01-01', logged: 9, calls: 9 } });
      eq(await send({ type: 'stats' }), { date: S.today(), logged: 0, calls: 0 }, 'after a day change');
      await send({ type: 'update', item: dueItem, outcome: 'voicemail' });
      const kept = await stats();
      eq([kept.date, kept.calls, kept.days['2020-01-01'].calls], [S.today(), 1, 9], 'the old day moves into days on the next count');
      await h.storage('local', { stats: st });
    });

    /* ======== Quick-log ======== */
    await notes();
    const quick = tabId => sw(async id => quickLog(await chrome.tabs.get(id)), tabId);
    await check('quickLog: fresh draft from sticky + Shopify tab -> logged with site, stack, company and city', async () => {
      await sw(() => chrome.storage.local.remove('draft'));
      await h.storage('local', { sticky: { source: 'Organic', subsource: 'Calls', leadType: 'MQL' } });
      await posts();
      const r = await quick(bright.id);
      assert(r.ok && r.status === 'added', 'quickLog answered ' + JSON.stringify(r));
      const row = (await posts()).find(p => p.action === 'log').row;
      eq([row['Company name'], row['City'], row['Source'], row['Sub source'], row['Lead Type'], row['Comments']],
        ['Bright Socks', 'Austin, Texas', 'Organic', 'Calls', 'MQL', 'Website: brightsocks.test (Shopify, Gorgias)'], 'row');
      const n = (await notes()).find(x => x.title === 'Logged to Tracker');
      eq(n && n.message, 'Bright Socks · row ' + r.row, 'notification');
      const l = await local();
      same([l.draft, l.sticky], [{ stage: 'New', source: 'Organic', subsource: 'Calls', leadType: 'MQL' }, { source: 'Organic', subsource: 'Calls', leadType: 'MQL' }], '[draft, sticky]');
    });
    await check('quickLog: a draft for another company -> "Draft is for <x>. Open Prospector to choose." and nothing logged', async () => {
      const draft = { company: 'Other Co', site: 'otherco.test', stage: 'New' };
      await h.storage('local', { draft });
      const r = await quick(bright.id);
      eq([r.ok, r.reason], [false, 'offer'], '[ok, reason]');
      const n = await notes();
      assert(n.some(x => x.message === 'Draft is for Other Co. Open Prospector to choose.'), 'notifications ' + JSON.stringify(n));
      eq((await posts()).length, 0, 'backend calls');
      same((await local()).draft, draft, 'draft unchanged');
    });
    await check('quickLog: do-not-contact site or draft email -> refused with a notification', async () => {
      await sw(() => chrome.storage.local.remove('draft'));
      const a = await quick(dnc.id);
      await h.storage('local', { draft: { person: 'Jay G', email: 'jayg@dncbrand2.test', stage: 'New' } });
      const b = await quick(await h.tabId(client));
      eq([a.reason, b.reason], ['dnc', 'dnc'], 'reasons');
      const n = await notes();
      eq(n.filter(x => /do-not-contact/.test(x.message)).length, 2, 'notifications');
      eq((await posts()).length, 0, 'backend calls');
    });
    await check('quickLog: nothing to log -> "Nothing to log yet"', async () => {
      await sw(() => chrome.storage.local.remove('draft'));
      const r = await quick(await h.tabId(client));
      eq(r.reason, 'empty', 'reason');
      assert((await notes()).some(x => x.title === 'Nothing to log yet'), 'notification');
    });
    await check('quickLog on a LinkedIn profile logs the person', async () => {
      const r = await quick(anne.id);
      assert(r.ok && r.status === 'added', 'quickLog answered ' + JSON.stringify(r));
      const row = (await posts()).find(p => p.action === 'log').row;
      eq([row['Person name'], row['Designation'], row['Company name'], row['City'], row['LinkedIn']], ['Anne Test', 'Head of CX', 'Lumen Threads', 'Austin, Texas', 'https://www.linkedin.com/in/anne-test/'], 'row');
    });
    await check('quickLog surfaces backend errors as a notification', async () => {
      await setSync({ endpoint: '' });
      await h.storage('local', { draft: { company: 'Lonely Co', stage: 'New' } });
      const r = await quick(await h.tabId(client));
      eq([r.ok, r.error], [false, NO_ENDPOINT], '[ok, error]');
      assert((await notes()).some(x => x.message === NO_ENDPOINT), 'notification');
      await setSync({ endpoint: backend.url });
    });

    /* ======== Alarms and reminders ======== */
    await check('changing remindAt reschedules the due alarm', async () => {
      await setSync({ remindAt: '07:45' });
      await until(() => sw(async () => { const a = await chrome.alarms.get('due'); const d = a && new Date(a.scheduledTime); return d && d.getHours() === 7 && d.getMinutes() === 45; }), 'alarm at 07:45');
    });
    await check('remind off clears the due alarm; on schedules it again', async () => {
      await setSync({ remind: false });
      await until(() => sw(() => chrome.alarms.get('due')).then(a => !a), 'alarm cleared');
      await setSync({ remind: true });
      await until(() => sw(() => chrome.alarms.get('due')), 'alarm back');
    });
    await check('due alarm: refreshes the list, notifies "N follow-ups due" with the first names, schedules tomorrow', async () => {
      for (const c of ['Alpha', 'Bravo', 'Charlie', 'Delta']) await send({ type: 'log', draft: { company: c + ' Co ' + rnd, stage: 'New', next: S.today() }, quiet: true });
      await notes();
      await sw(() => onAlarm({ name: 'due', scheduledTime: Date.now() }));
      const n = (await notes()).find(x => x.id === 'due');
      assert(n && /^\d+ follow-ups? due$/.test(n.title), 'notification ' + JSON.stringify(n));
      const d = (await local()).due;
      const count = d.items.length;
      eq(n.title, count + (count === 1 ? ' follow-up due' : ' follow-ups due'), 'title');
      const first = d.items.slice(0, 3).map(i => i.company || i.person).filter(Boolean).join(', ');
      eq(n.message, first + (count > 3 ? ' and ' + (count - 3) + ' more' : ''), 'message');
      const a = await sw(() => chrome.alarms.get('due'));
      assert(a && a.scheduledTime > Date.now() + 60000, 'next alarm ' + JSON.stringify(a));
    });
    await check('index alarm refreshes the index when an endpoint is set', async () => {
      await sw(() => chrome.storage.local.remove('index'));
      await sw(() => onAlarm({ name: 'index' }));
      const i = (await local()).index;
      assert(i && i.map && Object.keys(i.map).length > 0, 'index ' + JSON.stringify(i).slice(0, 100));
    });
    await check('clicking the due notification opens the popup', async () => {
      await sw(() => onNotificationClick('due'));
      await until(() => sw(async () => (await chrome.runtime.getContexts({ contextTypes: ['POPUP'] })).length > 0), 'the popup');
    });
    await check('when the popup cannot open, the due click opens the Tracker; a log click opens its row', async () => {
      const urls = await sw(async () => {
        const created = [], realCreate = chrome.tabs.create, realOpen = chrome.action.openPopup;
        chrome.tabs.create = o => { created.push(o.url); return Promise.resolve({}); }; // no real Google Sheets tab in tests
        chrome.action.openPopup = () => Promise.reject(new Error('not allowed'));
        try {
          await onNotificationClick('due');
          await onNotificationClick('row:42:17');
        } finally { chrome.tabs.create = realCreate; chrome.action.openPopup = realOpen; }
        return created;
      });
      const gid = (await local()).due.gid;
      eq(urls, [gid != null ? S.rowUrl(gid) : S.TRACKER_URL, S.rowUrl('42', 17)], 'opened URLs');
    });

    /* ======== Settings: clearing cached data ======== */
    await check('removing session sites (Settings > Clear cached data) also forgets in-memory detections', async () => {
      await sw(() => chrome.storage.session.remove('sites'));
      await until(() => sw(() => !sites['127.0.0.1']), 'sites reset');
      await shop.page.reload();
      await until(() => sw(() => sites['127.0.0.1'] && sites['127.0.0.1'].p === 'Shopify'), 'detected again after reload');
    });
  } finally {
    await h.close();
    backend.stop();
    helper.stop();
  }
  const failed = results.filter(r => !r).length;
  console.log('\nbg.spec.js: ' + (results.length - failed) + ' passed, ' + failed + ' failed (backend: ' + backend.kind + ')');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FAIL bg.spec.js crashed: ' + ((e && e.stack) || e)); process.exit(1); });

/* ---------------- Stub backend: the ARCHITECTURE contract, in memory (used only without a working mock) ---------------- */
function startStub() {
  const rows = []; // Tracker rows {header: value}; sheet row number = index + 2
  const pipeline = [{ company: 'Pipe Co', site: 'pipeco.test', email: 'ceo@pipeco.test', owner: 'Ravi', stage: 'Demo' }];
  const siteOf = r => ((r['Comments'] || '').match(/Website: ([^\s(|]+)/) || [])[1] || '';
  const keysOf = r => S.keysFor({ email: r['Email'], company: r['Company name'], linkedin: r['LinkedIn'], site: siteOf(r) });
  const item = (r, i) => ({ row: i + 2, company: r['Company name'] || '', person: r['Person name'] || '', designation: r['Designation'] || '', email: r['Email'] || '', phone: r['Phone'] || '', linkedin: r['LinkedIn'] || '', city: r['City'] || '', stage: r['Lead Stage'] || '', next: r['Next Touch Date'] || '', calls: +r['Call'] || 0, emails: +r['Email/ Linkedin'] || 0 });
  function handle(q) {
    if (q.token !== TOKEN) return { ok: false, error: 'Wrong token' };
    if (q.action === 'meta') return { ok: true, lists: JSON.parse(JSON.stringify(S.FALLBACK_LISTS)), gid: 0, headers: Object.values(S.HEADERS) };
    if (q.action === 'log') {
      const keys = keysOf(q.row);
      const i = q.force ? -1 : rows.findIndex(r => keysOf(r).some(k => keys.includes(k)));
      if (i >= 0) { const r = rows[i]; return { ok: true, status: 'exists', gid: 0, match: { sheet: 'Tracker', row: i + 2, why: 'same email', person: r['Person name'] || '', company: r['Company name'] || '', owner: r['SDR Owner'], stage: r['Lead Stage'], next: r['Next Touch Date'] || '' } }; }
      rows.push({ ...q.row });
      return { ok: true, status: 'added', row: rows.length + 1, gid: 0, skipped: [] };
    }
    if (q.action === 'due') {
      const t = S.today();
      const items = rows.map(item).filter((it, i) => rows[i]['SDR Owner'] === q.owner && it.next && it.next <= t && !S.CLOSED_STAGES.includes(it.stage))
        .sort((a, b) => (a.next < b.next ? -1 : a.next > b.next ? 1 : 0)).slice(0, 300);
      return { ok: true, items, people: items.filter(i => i.email).map(i => [i.email, i.person, i.company]), gid: 0 };
    }
    if (q.action === 'update') {
      const r = rows[q.row - 2];
      if (!r) return { ok: false, error: 'Row ' + q.row + ' was not found.' };
      if (r['SDR Owner'] !== q.owner) return { ok: false, error: 'That row belongs to another SDR.' };
      for (const [k, v] of Object.entries(q.set || {})) {
        if (!['Lead Stage', 'Next Touch Date', 'Meeting Date'].includes(k)) return { ok: false, error: 'Cannot set ' + k + '.' };
        r[k] = v;
      }
      if (q.inc === 'Call' || q.inc === 'Email/ Linkedin') r[q.inc] = (+r[q.inc] || 0) + 1;
      if (q.note) r['Comments'] = [r['Comments'], S.ddmm(S.today()) + ': ' + q.note].filter(Boolean).join(' | ');
      return { ok: true, row: q.row, stage: r['Lead Stage'], next: r['Next Touch Date'] || '', calls: +r['Call'] || 0, emails: +r['Email/ Linkedin'] || 0 };
    }
    if (q.action === 'index') {
      const entries = [];
      rows.forEach((r, i) => keysOf(r).forEach(k => entries.push([k, 'Tracker', i + 2, r['SDR Owner'], r['Lead Stage'], r['Next Touch Date'] || '', r['Person name'] || '', r['Company name'] || ''])));
      pipeline.forEach((p, i) => S.keysFor(p).forEach(k => entries.push([k, 'Pipeline', i + 2, p.owner, p.stage, '', '', p.company])));
      return { ok: true, at: Date.now(), entries };
    }
    return { ok: false, error: 'Unknown action' };
  }
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        let q = {};
        try { q = JSON.parse(body || '{}'); } catch { /* empty */ }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(handle(q)));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ kind: 'stub', url: 'http://127.0.0.1:' + srv.address().port + '/exec', stop: () => { srv.closeAllConnections(); srv.close(); } }));
  });
}
