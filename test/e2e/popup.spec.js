// Popup E2E. Run: node test/e2e/popup.spec.js   (exit code 0 = every check passed; one PASS/FAIL line per check)
//
// Part 1 drives popup.html against a stubbed background: chrome.runtime.sendMessage is replaced inside the popup page
// before popup.js runs (addInitScript), so every UI path (matches, duplicates, errors, outcomes) is deterministic and
// the real bg.js never sees those messages. Part 2 runs the same popup against the real bg.js with network-based
// detection on fixture sites, and against test/mock-backend.js when it exists (log, duplicate, wrong token, due list,
// outcome). Nothing leaves the machine: the harness answers every non-local request.
// Screenshots (deviceScaleFactor 2): test/screens/popup-light.png, popup-dark.png (+ popup-due-*.png).
'use strict';
const H = require('../harness');
const fs = require('fs'), path = require('path'), assert = require('assert'), { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const SCREENS = path.join(ROOT, 'test', 'screens');
const ENDPOINT = 'http://127.0.0.1:9/exec'; // "configured" for stubbed runs; nothing listens there
const SHOP_HOST = 'acmesocks.test', WOO_HOST = 'bravotees.test'; // fixture stores opened in real tabs (reserved TLD)
const results = [];
const report = (name, ok, detail) => { results.push(ok); console.log((ok ? 'PASS ' : 'FAIL ') + name + (!ok && detail ? ' :: ' + detail : '')); };
async function check(name, fn) {
  try { await fn(); report(name, true); } catch (e) { report(name, false, String((e && e.message) || e).replace(/\s+/g, ' ').trim().slice(0, 400)); }
}
const skip = (name, why) => console.log('SKIP ' + name + ' :: ' + why);

/* ---------------- Dates (same local-time rules as shared.js) ---------------- */
const pad = n => String(n).padStart(2, '0');
const ymd = (d = new Date()) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const TODAY = ymd();
const daysFrom = n => { const d = new Date(); d.setDate(d.getDate() + n); return ymd(d); };
const dm = s => s.slice(8, 10) + '/' + s.slice(5, 7);

/* ---------------- Scenario data ---------------- */
const STICKY = { source: 'Organic', subsource: 'Calls', leadType: 'MQL' };
const SHOP_CTX = {
  host: 'acmesocks.com', origin: 'https://acmesocks.com', url: 'https://acmesocks.com/',
  site: { p: 'Shopify', k: 'shop', h: ['Gorgias'] }, fit: { level: 'fit', label: 'Shopify store' }, dnc: false,
  page: { kind: 'site', company: 'Acme Socks', emails: ['hello@acmesocks.com'], phones: ['+1 512-555-0199'] },
  match: null, notes: ['Gorgias: Works with Gorgias: https://example.com/integrations/gorgias']
};
const SHOP_ENRICH = { shop: { name: 'Acme Socks Co', city: 'Austin, Texas', country: 'US', products: 124 }, more: { emails: ['jane@acmesocks.com'], phones: [] } };
const WOO_CTX = {
  host: 'bravotees.com', origin: 'https://bravotees.com', url: 'https://bravotees.com/',
  site: { p: 'WooCommerce', k: 'store', h: [] }, fit: { level: 'maybe', label: 'Ecommerce on WooCommerce' }, dnc: false,
  page: { kind: 'site', company: 'Bravo Tees', emails: [], phones: [] }, match: null, notes: []
};
const LI_CTX = person => ({
  host: 'linkedin.com', origin: 'https://www.linkedin.com', url: 'https://www.linkedin.com/in/' + person.slug + '/',
  site: { p: '', k: '', h: [] }, fit: { level: 'none', label: 'No store platform seen' }, dnc: false,
  page: { kind: 'linkedin', person: person.name, designation: person.title, linkedin: 'https://www.linkedin.com/in/' + person.slug + '/' },
  match: null, notes: []
});
const READY = {
  site: 'acmesocks.com', stack: 'Shopify, Gorgias', company: 'Acme Socks', person: 'Jane Doe', designation: 'Head of CX',
  email: 'jane@acmesocks.com', phone: '+1 512-555-0199', city: 'Austin, TX', ...STICKY, stage: 'New', next: TODAY, comments: 'Met at eTail'
};
const TRACKER_MATCH = { sheet: 'Tracker', row: 4821, owner: 'Alex', stage: 'Tried Contacting', next: '2026-12-17', person: 'Jane Doe', company: 'Acme Socks', why: 'same email' };
const DUE = [
  { row: 101, company: 'Northwind Apparel', person: 'Sam Lee', designation: 'COO', email: 'sam@northwind.com', phone: '+1 (212) 555-0101', linkedin: 'https://www.linkedin.com/in/samlee/', city: 'Brooklyn, NY', stage: 'Tried Contacting', next: daysFrom(-5), calls: 2, emails: 1 },
  { row: 102, company: 'Bluebird Candles', person: 'Ana Ortiz', designation: '', email: 'ana@bluebird.co', phone: '', linkedin: '', city: 'Seattle, WA', stage: 'In Progress', next: TODAY, calls: 0, emails: 2 },
  { row: 103, company: 'Copper Kettle Coffee', person: 'Raj Patel', designation: 'Founder', email: '', phone: '(512) 555-0110', linkedin: '', city: '', stage: 'New', next: TODAY, calls: 0, emails: 0 }
];

/* ---------------- Background stub (runs inside the popup page before popup.js) ---------------- */
function stubBg(scn) {
  window.__sent = [];
  window.__opened = 0;
  window.__stub = scn;
  const clone = v => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  chrome.runtime.openOptionsPage = () => { window.__opened++; return Promise.resolve(); };
  chrome.runtime.sendMessage = msg => {
    window.__sent.push(clone(msg));
    const s = window.__stub, t = msg && msg.type, ms = (s.delay || {})[t] || 0;
    let r;
    switch (t) {
      case 'context': r = s.context || { host: '' }; break;
      case 'enrich': r = s.enrich || { shop: null, more: null }; break;
      case 'stats': r = s.stats || { date: '', logged: 0, calls: 0 }; break;
      case 'meta': r = s.meta || { ok: false, error: 'Connect your Tracker in Settings first.' }; break;
      case 'due': r = s.due || { ok: true, items: [], gid: 0, at: Date.now() }; break;
      case 'lookup': {
        const d = msg.draft || {}, hit = (s.lookup || []).find(([k, v]) => String(d[k] || '').trim().toLowerCase() === v);
        r = { ok: true, match: hit ? hit[2] : null, team: (hit && hit[3]) || [] };
        break;
      }
      case 'log': { const q = msg.force ? s.logForce : s.log; r = (Array.isArray(q) ? q.shift() : q) || { ok: false, error: 'No log stub.' }; break; }
      case 'update': {
        const fixed = (s.update || {})[msg.item && msg.item.row];
        if (fixed) { r = fixed; break; }
        const o = OUTCOMES.find(x => x.id === msg.outcome);
        r = { ok: true, row: msg.item.row, stage: o.stage || msg.item.stage, next: o.days == null ? '' : addBusinessDays(o.days),
          calls: (+msg.item.calls || 0) + (o.inc === 'Call' ? 1 : 0), emails: (+msg.item.emails || 0) + (o.inc === 'Email/ Linkedin' ? 1 : 0) };
        break;
      }
      default: r = { ok: false, error: 'Prospector does not understand that request.' };
    }
    return new Promise(res => setTimeout(() => res(clone(r)), ms));
  };
}

/* ---------------- Helpers ---------------- */
let h;
const consoleErrors = [];
const opened = [];
async function reset(sync = {}, local = {}) {
  await h.sw.evaluate(async ([s, l]) => {
    await chrome.storage.local.clear(); await chrome.storage.sync.clear();
    await chrome.storage.sync.set(s); await chrome.storage.local.set(l);
  }, [sync, local]);
}
const configured = (extra = {}) => ({ endpoint: ENDPOINT, token: 'test-token', owner: 'Manas', ...extra });
async function ready(p) { await p.waitForFunction(() => !document.querySelector('#siteBody .skeleton'), null, { timeout: 10000 }); return p; }
// Popup bound to tabId with a stubbed background.
async function popup(tabId, scn) {
  const p = await h.context.newPage();
  await p.addInitScript(stubBg, scn || {});
  await p.goto(h.url('popup.html' + (tabId != null ? '?tab=' + tabId : '')));
  opened.push(p);
  return ready(p);
}
async function closeAll() { while (opened.length) { const p = opened.pop(); if (!p.isClosed()) await p.close(); } }
// What the user sees (innerText, whitespace collapsed).
const text = (p, sel) => p.$eval(sel, e => e.innerText.replace(/\s+/g, ' ').trim());
// What a banner says: its message lines without the action buttons (checked separately).
const said = (p, sel) => p.$eval(sel, e => {
  const acts = [...e.querySelectorAll('.acts')], prev = acts.map(a => a.style.display);
  acts.forEach(a => { a.style.display = 'none'; });
  const t = e.innerText.replace(/\s+/g, ' ').trim();
  acts.forEach((a, i) => { a.style.display = prev[i]; });
  return t;
});
const val = (p, sel) => p.$eval(sel, e => e.value);
const visible = (p, sel) => p.$eval(sel, e => !!(e.offsetWidth || e.offsetHeight) && getComputedStyle(e).visibility !== 'hidden').catch(() => false);
const sent = (p, type) => p.evaluate(t => window.__sent.filter(m => !t || m.type === t), type);
const until = (p, fn, arg, ms = 5000) => p.waitForFunction(fn, arg, { timeout: ms });
const untilText = (p, sel, re, ms = 5000) => until(p, ([s, src, fl]) => { const e = document.querySelector(s); return !!e && new RegExp(src, fl).test(e.innerText.replace(/\s+/g, ' ').trim()); }, [sel, re.source, re.flags], ms)
  .catch(async () => { const t = await text(p, sel).catch(() => '(missing)'); throw new Error(sel + ' text ' + JSON.stringify(t) + ' does not match ' + re); });
const untilVal = (p, sel, v, ms = 5000) => until(p, ([s, x]) => document.querySelector(s) && document.querySelector(s).value === x, [sel, v], ms)
  .catch(async () => { throw new Error(sel + ' value ' + JSON.stringify(await val(p, sel).catch(() => '(missing)')) + ' is not ' + JSON.stringify(v)); });
const stored = async key => (await h.storage('local'))[key];
const clip = async p => { await p.bringToFront(); return p.evaluate(() => navigator.clipboard.readText()); };
const options = (p, sel) => p.$$eval(sel + ' option', os => os.map(o => o.value));
const wait = ms => new Promise(r => setTimeout(r, ms));
async function untilStored(key, pred, ms = 3000) {
  const end = Date.now() + ms;
  let v;
  while (Date.now() < end) { v = await stored(key); if (pred(v)) return v; await wait(100); }
  throw new Error('storage ' + key + ' is ' + JSON.stringify(v));
}

/* ======================= Part 1: popup against a stubbed background ======================= */
async function part1(tabs) {
  /* ---- Shopify site: card, merge, enrich, contacts, clock, notes, copy ---- */
  await reset(configured(), { sticky: STICKY, stats: { date: TODAY, logged: 3, calls: 12 } });
  let p = await popup(tabs.shop, { context: SHOP_CTX, enrich: SHOP_ENRICH, delay: { enrich: 900 }, stats: { date: TODAY, logged: 3, calls: 12 } });
  await check('header shows today counters from stats', () => untilText(p, '#stats', /^3 logged · 12 calls$/));
  await check('clicking the counters copies today and the week so far', async () => {
    await p.click('#stats');
    await untilText(p, '#result', /Numbers copied/);
    assert.match(await clip(p), /^\w{3} \d{1,2} \w{3}: 12 dials, 0 connects \(0% of dials\), 0 meetings booked, 0 email\/LinkedIn touches, 3 new leads logged\.\nWeek so far \(from /);
  });
  await check('context requested for the ?tab id', async () => assert.deepEqual(await sent(p, 'context'), [{ type: 'context', tabId: tabs.shop }]));
  await check('site card: host and Shopify fit pill', async () => {
    assert.equal(await text(p, '#host'), 'acmesocks.com');
    assert.deepEqual(await p.$eval('#fit', e => [e.className, e.textContent]), ['pill fit', 'Shopify store']);
  });
  await check('site card: platform and helpdesk', async () => { const t = await text(p, '#stack'); assert.match(t, /Platform Shopify/); assert.match(t, /Helpdesk Gorgias/); });
  await check('new draft is freshDraft(sticky)', async () => {
    assert.equal(await val(p, '#f-source'), 'Organic'); assert.equal(await val(p, '#f-subsource'), 'Calls');
    assert.equal(await val(p, '#f-leadType'), 'MQL'); assert.equal(await val(p, '#f-stage'), 'New');
  });
  await check('draft merged from the site (company from the page, website + stack)', async () => {
    assert.equal(await val(p, '#f-company'), 'Acme Socks');
    const d = await untilStored('draft', d => d && d.site === 'acmesocks.com');
    assert.equal(d.stack, 'Shopify, Gorgias');
  });
  await check('enrich requested with needContacts=false when the page has emails', async () => {
    await until(p, () => window.__sent.some(m => m.type === 'enrich'));
    assert.deepEqual((await sent(p, 'enrich'))[0], { type: 'enrich', host: 'acmesocks.com', origin: 'https://acmesocks.com', needContacts: false });
  });
  await check('store info shown while loading, then city and products', async () => {
    await untilText(p, '#store', /Checking store details/, 800).catch(() => {}); // usually still loading here
    await untilText(p, '#store', /Acme Socks Co · Austin, Texas, US · 124 products/);
  });
  await check('enrich store name replaces the page-title guess; city filled', async () => {
    await untilVal(p, '#f-company', 'Acme Socks Co');
    assert.equal(await val(p, '#f-city'), 'Austin, Texas');
    await untilStored('draft', d => d.company === 'Acme Socks Co' && d.city === 'Austin, Texas');
  });
  await check('website hint shows what Comments will get', () => untilText(p, '#siteHint', /Website: acmesocks\.com \(Shopify, Gorgias\)/));
  await check('prospect local clock from the draft city', async () => {
    const good = await p.evaluate(() => inCallWindow('America/Chicago', '09:00-17:00'));
    await untilText(p, '#clock', new RegExp('^\\d{1,2}:\\d{2} [AP]M C[SD]T · ' + (good ? 'good time to call' : 'outside calling hours') + '$'));
  });
  await check('competitor note rendered with a safe link', async () => {
    assert.match(await text(p, '#notes'), /^Gorgias: Works with Gorgias: example\.com\/integrations\/gorgias$/);
    assert.deepEqual(await p.$eval('#notes a', a => [a.getAttribute('href'), a.target, a.rel]), ['https://example.com/integrations/gorgias', '_blank', 'noopener noreferrer']);
  });
  await check('contact chips from the page and enrich', async () => {
    await until(p, () => document.querySelectorAll('#contacts .contact').length === 3);
    assert.deepEqual(await p.$$eval('#contacts .contact', cs => cs.map(c => c.dataset.value)), ['hello@acmesocks.com', 'jane@acmesocks.com', '+1 512-555-0199']);
  });
  await check('email chip fills the draft Email and asks lookup', async () => {
    await p.click('.contact[data-value="jane@acmesocks.com"] .use');
    assert.equal(await val(p, '#f-email'), 'jane@acmesocks.com');
    assert.ok(await p.$eval('.contact[data-value="jane@acmesocks.com"]', c => c.classList.contains('on')), 'chip not marked as used');
    await until(p, () => window.__sent.some(m => m.type === 'lookup' && m.draft.email === 'jane@acmesocks.com'));
    await untilStored('draft', d => d.email === 'jane@acmesocks.com');
  });
  await check('phone chip fills the draft Phone', async () => {
    await p.click('.contact[data-value="+1 512-555-0199"] .use');
    assert.equal(await val(p, '#f-phone'), '+1 512-555-0199');
    await untilStored('draft', d => d.phone === '+1 512-555-0199');
  });
  await check('chip copy control copies the value', async () => {
    await p.click('.contact[data-value="hello@acmesocks.com"] .cp');
    assert.equal(await clip(p), 'hello@acmesocks.com');
    await untilText(p, '#result', /Copied hello@acmesocks\.com/);
  });
  await check('Copy summary copies summaryLine(draft)', async () => {
    await p.fill('#f-person', 'Jane Doe');
    await p.fill('#f-designation', 'Head of CX');
    await p.click('#copy');
    const expected = 'Acme Socks Co · acmesocks.com · Shopify, Gorgias · Jane Doe (Head of CX) · Austin, Texas';
    assert.equal(await clip(p), expected);
    const d = await untilStored('draft', d => d.designation === 'Head of CX');
    assert.equal(await p.evaluate(d => summaryLine(d), d), expected);
    await untilText(p, '#result', /Summary copied/);
  });
  await check('Cmd+Shift+C copies the summary', async () => {
    await p.fill('#f-designation', 'VP of CX');
    await p.focus('#f-comments');
    await p.keyboard.press('Meta+Shift+KeyC');
    await until(p, () => navigator.clipboard.readText().then(t => t.includes('VP of CX')));
  });
  await check('draft saved on input (debounced)', async () => {
    await p.fill('#f-comments', 'Met at eTail Boston');
    await untilStored('draft', d => d.comments === 'Met at eTail Boston' && d.designation === 'VP of CX');
  });
  await check('quick next-touch buttons: +1d, +3d business days, +1w calendar', async () => {
    const exp = await p.evaluate(() => { const w = new Date(); w.setDate(w.getDate() + 7); return [addBusinessDays(1), addBusinessDays(3), today(w)]; });
    await p.click('[data-next="1d"]'); assert.equal(await val(p, '#f-next'), exp[0]);
    await p.click('[data-next="3d"]'); assert.equal(await val(p, '#f-next'), exp[1]);
    await p.click('[data-next="1w"]'); assert.equal(await val(p, '#f-next'), exp[2]);
    await untilStored('draft', d => d.next === exp[2]);
  });
  await check('every button has a title', async () => {
    const missing = await p.$$eval('button', bs => bs.filter(b => !b.title.trim()).map(b => b.id || b.className || b.textContent));
    assert.deepEqual(missing, []);
  });
  await check('keyboard reachable with a visible focus ring', async () => {
    await p.evaluate(() => { document.activeElement && document.activeElement.blur(); window.scrollTo(0, 0); });
    await p.click('h1');
    const seen = [];
    for (let i = 0; i < 60; i++) {
      await p.keyboard.press('Tab');
      seen.push(await p.evaluate(() => {
        const e = document.activeElement;
        if (!e || e === document.body || e === document.documentElement) return null; // focus left the page
        const cs = getComputedStyle(e);
        const ring = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0 || cs.boxShadow !== 'none';
        return { id: e.id || e.className || e.tagName, ring, desc: e.tagName + (e.id ? '#' + e.id : '') + (e.className ? '.' + String(e.className).replace(/ /g, '.') : '') + ' outline=' + cs.outlineStyle + '/' + cs.outlineWidth + ' shadow=' + cs.boxShadow };
      }));
    }
    seen.splice(0, seen.length, ...seen.filter(Boolean));
    const ids = seen.map(s => s.id);
    for (const want of ['settings', 'tabProspect', 'f-company', 'f-next', 'log', 'copy', 'clear']) assert.ok(ids.includes(want), want + ' not reached by Tab');
    assert.ok(ids.some(x => /\buse\b/.test(x)), 'contact chip not reached by Tab');
    const noRing = seen.filter(s => !s.ring).map(s => s.desc);
    assert.deepEqual([...new Set(noRing)], [], 'focus without a visible ring on: ' + [...new Set(noRing)].join(', '));
  });
  await check('popup is 380 px wide, at most 600 px tall, scrolls inside', async () => {
    await p.setViewportSize({ width: 380, height: 600 }); // what Chrome gives the popup
    const m = await p.evaluate(async () => {
      const main = document.querySelector('main'), se = document.scrollingElement, out = [];
      const fixed = () => {
        const top = document.querySelector('header').getBoundingClientRect(), foot = document.querySelector('#footer').getBoundingClientRect();
        return se.scrollTop === 0 && window.scrollY === 0 && top.top === 0 && foot.bottom <= 600 && foot.top > 400;
      };
      out.push(['start', fixed()]);
      main.scrollTop = 1e6; await new Promise(r => requestAnimationFrame(r)); out.push(['main scrolled', fixed()]);
      window.scrollBy(0, 500); se.scrollTop = 500; out.push(['document scroll attempt', fixed()]);
      document.querySelector('#f-comments').focus(); out.push(['last field focused', fixed()]);
      document.querySelector('#clear').focus(); out.push(['action focused', fixed()]);
      return { w: document.body.offsetWidth, h: document.body.offsetHeight, docH: se.scrollHeight, docW: se.scrollWidth,
        mainScrolls: main.scrollHeight > main.clientHeight && main.scrollTop > 0, mainX: main.scrollWidth - main.clientWidth, out };
    });
    await p.setViewportSize({ width: 1200, height: 800 });
    assert.equal(m.w, 380); assert.equal(m.h, 600);
    assert.ok(m.docH <= 600 && m.docW <= 380, 'document is ' + m.docW + 'x' + m.docH);
    assert.ok(m.mainScrolls, 'content area does not scroll'); assert.ok(m.mainX <= 0, 'horizontal overflow ' + m.mainX);
    assert.deepEqual(m.out.filter(([, ok]) => !ok).map(([k]) => k), [], 'header/actions moved or document scrolled');
  });
  await check('external draft change (e.g. Gmail add sender) updates the form', async () => {
    await wait(400); // let pending saves land
    await h.storage('local', { draft: { company: 'Sender Co', email: 'ann@sender.co', stage: 'New', ...STICKY } });
    await untilVal(p, '#f-company', 'Sender Co');
    assert.equal(await val(p, '#f-email'), 'ann@sender.co');
  });
  await closeAll();

  /* ---- Reopen keeps the saved draft ---- */
  await reset(configured(), { sticky: STICKY, draft: READY });
  p = await popup(tabs.shop, { context: SHOP_CTX });
  await check('reopening restores the saved draft (typed values never overwritten)', async () => {
    assert.equal(await val(p, '#f-company'), 'Acme Socks'); assert.equal(await val(p, '#f-comments'), 'Met at eTail');
    assert.equal(await val(p, '#f-city'), 'Austin, TX'); assert.equal(await val(p, '#f-next'), TODAY);
  });
  await check('Clear starts freshDraft(sticky) and Undo restores', async () => {
    await p.click('#clear');
    assert.equal(await val(p, '#f-company'), ''); assert.equal(await val(p, '#f-email'), ''); assert.equal(await val(p, '#f-source'), 'Organic');
    await untilStored('draft', d => !d.company && d.source === 'Organic' && d.stage === 'New');
    await p.click('#result button:has-text("Undo")');
    await untilVal(p, '#f-company', 'Acme Socks');
    await untilStored('draft', d => d.company === 'Acme Socks' && d.email === 'jane@acmesocks.com');
  });
  await closeAll();

  /* ---- Log: success ---- */
  await reset(configured(), { sticky: {}, draft: READY });
  p = await popup(tabs.shop, { context: SHOP_CTX, log: { ok: true, status: 'added', row: 7651, gid: 12345, skipped: ['Size of the customer'] }, delay: { log: 600 } });
  await check('log success: button disabled while logging', async () => {
    await p.click('#log');
    assert.ok(await p.$eval('#log', b => b.disabled), 'not disabled');
    await untilText(p, '#logLabel', /Logging/, 500);
  });
  await check('log success: banner with row, Open row and skipped headers', async () => {
    await untilText(p, '#result', /Logged to Tracker, row 7651/);
    assert.match(await text(p, '#result'), /Skipped \(no such column in the sheet\): Size of the customer/);
    const href = await p.$eval('#result a', a => a.getAttribute('href'));
    assert.equal(href, await p.evaluate(() => rowUrl(12345, 7651)));
    assert.ok(!(await p.$eval('#log', b => b.disabled)), 'still disabled');
  });
  await check('log sends {type:log, draft, force:false, quiet:true}', async () => {
    const [m] = await sent(p, 'log');
    assert.equal(m.force, false); assert.equal(m.quiet, true);
    for (const k of Object.keys(READY)) assert.equal(m.draft[k], READY[k], 'draft.' + k);
  });
  await check('log success: draft reset to freshDraft(draft), sticky saved', async () => {
    assert.equal(await val(p, '#f-company'), ''); assert.equal(await val(p, '#f-source'), 'Organic');
    await untilStored('draft', d => JSON.stringify(d) === JSON.stringify({ stage: 'New', ...STICKY }) || (d && !d.company && d.stage === 'New' && d.source === 'Organic' && d.subsource === 'Calls' && d.leadType === 'MQL' && Object.keys(d).length === 4));
    assert.deepEqual(await stored('sticky'), STICKY);
  });
  await check('log success: counters and site match refreshed', async () => {
    await until(p, () => window.__sent.filter(m => m.type === 'stats').length >= 2 && window.__sent.filter(m => m.type === 'context').length >= 2);
  });
  await closeAll();

  /* ---- Log: duplicate, then Log anyway ---- */
  await reset(configured(), { sticky: STICKY, draft: READY });
  p = await popup(tabs.shop, { context: SHOP_CTX, log: { ok: true, status: 'exists', gid: 12345, match: TRACKER_MATCH }, logForce: { ok: true, status: 'added', row: 7652, gid: 12345 } });
  await check('duplicate: warning describes the match with Open row and Log anyway', async () => {
    await p.click('#log');
    await untilText(p, '#result', /Already in Tracker, row 4821 \(same email\)/);
    const t = await text(p, '#result');
    for (const s of ['Jane Doe', 'Acme Socks', 'Owner: Alex', 'Tried Contacting', 'next touch 17/12']) assert.ok(t.includes(s), 'missing ' + s);
    assert.ok(await p.$eval('#result .banner', b => b.classList.contains('warn')));
    assert.equal(await p.$eval('#result a', a => a.getAttribute('href')), await p.evaluate(() => rowUrl(12345, 4821)));
  });
  await check('Log anyway sends force:true and reports the new row', async () => {
    await p.click('#logAnyway');
    await untilText(p, '#result', /Logged to Tracker, row 7652/);
    const logs = await sent(p, 'log');
    assert.deepEqual(logs.map(m => m.force), [false, true]);
    assert.equal(logs[1].draft.email, 'jane@acmesocks.com');
  });
  await closeAll();
  await reset(configured(), { draft: READY });
  p = await popup(tabs.shop, { context: SHOP_CTX, log: { ok: true, status: 'exists', gid: 12345, match: { sheet: 'Pipeline', row: 88, why: 'same domain', company: 'Acme Socks', owner: 'Dev', stage: 'Negotiation' } } });
  await check('duplicate in the Sales Pipeline: no Open row link', async () => {
    await p.click('#log');
    await untilText(p, '#result', /Already in the Sales Pipeline, row 88 \(same domain\)/);
    assert.equal(await p.$$eval('#result a', as => as.length), 0);
    assert.ok(await visible(p, '#logAnyway'));
  });
  await closeAll();

  /* ---- Log: error and validation; Cmd/Ctrl+Enter ---- */
  await reset(configured(), { draft: READY });
  p = await popup(tabs.shop, { context: SHOP_CTX, log: [{ ok: false, error: 'Wrong token' }, { ok: false, error: 'Wrong token' }, { ok: false, error: 'Wrong token' }] });
  await check('log error: error banner with the sentence, draft kept', async () => {
    await p.click('#log');
    await untilText(p, '#result', /^Not logged\. Wrong token\.$/);
    assert.ok(await p.$eval('#result .banner', b => b.classList.contains('bad')));
    assert.equal(await val(p, '#f-company'), 'Acme Socks');
  });
  await check('Cmd+Enter in a field logs', async () => {
    await p.focus('#f-comments');
    await p.keyboard.press('Meta+Enter');
    await until(p, () => window.__sent.filter(m => m.type === 'log').length === 2);
  });
  await check('Ctrl+Enter anywhere logs', async () => {
    await p.click('h1');
    await p.keyboard.press('Control+Enter');
    await until(p, () => window.__sent.filter(m => m.type === 'log').length === 3);
  });
  await check('log requires a company or a person (inline message, nothing sent)', async () => {
    await p.fill('#f-company', ''); await p.fill('#f-person', '');
    await p.click('#log');
    await untilText(p, '#result', /Add a company or a person first/);
    assert.equal((await sent(p, 'log')).length, 3);
    assert.equal(await p.$eval('#f-company', e => e.getAttribute('aria-invalid')), 'true');
    assert.equal(await p.evaluate(() => document.activeElement.id), 'f-company');
  });
  await closeAll();

  /* ---- Do-not-contact ---- */
  await reset(configured({ dnc: ['acmesocks.com', 'raj@coppercoffee.com'] }), { draft: { ...READY, email: 'raj@coppercoffee.com' } });
  p = await popup(tabs.shop, { context: { ...SHOP_CTX, dnc: true }, log: { ok: true, status: 'added', row: 7700, gid: 1 } });
  await check('DNC site: red banner in the site card', async () => {
    await untilText(p, '#siteDnc', /Do not contact acmesocks\.com is on your do-not-contact list/);
    assert.ok(await p.$eval('#siteDnc .banner', b => b.classList.contains('bad')));
  });
  await check('DNC email: warning in the draft', () => untilText(p, '#draftDnc', /On your do-not-contact list raj@coppercoffee\.com/));
  await check('DNC asks before logging; Log anyway logs it', async () => {
    await p.click('#log');
    await untilText(p, '#result', /^Not logged yet\. raj@coppercoffee\.com, acmesocks\.com are on your do-not-contact list\./);
    await p.click('#logDnc');
    await untilText(p, '#result', /Logged to Tracker, row 7700/);
    assert.match(await text(p, '#result'), /do-not-contact/);
  });
  await closeAll();

  /* ---- Tracker / Pipeline match banners and lookup ---- */
  await reset(configured(), { meta: { gid: 999, at: Date.now() }, draft: { ...STICKY, stage: 'New' } });
  p = await popup(tabs.shop, {
    context: { ...SHOP_CTX, match: { ...TRACKER_MATCH, why: 'same domain' } },
    lookup: [['email', 'raj@coppercoffee.com', { sheet: 'Tracker', row: 555, owner: 'Manas', stage: 'New', person: 'Raj Patel', company: 'Copper Kettle Coffee', why: 'same email' }, [
      { sheet: 'Tracker', row: 600, owner: 'Alex', stage: 'In Progress', person: 'Mia Chen' },
      { sheet: 'Tracker', row: 555, owner: 'Manas', stage: 'New', person: 'Raj Patel' },
      { sheet: 'Pipeline', row: 7, owner: 'Dev', stage: 'Proposal', person: '' },
      { sheet: 'Tracker', row: 590, owner: 'Manas', stage: 'Tried Contacting', person: 'Lee Ray' }
    ]]]
  });
  await check('Tracker match banner: sheet, owner, stage, next touch, Open row', async () => {
    await untilText(p, '#siteMatch', /Already in Tracker, row 4821/);
    const t = await text(p, '#siteMatch');
    for (const s of ['Owner: Alex', 'Tried Contacting', 'next touch 17/12']) assert.ok(t.includes(s), 'missing ' + s);
    assert.equal(await p.$eval('#siteMatch a', a => a.getAttribute('href')), await p.evaluate(() => rowUrl(999, 4821)));
  });
  await check('lookup on email change shows the draft match banner', async () => {
    await p.fill('#f-email', 'raj@coppercoffee.com');
    await untilText(p, '#draftMatch', /Matches Tracker row 555/);
    assert.equal(await said(p, '#draftMatch'), 'Matches Tracker row 555 Raj Patel · Copper Kettle Coffee · Owner: you · New');
    assert.equal(await p.$eval('#draftMatch a', a => a.getAttribute('href')), await p.evaluate(() => rowUrl(999, 555)));
  });
  await check('others at the company are listed under the match, without the matched row', async () => {
    await untilText(p, '#team', /^Also at this company:/);
    assert.equal(await text(p, '#team'), 'Also at this company: Mia Chen (Alex, In Progress) · Row 7 (Pipeline, Dev, Proposal) · Lee Ray (you, Tried Contacting)');
    await p.fill('#f-email', 'nobody@else.com');
    await until(p, () => document.querySelector('#team').hidden);
  });
  await closeAll();
  await reset(configured(), {});
  p = await popup(tabs.shop, { context: { ...SHOP_CTX, match: { sheet: 'Pipeline', row: 12, owner: 'Dev', stage: 'Proposal', company: 'Acme Socks' } } });
  await check('Pipeline match banner has no Open row link', async () => {
    await untilText(p, '#siteMatch', /Already in the Sales Pipeline Acme Socks · Owner: Dev · Proposal/);
    assert.equal(await p.$$eval('#siteMatch a', as => as.length), 0);
  });
  await closeAll();

  /* ---- LinkedIn ---- */
  await reset(configured(), { draft: { site: 'acmesocks.com', stack: 'Shopify, Gorgias', company: 'Acme Socks', stage: 'New', source: 'Organic' } });
  p = await popup(tabs.linkedin, { context: LI_CTX({ slug: 'anne-nguyen', name: 'Anne Nguyen', title: 'COO at Acme Socks' }) });
  await check('LinkedIn page shows the captured person', async () => {
    const t = await text(p, '#liPerson');
    assert.ok(t.includes('Anne Nguyen') && t.includes('COO at Acme Socks') && t.includes('linkedin.com/in/anne-nguyen'), t);
    assert.equal(await p.$eval('#liPerson a', a => a.getAttribute('href')), 'https://www.linkedin.com/in/anne-nguyen/');
  });
  await check('LinkedIn person merged into the draft (company kept)', async () => {
    await untilVal(p, '#f-person', 'Anne Nguyen');
    assert.equal(await val(p, '#f-designation'), 'COO at Acme Socks');
    assert.equal(await val(p, '#f-linkedin'), 'https://www.linkedin.com/in/anne-nguyen/');
    assert.equal(await val(p, '#f-company'), 'Acme Socks');
    assert.equal((await sent(p, 'enrich')).length, 0);
  });
  await closeAll();
  p = await popup(tabs.linkedin, { context: LI_CTX({ slug: 'bob-stone', name: 'Bob Stone', title: 'Head of Support' }) });
  await check('another profile is offered, not merged; the offer applies it', async () => {
    await untilText(p, '#offerBtn', /^Use Bob Stone$/);
    assert.equal(await val(p, '#f-person'), 'Anne Nguyen');
    await p.click('#offerBtn');
    await untilVal(p, '#f-person', 'Bob Stone');
    assert.equal(await val(p, '#f-company'), 'Acme Socks');
    assert.ok(!(await visible(p, '#offer')));
  });
  await closeAll();

  /* ---- Different site: offer banner, enrich contacts ---- */
  await reset(configured(), { sticky: STICKY, draft: READY });
  p = await popup(tabs.woo, { context: WOO_CTX, enrich: { shop: null, more: { emails: ['sales@bravotees.com'], phones: ['(415) 555-0123'] } } });
  await check('other store: maybe fit pill', async () => assert.deepEqual(await p.$eval('#fit', e => [e.className, e.textContent]), ['pill maybe', 'Ecommerce on WooCommerce']));
  await check('offer banner on a different site; draft untouched', async () => {
    await untilText(p, '#offerBtn', /^New draft for bravotees\.com$/);
    assert.match(await text(p, '#offer'), /Current draft: Acme Socks · Jane Doe/);
    assert.equal(await val(p, '#f-company'), 'Acme Socks');
  });
  await check('enrich asked for contacts (needContacts=true) and shows them', async () => {
    assert.equal((await sent(p, 'enrich'))[0].needContacts, true);
    await until(p, () => document.querySelectorAll('#contacts .contact').length === 2);
    assert.deepEqual(await p.$$eval('#contacts .contact', cs => cs.map(c => c.dataset.value)), ['sales@bravotees.com', '(415) 555-0123']);
  });
  await check('applying the offer starts a new draft for the site (sticky kept), Undo returns', async () => {
    await p.click('#offerBtn');
    await untilVal(p, '#f-company', 'Bravo Tees');
    assert.equal(await val(p, '#f-person'), ''); assert.equal(await val(p, '#f-email'), ''); assert.equal(await val(p, '#f-source'), 'Organic');
    await untilStored('draft', d => d.site === 'bravotees.com' && d.stack === 'WooCommerce' && d.stage === 'New');
    await p.click('#result button:has-text("Undo")');
    await untilVal(p, '#f-company', 'Acme Socks');
    await untilText(p, '#offerBtn', /New draft for bravotees\.com/);
  });
  await closeAll();

  /* ---- Lists ---- */
  await reset({ endpoint: '' }, { draft: { company: 'Acme', source: 'Podcast', stage: 'New' } });
  p = await popup(tabs.shop, { context: SHOP_CTX });
  await check('lists fall back to FALLBACK_LISTS', async () => {
    const fb = await p.evaluate(() => FALLBACK_LISTS);
    assert.deepEqual((await options(p, '#f-stage')), fb['Lead Stage']);
    assert.deepEqual((await options(p, '#f-size')).slice(1), fb['Size of the customer']);
    assert.deepEqual((await options(p, '#f-subsource')).slice(1), fb['Sub source']);
    assert.equal((await sent(p, 'meta')).length, 0);
  });
  await check('an unknown current value stays selectable', async () => {
    assert.equal(await val(p, '#f-source'), 'Podcast');
    assert.equal(await p.$eval('#f-source option[value="Podcast"]', o => o.textContent), 'Podcast (not in list)');
  });
  /* ---- Not configured ---- */
  await check('not configured: banner "Connect your Tracker in Settings" with a button', async () => {
    assert.ok(await visible(p, '#setup'));
    assert.match(await text(p, '#setup'), /Connect your Tracker in Settings/);
    await p.click('#setupBtn');
    assert.equal(await p.evaluate(() => window.__opened), 1);
  });
  await check('settings icon opens the options page', async () => { await p.click('#settings'); assert.equal(await p.evaluate(() => window.__opened), 2); });
  await check('not configured: site card and draft still work', async () => {
    assert.deepEqual(await p.$eval('#fit', e => e.className), 'pill fit');
    assert.equal(await val(p, '#f-company'), 'Acme');
    await p.click('#copy');
    assert.equal(await clip(p), 'Acme · acmesocks.com · Shopify, Gorgias');
  });
  await check('not configured: logging explains instead of sending', async () => {
    await p.click('#log');
    await untilText(p, '#result', /Not logged\./);
    assert.equal(await said(p, '#result'), 'Not logged. Connect your Tracker in Settings first.');
    assert.deepEqual(await p.$$eval('#result .acts button', bs => bs.map(b => b.textContent)), ['Settings']);
    assert.equal((await sent(p, 'log')).length, 0);
  });
  await check('not configured: follow-ups show a connect hint', async () => {
    await p.click('#tabDue');
    await untilText(p, '#dueList', /Connect your Tracker in Settings/);
    assert.equal((await sent(p, 'due')).length, 0);
  });
  await closeAll();
  await reset(configured(), { draft: { company: 'Acme', stage: 'New' }, meta: { lists: { Source: ['Alpha', 'Beta'], 'Lead Stage': ['New', 'Working'] }, gid: 77, at: Date.now() } });
  p = await popup(tabs.shop, { context: SHOP_CTX });
  await check('cached meta lists are used without a refresh when fresh', async () => {
    assert.deepEqual(await options(p, '#f-source'), ['', 'Alpha', 'Beta']);
    assert.deepEqual(await options(p, '#f-stage'), ['New', 'Working']);
    assert.ok((await options(p, '#f-subsource')).includes('Calls'), 'missing header falls back');
    await wait(200);
    assert.equal((await sent(p, 'meta')).length, 0);
  });
  await closeAll();
  await reset(configured(), { draft: { company: 'Acme', stage: 'New' }, meta: { lists: { Source: ['Alpha'] }, gid: 77, at: Date.now() - 2 * 864e5 } });
  p = await popup(tabs.shop, { context: SHOP_CTX, meta: { ok: true, lists: { Source: ['Gamma', 'Delta'] }, gid: 78 } });
  await check('stale meta (older than 24 h) refreshes in the background', async () => {
    await until(p, () => window.__sent.some(m => m.type === 'meta' && m.refresh === true));
    await until(p, () => [...document.querySelectorAll('#f-source option')].some(o => o.value === 'Gamma'));
  });
  await closeAll();

  /* ---- Follow-ups due ---- */
  await reset(configured(), { due: { items: DUE.slice(0, 2), gid: 555, at: Date.now() - 3600e3 } });
  p = await popup(tabs.blank, { context: { host: '' }, due: { ok: true, items: DUE, gid: 555, at: Date.now() }, delay: { due: 1500 } });
  await check('no website + empty draft + follow-ups: opens on the follow-ups', async () => {
    assert.ok(await visible(p, '#viewDue')); assert.ok(!(await visible(p, '#viewProspect')));
    assert.match(await text(p, '#siteBody'), /No website in this tab/);
  });
  await check('cached follow-ups render immediately, then refresh:true', async () => {
    assert.equal(await p.$$eval('.due-item', e => e.length), 2);
    assert.equal(await text(p, '#dueCount'), '2');
    assert.deepEqual(await sent(p, 'due'), [{ type: 'due', refresh: true }]);
    await until(p, () => document.querySelectorAll('.due-item').length === 3, null, 4000);
    assert.equal(await text(p, '#dueCount'), '3');
  });
  await check('due item: company, person, stage, DD/MM date red when overdue', async () => {
    const it = await p.$eval('.due-item[data-row="101"]', e => ({ co: e.querySelector('.due-co').textContent, person: e.querySelector('.due-person').textContent,
      info: e.querySelector('.due-info').textContent, date: e.querySelector('.due-date').textContent, overdue: e.querySelector('.due-date').classList.contains('overdue') }));
    assert.deepEqual([it.co, it.person, it.date, it.overdue], ['Northwind Apparel', 'Sam Lee, COO', dm(daysFrom(-5)), true]);
    assert.match(it.info, /^Tried Contacting · \d{1,2}:\d{2} [AP]M E[SD]T$/);
    assert.equal(await p.$eval('.due-item[data-row="102"] .due-date', e => e.classList.contains('overdue')), false);
    assert.equal(await p.$$eval('.due-item[data-row="103"] .due-time', e => e.length), 0);
  });
  await check('due item actions: Gmail compose, LinkedIn, call, open row', async () => {
    const links = await p.$$eval('.due-item[data-row="101"] a', as => as.map(a => [a.getAttribute('href'), a.target]));
    const row = await p.evaluate(() => rowUrl(555, 101));
    assert.deepEqual(links, [
      ['https://mail.google.com/mail/?view=cm&fs=1&to=sam%40northwind.com', '_blank'],
      ['https://www.linkedin.com/in/samlee/', '_blank'],
      ['tel:+12125550101', ''],
      [row, '_blank']
    ]);
  });
  await check('outcome menu lists OUTCOMES', async () => {
    await p.click('.due-item[data-row="101"] .out');
    const labels = await p.$$eval('.due-item[data-row="101"] .outcomes button', bs => bs.map(b => b.textContent));
    assert.deepEqual(labels, await p.evaluate(() => OUTCOMES.map(o => o.label)));
  });
  await check('outcome sends update and updates the item in place', async () => {
    await p.click('.due-item[data-row="101"] [data-outcome="noanswer"]');
    await untilText(p, '.due-item[data-row="101"] .due-note', new RegExp('^No answer saved · next touch ' + dm(await p.evaluate(() => addBusinessDays(2))) + '$'));
    const [m] = await sent(p, 'update');
    assert.equal(m.outcome, 'noanswer'); assert.equal(m.meetingDate, ''); assert.equal(m.item.row, 101); assert.equal(m.item.email, 'sam@northwind.com');
    assert.ok(await p.$eval('.due-item[data-row="101"]', e => e.classList.contains('done')));
    assert.equal(await text(p, '#dueCount'), '2');
    assert.equal(await p.$$eval('.due-item', e => e.length), 3);
  });
  await check('Meeting booked asks for an optional meeting date', async () => {
    await p.click('.due-item[data-row="102"] .out');
    await p.click('.due-item[data-row="102"] [data-outcome="booked"]');
    await p.fill('.due-item[data-row="102"] input[type=date]', '2026-12-18');
    await p.click('.due-item[data-row="102"] .askdate .primary');
    await untilText(p, '.due-item[data-row="102"] .due-note', /^Meeting booked saved · next touch cleared · meeting 18\/12$/);
    const m = (await sent(p, 'update'))[1];
    assert.equal(m.outcome, 'booked'); assert.equal(m.meetingDate, '2026-12-18');
  });
  await p.evaluate(() => { window.__stub.update = { 103: { ok: false, error: 'That row belongs to Alex, not Manas.' } }; });
  await check('outcome error is shown on the item and nothing changes', async () => {
    await p.click('.due-item[data-row="103"] .out');
    await p.click('.due-item[data-row="103"] [data-outcome="connected"]');
    await untilText(p, '.due-item[data-row="103"] .due-note.bad', /^Not saved: That row belongs to Alex, not Manas\.$/);
    assert.ok(!(await p.$eval('.due-item[data-row="103"]', e => e.classList.contains('done'))));
    assert.equal(await text(p, '#dueCount'), '1');
  });
  await check('long text is cut with an ellipsis, no horizontal overflow', async () => {
    const r = await p.evaluate(() => {
      const e = document.querySelector('.due-co'), m = document.querySelector('main');
      return [getComputedStyle(e).textOverflow, m.scrollWidth - m.clientWidth];
    });
    assert.equal(r[0], 'ellipsis'); assert.ok(r[1] <= 0, 'overflow ' + r[1]);
  });
  await closeAll();
  await reset(configured(), {});
  p = await popup(tabs.blank, { context: { host: '' }, due: { ok: true, items: [], gid: 555, at: Date.now() } });
  await check('empty state: "Nothing due today"', async () => {
    await p.click('#tabDue');
    await untilText(p, '#dueEmpty', /^Nothing due today$/);
    assert.equal(await text(p, '#dueCount'), '');
  });
  await closeAll();
  await reset(configured(), { due: { items: DUE.slice(0, 1), gid: 555, at: Date.now() - 3600e3 } });
  p = await popup(tabs.blank, { context: { host: '' }, due: { ok: false, error: 'Wrong token', items: DUE.slice(0, 1), gid: 555, at: Date.now() - 3600e3 } });
  await check('refresh error keeps the saved list and says why', async () => {
    await untilText(p, '#dueList', /^Could not refresh\. Wrong token\. Showing the list saved at \d{1,2}:\d{2}\s?[AP]M\. Northwind Apparel/);
    assert.equal(await p.$$eval('.due-item', e => e.length), 1);
  });
  await closeAll();
}

/* ======================= Part 2: popup against the real bg.js ======================= */
async function bgReady() {
  const p = await h.context.newPage();
  await p.goto(h.url('popup.html?tab=1'));
  const r = await p.evaluate(() => Promise.race([chrome.runtime.sendMessage({ type: 'stats' }).catch(e => ({ error: e.message })), new Promise(res => setTimeout(() => res(null), 3000))]));
  await p.close();
  return !!(r && 'date' in r);
}
function startMock() {
  const file = path.join(ROOT, 'test', 'mock-backend.js');
  if (!fs.existsSync(file)) return Promise.resolve(null);
  return new Promise(resolve => {
    const proc = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = '';
    const timer = setTimeout(() => { proc.kill(); resolve(null); }, 8000);
    proc.stdout.on('data', d => {
      buf += d;
      const m = buf.match(/MOCK_BACKEND (\S+)/);
      if (m) { clearTimeout(timer); resolve({ url: m[1], proc }); }
    });
    proc.on('exit', () => { clearTimeout(timer); resolve(null); });
  });
}
async function realPopup(tabId) { const p = await h.popup(tabId); opened.push(p); return ready(p); }
async function waitDetected(host, kind) {
  await h.sw.evaluate(async ([host, kind]) => {
    for (let i = 0; i < 50; i++) {
      const s = (await chrome.storage.session.get('sites')).sites || {};
      if (s[host] && s[host].k === kind && (kind !== 'shop' || (s[host].h || []).length)) return true;
      await new Promise(r => setTimeout(r, 100));
    }
    return false;
  }, [host, kind]);
}

async function part2(tabs, reloadSite) {
  if (!(await bgReady())) { skip('real bg.js checks', 'bg.js does not answer runtime messages yet'); return; }
  await reset({ endpoint: '' }, { sticky: STICKY });
  await reloadSite('shop');
  await waitDetected(SHOP_HOST, 'shop');
  let p = await realPopup(tabs.shop);
  await check('real bg: Shopify fixture detected, fit pill and helpdesk', async () => {
    assert.deepEqual(await p.$eval('#fit', e => [e.className, e.textContent]), ['pill fit', 'Shopify store']);
    assert.match(await text(p, '#stack'), /Platform Shopify · Helpdesk Gorgias/);
  });
  await check('real bg: page company, contacts and store meta merged', async () => {
    await until(p, () => document.querySelectorAll('#contacts .contact').length >= 2, null, 8000);
    assert.deepEqual((await p.$$eval('#contacts .contact', cs => cs.map(c => c.dataset.value))).slice(0, 2), ['hello@acmesocks.com', '+1-512-555-0199']);
    await untilVal(p, '#f-company', 'Acme Socks Co', 8000); // /meta.json name replaces og:site_name
    assert.equal(await val(p, '#f-city'), 'Austin, Texas');
    await untilText(p, '#store', /124 products/);
    await untilStored('draft', d => d.site === SHOP_HOST && d.stack === 'Shopify, Gorgias');
  });
  await check('real bg: lists fall back when not configured; banner shown', async () => {
    assert.ok(await visible(p, '#setup'));
    assert.ok((await options(p, '#f-subsource')).includes('Appstore Research'));
  });
  await closeAll();

  await reloadSite('linkedin');
  p = await realPopup(tabs.linkedin);
  await check('real bg: LinkedIn profile captured into the draft', async () => {
    await untilText(p, '#liPerson', /Anne Nguyen COO · Acme Socks Austin, Texas/);
    await untilVal(p, '#f-person', 'Anne Nguyen');
    assert.equal(await val(p, '#f-designation'), 'COO');
    assert.equal(await val(p, '#f-company'), 'Acme Socks Co', 'the store\'s company name stays');
  });
  await closeAll();

  await reloadSite('woo');
  await waitDetected(WOO_HOST, 'store');
  await h.storage('sync', { dnc: [WOO_HOST] });
  p = await realPopup(tabs.woo);
  await check('real bg: other store offers a new draft, maybe fit, DNC banner', async () => {
    assert.deepEqual(await p.$eval('#fit', e => [e.className, e.textContent]), ['pill maybe', 'Ecommerce on WooCommerce']);
    await untilText(p, '#offerBtn', new RegExp('New draft for ' + WOO_HOST.replace('.', '\\.')));
    await untilText(p, '#siteDnc', new RegExp(WOO_HOST.replace('.', '\\.') + ' is on your do-not-contact list'));
  });
  await check('real bg: contact page found when the page has no emails', async () => {
    await until(p, () => [...document.querySelectorAll('#contacts .contact')].some(c => c.dataset.value === 'sales@bravotees.com'), null, 8000);
  });
  await closeAll();

  const mock = await startMock();
  if (!mock) { skip('real bg + mock backend checks', 'test/mock-backend.js not available'); return; }
  try {
    await part2Backend(tabs, mock.url);
  } finally { mock.proc.kill(); }
}

async function part2Backend(tabs, url) {
  const NEW = { ...READY, company: 'Zephyr Wool Test Co', person: 'Zoe Quinn', email: 'zoe@zephyrwool.test', site: 'zephyrwool.test', stack: 'Shopify', phone: '' };
  await reset({ endpoint: url, token: 'test-token', owner: 'Manas' }, { sticky: STICKY, draft: NEW });
  let p = await realPopup(tabs.shop);
  let firstRow = null;
  await check('real bg + mock: log adds a row', async () => {
    await p.click('#log');
    await untilText(p, '#result', /Logged to Tracker, row \d+/, 15000);
    firstRow = (await text(p, '#result')).match(/row (\d+)/)[1];
    assert.equal(await val(p, '#f-company'), '');
  });
  await closeAll();
  await h.storage('local', { draft: NEW });
  p = await realPopup(tabs.shop);
  await check('real bg + mock: same email again is a duplicate; Log anyway adds it', async () => {
    await p.click('#log');
    await untilText(p, '#result', new RegExp('Already in Tracker, row ' + firstRow), 15000);
    await p.click('#logAnyway');
    await untilText(p, '#result', /Logged to Tracker, row \d+/, 15000);
  });
  await closeAll();
  await h.storage('sync', { token: 'nope' });
  await h.storage('local', { draft: { ...NEW, company: 'Max Test Goods', person: 'Max', email: 'max@maxgoods.test', site: 'maxgoods.test' } });
  p = await realPopup(tabs.shop);
  await check('real bg + mock: wrong token shows the error sentence', async () => {
    await p.click('#log');
    await untilText(p, '#result', /^Not logged\. Wrong token\.$/, 15000);
  });
  await closeAll();
  await h.storage('sync', { token: 'test-token' });
  p = await realPopup(tabs.blank);
  await check('real bg + mock: follow-ups load from the backend', async () => {
    await p.click('#tabDue');
    await until(p, () => !/Loading/.test(document.querySelector('#dueList').textContent) && document.querySelector('#dueStatus').textContent !== 'Refreshing…', null, 15000);
    const items = await p.$$eval('.due-item', e => e.length);
    assert.ok(items > 0, 'the mock Tracker has rows due for Manas, but the list shows none');
  });
  const writes = async () => (await (await fetch(url + '/__state')).json()).writes.length;
  await check('real bg + mock: outcome updates the row', async () => {
    const before = await writes();
    await p.click('.due-item .out');
    await p.click('.due-item [data-outcome="snooze"]');
    await untilText(p, '.due-item .due-note', /Snooze 1 day saved|Not saved/, 15000);
    assert.match(await text(p, '.due-item .due-note'), /^Snooze 1 day saved/);
    assert.ok(await writes() > before, 'the mock Tracker recorded no write');
  });
  await closeAll();
}

/* ======================= Screenshots ======================= */
async function screenshots(tabs) {
  fs.mkdirSync(SCREENS, { recursive: true });
  await reset(configured({ dnc: [] }), {
    sticky: STICKY, stats: { date: TODAY, logged: 3, calls: 12 }, meta: { gid: 999, at: Date.now() },
    draft: { site: 'acmesocks.com', stack: 'Shopify, Gorgias', company: 'Acme Socks', person: 'Jane Doe', designation: 'Head of CX', email: 'jane@acmesocks.com', city: 'Austin, TX', ...STICKY, stage: 'New', next: daysFrom(1) }
  });
  const scn = {
    context: { ...SHOP_CTX, match: { ...TRACKER_MATCH, why: 'same domain' }, notes: ['Gorgias: Works with Gorgias: https://example.com/integrations/gorgias'] },
    enrich: SHOP_ENRICH, stats: { date: TODAY, logged: 3, calls: 12 }, due: { ok: true, items: DUE, gid: 555, at: Date.now() }
  };
  for (const scheme of ['light', 'dark']) {
    const p = await h.context.newPage();
    opened.push(p);
    await p.setViewportSize({ width: 380, height: 600 });
    await p.emulateMedia({ colorScheme: scheme });
    await p.addInitScript(stubBg, scn);
    await p.goto(h.url('popup.html?tab=' + tabs.shop));
    await ready(p);
    await until(p, () => document.querySelectorAll('#contacts .contact').length === 3);
    const cdp = await h.context.newCDPSession(p);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 380, height: 600, deviceScaleFactor: 2, mobile: false });
    await wait(150);
    const shot = async name => fs.writeFileSync(path.join(SCREENS, name), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    await shot('popup-' + scheme + '.png');
    await p.click('#tabDue');
    await p.click('.due-item[data-row="101"] .out');
    await wait(100);
    await shot('popup-due-' + scheme + '.png');
    await cdp.detach();
  }
  await closeAll();
  report('screenshots written to test/screens (light, dark, 2x)', ['popup-light.png', 'popup-dark.png'].every(f => fs.existsSync(path.join(SCREENS, f))));
}

/* ======================= Main ======================= */
(async () => {
  h = await H.launch();
  await h.context.grantPermissions(['clipboard-read', 'clipboard-write']);
  h.context.on('console', m => { const u = (m.page() && m.page().url()) || ''; if (m.type() === 'error' && u.includes('/popup.html')) consoleErrors.push(m.text()); });
  h.context.on('weberror', e => { const u = (e.page() && e.page().url()) || ''; if (u.includes('/popup.html')) consoleErrors.push('uncaught: ' + e.error().message); });

  // Fixture sites at real-looking origins (subresources routed after the page so they win).
  await h.fake(`https://${SHOP_HOST}/**`, 'popup-shop.html');
  await h.context.route(`https://${SHOP_HOST}/cdn/**`, r => r.fulfill({ status: 200, contentType: 'application/javascript', body: '/* theme */' }));
  await h.fakeJson(`https://${SHOP_HOST}/meta.json`, { name: 'Acme Socks Co', city: 'Austin', province: 'Texas', country: 'US', published_products_count: 124 });
  await h.fake(`https://${WOO_HOST}/**`, 'popup-woo.html');
  await h.context.route(`https://${WOO_HOST}/wp-content/**`, r => r.fulfill({ status: 200, contentType: 'application/javascript', body: '/* woo */' }));
  await h.fake(`https://${WOO_HOST}/pages/contact`, 'popup-contact.html');
  await h.fake('https://www.linkedin.com/in/**', 'popup-linkedin.html');

  const URLS = { shop: `https://${SHOP_HOST}/`, woo: `https://${WOO_HOST}/`, linkedin: 'https://www.linkedin.com/in/anne-nguyen/', blank: h.base + '/smoke.html' };
  const sitePages = {}, tabs = {};
  for (const [k, u] of Object.entries(URLS)) {
    sitePages[k] = await h.context.newPage();
    await sitePages[k].goto(u);
    tabs[k] = await h.tabId(sitePages[k]);
  }
  const reloadSite = async k => { await sitePages[k].reload(); await sitePages[k].waitForLoadState('load'); };

  try {
    await part1(tabs);
    await part2(tabs, reloadSite);
    await screenshots(tabs);
  } catch (e) {
    report('spec ran to the end', false, e && e.stack);
  }
  await wait(200);
  report('no console errors in the popup', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
  await h.close();
  const failed = results.filter(x => !x).length;
  console.log(`\npopup.spec.js: ${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
