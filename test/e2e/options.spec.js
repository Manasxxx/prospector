// E2E: settings page (options.html). Run: node test/e2e/options.spec.js   (exit 0 = all checks passed)
// Test connection and Refresh duplicate check run against test/mock-backend.js through the real background worker.
const H = require('../harness');
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log('PASS ' + name); }
  catch (e) { results.push(false); console.log('FAIL ' + name + '\n     ' + String((e && e.stack) || e).split('\n').slice(0, 3).join('\n     ')); }
}

// test/mock-backend.js runs the real apps-script.gs against in-memory sheets (token test-token).
async function startBackend() {
  const mb = await require('../mock-backend').start({ port: 0 });
  return { url: mb.url, close: () => mb.close() };
}

(async () => {
  const h = await H.launch();
  const backend = await startBackend();
  const endpoint = /\/exec$/.test(backend.url) ? backend.url : backend.url.replace(/\/?$/, '/exec');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prospector-options-'));
  const consoleErrors = [];
  const D = await h.sw.evaluate(() => ({ templates: DEFAULT_TEMPLATES, notes: DEFAULT_NOTES })); // shared.js defaults, as loaded
  const sync = () => h.storage('sync');
  const clearAll = () => h.sw.evaluate(async () => { await chrome.storage.sync.clear(); await chrome.storage.local.clear(); await chrome.storage.session.clear(); });
  let page;
  async function open() {
    if (page) await page.close();
    page = await h.context.newPage();
    page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', e => consoleErrors.push('pageerror: ' + e.message));
    page.on('dialog', d => d.accept());
    await page.goto(h.url('options.html'));
    await page.waitForSelector('body[data-ready="1"]');
    return page;
  }
  const text = sel => page.textContent(sel).then(s => s.trim());
  const saved = () => page.waitForFunction(() => /^Saved/.test(document.getElementById('state').textContent));
  const resetResult = () => page.evaluate(() => { const t = document.getElementById('testResult'); t.textContent = ''; t.className = 'banner'; });
  const result = () => page.waitForFunction(() => /banner (ok|bad)/.test(document.getElementById('testResult').className), null, { timeout: 40000 });

  await clearAll();
  await open();

  await check('defaults load into the form', async () => {
    assert.equal(await page.inputValue('#owner'), '', 'no name ships in the defaults');
    assert.equal(await page.inputValue('#me'), '');
    assert.equal(await page.inputValue('#trackerUrl'), '');
    assert.equal(await page.inputValue('#remindAt'), '12:30');
    assert.equal(await page.inputValue('#callFrom'), '09:00');
    assert.equal(await page.inputValue('#callTo'), '17:00');
    assert.ok(await page.isChecked('#remind'));
    assert.ok(await page.isChecked('#autoscan'));
    assert.equal(await page.inputValue('#templates'), D.templates);
    assert.equal(await page.inputValue('#notes'), D.notes);
    assert.equal(await page.inputValue('#endpoint'), '');
    assert.equal(await page.getAttribute('#token', 'type'), 'password');
    assert.ok(await page.$eval('#guide', d => d.open), 'setup guide open while not connected');
    assert.equal(await page.$$eval('#guide ol.steps > li', l => l.length), 4);
    assert.equal(await text('#state'), '');
  });

  await check('setup guide has the four steps', async () => {
    const t = await text('#guide');
    assert.equal(await page.$$eval('#guide ol.steps > li', l => l.length), 4);
    for (const s of ['Tracker sheet link', 'Copy the script', 'script.google.com', 'New project', 'Deploy > New deployment', 'Web app',
      'Execute as: Me', 'Who has access: Anyone', '/exec', 'Test connection']) assert.ok(t.includes(s), 'guide mentions ' + s);
  });

  await check('edit + Ctrl+S saves to chrome.storage.sync; reload shows the saved values', async () => {
    await page.fill('#owner', 'Alex');
    await page.fill('#me', 'Manas K');
    await page.fill('#link', 'https://cal.com/manas/15min');
    await page.fill('#remindAt', '09:15');
    await page.fill('#callFrom', '10:00');
    await page.fill('#callTo', '16:30');
    await page.uncheck('#autoscan');
    assert.equal(await text('#state'), 'Unsaved changes');
    await page.keyboard.press('Control+s');
    await saved();
    const s = await sync();
    assert.equal(s.owner, 'Alex'); assert.equal(s.me, 'Manas K'); assert.equal(s.link, 'https://cal.com/manas/15min');
    assert.equal(s.remindAt, '09:15'); assert.equal(s.callHours, '10:00-16:30'); assert.equal(s.autoscan, false);
    assert.ok(!('templates' in s), 'unchanged settings are not written');
    await open();
    assert.equal(await page.inputValue('#owner'), 'Alex');
    assert.equal(await page.inputValue('#callFrom'), '10:00');
    assert.equal(await page.inputValue('#callTo'), '16:30');
    assert.equal(await page.isChecked('#autoscan'), false);
  });

  await check('Cmd+S (Meta) and the Save button also save', async () => {
    await page.fill('#me', 'Manas Kumar');
    await page.keyboard.press('Meta+s');
    await saved();
    assert.equal((await sync()).me, 'Manas Kumar');
    await page.fill('#me', 'Manas');
    await page.click('#save');
    await page.waitForFunction(() => document.getElementById('state').textContent.startsWith('Saved'));
    assert.equal((await sync()).me, 'Manas');
  });

  await check('owner not in the SDR Owner list shows a warning (not an error)', async () => {
    await page.fill('#owner', 'Someone Else');
    await page.locator('#owner').blur();
    assert.match(await text('#owner-msg'), /not in the Tracker’s SDR Owner list \(Manas, Alex\)/);
    assert.equal(await page.getAttribute('#owner', 'aria-invalid'), 'false');
    await page.fill('#owner', 'Manas');
  });

  await check('validation errors block saving and explain the fix', async () => {
    const before = await sync();
    const errFor = async (fill, sel, re) => {
      await fill();
      await page.click('#save');
      await page.waitForFunction(s => document.getElementById(s).textContent.trim() !== '', sel);
      assert.match(await text('#' + sel), re);
      assert.ok(await page.isVisible('#saveBanner'));
      assert.match(await text('#saveBanner'), /^Not saved/);
    };
    await errFor(() => page.fill('#endpoint', 'https://script.google.com/macros/s/AKfy/dev'), 'endpoint-msg', /test URL \(it ends in \/dev\)/);
    assert.equal(await page.getAttribute('#endpoint', 'aria-invalid'), 'true');
    await errFor(() => page.fill('#endpoint', 'https://script.google.com/home/projects/abc/edit'), 'endpoint-msg', /script editor/);
    await errFor(() => page.fill('#endpoint', 'https://example.com/hook'), 'endpoint-msg', /must end in \/exec/);
    await errFor(() => page.fill('#endpoint', 'http://script.google.com/macros/s/x/exec'), 'endpoint-msg', /https:\/\//);
    await errFor(() => page.fill('#endpoint', 'https://script.google.com/macros/s/AKfy/exec'), 'token-msg', /Enter the token/);
    await errFor(() => page.fill('#token', 'has space'), 'token-msg', /cannot contain spaces/);
    await page.fill('#token', 'abcdefghijklmnopqrstuvwxyz123456');
    await errFor(() => page.fill('#owner', ''), 'owner-msg', /SDR Owner column/);
    await page.fill('#owner', 'Manas');
    await errFor(() => page.fill('#me', ''), 'me-msg', /name to sign emails/);
    await page.fill('#me', 'Manas');
    await errFor(() => page.fill('#link', 'calendly.com/manas'), 'link-msg', /https:\/\//);
    await page.fill('#link', '');
    await errFor(async () => { await page.fill('#callFrom', '18:00'); await page.fill('#callTo', '09:00'); }, 'callHours-msg', /start time must be before the end time/);
    assert.match(await text('#saveBanner'), /Calling hours/);
    assert.deepEqual(await sync(), before, 'nothing saved while invalid');
    await page.fill('#callFrom', '09:00'); await page.fill('#callTo', '17:00');
    await errFor(() => page.fill('#cadence', '1, two'), 'cadence-msg', /at least two day numbers/);
    await page.fill('#cadence', ' 1, 2, 4, 7 ');
    await page.click('#save');
    await saved();
    const s = await sync();
    assert.equal(s.endpoint, 'https://script.google.com/macros/s/AKfy/exec');
    assert.equal(s.token, 'abcdefghijklmnopqrstuvwxyz123456');
    assert.equal(s.callHours, '09:00-17:00');
    assert.equal(s.cadence, '1, 2, 4, 7');
    assert.ok(await page.isHidden('#saveBanner'));
    assert.equal(await text('#callHours-msg'), '');
  });

  await check('do-not-contact entries are normalised and de-duplicated on save; count shown', async () => {
    await page.fill('#dnc', ' Jay G <JayG@HA.com> \nhttps://www.Brand.com/pages/x\nbrand.com\n\n@other.org\n*.wild.io\nJAYG@ha.com\nshop.brand.com');
    assert.match(await text('#dncCount'), /^5 entries/);
    await page.click('#save');
    await saved();
    assert.deepEqual((await sync()).dnc, ['jayg@ha.com', 'brand.com', 'other.org', 'wild.io', 'shop.brand.com']);
    assert.equal(await page.inputValue('#dnc'), 'jayg@ha.com\nbrand.com\nother.org\nwild.io\nshop.brand.com');
  });

  await check('do-not-contact: a line that is not an email or domain blocks saving', async () => {
    await page.fill('#dnc', 'brand.com\nhello world\nnot-a-domain');
    await page.click('#save');
    await page.waitForFunction(() => document.getElementById('dnc-msg').textContent.trim() !== '');
    assert.match(await text('#dnc-msg'), /line 2 \(“hello world”\), line 3 \(“not-a-domain”\)/);
    assert.equal((await sync()).dnc.length, 5);
    await page.fill('#dnc', 'jayg@ha.com\nbrand.com\nother.org\nwild.io\nshop.brand.com');
    await page.click('#save');
    await saved();
  });

  await check('do-not-contact entries added elsewhere (Gmail, popup) are not lost', async () => {
    // Untouched field follows storage live.
    await h.storage('sync', { dnc: ['jayg@ha.com', 'brand.com', 'other.org', 'wild.io', 'shop.brand.com', 'added@x.com'] });
    await page.waitForFunction(() => document.getElementById('dnc').value.includes('added@x.com'));
    // Edited field: the save merges what was added meanwhile.
    await page.fill('#dnc', (await page.inputValue('#dnc')).replace('other.org\n', '') + '\nmine.com');
    await h.sw.evaluate(async () => { const { dnc } = await chrome.storage.sync.get('dnc'); await chrome.storage.sync.set({ dnc: dnc.concat('late.com') }); });
    await page.waitForTimeout(200);
    assert.ok(!(await page.inputValue('#dnc')).includes('late.com'), 'edited text is not overwritten');
    await page.click('#save');
    await saved();
    const d = (await sync()).dnc;
    assert.ok(d.includes('mine.com') && d.includes('late.com') && d.includes('added@x.com'), JSON.stringify(d));
    assert.ok(!d.includes('other.org'), 'the entry the user deleted stays deleted');
    assert.match(await text('#saveBanner'), /Kept 1 do-not-contact entry/);
  });

  await check('template editor: live list of names, subjects and placeholders, with warnings', async () => {
    await page.fill('#link', '');
    await page.fill('#templates', 'Intro\nSubject: Hi {first}\nHello {first} from {company}. Book: {link}\n===\nEmpty one\n===\nCheck-in\nHi {firstname}, {me} here.\n===\nIntro\nAgain {me}');
    assert.equal(await text('#tplCount'), '3 templates');
    const items = await page.$$eval('#tplList .item', l => l.map(i => i.innerText.replace(/\s+/g, ' ').trim()));
    assert.equal(items.length, 3);
    assert.match(items[0], /^Intro Subject: Hi \{first\} \{first\} \{company\} \{link\}$/);
    assert.match(items[1], /^Check-in No subject line \{me\}$/);
    const w = await text('#templates-msg');
    assert.match(w, /Template 2 \(“Empty one”\) has no body/);
    assert.match(w, /\{firstname\} in “Check-in” is not a placeholder/);
    assert.match(w, /Two templates are called “Intro”/);
    assert.match(w, /\{link\} is used in “Intro”, but Booking link is empty/);
    assert.match(await text('#tplSize'), /of 8 KB$/);
  });

  await check('Reset to defaults restores the default templates (saved on Save)', async () => {
    await page.click('#resetTpl');
    assert.equal(await page.inputValue('#templates'), D.templates);
    assert.equal(await text('#tplCount'), '4 templates');
    assert.match(await text('#templates-msg'), /Save to keep them/);
    await page.fill('#templates', 'Only one\nBody');
    await page.click('#save'); await saved();
    assert.equal((await sync()).templates, 'Only one\nBody');
    await page.click('#resetTpl');
    await page.click('#save'); await saved();
    assert.equal((await sync()).templates, D.templates);
  });

  await check('oversized templates are refused with the 8 KB explanation', async () => {
    const before = (await sync()).templates;
    await page.fill('#templates', 'Big\n' + 'x'.repeat(9000));
    await page.click('#save');
    await page.waitForFunction(() => /8 KB/.test(document.getElementById('templates-msg').textContent));
    assert.match(await text('#templates-msg'), /^Templates is 8\.\d KB\. Chrome sync stores at most 8 KB per setting/);
    assert.equal((await sync()).templates, before);
  });

  await check('a chrome.storage.sync quota error is explained', async () => {
    await page.fill('#templates', D.templates);
    await page.evaluate(() => {
      window.__realSet = chrome.storage.sync.set;
      chrome.storage.sync.set = () => Promise.reject(new Error('QUOTA_BYTES_PER_ITEM quota exceeded'));
    });
    await page.fill('#me', 'Manas X');
    await page.click('#save');
    await page.waitForFunction(() => !document.getElementById('saveBanner').hidden);
    assert.match(await text('#saveBanner'), /Chrome sync stores at most 8 KB per setting/);
    await page.evaluate(() => { chrome.storage.sync.set = window.__realSet; });
    await page.fill('#me', 'Manas');
    await page.click('#save'); await saved();
  });

  await check('competitor notes: format and typo warnings', async () => {
    await page.fill('#notes', 'Zendesk: compare page\nRe:amaze: their pricing\nYuma: our page\nno colon here\nZendeks: typo');
    const w = await text('#notes-msg');
    assert.match(w, /Line 4 needs the form “Helpdesk: note”/);
    assert.match(w, /Line 5: did you mean “Zendesk”\?/);
    assert.ok(!/Line [123]\b/.test(w), 'valid lines are not flagged: ' + w);
    await page.fill('#notes', D.notes);
    assert.equal(await text('#notes-msg'), '');
  });

  await check('Generate token fills a random 32-character token and explains where to paste it', async () => {
    await page.click('#genToken');
    const t1 = await page.inputValue('#token');
    assert.match(t1, /^[A-Za-z0-9]{32}$/);
    assert.equal(await page.getAttribute('#token', 'type'), 'text');
    assert.match(await text('#tokenNote'), /Click Copy the script in the Setup guide/);
    assert.match(await text('#tokenNote'), /replaces your old token/);
    await page.click('#genToken');
    const t2 = await page.inputValue('#token');
    assert.match(t2, /^[A-Za-z0-9]{32}$/);
    assert.notEqual(t1, t2);
    await page.click('#showToken');
    assert.equal(await page.getAttribute('#token', 'type'), 'password');
    await page.click('#showToken');
    assert.equal(await page.getAttribute('#token', 'type'), 'text');
  });

  await check('Copy the script fills in the token and sheet IDs (and needs the Tracker link first)', async () => {
    await page.evaluate(() => { window.__clip = []; navigator.clipboard.writeText = async t => { window.__clip.push(t); }; });
    await page.fill('#trackerUrl', '');
    await page.click('#copyScript');
    await page.waitForFunction(() => document.getElementById('copyScriptMsg').textContent !== '');
    assert.match(await text('#copyScriptMsg'), /Paste your Tracker sheet link/);
    const TID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abc', PID = '1PipeLineSheetIdForTests_0123456789-xyz';
    await page.fill('#trackerUrl', `https://docs.google.com/spreadsheets/d/${TID}/edit#gid=0`);
    await page.fill('#pipelineUrl', `https://docs.google.com/spreadsheets/d/${PID}/edit`);
    await page.fill('#pipelineTab', "Deals - Q1'27");
    await page.evaluate(() => { document.getElementById('copyScriptMsg').textContent = ''; });
    await page.click('#copyScript');
    await page.waitForFunction(() => document.getElementById('copyScriptMsg').textContent !== '');
    const msg = await text('#copyScriptMsg');
    const hasScript = fs.existsSync(path.join(H.ROOT, 'apps-script.gs'));
    if (!hasScript) { assert.match(msg, /apps-script\.gs is missing/); console.log('     (apps-script.gs not written yet: checked the missing-file message)'); return; }
    const clip = await page.evaluate(() => window.__clip[0] || '');
    const token = await page.inputValue('#token');
    assert.ok(clip.length > 500, 'script copied');
    assert.match(token, /^[A-Za-z0-9]{32}$/, 'a token was generated');
    assert.ok(clip.includes(`var TOKEN = "${token}"`), 'token filled in');
    assert.ok(clip.includes(`var TRACKER_ID = "${TID}"`), 'Tracker id filled in');
    assert.ok(clip.includes(`var PIPELINE_ID = "${PID}"`) && clip.includes(`var PIPELINE_TAB = "Deals - Q1'27"`), 'Pipeline filled in');
    assert.match(msg, /token and sheet IDs filled in/);
    await page.fill('#pipelineUrl', ''); await page.fill('#pipelineTab', '');
  });

  await check('export downloads a JSON file without the token', async () => {
    await page.click('#save'); await saved();
    const tok = (await sync()).token;
    assert.ok(tok && tok.length === 32);
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
    assert.match(dl.suggestedFilename(), /^prospector-settings-\d{4}-\d{2}-\d{2}\.json$/);
    const raw = fs.readFileSync(await dl.path(), 'utf8');
    const data = JSON.parse(raw);
    assert.equal(data.app, 'Prospector');
    assert.ok(!('token' in data.settings));
    assert.ok(!raw.includes(tok), 'token value absent');
    assert.equal(data.settings.owner, 'Manas');
    assert.equal(data.settings.templates, D.templates);
    assert.ok(data.settings.dnc.includes('mine.com'));
    assert.equal(data.settings.endpoint, 'https://script.google.com/macros/s/AKfy/exec');
    fs.writeFileSync(path.join(tmp, 'export.json'), raw);
  });

  await check('import validates, merges into the form (dnc added) and saves on Save', async () => {
    const before = await sync();
    const file = path.join(tmp, 'import.json');
    fs.writeFileSync(file, JSON.stringify({ app: 'Prospector', settings: {
      owner: 'Alex', templates: 'Imported\nSubject: Hi\nHello {first}', dnc: ['new.com', 'JayG@HA.com'], remind: 'yes', token: 'evil', bogus: 1, callHours: '08:00-18:00'
    } }));
    await page.setInputFiles('#importFile', file);
    await page.waitForFunction(() => !document.getElementById('dataMsg').hidden);
    const msg = await text('#dataMsg');
    assert.match(msg, /Loaded 4 settings from “import\.json”/);
    assert.match(msg, /1 new do-not-contact entry added/);
    assert.match(msg, /wrong type: remind/);
    assert.match(msg, /Ignored: token, bogus \(tokens are never imported\)/);
    assert.equal(await page.inputValue('#owner'), 'Alex');
    assert.equal(await page.inputValue('#callFrom'), '08:00');
    assert.equal(await text('#tplCount'), '1 template');
    assert.ok((await page.inputValue('#dnc')).endsWith('\nnew.com'));
    assert.deepEqual(await sync(), before, 'nothing saved before Save');
    assert.equal(await text('#state'), 'Unsaved changes');
    await page.click('#save'); await saved();
    const s = await sync();
    assert.equal(s.owner, 'Alex'); assert.equal(s.callHours, '08:00-18:00'); assert.equal(s.templates, 'Imported\nSubject: Hi\nHello {first}');
    assert.equal(s.token, before.token, 'token untouched');
    assert.equal(s.remind, before.remind, 'wrongly typed value skipped');
    assert.deepEqual(s.dnc, before.dnc.concat('new.com'));
    // Round trip: re-import the earlier export.
    await page.setInputFiles('#importFile', path.join(tmp, 'export.json'));
    await page.waitForFunction(() => /export\.json/.test(document.getElementById('dataMsg').textContent));
    await page.click('#save'); await saved();
    assert.equal((await sync()).owner, 'Manas');
    assert.equal((await sync()).templates, D.templates);
  });

  await check('import refuses files that are not Prospector settings', async () => {
    const bad = path.join(tmp, 'bad.json');
    fs.writeFileSync(bad, 'this is not json');
    await page.setInputFiles('#importFile', bad);
    await page.waitForFunction(() => /not valid JSON/.test(document.getElementById('dataMsg').textContent));
    const other = path.join(tmp, 'other.json');
    fs.writeFileSync(other, JSON.stringify({ hello: 'world' }));
    await page.setInputFiles('#importFile', other);
    await page.waitForFunction(() => /No Prospector settings found/.test(document.getElementById('dataMsg').textContent));
    assert.notEqual(await text('#state'), 'Unsaved changes', 'a refused import changes nothing');
  });

  await check('Clear cached data removes caches but keeps the draft unless asked', async () => {
    await h.storage('local', { meta: { lists: {}, at: 1 }, due: { items: [], at: 1 }, index: { at: 1, map: {} }, people: { 'a@b.com': ['A', 'B'] },
      stats: { date: '2026-12-15', logged: 2, calls: 3 }, draft: { company: 'Acme' }, sticky: { source: 'Organic' } });
    await h.storage('session', { sites: { 'acme.com': { p: 'Shopify', k: 'shop', h: [] } }, 'x:acme.com': { shop: null } });
    await page.click('#clearCache');
    await page.waitForFunction(() => /Cached data cleared/.test(document.getElementById('dataMsg').textContent));
    const l = await h.storage('local'), s = await h.storage('session');
    for (const k of ['meta', 'due', 'index', 'people', 'stats']) assert.ok(!(k in l), k + ' removed');
    assert.deepEqual(l.draft, { company: 'Acme' }); assert.deepEqual(l.sticky, { source: 'Organic' });
    assert.ok(!('sites' in s) && !('x:acme.com' in s));
    assert.match(await text('#dataMsg'), /your draft is kept/);
    await page.check('#clearDraft');
    await page.click('#clearCache');
    await page.waitForFunction(() => /including the draft/.test(document.getElementById('dataMsg').textContent));
    assert.ok(!('draft' in (await h.storage('local'))));
    assert.equal(await page.isChecked('#clearDraft'), false);
    assert.match(await text('#syncInfo'), /Nothing read from the Tracker yet/);
  });

  await check('Test connection without a URL says what to do', async () => {
    await page.fill('#endpoint', '');
    await resetResult();
    await page.click('#test');
    assert.match(await text('#testResult'), /Paste the Apps Script URL first/);
  });

  await check('Test connection saves, then reads the dropdown lists from the backend', async () => {
    await page.fill('#endpoint', endpoint);
    await page.fill('#token', 'test-token');
    await resetResult();
    await page.click('#test');
    await result();
    assert.match(await text('#testResult'), /^Connected: \d+ dropdown lists read from the Tracker$/);
    assert.equal(await page.getAttribute('#testResult', 'class'), 'banner ok');
    const s = await sync();
    assert.equal(s.endpoint, endpoint); assert.equal(s.token, 'test-token');
    const l = await h.storage('local');
    assert.ok(l.meta && l.meta.lists && l.meta.at, 'meta cached by the background');
    await page.waitForFunction(() => /Dropdown lists read just now/.test(document.getElementById('syncInfo').textContent));
    assert.ok(await page.isVisible('#refreshIndex'));
  });

  await check('Test connection shows the backend error sentence for a wrong token', async () => {
    await page.fill('#token', 'wrong-token-wrong-token');
    await resetResult();
    await page.click('#test');
    await result();
    assert.equal(await page.getAttribute('#testResult', 'class'), 'banner bad');
    assert.match(await text('#testResult'), /Wrong token/);
    assert.equal((await sync()).token, 'wrong-token-wrong-token');
    await page.fill('#token', 'test-token');
    await page.click('#save'); await saved();
  });

  await check('Refresh duplicate check asks the background to reload the index', async () => {
    await resetResult();
    await page.click('#refreshIndex');
    await result();
    assert.match(await text('#testResult'), /^Duplicate check refreshed: \d+ records?\.$/);
    assert.match(await text('#syncInfo'), /Duplicate check: \d+ records? from the Tracker and Pipeline, loaded just now/);
  });

  await check('Test connection and Refresh duplicate check only read: the backend wrote nothing', async () => {
    const state = await (await fetch(backend.url + '/__state')).json();
    assert.deepEqual(state.writes, []);
  });

  await check('shortcuts listed; Change shortcuts opens chrome://extensions/shortcuts', async () => {
    const rows = await page.$$eval('#shortcutList .item', l => l.map(i => i.innerText.replace(/\s+/g, ' ').trim()));
    assert.equal(rows.length, 3);
    assert.match(rows[0], /^Open the Prospector popup (Ctrl\+Shift\+K|⌘⇧K|Not set)$/);
    assert.match(rows[1], /^Log the current draft to the Tracker \(quick-log\) /);
    assert.match(rows[2], /Ctrl\+Enter|⌘↵/);
    await page.evaluate(() => { const real = chrome.tabs.create; window.__tabs = []; chrome.tabs.create = o => { window.__tabs.push(o.url); return real(o); }; });
    const opened = h.context.waitForEvent('page', { timeout: 5000 }).catch(() => null);
    await page.click('#openShortcuts');
    assert.deepEqual(await page.evaluate(() => window.__tabs), ['chrome://extensions/shortcuts']);
    const p = await opened;
    if (p) { assert.equal(p.url(), 'chrome://extensions/shortcuts'); await p.close(); }
  });

  await check('Open bulk fit check links to bulk.html', async () => {
    assert.equal(await page.getAttribute('#openBulk', 'href'), 'bulk.html');
    assert.equal(await page.getAttribute('#openBulk', 'target'), '_blank');
  });

  await check('screenshot test/screens/options.png', async () => {
    await clearAll();
    await h.storage('sync', { endpoint: 'https://script.google.com/macros/s/AKfycbx…/exec', token: 'k3J9xQ2mV7pL0aZ4tR8wN1cE6yH5uB2d', link: 'https://calendly.com/manas/15min', dnc: ['unsubscribe-me@brand.com', 'competitor.com'] });
    await h.storage('local', { meta: { lists: { 'Source': [], 'Sub source': [], 'Lead Type': [], 'SDR Owner': ['Manas', 'Alex'], 'Size of the customer': [], 'Lead Stage': [] }, gid: 0, at: Date.now() - 5 * 60000 } });
    await open();
    const cdp = await h.context.newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 900, deviceScaleFactor: 2, mobile: false });
    fs.mkdirSync(path.join(H.ROOT, 'test', 'screens'), { recursive: true });
    await page.screenshot({ path: path.join(H.ROOT, 'test', 'screens', 'options.png'), fullPage: true });
    await cdp.send('Emulation.clearDeviceMetricsOverride');
  });

  await check('no console errors on the settings page', async () => {
    assert.deepEqual(consoleErrors, [], 'console errors: ' + consoleErrors.join(' | '));
  });

  await page.close();
  await h.close();
  await backend.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  const failed = results.filter(r => !r).length;
  console.log(`\noptions.spec.js: ${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
