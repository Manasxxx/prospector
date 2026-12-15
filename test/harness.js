// Test harness: launches Chromium with Prospector loaded, a static fixture server, and helpers.
// Usage (from any test): const H = require('./harness'); const h = await H.launch(); ... await h.close();
// Runs headless via Chromium's new headless mode (extensions supported). Set HEADED=1 to run under xvfb-run.
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os');

const ROOT = path.resolve(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.json': 'application/json', '.css': 'text/css' };

function serveStatic(dir = FIX) {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      let f = path.join(dir, decodeURIComponent(u.pathname));
      if (!f.startsWith(dir)) { res.writeHead(403).end(); return; }
      if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
      if (!fs.existsSync(f)) { res.writeHead(404, { 'content-type': 'text/plain' }).end('not found'); return; }
      res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
      fs.createReadStream(f).pipe(res);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, base: 'http://127.0.0.1:' + srv.address().port }));
  });
}

async function launch({ headed = !!process.env.HEADED } = {}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prospector-'));
  const { srv, base } = await serveStatic();
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',          // full Chromium (new headless) so extensions load
    headless: !headed,
    args: [`--disable-extensions-except=${ROOT}`, `--load-extension=${ROOT}`, '--no-first-run', '--disable-component-update',
      // Dead proxy: Chromium's own connection attempts (preconnects, favicons) cannot leave the machine; routes still answer.
      '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1;localhost'],
    viewport: { width: 1200, height: 800 }
  });
  // Nothing leaves the machine: non-local http(s) requests get an empty 200 unless a later route (h.fake/h.fakeJson) wins.
  await context.route(/^https?:\/\//, route => {
    const u = new URL(route.request().url());
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return route.continue();
    return route.fulfill({ status: 200, contentType: /\.js(\?|$)/.test(u.pathname) ? 'application/javascript' : 'text/html', body: '' });
  });
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  const h = {
    context, sw, extId, base,
    url: p => `chrome-extension://${extId}/${p}`,
    // Opens popup.html as a page, bound to tabId (popup reads ?tab=ID).
    popup: async (tabId) => { const p = await context.newPage(); await p.goto(h.url('popup.html' + (tabId ? '?tab=' + tabId : ''))); return p; },
    // Tab id of a Playwright page, resolved through the extension.
    tabId: async (page) => { const u = page.url(); return h.sw.evaluate(async (u) => (await chrome.tabs.query({})).find(t => t.url === u)?.id, u); },
    // Serve fixture HTML at a real-looking origin (e.g. https://mail.google.com/mail/u/0/).
    fake: async (urlGlob, file) => context.route(urlGlob, r => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: fs.readFileSync(path.join(FIX, file), 'utf8') })),
    fakeJson: async (urlGlob, obj) => context.route(urlGlob, r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(obj) })),
    storage: (area, value) => value === undefined ? h.sw.evaluate(a => chrome.storage[a].get(null), area) : h.sw.evaluate(([a, v]) => chrome.storage[a].set(v), [area, value]),
    close: async () => { await context.close(); srv.close(); fs.rmSync(userDataDir, { recursive: true, force: true }); }
  };
  return h;
}
module.exports = { launch, serveStatic, ROOT, FIX };
