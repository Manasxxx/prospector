// E2E for the Gmail vertical (gmail.js + gmail.css). Run: node test/e2e/gmail.spec.js
// Serves test/fixtures/gmail-mock.html at https://mail.google.com/ so the real content script injects.
// Prints one PASS/FAIL line per check and exits non-zero on any failure. Never touches real Gmail: the
// harness answers every request locally, and nothing is sent anywhere.
const H = require('../harness');
const fs = require('fs'), path = require('path');

const SHOT = path.join(__dirname, '..', 'screens', 'gmail-compose.png');
const SHOT_DARK = path.join(__dirname, '..', 'screens', 'gmail-compose-dark.png');
const GMAIL = 'https://mail.google.com/mail/u/0/';
let passed = 0, failed = 0;
function check(name, ok, info) {
  ok ? passed++ : failed++;
  const extra = !ok && info !== undefined ? '  -- ' + (typeof info === 'string' ? info : JSON.stringify(info)).slice(0, 300) : '';
  console.log((ok ? 'PASS ' : 'FAIL ') + name + extra);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const same = (a, b) => { try { require('assert').deepStrictEqual(a, b); return true; } catch (_) { return false; } }; // key order free

(async () => {
  const h = await H.launch();
  const errors = [];
  try {
    await h.storage('sync', { me: 'Manas', link: '', dnc: ['stopco.com', 'decoyshop.com'] });
    await h.fake('https://mail.google.com/**', 'gmail-mock.html');
    const page = await h.context.newPage();
    // Errors from every world on the page, the content script's isolated world included.
    const cdp = await h.context.newCDPSession(page);
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    cdp.on('Runtime.exceptionThrown', e => errors.push('exception: ' + ((e.exceptionDetails.exception || {}).description || e.exceptionDetails.text)));
    cdp.on('Runtime.consoleAPICalled', e => { if (e.type === 'error' || e.type === 'assert') errors.push('console: ' + e.args.map(a => a.value || a.description).join(' ')); });
    cdp.on('Log.entryAdded', e => { if (e.entry.level === 'error') errors.push('log: ' + e.entry.text); });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 2, mobile: false });
    const requests = [];
    page.on('request', r => requests.push(r.url()));

    const waitFor = (fn, arg, timeout = 5000) => page.waitForFunction(fn, arg, { timeout }).then(() => true, () => false);
    const text = sel => page.evaluate(s => { const n = document.querySelector(s); return n ? n.innerText : null; }, sel);
    const passCount = () => page.evaluate(() => { const m = performance.getEntriesByName('prospector:pass'); return m.length ? m[m.length - 1].detail : 0; });
    const pick = async (scope, name) => {
      await page.click(scope + ' .pgx-btn');
      await page.waitForSelector('.pgx-menu', { timeout: 3000 });
      await page.click(`.pgx-menu .pgx-item:has-text("${name}")`);
    };
    const openCompose = async opts => {
      const id = await page.evaluate(o => mockOpenCompose(o), opts);
      await page.waitForSelector(`#${id} .pgx-bar`, { timeout: 5000 });
      return id;
    };
    const closeCompose = id => page.evaluate(i => document.getElementById(i).remove(), id);
    // Insert a template into a fresh compose window and return the body text.
    const composeWith = async (opts, name) => {
      const id = await openCompose(opts);
      await pick('#' + id, name);
      await waitFor(i => document.getElementById(i + '-editor').innerText.includes('Best,'), id);
      const t = await text(`#${id}-editor`);
      await closeCompose(id);
      return t;
    };

    await page.goto(GMAIL + '#inbox');
    await page.waitForSelector('#compose .pgx-bar', { timeout: 10000 });
    await sleep(800);
    const loadedRequests = requests.length;

    /* ---------- Bars ---------- */
    const bars = await page.evaluate(() => [...document.querySelectorAll('[g_editable="true"]')].map(ed => ({
      id: ed.id, above: !!ed.previousElementSibling && ed.previousElementSibling.classList.contains('pgx-bar'),
      n: ed.parentNode.querySelectorAll(':scope > .pgx-bar').length, inside: ed.querySelectorAll('[data-pgx]').length
    })));
    check('one bar per editor, sibling just above it (pop-out compose and inline reply)', bars.length === 2 && bars.every(b => b.above && b.n === 1 && !b.inside), bars);
    check('exactly 2 bars on the page', (await page.locator('.pgx-bar').count()) === 2);
    const kept = await page.evaluate(() => ({
      compose: document.querySelector('#compose-editor').innerHTML === mockOriginal.compose,
      reply: document.querySelector('#reply-editor').innerHTML === mockOriginal.reply,
      bodies: [...document.querySelectorAll('.a3s')].every((b, i) => b.innerHTML === mockOriginal.bodies[i])
    }));
    check('nothing in any editor or message body changed by itself', kept.compose && kept.reply && kept.bodies, kept);
    check('quoted {company} in the reply is not flagged', (await text('#reply-area .pgx-bar')) === 'Templates', await text('#reply-area .pgx-bar'));

    /* ---------- Menu + screenshot ---------- */
    await page.click('#compose .pgx-btn');
    await page.waitForSelector('.pgx-menu', { timeout: 3000 });
    const menu = await page.evaluate(() => {
      const m = document.querySelector('.pgx-menu'), r = m.getBoundingClientRect();
      return {
        names: [...m.querySelectorAll('.pgx-name')].map(e => e.textContent), pos: getComputedStyle(m).position, z: +getComputedStyle(m).zIndex,
        onTop: m.contains(document.elementFromPoint(r.left + r.width / 2, r.top + 14)),
        inView: r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth,
        expanded: document.querySelector('#compose .pgx-btn').getAttribute('aria-expanded')
      };
    });
    check('Templates menu lists the templates from settings', JSON.stringify(menu.names) === '["Call follow-up","Qualification","Nudge","Not a fit"]', menu.names);
    check('menu is fixed, in view, above Gmail layers, aria-expanded', menu.pos === 'fixed' && menu.z > 1e9 && menu.onTop && menu.inView && menu.expanded === 'true', menu);
    const clip = await page.evaluate(() => {
      const a = document.querySelector('#compose').getBoundingClientRect(), m = document.querySelector('.pgx-menu').getBoundingClientRect();
      const x = Math.max(0, Math.min(a.left, m.left) - 12), y = Math.max(0, Math.min(a.top, m.top) - 12);
      return { x, y, width: Math.min(innerWidth, Math.max(a.right, m.right) + 12) - x, height: Math.min(innerHeight, Math.max(a.bottom, m.bottom)) - y };
    });
    fs.mkdirSync(path.dirname(SHOT), { recursive: true });
    await page.screenshot({ path: SHOT, clip });
    check('screenshot test/screens/gmail-compose.png (menu open, 2x)', fs.existsSync(SHOT));

    /* ---------- Insert into the pop-out compose ---------- */
    await page.click('.pgx-menu .pgx-item:has-text("Call follow-up")');
    await waitFor(() => document.querySelector('#compose-editor').innerText.includes('Hi '));
    const ins = await page.evaluate(() => {
      const ed = document.querySelector('#compose-editor');
      return {
        text: ed.innerText, sel: String(getSelection()), focus: document.activeElement === ed, menu: !!document.querySelector('.pgx-menu'),
        subject: document.querySelector('#compose input[name="subjectbox"]').value,
        warn: document.querySelector('#compose .pgx-warn').textContent, bad: document.querySelector('#compose .pgx-bar').classList.contains('pgx-bad')
      };
    });
    check('insert at start of body when the caret is elsewhere: "Hi Mark," (own-domain Ravi ignored)', ins.text.startsWith('Hi Mark,'), ins.text.slice(0, 60));
    check('{me} filled from settings', /Best,\s*Manas/.test(ins.text));
    check('signature stays below the template', ins.text.indexOf('SDR, Example Co') > ins.text.indexOf('Best,'));
    check('empty subject filled from the template Subject line', ins.subject === 'Great speaking with you, Mark', ins.subject);
    check('first unfilled placeholder {link} selected, editor keeps focus, menu closed', ins.sel === '{link}' && ins.focus && !ins.menu, ins);
    check('warning "Fill in {link}" in red', ins.warn === 'Fill in {link}' && ins.bad, ins);
    await page.keyboard.type('https://cal.example.com/manas');
    await waitFor(() => document.querySelector('#compose .pgx-warn').textContent === '');
    const typed = await page.evaluate(() => ({ text: document.querySelector('#compose-editor').innerText, warn: document.querySelector('#compose .pgx-warn').textContent, bad: document.querySelector('#compose .pgx-bar').classList.contains('pgx-bad') }));
    check('typing replaces the selected placeholder', typed.text.includes('demo here: https://cal.example.com/manas') && !typed.text.includes('{link}'), typed.text.slice(0, 300));
    check('placeholder warning clears after typing', typed.warn === '' && !typed.bad, typed);

    /* ---------- Inline reply: unknown recipient ---------- */
    await h.storage('sync', { link: 'https://cal.example.com/manas' });
    await sleep(300);
    await pick('#reply-area', 'Nudge');
    await waitFor(() => document.querySelector('#reply-editor').innerText.includes('busy'));
    const rep = await page.evaluate(() => ({ text: document.querySelector('#reply-editor').innerText, sel: String(getSelection()), warn: document.querySelector('#reply-area .pgx-warn').textContent }));
    check('inline reply without chips: {first} stays (no guess from decoy rows, senders or quote)', rep.text.startsWith('Hi {first},'), rep.text.slice(0, 40));
    check('inline reply: {first} selected for typing', rep.sel === '{first}', rep.sel);
    check('{link} filled after a settings change (storage.onChanged)', rep.text.includes('here: https://cal.example.com/manas'), rep.text.slice(0, 200));
    check('reply warning lists only {first}; quoted {company} and decoy DNC rows ignored', rep.warn === 'Fill in {first}', rep.warn);
    check('reply template inserted above the quoted text', rep.text.indexOf('Best,') < rep.text.indexOf('wrote:'));
    await page.keyboard.press('Control+z');
    await sleep(200);
    const undone = await text('#reply-editor');
    check('Ctrl/Cmd+Z undoes the insert', !undone.includes('busy') && undone.includes('wrote:'), undone.slice(0, 80));
    await pick('#reply-area', 'Nudge');
    await waitFor(() => document.querySelector('#reply-editor').innerText.includes('busy'));
    await page.keyboard.type('Sara');
    check('typing the name clears the reply warning', await waitFor(() => document.querySelector('#reply-area .pgx-warn').textContent === ''));
    check('reply now reads "Hi Sara,"', (await text('#reply-editor')).startsWith('Hi Sara,'));

    /* ---------- Caret, recipients, people map ---------- */
    const id2 = await openCompose({ to: [['mark.smith@brightbrew.co', 'Mark Smith']], text: 'Thanks for the call today.' });
    check('bar appears for a newly opened compose', (await page.locator(`#${id2} .pgx-bar`).count()) === 1);
    await page.evaluate(id => {
      const ed = document.getElementById(id + '-editor'), t = ed.firstElementChild.firstChild, r = document.createRange();
      ed.focus(); r.setStart(t, t.length); r.collapse(true); getSelection().removeAllRanges(); getSelection().addRange(r);
    }, id2);
    await pick('#' + id2, 'Nudge');
    await waitFor(i => document.getElementById(i + '-editor').innerText.includes('busy'), id2);
    const caret = await text(`#${id2}-editor`);
    check('insert at the caret when it is inside the editor', caret.startsWith('Thanks for the call today.Hi Mark,'), caret.slice(0, 60));
    await closeCompose(id2);
    check('own-domain recipient only: {first} stays', (await composeWith({ to: [['ravi@example.com', 'Ravi Kumar']] }, 'Nudge')).startsWith('Hi {first},'));
    check('two external To recipients: {first} stays (fail safe)', (await composeWith({ to: [['mark.smith@brightbrew.co', 'Mark Smith'], ['sam.lee@brightbrew.co', 'Sam Lee']] }, 'Nudge')).startsWith('Hi {first},'));
    check('To + Cc rows: {first} from the one To recipient', (await composeWith({ to: [['mark.smith@brightbrew.co', 'Mark Smith']], cc: [['sam.lee@brightbrew.co', 'Sam Lee']], fields: true }, 'Nudge')).startsWith('Hi Mark,'));
    await h.storage('local', { people: {
      'mark.smith@brightbrew.co': ['Marky', 'BrightBrew Coffee'], '@brightbrew.co': ['', 'BrightBrew Co'], 'tom@brewco.com': ['Tom', 'BrewCo'],
      'bob@evilco.com': ['<img src=x onerror=alert(1)>', '<b>Evil</b> Co']
    } });
    await sleep(300);
    const pm = await composeWith({ to: [['mark.smith@brightbrew.co', 'Mark Smith']] }, 'Qualification');
    check('people map overrides {first} and {company} by email', pm.startsWith('Hi Marky,') && pm.includes('right fit for BrightBrew Coffee,'), pm.slice(0, 120));
    const pd = await composeWith({ to: [['sam.lee@brightbrew.co', 'Sam Lee']] }, 'Qualification');
    check('{company} from the people map by @domain, {first} from the display name', pd.startsWith('Hi Sam,') && pd.includes('right fit for BrightBrew Co,'), pd.slice(0, 120));
    const idx = await openCompose({ to: [['bob@evilco.com', 'Bob Evil']] });
    await pick('#' + idx, 'Qualification');
    await waitFor(i => document.getElementById(i + '-editor').innerText.includes('Best,'), idx);
    const xss = await page.evaluate(i => { const ed = document.getElementById(i + '-editor'); return { els: ed.querySelectorAll('img, b').length, text: ed.innerText }; }, idx);
    check('recipient data is inserted as text, never as HTML', xss.els === 0 && xss.text.startsWith('Hi <img src=x onerror=alert(1)>,') && xss.text.includes('<b>Evil</b> Co'), xss);
    await closeCompose(idx);

    /* ---------- Removal request ---------- */
    const rm = await page.evaluate(() => {
      const w = document.querySelector('#m1 .pgx-msg');
      return { text: w && w.querySelector('.pgx-ask') && w.querySelector('.pgx-ask').textContent, above: !!w && w.nextElementSibling === document.querySelector('#b1') };
    });
    check('removal bar above Jane\'s body: "may be asking to be removed"', rm.above && /Jane Doe \(jane\.doe@acme-socks\.com\) may be asking to be removed/.test(rm.text || ''), rm);
    await page.click('#m1 .pgx-act');
    check('removal bar confirms', await waitFor(() => /Added jane\.doe@acme-socks\.com to do-not-contact/.test(document.querySelector('#m1 .pgx-msg').textContent)));
    const sync = await h.sw.evaluate(() => chrome.storage.sync.get('dnc'));
    check('"Add to do-not-contact" writes chrome.storage.sync dnc', sync.dnc.includes('jane.doe@acme-socks.com') && sync.dnc.includes('stopco.com'), sync.dnc);
    const asks = await page.evaluate(() => [...document.querySelectorAll('.pgx-ask')].map(a => a.closest('.adn').id));
    check('no removal bar for phrases only in quoted text (m4 gmail_quote, m5 Outlook, m6 "On ... wrote:")', JSON.stringify(asks) === '["m1"]', asks);
    const wraps = await page.evaluate(() => [...document.querySelectorAll('.pgx-msg')].map(a => a.closest('.adn').id));
    check('no bars for own-domain (m2) or noreply (m3) senders', JSON.stringify(wraps) === '["m1","m4","m5","m6","m7"]', wraps);

    /* ---------- Do-not-contact warnings ---------- */
    const idd = await openCompose({ to: [['ann@stopco.com', 'Ann Lee']] });
    check('DNC warning for a recipient on a listed domain, in red',
      await waitFor(i => { const b = document.querySelector(`#${i} .pgx-bar`); return b.textContent.includes('Do-not-contact: ann@stopco.com') && b.classList.contains('pgx-bad'); }, idd));
    await page.evaluate(i => document.querySelector(`#${i} .afV`).remove(), idd);
    check('DNC warning clears when the chip is removed', await waitFor(i => document.querySelector(`#${i} .pgx-warn`).textContent === '', idd));
    await closeCompose(idd);
    const idj = await openCompose({ to: [['jane.doe@acme-socks.com', 'Jane Doe']] });
    check('address added from the removal bar now warns in compose', await waitFor(i => document.querySelector(`#${i} .pgx-warn`).textContent.includes('Do-not-contact: jane.doe@acme-socks.com'), idj));
    await closeCompose(idj);
    check('decoy inbox row on a DNC domain does not warn in compose or reply', !(await text('#compose .pgx-bar')).includes('decoy') && !(await text('#reply-area .pgx-bar')).includes('decoy'));

    /* ---------- Re-render ---------- */
    await page.evaluate(() => { const ed = document.querySelector('#compose-editor'), c = ed.cloneNode(true); c.id = 'compose-editor-2'; ed.replaceWith(c); });
    check('bar comes back once when Gmail re-renders the editor',
      await waitFor(() => { const ed = document.querySelector('#compose-editor-2'); return ed.previousElementSibling.classList.contains('pgx-bar') && document.querySelectorAll('#compose .pgx-bar').length === 1; }));

    /* ---------- Add sender to draft ---------- */
    const draft = () => h.sw.evaluate(() => chrome.storage.local.get('draft').then(x => x.draft));
    const addTo = async id => { await page.click(`#${id} .pgx-link`); return waitFor(i => document.querySelector(`#${i} .pgx-line`).textContent === 'Added to draft. Open Prospector with ⌘⇧K', id); };
    await h.sw.evaluate(() => chrome.storage.local.remove('draft'));
    const ok4 = await addTo('m4');
    const d4 = await draft();
    check('add sender to draft: person, email, site, company from people map; confirmation shown',
      ok4 && same(d4, { stage: 'New', person: 'Tom Baker', email: 'tom@brewco.com', site: 'brewco.com', company: 'BrewCo' }), d4);
    await h.storage('local', { draft: { ...d4, stage: 'In Progress', stack: 'Shopify', phone: '+1 555 0100', designation: 'Owner', source: 'Organic', subsource: 'Calls', leadType: 'MQL' } });
    await addTo('m6');
    const d6 = await draft();
    check('different site starts from freshDraft (sticky fields kept, old person and company dropped)',
      same(d6, { stage: 'New', source: 'Organic', subsource: 'Calls', leadType: 'MQL', person: 'Sara Lopez', email: 'sara@glowskin.com', site: 'glowskin.com' }), d6);
    await h.storage('local', { draft: { ...d6, company: 'Glow Skin', stack: 'Shopify, Gorgias', phone: '+1 555 0101', designation: 'Founder' } });
    await addTo('m7');
    const d7 = await draft();
    check('colleague on the same site keeps company fields, replaces person fields',
      d7.site === 'glowskin.com' && d7.company === 'Glow Skin' && d7.stack === 'Shopify, Gorgias' && d7.person === 'Ben Ortiz' && d7.email === 'ben@glowskin.com' && !d7.phone && !d7.designation, d7);
    await addTo('m5');
    const d5 = await draft();
    check('free-mail sender: no site, fresh draft for the new person', !d5.site && !d5.company && d5.person === 'Lisa Wong' && d5.email === 'lisa.wong@gmail.com' && d5.source === 'Organic', d5);

    /* ---------- Keyboard ---------- */
    await page.focus('#reply-area .pgx-btn');
    await page.keyboard.press('Enter');
    const k1 = await waitFor(() => document.activeElement && document.activeElement.classList.contains('pgx-item'));
    await page.keyboard.press('ArrowDown');
    const k2 = await page.evaluate(() => document.activeElement.textContent.startsWith('Qualification'));
    await page.keyboard.press('Escape');
    const k3 = await page.evaluate(() => !document.querySelector('.pgx-menu') && document.activeElement.classList.contains('pgx-btn'));
    check('keyboard: Enter opens the menu, arrows move, Escape closes back to the button', k1 && k2 && k3, { k1, k2, k3 });

    /* ---------- Observer budget ---------- */
    await page.mouse.click(5, 790); // focus out, nothing open
    await sleep(1200);
    await page.evaluate(() => { window.__muts = 0; new MutationObserver(l => { window.__muts += l.length; }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); });
    const p0 = await passCount();
    await sleep(3000);
    const idle = { mutations: await page.evaluate(() => window.__muts), passes: (await passCount()) - p0 };
    check('idle 3 s: no DOM mutations and no passes caused by the script (observer does not loop)', idle.mutations === 0 && idle.passes === 0, idle);
    const q0 = await passCount();
    await page.evaluate(() => new Promise(done => {
      const d = document.createElement('div'); document.querySelector('#inbox').after(d);
      let i = 0; const t = setInterval(() => { d.textContent = 'tick ' + i++; if (i > 150) { clearInterval(t); d.remove(); done(); } }, 20);
    }));
    const churn = (await passCount()) - q0;
    check('throttled under constant page mutations: at most ~2 passes a second (3 s)', churn >= 2 && churn <= 8, churn);

    /* ---------- Dark theme ---------- */
    const dark = await h.context.newPage();
    const darkErrors = [];
    dark.on('pageerror', e => darkErrors.push(String(e)));
    const dcdp = await h.context.newCDPSession(dark);
    await dcdp.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 2, mobile: false });
    await dark.goto(GMAIL + '?dark=1#inbox');
    await dark.waitForSelector('#compose .pgx-bar', { timeout: 10000 });
    await dark.click('#compose .pgx-btn');
    await dark.waitForSelector('.pgx-menu');
    const dk = await dark.evaluate(() => ({ bars: document.querySelectorAll('.pgx-bar.pgx-dark').length, msgs: document.querySelectorAll('.pgx-msg.pgx-dark').length, menu: !!document.querySelector('.pgx-menu.pgx-dark') }));
    check('dark Gmail theme: bars, message bars and menu switch to dark tokens', dk.bars === 2 && dk.msgs === 5 && dk.menu, dk);
    const dclip = await dark.evaluate(() => { const a = document.querySelector('#compose').getBoundingClientRect(); return { x: a.left - 12, y: a.top - 12, width: a.width + 24, height: innerHeight - a.top + 12 }; });
    await dark.screenshot({ path: SHOT_DARK, clip: dclip });
    await dark.close();
    check('no page errors in dark theme', darkErrors.length === 0, darkErrors);

    /* ---------- Hard rules ---------- */
    const late = requests.slice(loadedRequests).filter(u => !/favicon/.test(u));
    check('no network requests after load (content script makes none)', late.length === 0, late);
    check('no console errors or exceptions in any world (content script included)', errors.length === 0, errors);
    const tt = await page.evaluate(() => { try { document.createElement('div').innerHTML = '<b>x</b>'; return false; } catch (_) { return true; } });
    check('mock enforces Trusted Types like Gmail (all inserts above passed under it)', tt);
  } catch (e) {
    check('spec ran to the end', false, e.stack || String(e));
  } finally {
    await h.close();
  }
  console.log(`gmail.spec.js: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
