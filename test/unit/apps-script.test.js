'use strict';
// Unit tests for apps-script.gs, run in a Node vm against in-memory fakes (test/fakes.js). Never touches Google.
// Run: node test/unit/apps-script.test.js   (exit code 0 = all passed)
const a = require('assert'), fs = require('fs'), path = require('path'), vm = require('vm'), cp = require('child_process');
const { createBackend, loadFixture } = require('../fakes');

const ROOT = path.resolve(__dirname, '../..');
const TRACKER_ID = 'test-tracker-id';
const PIPELINE_ID = 'test-pipeline-id';
const SRC = fs.readFileSync(path.join(ROOT, 'apps-script.gs'), 'utf8');

// shared.js loaded the same way as test/unit/shared.test.js
const sctx = { chrome: {}, console, URL, Intl, Date, decodeURIComponent };
vm.createContext(sctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'shared.js'), 'utf8'), sctx);
const S = new Proxy({}, { get: (_, k) => vm.runInContext(k, sctx) });
const plain = x => JSON.parse(JSON.stringify(x)); // values from another vm realm -> plain objects
const keysFor = r => plain(S.keysFor(r));

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(true); console.log('PASS ' + name); } catch (e) {
    results.push(false);
    console.log('FAIL ' + name + '\n     ' + String((e && e.stack) || e).split('\n').slice(0, 6).join('\n     '));
  }
}

// helpers
const clone = o => JSON.parse(JSON.stringify(o));
const findRow = (sh, header, value) => { for (let r = 2; r <= sh.lastRow(); r++) if (sh.shown(r, header) === value) return r; return 0; };
const scriptWrites = b => b.writes.filter(w => w.op !== 'manual');
const LOG_ROW = b => ({
  'SDR Owner': 'Manas', 'Create Date': b.ymd(0), 'Source': 'Organic', 'Sub source': 'Calls', 'Lead Type': 'MQL',
  'Company name': 'Zephyr Shoes', 'Person name': '=HYPERLINK("http://x","y")', 'Designation': '+Founder',
  'Phone': 'tel: +1 (650) 555-0199 ext', 'Email': 'zara@zephyrshoes.com', 'LinkedIn': '@zara', 'City': '-Austin',
  'Lead Stage': 'New', 'Next Touch Date': b.ymd(2), 'Meeting Date': b.ymd(7),
  'Comments': 'met at Amplify | Website: zephyrshoes.com (Shopify, Gorgias)', 'Website': 'zephyrshoes.com', 'Foo': 'bar'
});

(async () => {
  /* ---------------- token and request handling ---------------- */
  await test('placeholder TOKEN makes every call fail, even when the client sends the placeholder', () => {
    const b = createBackend({ token: null });
    for (const token of ['CHANGE-ME', 'test-token', '']) {
      const r = b.post({ token, action: 'meta' });
      a.equal(r.ok, false); a.match(r.error, /TOKEN is not set/);
    }
    a.equal(b.writes.length, 0);
  });
  await test('wrong or missing token -> {ok:false, error:"Wrong token"}; bad JSON and unknown action fail cleanly', () => {
    const b = createBackend();
    a.deepEqual(b.post({ token: 'nope', action: 'due', owner: 'Manas' }), { ok: false, error: 'Wrong token' });
    a.deepEqual(b.post({ token: undefined, action: 'meta' }), { ok: false, error: 'Wrong token' });
    a.deepEqual(b.post({ token: 'test-token ', action: 'meta' }), { ok: false, error: 'Wrong token' });
    a.match(JSON.parse(b.call('not json')).error, /Bad request/);
    a.match(JSON.parse(b.call('[1,2]')).error, /Bad request/);
    a.match(b.post({ action: 'drop' }).error, /Unknown action/);
    const out = b.doPost({ postData: { contents: JSON.stringify({ token: 'test-token', action: 'meta' }) } });
    a.equal(out.getMimeType(), 'JSON');
  });

  /* ---------------- meta ---------------- */
  await test('meta: dropdown lists from row-2 validation, deduplicated; gid and headers', () => {
    const b = createBackend();
    const r = b.post({ action: 'meta' });
    a.equal(r.ok, true); a.equal(r.gid, 1988180053);
    a.deepEqual(r.headers, loadFixture('tracker.json').sheets[0].headers);
    const L = plain(S.FALLBACK_LISTS);
    a.deepEqual(r.lists['Source'], L['Source']); // fixture lists "Webinar" twice, like the real sheet
    a.equal(r.lists['Source'].filter(x => x === 'Webinar').length, 1);
    for (const h of ['Sub source', 'Lead Type', 'SDR Owner', 'Size of the customer', 'Lead Stage']) a.deepEqual(r.lists[h], L[h], h);
    a.equal(Object.keys(r.lists).length, 6);
  });
  await test('meta: range-based dropdown (VALUE_IN_RANGE) is read and deduplicated', () => {
    const fx = loadFixture('tracker.json');
    fx.sheets[0].validation['Lead Type'] = { range: 'Nomenclature!A2:A6' };
    const b = createBackend({ tracker: fx });
    a.deepEqual(b.post({ action: 'meta' }).lists['Lead Type'], ['MQL', 'SQL', 'Opp', 'Not sure']);
  });

  /* ---------------- due ---------------- */
  await test('due: owner rows with Next Touch Date <= today, open stages, oldest first; text and serial dates', () => {
    const b = createBackend();
    const r = b.post({ action: 'due', owner: 'Manas' });
    a.equal(r.ok, true); a.equal(r.gid, 1988180053);
    a.deepEqual(r.items.map(i => i.row), [20, 13, 2, 12, 4, 6, 17, 21, 3]);
    a.deepEqual(r.items.map(i => i.next), [-6, -4, -3, -2, -1, -1, -1, -1, 0].map(n => b.ymd(n)));
    a.deepEqual(r.items[2], { row: 2, company: 'Acme Socks', person: 'Ava Example', designation: 'Founder', email: 'ava@acme-socks.com',
      phone: '+1 (512) 555-0101', linkedin: 'https://www.linkedin.com/in/ava-example/', city: 'Austin, TX', stage: 'In Progress', next: b.ymd(-3), calls: 2, emails: 1 });
    const byRow = Object.fromEntries(r.items.map(i => [i.row, i]));
    a.equal(byRow[3].phone, '5125550102');       // number in a text column
    a.equal(byRow[13].company, '1906');          // number as company name
    a.equal(byRow[3].calls, 1); a.equal(byRow[3].emails, 0); // blank counter -> 0
    a.equal(byRow[12].next, b.ymd(-2));          // text date d/m/yyyy, owner "Manas " with a trailing space
    a.deepEqual(b.post({ action: 'due', owner: ' manas ' }).items.map(i => i.row), r.items.map(i => i.row));
    a.deepEqual(b.post({ action: 'due', owner: 'Alex' }).items.map(i => i.row), [14]);
    a.match(b.post({ action: 'due', owner: '' }).error, /owner/i);
  });
  await test('due: people = [email, person, company] for every email of the owner rows', () => {
    const b = createBackend();
    const p = b.post({ action: 'due', owner: 'Manas' }).people;
    const m = Object.fromEntries(p.map(x => [x[0], x]));
    a.deepEqual(m['ava@acme-socks.com'], ['ava@acme-socks.com', 'Ava Example', 'Acme Socks']);
    a.ok(m['pia@pinepaper.com'] && m['orders@pinepaper.com'] && m['june@juniperhome.com'] && m['dana.sample@gmail.com']);
    a.ok(!m['leo@lumenpet.com'] && !m['nora@nimbusnutrition.com']);
    a.equal(p.length, 16);
  });
  await test('due: at most 300 items', () => {
    const fx = loadFixture('tracker.json');
    fx.sheets[0].rows = Array.from({ length: 320 }, (_, i) => ({ 'SDR Owner': 'Manas', 'Company name': 'Co ' + i, 'Lead Stage': 'New', 'Next Touch Date': { date: -(i % 9) } }));
    const r = createBackend({ tracker: fx }).post({ action: 'due', owner: 'Manas' });
    a.equal(r.items.length, 300);
    a.ok(r.items.every((x, i) => i === 0 || r.items[i - 1].next <= x.next));
  });

  /* ---------------- log: writing ---------------- */
  await test('log added: next empty row, real dates + formats, phone as text, apostrophes, skipped headers, Comments', () => {
    const b = createBackend();
    const sh = b.tracker();
    const r = b.post({ action: 'log', row: LOG_ROW(b) });
    a.deepEqual(r, { ok: true, status: 'added', row: 22, gid: 1988180053, skipped: ['Website', 'Foo'] });
    for (const [h, n] of [['Create Date', 0], ['Next Touch Date', 2], ['Meeting Date', 7]]) {
      const c = sh.at(22, h);
      a.equal(typeof c.v, 'number', h + ' stored as a date serial');
      a.equal(sh.formatAt(22, sh.headerIndex(h)), 'dd/MM/yyyy', h + ' format');
      a.equal(Object.prototype.toString.call(sh.valueAt(22, sh.headerIndex(h))), '[object Date]', h + ' reads back as a Date');
      a.equal(sh.shown(22, h), b.dmy(n), h + ' shown as dd/mm/yyyy (Meeting Date column is percent by default)');
    }
    a.equal(sh.formatAt(22, sh.headerIndex('Phone')), '@');
    a.equal(sh.at(22, 'Phone').v, '+1 (650) 555-0199');
    for (const [h, v] of [['Person name', '=HYPERLINK("http://x","y")'], ['Designation', '+Founder'], ['LinkedIn', '@zara'], ['City', '-Austin']]) {
      a.equal(sh.at(22, h).v, v, h); a.equal(sh.at(22, h).q, true, h + ' written with a leading apostrophe');
    }
    a.equal(sh.shown(22, 'Comments'), 'met at Amplify | Website: zephyrshoes.com (Shopify, Gorgias)');
    a.equal(sh.shown(22, 'SDR Owner'), 'Manas'); a.equal(sh.shown(22, 'Lead Stage'), 'New'); a.equal(sh.shown(22, 'Company name'), 'Zephyr Shoes');
    a.ok(!sh.data.some(row => (row || []).some(c => c && c.fx)), 'no formulas anywhere');
    const w = scriptWrites(b);
    a.ok(w.length >= 2 && w.every(x => x.locked), 'all writes under LockService');
    a.equal(w[w.length - 1].op, 'setValues'); a.equal(w[w.length - 1].range, 'A22:T22');
    a.ok(w.slice(0, -1).every(x => x.op === 'setNumberFormat'), 'formats set before the values');
    a.equal(b.post({ action: 'log', row: { 'Company name': 'Second Brand', 'SDR Owner': 'Manas' } }).row, 23);
  });
  await test('log: dropdown case is fixed, values outside a strict dropdown are refused, bad dates refused, identity required', () => {
    const b = createBackend();
    const r = b.post({ action: 'log', row: { 'Company name': 'Yarrow Labs', 'Source': 'organic', 'Lead Stage': 'tried contacting' } });
    a.equal(r.status, 'added');
    a.equal(b.tracker().shown(r.row, 'Source'), 'Organic'); a.equal(b.tracker().shown(r.row, 'Lead Stage'), 'Tried Contacting');
    const n = b.writes.length;
    a.match(b.post({ action: 'log', row: { 'Company name': 'Xeno Co', 'Source': 'Carrier Pigeon' } }).error, /not an allowed Source/);
    a.match(b.post({ action: 'log', row: { 'Company name': 'Xeno Co', 'Next Touch Date': '2026-02-30' } }).error, /Next Touch Date must be a date/);
    a.match(b.post({ action: 'log', row: { 'SDR Owner': 'Manas', 'Create Date': b.ymd(0), 'Lead Stage': 'New' } }).error, /Add a company/);
    a.match(b.post({ action: 'log', row: 'x' }).error, /Nothing to log/);
    a.equal(b.writes.length, n, 'refused logs write nothing');
  });
  await test('log: full sheet grows by one row through the write guard', () => {
    const fx = loadFixture('tracker.json');
    fx.sheets[0].maxRows = 21;
    const b = createBackend({ tracker: fx });
    const r = b.post({ action: 'log', row: { 'Company name': 'Overflow Goods', 'SDR Owner': 'Manas' } });
    a.equal(r.row, 22); a.equal(b.tracker().getMaxRows(), 22);
    a.ok(b.writes.some(w => w.op === 'insertRowsAfter' && w.sheet === 'Tracker'));
  });

  /* ---------------- log: duplicates ---------------- */
  await test('log dedup: each reason in order, Tracker and Pipeline, free-mail rule, force', () => {
    const b = createBackend();
    const dup = row => { const r = b.post({ action: 'log', row }); a.equal(r.status, 'exists', JSON.stringify(row)); a.equal(r.gid, 1988180053); return r.match; };
    a.deepEqual(dup({ 'Email': ' AVA@Acme-Socks.com ', 'Company name': 'Other Co' }),
      { sheet: 'Tracker', row: 2, why: 'same email', person: 'Ava Example', company: 'Acme Socks', owner: 'Manas', stage: 'In Progress', next: b.ymd(-3) });
    a.deepEqual([dup({ 'LinkedIn': 'linkedin.com/in/Ava-Example?trk=x', 'Email': 'new@zedco.com' })].map(m => [m.row, m.why]), [[2, 'same LinkedIn']]);
    let m = dup({ 'Email': 'new.person@acme-socks.com' });
    a.deepEqual([m.sheet, m.row, m.why], ['Tracker', 17, 'same email domain']); // bottom-most matching row
    m = dup({ 'Email': 'x.y@gmail.com', 'Comments': 'Website: cobaltcycles.co.uk (Shopify)' });
    a.deepEqual([m.row, m.why], [4, 'same website']);
    m = dup({ 'Comments': 'Website: https://www.BrambleTea.com/pages/about' });
    a.deepEqual([m.row, m.why], [3, 'same website']); // matches an existing email domain
    m = dup({ 'Company name': 'Bramble Tea Company' });
    a.deepEqual([m.row, m.why], [3, 'same company']);
    m = dup({ 'Email': 'dana.sample@gmail.com', 'Company name': 'Bramble Tea Co' });
    a.deepEqual([m.row, m.why], [6, 'same email']); // email beats company
    m = dup({ 'Email': 'hello@glowtheory.co' });
    a.deepEqual(m, { sheet: 'Pipeline', row: 3, why: 'same email domain', person: 'Gia Sample', company: 'Glow Theory', owner: 'Sam Placeholder', stage: 'Proposal Sent', next: '' });
    m = dup({ 'Comments': 'Website: fjordoutdoor.com (Shopify)' });
    a.deepEqual([m.sheet, m.row, m.why, m.owner, m.stage], ['Pipeline', 2, 'same website', 'Riya Sample', 'Demo Done']);
    m = dup({ 'Comments': 'Website: jadejewelry.co.uk' });
    a.deepEqual([m.sheet, m.row], ['Pipeline', 8]); // second domain of a multi-domain cell
    m = dup({ 'Company name': 'Kestrel Coffee' });
    a.deepEqual([m.sheet, m.row, m.why, m.company], ['Pipeline', 5, 'same company', 'Kestrel Coffee, Inc.']);
    m = dup({ 'Company name': 'Lumen Pet Supply' });
    a.deepEqual([m.sheet, m.row, m.owner], ['Tracker', 14, 'Alex']); // Tracker is checked before the Pipeline
    a.equal(b.writes.length, 0, 'duplicates write nothing');
    // free mail: a different gmail address at a new company is not a duplicate of the gmail rows
    const free = b.post({ action: 'log', row: { 'Email': 'dana.other@gmail.com', 'Company name': 'Brand New Brand' } });
    a.equal(free.status, 'added');
    const free2 = b.post({ action: 'log', row: { 'Email': 'jo.other@gmail.com', 'Company name': 'Another New One' } });
    a.equal(free2.status, 'added'); // Pipeline row with jo@gmail.com does not match by domain
    const forced = b.post({ action: 'log', force: true, row: { 'Email': 'ava@acme-socks.com', 'Company name': 'Acme Socks' } });
    a.equal(forced.status, 'added'); a.equal(forced.row, 24);
  });

  /* ---------------- update ---------------- */
  await test('update: stage, next date, clear date, meeting date format, counters from blank, note append', () => {
    const b = createBackend();
    const sh = b.tracker();
    const key = { email: 'ava@acme-socks.com', company: 'Acme Socks', linkedin: 'https://www.linkedin.com/in/ava-example/' };
    let r = b.post({ action: 'update', row: 2, key, owner: 'Manas', set: { 'Lead Stage': 'Tried Contacting', 'Next Touch Date': b.ymd(4) }, inc: 'Call', note: 'Voicemail' });
    a.deepEqual(r, { ok: true, row: 2, stage: 'Tried Contacting', next: b.ymd(4), calls: 3, emails: 1 });
    a.equal(sh.shown(2, 'Lead Stage'), 'Tried Contacting'); a.equal(sh.shown(2, 'Next Touch Date'), b.dmy(4));
    a.equal(sh.formatAt(2, sh.headerIndex('Next Touch Date')), 'dd/MM/yyyy');
    a.equal(sh.shown(2, 'Comments'), 'Website: acme-socks.com (Shopify) | ' + b.dmy(0) + ': Voicemail');
    r = b.post({ action: 'update', row: 2, key, owner: 'Manas', set: { 'Next Touch Date': '' }, inc: ['Call', 'Email/ Linkedin'] });
    a.deepEqual([r.next, r.calls, r.emails], ['', 4, 2]);
    a.equal(sh.shown(2, 'Next Touch Date'), '');
    r = b.post({ action: 'update', row: 3, key: { email: 'ben@brambletea.com' }, owner: 'Manas', set: { 'Meeting Date': b.ymd(3), 'Lead Stage': 'meeting booked' }, note: 'No answer' });
    a.equal(r.stage, 'Meeting Booked');
    a.equal(sh.formatAt(3, sh.headerIndex('Meeting Date')), 'dd/MM/yyyy'); a.equal(sh.shown(3, 'Meeting Date'), b.dmy(3));
    a.equal(sh.shown(3, 'Comments'), b.dmy(0) + ': No answer');
    r = b.post({ action: 'update', row: 10, key: { email: 'hana@harborkids.com' }, owner: 'Manas', inc: 'Call' });
    a.equal(r.calls, 1); a.equal(sh.at(10, 'Call').v, 1);
    r = b.post({ action: 'update', row: 21, key: { email: 'quinn@quillcoffee.com' }, owner: 'Manas', note: 'Emailed' });
    a.equal(sh.at(21, 'Comments').v, '=not a formula (typed with an apostrophe) | ' + b.dmy(0) + ': Emailed');
    a.equal(sh.at(21, 'Comments').q, true); a.ok(!sh.at(21, 'Comments').fx);
    a.ok(scriptWrites(b).every(w => w.locked && w.id === TRACKER_ID && w.sheet === 'Tracker'));
  });
  await test('update: re-finds a moved row by key among the owner rows; email beats company', () => {
    const b = createBackend();
    const sh = b.tracker();
    sh.data.splice(2, 0, undefined); // someone inserted a row above row 3: Bramble Tea moves to row 4
    const r = b.post({ action: 'update', row: 3, key: { email: 'ben@brambletea.com', company: 'Bramble Tea Co' }, owner: 'Manas', set: { 'Lead Stage': 'In Progress' } });
    a.equal(r.ok, true); a.equal(r.row, 4); a.equal(sh.shown(4, 'Lead Stage'), 'In Progress'); a.equal(sh.shown(3, 'Lead Stage'), '');
    const r2 = b.post({ action: 'update', row: 18, key: { email: 'ava@acme-socks.com', company: 'Acme Socks' }, owner: 'Manas', inc: 'Call' });
    a.equal(r2.row, 2); // row 18 is now Arlo at the same company; the email decides
    const r3 = b.post({ action: 'update', row: 99, key: { company: 'harbor kids' }, owner: 'Manas', inc: 'Call' });
    a.equal(r3.row, 11);
  });
  await test('update: refuses other owners, not found, empty key, bad requests write nothing', () => {
    const b = createBackend();
    const err = req => { const r = b.post(Object.assign({ action: 'update', owner: 'Manas' }, req)); a.equal(r.ok, false, JSON.stringify(req)); return r.error; };
    a.match(err({ row: 14, key: { email: 'leo@lumenpet.com' }, set: { 'Lead Stage': 'Won' } }), /belongs to Alex/);
    a.match(err({ row: 14, key: {}, inc: 'Call' }), /belongs to Alex/);
    a.match(err({ row: 3, key: { email: 'nobody@nowhere.com' }, inc: 'Call' }), /Could not find/);
    a.match(err({ row: 2, key: { email: 'ava@acme-socks.com' }, set: { 'Company name': 'X' } }), /Only Lead Stage/);
    a.match(err({ row: 2, key: { email: 'ava@acme-socks.com' }, inc: 'Meetings' }), /inc must be/);
    a.match(err({ row: 2, key: { email: 'ava@acme-socks.com' }, set: { 'Next Touch Date': '2026-13-01' } }), /must be a date/);
    a.match(err({ row: 2, key: { email: 'ava@acme-socks.com' }, set: { 'Lead Stage': 'Bogus' } }), /not an allowed Lead Stage/);
    a.match(err({ row: 2, key: { email: 'ava@acme-socks.com' }, owner: '' }), /owner/i);
    a.equal(b.writes.length, 0);
    const ok = b.post({ action: 'update', owner: 'Manas', row: 10, key: {}, inc: 'Call' });
    a.deepEqual([ok.ok, ok.row, ok.calls], [true, 10, 1]);
  });

  /* ---------------- index and key parity with shared.js ---------------- */
  await test('index: keys equal shared.js keysFor for Tracker rows (site from Comments) and Pipeline rows (site from Domains)', () => {
    const b = createBackend();
    const r = b.post({ action: 'index' });
    a.equal(r.ok, true); a.ok(typeof r.at === 'number' && Math.abs(r.at - Date.now()) < 60000);
    const expected = new Map();
    const add = (sheet, row, keys) => keys.forEach(k => expected.set(sheet + '|' + k, row)); // later rows win
    const tsh = b.tracker();
    for (let row = 2; row <= tsh.lastRow(); row++) {
      const g = h => tsh.shown(row, h);
      const site = (/Website:\s*([^\s|(]+)/i.exec(g('Comments')) || [])[1] || '';
      const emails = g('Email').split(/,\s*/);
      emails.forEach(email => add('Tracker', row, keysFor({ email, company: g('Company name'), linkedin: g('LinkedIn'), site })));
    }
    const psh = b.pipeline();
    for (let row = 2; row <= psh.lastRow(); row++) {
      const g = h => psh.shown(row, h);
      g('Domains').split(/,\s*/).forEach(site => add('Pipeline', row, keysFor({ email: g('Work Email'), company: g('Company name'), linkedin: g('LinkedIn'), site })));
    }
    const actual = new Map();
    for (const e of r.entries) if (!actual.has(e[1] + '|' + e[0])) actual.set(e[1] + '|' + e[0], e[2]);
    a.deepEqual([...actual.entries()].sort(), [...expected.entries()].sort(), 'the first entry per key per sheet is its bottom-most row');
    const extras = r.entries.length - actual.size;
    a.ok(extras > 0 && r.entries.every((e, i) => r.entries.findIndex(x => x[0] === e[0] && x[1] === e[1]) === i || /^[cd]:/.test(e[0])), 'repeats only for company and domain keys');
    a.equal(new Set(r.entries.map(e => e[0] + '|' + e[1] + '|' + e[2])).size, r.entries.length, 'never the same row twice for a key');
    const e = k => r.entries.find(x => x[0] === k && x[1] === 'Tracker');
    a.deepEqual(e('e:ava@acme-socks.com'), ['e:ava@acme-socks.com', 'Tracker', 2, 'Manas', 'In Progress', b.ymd(-3), 'Ava Example', 'Acme Socks']);
    a.equal(e('d:acme-socks.com')[2], 17); a.equal(e('c:1906')[2], 13); a.ok(e('e:orders@pinepaper.com'));
    a.deepEqual(r.entries.find(x => x[0] === 'c:kestrelcoffee'), ['c:kestrelcoffee', 'Pipeline', 5, 'Sam Placeholder', 'Negotiation', '', 'Kit Example', 'Kestrel Coffee, Inc.']);
    a.ok(!r.entries.some(x => x[0] === 'd:gmail.com'), 'free mail domains are not keys');
    const firstPipeline = r.entries.findIndex(x => x[1] === 'Pipeline');
    a.ok(r.entries.slice(firstPipeline).every(x => x[1] === 'Pipeline'), 'Tracker entries first');
  });
  await test('key helpers match shared.js exactly (curated cases + 4000 random hosts)', () => {
    const ctx = createBackend().ctx;
    const sites = ['acme.com', 'www.acme.com', 'https://www.Acme.com/pages/x', 'HTTP://WWW.ACME.COM', 'acme.com:8080', 'acme.com:', 'acme.com:99999',
      'acme.com:80a', 'user:pw@acme.com/x', '@acme.com', 'user@', 'https://', 'http:acme.com', 'https:\\\\acme.com\\x', 'https:////acme.com',
      ' acme.com ', 'acme\n.com', 'ac me.com', 'acme.com.', '.', 'a..b', 'acme%2Ecom', 'acme%zz.com', 'ac%20me.com', '1800', '1.2.3.4',
      '0x7f.1', '08.1.1.1', '1.2.3.4.5', 'acme.1', '999.1.1.1', 'TBD', 'PlusOne', 'hobbiesville.com/', 'https://swimusa.com/', 'acme.com?x=a@b',
      'acme.com#frag', 'xn--caf-dma.com', 'a_b.com', 'a,b.com', '-acme-.com', 'acme.com/ (Shopify)', 'www.www.acme.com', 'a<b.com', 'a^b.com',
      'a|b.com', 'a*b.com', '%41cme.com', 'acme.com\t', 'https://acme.com:443/', 'https://user@:80/', '0', '0.0.0.0', '256', '4294967295', '4294967296'];
    for (const s of sites) a.equal(ctx.siteKey_(s), S.siteKey(s), 'siteKey ' + JSON.stringify(s));
    const alphabet = 'ab.:/@%2E-0x91 \\?#_[]wWX';
    let seed = 7;
    const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let i = 0; i < 4000; i++) {
      let s = ['', 'http://', 'https://', 'HTTPS:', 'www.'][rnd(5)];
      for (let j = 0, n = 1 + rnd(12); j < n; j++) s += alphabet[rnd(alphabet.length)];
      if (/\[|\]/.test(s)) continue; // IPv6 literals are not emulated (documented)
      a.equal(ctx.siteKey_(s), S.siteKey(s), 'siteKey ' + JSON.stringify(s));
    }
    for (const c of ['Acme Socks, Inc.', '1800 Battery, Inc.', 'Fern & Field', 'Co', 'The Co. Company', 'Pine Paper Co.', 'L.L.C. Shop llc', '', 1906])
      a.equal(ctx.companyKey_(c), S.companyKey(c), 'companyKey ' + c);
    for (const e of ['X@Gmail.com', 'a@mail.acme.com', 'a@acme.com', 'nope', 'a@b@c.com', ' A@ACME.COM '])
      a.equal(ctx.emailDomain_(e), S.emailDomain(e), 'emailDomain ' + e);
    for (const u of ['https://www.linkedin.com/in/Ava-Example/', 'linkedin.com/in/j%C3%A9r%C3%B4me?trk=1', 'https://linkedin.com/company/x', 'LinkedIn.com/in/ABC#x', ''])
      a.equal(ctx.liSlug_(u), S.liSlug(u), 'liSlug ' + u);
    const recs = [{ email: 'Laurie@1800battery.com', company: '1800 Battery, Inc.', linkedin: 'https://www.linkedin.com/in/lauriechampagne/', site: 'www.1800battery.com' },
      { email: 'x@gmail.com', company: 'Co' }, { email: 'a@acme.com', site: 'acme.com', company: 'Acme' }, { company: 'Fern & Field', site: 'https://fernandfield.com/' }];
    for (const r of recs) a.deepEqual(plain(ctx.keysOf_(r.email || '', r.company || '', r.linkedin || '', r.site ? [r.site] : []).all), keysFor(r), JSON.stringify(r));
  });

  /* ---------------- write guard ---------------- */
  await test('write guard: a full run writes only TRACKER_ID / Tracker; Pipeline only read via display values', () => {
    const b = createBackend();
    b.post({ action: 'meta' }); b.post({ action: 'due', owner: 'Manas' }); b.post({ action: 'index' });
    b.post({ action: 'log', row: LOG_ROW(b) }); b.post({ action: 'log', row: { 'Email': 'hello@glowtheory.co' } });
    b.post({ action: 'log', force: true, row: { 'Email': 'hello@glowtheory.co' } });
    b.post({ action: 'update', row: 2, key: { email: 'ava@acme-socks.com' }, owner: 'Manas', set: { 'Meeting Date': b.ymd(1) }, inc: 'Call', note: 'x' });
    b.post({ action: 'update', row: 14, key: { email: 'leo@lumenpet.com' }, owner: 'Manas', inc: 'Call' });
    a.ok(b.writes.length >= 6);
    a.ok(b.writes.every(w => w.id === TRACKER_ID && w.sheet === 'Tracker'), JSON.stringify(b.writes.filter(w => w.id !== TRACKER_ID || w.sheet !== 'Tracker')));
    a.ok(b.svc.opens.every(id => id === TRACKER_ID || id === PIPELINE_ID));
    const reads = new Set(b.pipeline().calls);
    a.ok([...reads].every(m => ['getLastRow', 'getLastColumn', 'getRange', 'getDisplayValues'].includes(m)), [...reads].join());
  });
  await test('write guard: writing anywhere else throws (Pipeline, another Tracker tab, header row, unknown op)', () => {
    const b = createBackend();
    const { ctx } = b;
    a.throws(() => ctx.write_(b.pipeline(), 'values', 2, 1, [['x']]), /Write blocked/);
    a.throws(() => ctx.write_(b.book('tracker').getSheetByName('Nomenclature'), 'values', 2, 1, [['x']]), /Write blocked/);
    a.throws(() => ctx.write_(b.pipeline(), 'insertRowsAfter', 5, 0, 1), /Write blocked/);
    a.throws(() => ctx.write_(b.tracker(), 'values', 1, 1, [['x']]), /header row/);
    a.throws(() => ctx.write_(b.tracker(), 'clear', 3, 1), /unknown write/);
    a.equal(b.writes.length, 0);
  });
  await test('write guard (source): no real sheet id ships in the script, and every write call sits inside write_()', () => {
    a.deepEqual(SRC.match(/['"][A-Za-z0-9_-]{40,}['"]/g) || [], [], 'no spreadsheet id in the public script');
    a.match(SRC, /^var TRACKER_ID = 'PASTE-TRACKER-SHEET-ID';/m);
    a.match(SRC, /^var PIPELINE_ID = '';/m);
    const fn = SRC.slice(SRC.indexOf('function write_('), SRC.indexOf('/* ======================= Sheet access'));
    const rest = SRC.replace(fn, '').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '');
    a.ok(!/\.(setValues?|setNumberFormats?|setFormulas?|insertRows?(After|Before)?|appendRow|deleteRows?|clear\w*|setDataValidations?|insertSheet|deleteSheet|copyTo|moveTo)\s*\(/.test(rest), 'write method outside write_()');
    a.ok(!/getActive|openByUrl|SpreadsheetApp\.create\(|DriveApp|MailApp|GmailApp|UrlFetchApp/.test(SRC), 'no other spreadsheets or services');
    a.ok(!/\?\.|\?\?/.test(SRC.replace(/\/\/.*$/gm, '')), 'no optional chaining / nullish coalescing');
  });

  /* ---------------- robustness ---------------- */
  await test('robust: missing optional columns, missing Pipeline tab, busy lock, other spreadsheet time zone, checkSetup', () => {
    const fx = loadFixture('tracker.json');
    const t = fx.sheets[0];
    const drop = ['Meeting Date', 'City', 'Comments', 'Call', 'AE (if any)'];
    t.headers = t.headers.filter(h => !drop.includes(h));
    t.rows = t.rows.map(r => r && Object.fromEntries(Object.entries(r).filter(([h]) => !drop.includes(h))));
    for (const h of drop) delete t.formats[h];
    const b = createBackend({ tracker: fx, pipeline: { sheets: [{ name: 'Renamed tab', headers: ['x'], rows: [] }] } });
    a.deepEqual(b.post({ action: 'due', owner: 'Manas' }).items.map(i => i.row), [20, 13, 2, 12, 4, 6, 17, 21, 3]);
    const lg = b.post({ action: 'log', row: { 'Company name': 'Gap Co', 'City': 'Austin', 'Comments': 'hi', 'Meeting Date': b.ymd(1) } });
    a.deepEqual([lg.status, lg.skipped], ['added', ['City', 'Comments', 'Meeting Date']]);
    a.match(lg.warning, /Pipeline not checked/);
    a.match(b.post({ action: 'update', row: 2, key: { email: 'ava@acme-socks.com' }, owner: 'Manas', note: 'x' }).error, /no column named "Comments"/);
    a.equal(b.post({ action: 'index' }).ok, true);
    const busy = createBackend();
    busy.svc.lock.busy = true;
    a.match(busy.post({ action: 'log', row: { 'Company name': 'Busy Co' } }).error, /busy/);
    a.equal(busy.writes.length, 0);
    const ny = createBackend({ spreadsheetTz: 'America/New_York' });
    const r = ny.post({ action: 'log', row: { 'Company name': 'Zone Co', 'Next Touch Date': '2027-01-05' } });
    a.equal(ny.tracker().shown(r.row, 'Next Touch Date'), '05/01/2027');
    a.equal(ny.post({ action: 'due', owner: 'Manas' }).ok, true);
    const msg = createBackend().ctx.checkSetup();
    a.match(msg, /All columns found[\s\S]*All columns found[\s\S]*TOKEN is set/);
  });
  await test('robust: huge sheets (7,650 x 20 Tracker, 4,000 x 27 Pipeline), one bulk read per sheet per call', () => {
    const fx = loadFixture('tracker.json');
    const stages = ['New', 'In Progress', 'Tried Contacting', 'Won', 'Not Interested', 'Dormant'];
    fx.sheets[0].maxRows = 7700;
    fx.sheets[0].rows = Array.from({ length: 7649 }, (_, i) => (i % 97 === 50 ? null : {
      'Source': 'Organic', 'Sub source': 'Calls', 'Lead Type': 'MQL', 'SDR Owner': i % 3 ? 'Manas' : 'Alex', 'Company name': 'Brand ' + i,
      'Person name': 'Person ' + i, 'Designation': 'Founder', 'LinkedIn': 'https://www.linkedin.com/in/p' + i, 'Phone': '+1 555 01' + (i % 100),
      'Email': 'p' + i + '@brand' + i + '.com', 'City': 'Austin, TX', 'Create Date': { date: -(i % 60) }, 'Lead Stage': stages[i % 6],
      'Next Touch Date': i % 5 ? { date: (i % 20) - 10 } : { text: (i % 20) - 10 }, 'Call': i % 4, 'Email/ Linkedin': i % 3,
      'Comments': 'Website: brand' + i + '.com (Shopify)'
    }));
    const pfx = loadFixture('pipeline.json');
    pfx.sheets[0].maxRows = 4100;
    pfx.sheets[0].rows = Array.from({ length: 4000 }, (_, i) => ({ 'Sales AE': 'Riya Sample', 'Company name': 'Deal ' + i, 'Domains': 'deal' + i + '.com', 'Person name': 'Buyer ' + i, 'Work Email': 'b' + i + '@deal' + i + '.com', 'Deal Stage': 'Discovery' }));
    const b = createBackend({ tracker: fx, pipeline: pfx });
    const reads = () => b.tracker().calls.filter(m => /^get(Display)?Values$/.test(m)).length + ':' + b.pipeline().calls.filter(m => /^get(Display)?Values$/.test(m)).length;
    const timed = (label, req, expectReads) => {
      b.tracker().calls.length = 0; b.pipeline().calls.length = 0;
      const t0 = Date.now(), r = b.post(req), ms = Date.now() - t0;
      a.equal(r.ok, true, label + ': ' + r.error); a.equal(reads(), expectReads, label + ' reads');
      a.ok(ms < 4000, label + ' took ' + ms + ' ms');
      return r;
    };
    const due = timed('due', { action: 'due', owner: 'Manas' }, '1:0');
    a.equal(due.items.length, 300);
    const idx = timed('index', { action: 'index' }, '1:1');
    a.ok(idx.entries.length > 7000 * 4);
    a.equal(timed('log dup', { action: 'log', row: { 'Email': 'b3999@deal3999.com' } }, '1:1').match.row, 4001);
    a.equal(timed('log', { action: 'log', row: { 'Company name': 'Fresh Brand', 'Email': 'x@freshbrand.com' } }, '1:1').row, 7651);
    a.equal(timed('update', { action: 'update', row: 7000, key: { email: 'p6998@brand6998.com' }, owner: 'Manas', inc: 'Call' }, '1:0').row, 7000);
    timed('meta', { action: 'meta' }, '1:0');
  });

  /* ---------------- mock backend over HTTP ---------------- */
  await test('mock-backend.js: start() serves the API, /__state and /__reset', async () => {
    const mb = await require('../mock-backend').start({ port: 0 });
    try {
      a.match(mb.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      const post = async (p, body) => (await fetch(mb.url + p, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body) })).json();
      a.deepEqual(await post('/', { token: 'nope', action: 'meta' }), { ok: false, error: 'Wrong token' });
      a.equal((await post('/macros/s/x/exec', { token: 'test-token', action: 'meta' })).gid, 1988180053);
      const lg = await post('/', { token: 'test-token', action: 'log', row: { 'Company name': 'HTTP Brand', 'SDR Owner': 'Manas' } });
      a.deepEqual([lg.status, lg.row], ['added', 22]);
      let st = await (await fetch(mb.url + '/__state')).json();
      a.equal(st.tracker.rows.find(r => r._row === 22)['Company name'], 'HTTP Brand');
      a.ok(st.writes.length > 0 && st.writes.every(w => w.id === TRACKER_ID && w.sheet === 'Tracker'));
      a.equal(st.pipeline.sheet, 'Pipeline');
      a.deepEqual(await post('/__reset', {}), { ok: true });
      st = await (await fetch(mb.url + '/__state')).json();
      a.deepEqual([st.writes.length, st.tracker.lastRow], [0, 21]);
      a.equal((await post('/', { token: 'test-token', action: 'due', owner: 'Manas' })).items.length, 9);
    } finally { await mb.close(); }
  });
  await test('mock-backend.js CLI prints MOCK_BACKEND <url> and answers', async () => {
    const child = cp.spawn(process.execPath, [path.join(ROOT, 'test/mock-backend.js'), '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      const url = await new Promise((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('no MOCK_BACKEND line: ' + out)), 5000);
        child.stdout.on('data', d => { out += d; const m = /MOCK_BACKEND (http:\/\/127\.0\.0\.1:\d+)/.exec(out); if (m) { clearTimeout(timer); resolve(m[1]); } });
        child.on('exit', c => reject(new Error('exited ' + c)));
      });
      const r = await (await fetch(url, { method: 'POST', body: JSON.stringify({ token: 'test-token', action: 'index' }) })).json();
      a.equal(r.ok, true); a.ok(r.entries.length > 50);
    } finally { child.kill(); }
  });

  const passed = results.filter(Boolean).length, failed = results.length - passed;
  console.log('\napps-script.test.js: ' + passed + ' passed, ' + failed + ' failed (' + results.length + ' tests)');
  process.exit(failed ? 1 : 0);
})();
