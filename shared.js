// Prospector: shared constants and pure helpers.
// Loaded by bg.js (importScripts), popup.html, options.html, bulk.html and the Gmail content script.
// No chrome.* calls at load time and no DOM access, so every context can load it.

/* ---------------- Sheets ---------------- */
// The Tracker is the only spreadsheet Prospector writes to (through apps-script.gs, tab "Tracker"). Its address is
// learned from your Apps Script ("meta") or set in Settings; until then Tracker links are empty.
let TRACKER_URL = '';
const rowUrl = (gid, row) => TRACKER_URL && TRACKER_URL + (gid != null ? '#gid=' + gid + (row ? '&range=A' + row : '') : '');

/* ---------------- Settings ---------------- */
const DEFAULT_TEMPLATES = `Call follow-up
Subject: Great speaking with you, {first}
Hi {first},

Thanks for taking my call today. I'm {me}, and as promised, here is a short note on how we could help your team.

You can pick a time for a short demo here: {link}

Best,
{me}
===
Qualification
Subject: A few quick questions before our call
Hi {first},

Looking forward to our call. To make sure we are the right fit for {company}, could you share a few quick details beforehand?

1. Roughly how many customer conversations do you handle each month?
2. Which tools does your team use today?
3. What would you most like to improve this quarter?

Thanks,
{me}
===
Nudge
Subject: Following up
Hi {first},

Bringing this back to the top of your inbox. Would a short call next week make sense? You can pick a time here: {link}

Best,
{me}
===
Not a fit
Subject: Thanks for your time
Hi {first},

Thanks again for explaining how {company} works today. It sounds like we are not the right fit right now, so I will stop following up. If anything changes, I am a reply away.

Best,
{me}`;

// "Helpdesk: note" per line. Shown when that helpdesk is detected on a prospect's site.
const DEFAULT_NOTES = `Zendesk: Your talking points or comparison link for Zendesk users
Gorgias: Your talking points for Gorgias users`;

const DEFAULTS = {
  endpoint: '',             // Apps Script web-app URL (ends in /exec)
  token: '',                // shared secret, must equal TOKEN in apps-script.gs
  trackerUrl: '',           // link to your Tracker spreadsheet (Settings); used for "open row" links and the script copy
  pipelineUrl: '',          // optional pipeline spreadsheet link (read only, duplicate checks)
  pipelineTab: '',          // its tab name; empty = first tab
  owner: '',                // written to "SDR Owner"; due list and row updates are limited to this owner
  me: '',                   // {me} in templates
  link: '',                 // {link} in templates (booking link)
  remind: true,             // daily "follow-ups due" notification
  remindAt: '12:30',        // local time HH:MM
  callHours: '09:00-17:00', // prospect-local window considered a good time to call (Mon-Fri)
  cadence: '',              // call days counted from the first call, e.g. "1, 2, 4, 7"; '' = each outcome's own days
  autoscan: true,           // toolbar badge on every site (network-based, no page scripts)
  dnc: [],                  // do-not-contact entries: full emails or domains
  notes: DEFAULT_NOTES,
  templates: DEFAULT_TEMPLATES
};
const getSettings = () => chrome.storage.sync.get(DEFAULTS).then(s => { TRACKER_URL = s.trackerUrl || ''; return s; });

// Example dropdown values, used only until the Apps Script ("meta") returns your sheet's live values.
const FALLBACK_LISTS = {
  'Source': ['Webinar', 'Organic', 'Events', 'Referral', 'Newsletters', 'Ads', 'Churned', 'Upwork', 'ABM', 'Sheett', 'instantly'],
  'Sub source': ['Calls', 'Linkedin', 'Email', 'Website', 'Website demo form', 'Demo form filled', 'Webinar', 'Physical Event', 'Dinners', 'Customer Referral', 'Partner / Channel Referral', 'Appstore Research', 'Marketing Campaigns', 'Upsell', 'Meta'],
  'Lead Type': ['MQL', 'SQL', 'Opp', 'Not sure', 'Irrelevant'],
  'SDR Owner': ['Manas', 'Alex'],
  'Size of the customer': ['<$5 million', '$5 million - $10 million', '$10 million - $50 million', '$50 million - $500 million', '$500 million+', 'Unable to determine', 'ICP', 'Non ICP'],
  'Lead Stage': ['New', 'In Progress', 'Positive Response', 'Meeting Booked', 'Meeting Done', 'Not Interested', 'Dormant', 'Tried Contacting', 'No Show - Meeting Booked', 'Irrelevant', 'Won', 'Cold/ Unresponsive', 'Wrong Person', 'Reschedule']
};

/* ---------------- Draft prospect ---------------- */
// Draft keys -> Tracker headers. A draft also carries site (domain) and stack, which go into Comments.
const HEADERS = {
  source: 'Source', subsource: 'Sub source', leadType: 'Lead Type', company: 'Company name', person: 'Person name',
  designation: 'Designation', size: 'Size of the customer', linkedin: 'LinkedIn', phone: 'Phone', email: 'Email',
  city: 'City', stage: 'Lead Stage', next: 'Next Touch Date', comments: 'Comments'
};
const LIST_FIELDS = { source: 'Source', subsource: 'Sub source', leadType: 'Lead Type', size: 'Size of the customer', stage: 'Lead Stage' };
const STICKY = ['source', 'subsource', 'leadType']; // remembered between drafts
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o && o[k]).map(k => [k, o[k]]));
const freshDraft = (from = {}) => ({ stage: 'New', ...pick(from, STICKY) });

// Draft -> {Tracker header: value}. Dates are YYYY-MM-DD; the Apps Script turns them into real dates.
function toRow(d, s, date = today()) {
  const row = { 'SDR Owner': s.owner, 'Create Date': date };
  for (const [k, h] of Object.entries(HEADERS)) if (d[k]) row[h] = String(d[k]).trim();
  const site = d.site ? 'Website: ' + d.site + (d.stack ? ' (' + d.stack + ')' : '') : '';
  row['Comments'] = [row['Comments'], site].filter(Boolean).join(' | ');
  if (!row['Lead Stage']) row['Lead Stage'] = 'New';
  return row;
}

// Merge what the current tab offers into the draft. Never overwrites typed values; a different
// company or person comes back as an offer {label, d} the UI can show as a button.
function mergeCtx(d, ctx) {
  d = { ...d };
  const p = (ctx && ctx.page) || {};
  if (p.kind === 'linkedin') {
    // A company or city already in the draft (from the store's site) stays; a profile you switch to brings its own.
    const who = { person: p.person || '', designation: p.designation || '', linkedin: p.linkedin || '' };
    const co = p.company || '', city = p.city || '';
    if (!d.person && !d.linkedin) return { d: { ...d, ...who, company: d.company || co, city: d.city || city } };
    if (who.linkedin && d.linkedin !== who.linkedin) return { d, offer: { label: 'Use ' + (who.person || 'this profile'), d: { ...d, ...who, company: co || d.company, city: city || d.city } } };
    return { d };
  }
  if (p.kind === 'site' && ctx.host) {
    const s = ctx.site || {};
    const site = { site: ctx.host, stack: [s.p, ...(s.h || [])].filter(Boolean).join(', ') };
    const company = (ctx.shop && ctx.shop.name) || p.company || '';
    const city = (ctx.shop && ctx.shop.city) || '';
    if (d.site && d.site !== ctx.host) return { d, offer: { label: 'New draft for ' + ctx.host, d: { ...freshDraft(d), ...site, company, city } } };
    return { d: { ...d, ...site, company: d.company || company, city: d.city || city } };
  }
  return { d };
}

const summaryLine = d => [
  d.company || d.person || d.site,
  d.site && d.company ? d.site : '',
  d.stack,
  d.person && d.company ? d.person + (d.designation ? ' (' + d.designation + ')' : '') : '',
  d.city
].filter(Boolean).join(' · ');

/* ---------------- Call / touch outcomes ---------------- */
// days: business days until the next touch; null clears Next Touch Date; cadence: the cadence setting decides instead.
// inc: Tracker counter column to +1.
// counts: daily numbers to +1 (STAT_KEYS). A connect is any call where the prospect answered.
const OUTCOMES = [
  { id: 'noanswer', label: 'No answer', stage: 'Tried Contacting', days: 2, inc: 'Call', counts: ['calls'], cadence: true },
  { id: 'voicemail', label: 'Voicemail', stage: 'Tried Contacting', days: 2, inc: 'Call', counts: ['calls'], cadence: true },
  { id: 'connected', label: 'Connected', stage: 'In Progress', days: 3, inc: 'Call', counts: ['calls', 'connects'] },
  { id: 'booked', label: 'Meeting booked', stage: 'Meeting Booked', days: null, inc: 'Call', counts: ['calls', 'connects', 'booked'] },
  { id: 'notint', label: 'Not interested', stage: 'Not Interested', days: null, inc: 'Call', counts: ['calls', 'connects'] },
  { id: 'emailed', label: 'Emailed', stage: null, days: 3, inc: 'Email/ Linkedin', counts: ['touches'] },
  { id: 'snooze', label: 'Snooze 1 day', stage: null, days: 1, inc: null, counts: [] }
];
const CLOSED_STAGES = ['Not Interested', 'Irrelevant', 'Won', 'Wrong Person'];

/* ---------------- Dates and prospect clock ---------------- */
const pad = n => String(n).padStart(2, '0');
const today = (d = new Date()) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); // local YYYY-MM-DD
function addBusinessDays(n, from = new Date()) {
  const d = new Date(from);
  for (let left = n; left > 0;) { d.setDate(d.getDate() + 1); if (d.getDay() % 6) left--; }
  return today(d);
}
const ddmm = ymd => (ymd || '').split('-').reverse().join('/'); // YYYY-MM-DD -> DD/MM/YYYY (Tracker display)

const ZONES = { ET: 'America/New_York', CT: 'America/Chicago', MT: 'America/Denver', PT: 'America/Los_Angeles', AZ: 'America/Phoenix', AK: 'America/Anchorage', HI: 'Pacific/Honolulu' };
const REGIONS = Object.assign(Object.create(null), {
  alabama: 'CT', al: 'CT', alaska: 'AK', ak: 'AK', arizona: 'AZ', az: 'AZ', arkansas: 'CT', ar: 'CT', california: 'PT', ca: 'PT',
  colorado: 'MT', co: 'MT', connecticut: 'ET', ct: 'ET', delaware: 'ET', de: 'ET', 'district of columbia': 'ET', dc: 'ET',
  'washington dc': 'ET', 'washington, dc': 'ET', florida: 'ET', fl: 'ET', georgia: 'ET', ga: 'ET', hawaii: 'HI', hi: 'HI',
  idaho: 'MT', id: 'MT', illinois: 'CT', il: 'CT', indiana: 'ET', in: 'ET', iowa: 'CT', ia: 'CT', kansas: 'CT', ks: 'CT',
  kentucky: 'ET', ky: 'ET', louisiana: 'CT', la: 'CT', maine: 'ET', me: 'ET', maryland: 'ET', md: 'ET', massachusetts: 'ET',
  ma: 'ET', michigan: 'ET', mi: 'ET', minnesota: 'CT', mn: 'CT', mississippi: 'CT', ms: 'CT', missouri: 'CT', mo: 'CT',
  montana: 'MT', mt: 'MT', nebraska: 'CT', ne: 'CT', nevada: 'PT', nv: 'PT', 'new hampshire': 'ET', nh: 'ET', 'new jersey': 'ET',
  nj: 'ET', 'new mexico': 'MT', nm: 'MT', 'new york': 'ET', ny: 'ET', nyc: 'ET', 'north carolina': 'ET', nc: 'ET',
  'north dakota': 'CT', nd: 'CT', ohio: 'ET', oh: 'ET', oklahoma: 'CT', ok: 'CT', oregon: 'PT', or: 'PT', pennsylvania: 'ET',
  pa: 'ET', 'rhode island': 'ET', ri: 'ET', 'south carolina': 'ET', sc: 'ET', 'south dakota': 'CT', sd: 'CT', tennessee: 'CT',
  tn: 'CT', texas: 'CT', tx: 'CT', utah: 'MT', ut: 'MT', vermont: 'ET', vt: 'ET', virginia: 'ET', va: 'ET', washington: 'PT',
  wa: 'PT', 'west virginia': 'ET', wv: 'ET', wisconsin: 'CT', wi: 'CT', wyoming: 'MT', wy: 'MT',
  // large cities written without a state
  'new york city': 'ET', brooklyn: 'ET', manhattan: 'ET', boston: 'ET', miami: 'ET', atlanta: 'ET', philadelphia: 'ET',
  chicago: 'CT', austin: 'CT', dallas: 'CT', houston: 'CT', nashville: 'CT', denver: 'MT', phoenix: 'AZ', 'salt lake city': 'MT',
  'los angeles': 'PT', 'san francisco': 'PT', 'san diego': 'PT', seattle: 'PT', 'las vegas': 'PT'
});
const WORLD = Object.assign(Object.create(null), {
  'united kingdom': 'Europe/London', uk: 'Europe/London', gb: 'Europe/London', england: 'Europe/London', scotland: 'Europe/London',
  wales: 'Europe/London', london: 'Europe/London', manchester: 'Europe/London', ireland: 'Europe/Dublin', dublin: 'Europe/Dublin',
  ontario: 'America/Toronto', toronto: 'America/Toronto', quebec: 'America/Toronto', montreal: 'America/Toronto',
  'british columbia': 'America/Vancouver', vancouver: 'America/Vancouver', alberta: 'America/Edmonton', calgary: 'America/Edmonton',
  australia: 'Australia/Sydney', 'new south wales': 'Australia/Sydney', nsw: 'Australia/Sydney', sydney: 'Australia/Sydney',
  victoria: 'Australia/Melbourne', melbourne: 'Australia/Melbourne', queensland: 'Australia/Brisbane', brisbane: 'Australia/Brisbane',
  'western australia': 'Australia/Perth', perth: 'Australia/Perth', 'new zealand': 'Pacific/Auckland', germany: 'Europe/Berlin',
  france: 'Europe/Paris', netherlands: 'Europe/Amsterdam', spain: 'Europe/Madrid', italy: 'Europe/Rome', india: 'Asia/Kolkata',
  singapore: 'Asia/Singapore', 'united arab emirates': 'Asia/Dubai', uae: 'Asia/Dubai', dubai: 'Asia/Dubai'
});
// "Roseville, Minnesota" / "Austin, TX" / "London" -> IANA zone, or '' when unknown.
function zoneFor(text) {
  const parts = String(text || '').toLowerCase().split(',').map(s => s.trim().replace(/\.$/, '')).filter(Boolean);
  for (const p of parts.reverse()) {
    if (REGIONS[p]) return ZONES[REGIONS[p]];
    if (WORLD[p]) return WORLD[p];
  }
  return '';
}
function localTime(tz, at = new Date()) {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(at); } catch { return ''; }
}
// true when it is Mon-Fri and inside hours ("09:00-17:00") in that zone
function inCallWindow(tz, hours = '09:00-17:00', at = new Date()) {
  try {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const o = Object.fromEntries(f.formatToParts(at).map(x => [x.type, x.value]));
    if (o.weekday === 'Sat' || o.weekday === 'Sun') return false;
    const now = o.hour + ':' + o.minute, [a, b] = hours.split('-');
    return now >= a && now < b;
  } catch { return false; }
}

/* ---------------- Detection ---------------- */
// p: Chrome match patterns for the background's webRequest filter. html: regex for raw HTML (bulk check).
const VENDORS = [
  { name: 'Shopify', kind: 'shop', p: ['*://cdn.shopify.com/*', '*://*/cdn/shop/*', '*://*/cdn/shopifycloud/*', '*://*.myshopify.com/*', '*://monorail-edge.shopifysvc.com/*'], html: /cdn\.shopify\.com|\/cdn\/shop\/|\/cdn\/shopifycloud\/|myshopify\.com|Shopify\.theme/i },
  { name: 'BigCommerce', kind: 'store', p: ['*://*.bigcommerce.com/*'], html: /bigcommerce\.com|BCData/i },
  { name: 'WooCommerce', kind: 'store', p: ['*://*/wp-content/plugins/woocommerce/*'], html: /woocommerce/i },
  { name: 'Magento', kind: 'store', p: ['*://*/static/version*'], html: /\/static\/version\d+\/frontend\/|Magento_/i },
  { name: 'Salesforce Commerce', kind: 'store', p: ['*://*/on/demandware.static/*'], html: /demandware/i },
  { name: 'Squarespace', kind: 'site', p: ['*://*.squarespace.com/*', '*://*.squarespace-cdn.com/*'], html: /squarespace(-cdn)?\.com/i },
  { name: 'Wix', kind: 'site', p: ['*://*.parastorage.com/*', '*://*.wixstatic.com/*'], html: /parastorage\.com|wixstatic\.com/i },
  { name: 'Gorgias', kind: 'help', p: ['*://*.gorgias.chat/*', '*://*.gorgias.io/*', '*://*.gorgias.help/*'], html: /gorgias\.(chat|io|help)/i },
  { name: 'Zendesk', kind: 'help', p: ['*://static.zdassets.com/*', '*://*.zendesk.com/*'], html: /zdassets\.com|zendesk\.com/i },
  { name: 'Intercom', kind: 'help', p: ['*://*.intercom.io/*', '*://*.intercomcdn.com/*'], html: /intercom\.io|intercomcdn\.com/i },
  { name: 'Tidio', kind: 'help', p: ['*://*.tidio.co/*', '*://*.tidiochat.com/*'], html: /tidio\.co|tidiochat\.com/i },
  { name: 'Gladly', kind: 'help', p: ['*://*.gladly.com/*'], html: /gladly\.com/i },
  { name: 'Kustomer', kind: 'help', p: ['*://*.kustomerapp.com/*'], html: /kustomerapp\.com/i },
  { name: 'Freshworks', kind: 'help', p: ['*://*.freshchat.com/*', '*://*.freshdesk.com/*'], html: /freshchat\.com|freshdesk\.com/i },
  { name: 'Re:amaze', kind: 'help', p: ['*://*.reamaze.com/*'], html: /reamaze\.com/i },
  { name: 'Richpanel', kind: 'help', p: ['*://*.richpanel.com/*'], html: /richpanel\.com/i },
  { name: 'LiveChat', kind: 'help', p: ['*://*.livechatinc.com/*'], html: /livechatinc\.com/i },
  { name: 'Help Scout', kind: 'help', p: ['*://*.helpscout.net/*'], html: /helpscout\.net/i },
  { name: 'Crisp', kind: 'help', p: ['*://*.crisp.chat/*'], html: /crisp\.chat/i },
  { name: 'Drift', kind: 'help', p: ['*://*.driftt.com/*'], html: /driftt\.com/i },
  { name: 'HubSpot chat', kind: 'help', p: ['*://js.usemessages.com/*'], html: /usemessages\.com/i },
  { name: 'eDesk', kind: 'help', p: ['*://*.edesk.com/*'], html: /edesk\.com/i },
  { name: 'Siena', kind: 'help', p: ['*://*.siena.cx/*'], html: /siena\.cx/i },
  { name: 'Sierra', kind: 'help', p: ['*://*.sierra.chat/*'], html: /sierra\.chat/i },
  { name: 'Decagon', kind: 'help', p: ['*://*.decagon.ai/*'], html: /decagon\.ai/i },
  { name: 'Yuma', kind: 'help', p: ['*://*.yuma.ai/*'], html: /yuma\.ai/i } // storefront footprint unverified
];
// Chrome match pattern -> RegExp over a full URL.
function toRe(p) {
  const [, scheme, host, path] = p.match(/^(\*|https?):\/\/([^/]+)(\/.*)$/);
  const esc = s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const h = host === '*' ? '[^/]+' : host.startsWith('*.') ? '(?:[^/]+\\.)?' + esc(host.slice(2)) + '(?::\\d+)?' : esc(host) + '(?::\\d+)?';
  return new RegExp('^' + (scheme === '*' ? 'https?' : scheme) + '://' + h + esc(path).replace(/\*/g, '.*'), 'i');
}
VENDORS.forEach(v => { v.re = v.p.map(toRe); });
const RANK = { shop: 3, store: 2, site: 1 };
const vendorFor = url => VENDORS.find(v => v.re.some(r => r.test(url)));
// Add one vendor to a site record {p, k, h[]}; returns true when the record changed.
function addSignal(s, v) {
  s.h = s.h || [];
  if (v.kind === 'help') { if (s.h.includes(v.name)) return false; s.h.push(v.name); return true; }
  if ((RANK[v.kind] || 0) <= (RANK[s.k] || 0)) return false;
  s.p = v.name; s.k = v.kind; return true;
}
function detectHtml(html) {
  const s = { p: '', k: '', h: [] };
  for (const v of VENDORS) if (v.html.test(html)) addSignal(s, v);
  return s;
}
// {level: 'fit'|'maybe'|'none', label}
function fitOf(s) {
  s = s || {};
  if (s.k === 'shop') return { level: 'fit', label: 'Shopify store' };
  if (s.k === 'store') return { level: 'maybe', label: 'Ecommerce on ' + s.p };
  if (s.k === 'site') return { level: 'none', label: s.p + ' site' };
  return { level: 'none', label: 'No store platform seen' };
}

/* ---------------- Text and identity helpers ---------------- */
const uniq = a => [...new Set(a)];
const hostname = u => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.hostname.replace(/^www\./, '').toLowerCase() : ''; } catch { return ''; } };
const FREE_MAIL = /^(gmail|googlemail|yahoo|ymail|outlook|hotmail|live|msn|icloud|me|mac|aol|proton|protonmail|gmx|zoho|yandex|mail)\./;
const emailDomain = e => { const d = (String(e || '').toLowerCase().trim().split('@')[1] || ''); return d && !FREE_MAIL.test(d) ? d : ''; };
const companyKey = s => {
  const k = String(s || '').toLowerCase()
    .replace(/[,.]?\s+(inc|llc|l\.l\.c|ltd|limited|corp|corporation|co|company)\.?$/, '')
    .replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
  return k.length >= 3 ? k : '';
};
const liSlug = u => { const m = String(u || '').match(/linkedin\.com\/in\/([^/?#\s]+)/i); return m ? decodeURIComponent(m[1]).toLowerCase() : ''; };
const siteKey = u => (u ? hostname(/^https?:/i.test(u) ? u : 'https://' + u) : '');
// Lookup keys for a person/company record. The Apps Script builds the same keys (see ARCHITECTURE.md).
function keysFor(r) {
  return uniq([
    r.email && 'e:' + String(r.email).toLowerCase().trim(),
    emailDomain(r.email) && 'd:' + emailDomain(r.email),
    siteKey(r.site) && 'd:' + siteKey(r.site),
    companyKey(r.company) && 'c:' + companyKey(r.company),
    liSlug(r.linkedin) && 'l:' + liSlug(r.linkedin)
  ].filter(Boolean));
}

// Linear time: the lookbehind starts a match only at the start of a word and every repeat is bounded, so a huge
// page with no "@" costs one pass, not O(n²).
const EMAIL_RE = /(?<![a-z0-9._%+-])[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,8}\.[a-z]{2,24}(?![a-z0-9-])/gi;
const MAX_SCAN = 1e6; // characters of text scanned for contacts
const PHONE_RE = /tel:[^\s"'<>]+|\+\d{1,3}[\s.-]?\(?\d{1,4}\)?(?:[\s.-]?\d{2,4}){2,4}|\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g;
function contactsFrom(text) {
  text = String(text || '').slice(0, MAX_SCAN);
  const emails = uniq((text.match(EMAIL_RE) || []).map(e => e.toLowerCase()))
    .filter(e => !/\.(png|jpe?g|gif|webp|svg|css|js)$/.test(e) && !/(sentry|wixpress|example\.(com|org)|domain\.com|email\.com|yourdomain|yourstore)/.test(e) && e.split('@')[0].length <= 40)
    .slice(0, 8);
  const seen = new Set(); // one entry per number: a tel: link and the same number in text share their last 10 digits
  const phones = (text.match(PHONE_RE) || []).map(p => { try { p = decodeURIComponent(p); } catch (_) { /* keep raw */ } return p.replace(/^tel:/i, '').trim(); })
    .filter(p => { const d = p.replace(/\D/g, ''), k = d.slice(-10); if (d.length < 10 || d.length > 15 || seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, 5);
  return { emails, phones };
}
// Visible text of an HTML string, with mailto:/tel: links first (most reliable contacts).
function htmlText(h) {
  h = String(h || '').slice(0, 2 * MAX_SCAN);
  return (h.match(/(?:mailto|tel):[^"'\s>]+/gi) || []).join(' ') + ' ' + stripBlocks(h).replace(/<[^<>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ').replace(/&#64;|&commat;/g, '@').replace(/&amp;/g, '&');
}
// Drops <script>, <style> and <noscript> blocks in one pass; an unclosed block swallows the rest, as in a browser.
function stripBlocks(h) {
  const open = /<(script|style|noscript)\b/gi;
  let out = '', i = 0, m;
  while ((m = open.exec(h))) {
    out += h.slice(i, m.index) + ' ';
    const close = new RegExp('</' + m[1] + '\\b[^<>]*>', 'gi');
    close.lastIndex = open.lastIndex;
    const e = close.exec(h);
    if (!e) return out;
    i = open.lastIndex = e.index + e[0].length;
  }
  return out + h.slice(i);
}

// Body of a fetch response, reading at most max bytes; the rest is never downloaded.
async function readCapped(res, max) {
  const cs = (/charset=["']?([\w-]+)/i.exec(res.headers.get('content-type') || '') || [])[1];
  let dec;
  try { dec = new TextDecoder(cs || 'utf-8'); } catch (_) { dec = new TextDecoder('utf-8'); }
  if (!res.body) return '';
  const reader = res.body.getReader();
  let size = 0, out = '';
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, max - size);
      size += part.length;
      out += dec.decode(part, { stream: true });
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return out + dec.decode();
}

// The backend must be an Apps Script web-app /exec URL (personal or Workspace), or a local test server.
const endpointOk = u => /^https:\/\/script\.google\.com\/(?:a\/macros\/[^/?#]+\/|macros\/)s\/[\w-]+\/exec(?:\?[^#]*)?$/.test(u) ||
  /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:[/?#]|$)/.test(u);

// Best company name from page title / og:site_name / domain.
function companyFrom(title, og, host) {
  if (og && og.trim()) return og.trim().slice(0, 80);
  const label = (String(host || '').split('.').filter(x => !/^(www|shop|store|com|co|net|org|io|uk|us|ca|au|in)$/.test(x)).sort((a, b) => b.length - a.length)[0] || host || '').toLowerCase();
  const parts = String(title || '').split(/\s+[|–—·:-]\s+/).map(s => s.trim()).filter(Boolean);
  const k = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const best = parts.find(p => k(p) === label) || parts.find(p => k(p).length > 2 && (label.includes(k(p)) || k(p).includes(label)));
  const name = best || parts[parts.length - 1] || label;
  return (name.charAt(0).toUpperCase() + name.slice(1)).slice(0, 80);
}

/* ---------------- LinkedIn profile -> title, company, city ---------------- */
// Reads visible text lines, not class names: LinkedIn renames classes often, the words stay.
// raw = {person, headline, card[], exp[], cur, desc}: card = lines of the top card, exp = lines of the
// Experience section, cur = aria-label "Current company: X. Click to…", desc = meta description (public pages).
const LI_TYPE = '(?:full-time|part-time|self-employed|freelance|contract|internship|apprenticeship|seasonal|permanent|temporary)';
const LI_TYPE_TAIL = new RegExp('\\s*[·•]\\s*' + LI_TYPE + '\\b.*$', 'i');
const LI_TYPE_ONLY = new RegExp('^' + LI_TYPE + '$', 'i');
const LI_GROUP = new RegExp('^(?:' + LI_TYPE + '\\s*[·•]\\s*)?\\d+\\+?\\s*(?:yrs?|mos?)\\b', 'i');
const LI_DATE = /^(?:[a-z]{3,9}\.?\s+)?(?:19|20)\d{2}\s*[-–—]\s*(present|(?:[a-z]{3,9}\.?\s+)?(?:19|20)\d{2})/i;
const LI_NOISE = /^(?:[·•|-]|(?:(?:he|she|they|ze|xe)\/\w+(?:\/\w+)?)?\s*(?:[·•]\s*)?(?:1st|2nd|3rd\+?)?(?: degree connection)?|verified|contact info|.*\b(?:connections?|followers?)|message|connect|follow|following|more|pending|open to.*|talks about .*)$/i;
const liLines = a => (Array.isArray(a) ? a : []).map(s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim())
  .filter(Boolean).filter((s, i, all) => s !== all[i - 1]); // LinkedIn repeats text for screen readers
const firstPart = s => String(s || '').split(/\s+[|·•–—]\s+/)[0].trim();
function liProfile(raw = {}) {
  const person = String(raw.person || '').replace(/\s+/g, ' ').trim();
  const card = liLines(raw.card), at = card.indexOf(person);
  const headline = String(raw.headline || '').replace(/\s+/g, ' ').trim() ||
    card.slice(at + 1).find(l => !l.startsWith(person) && !LI_NOISE.test(l)) || '';
  // Location: before "Contact info", on the same line ("Austin, Texas · Contact info") or the line above.
  let city = '';
  const ci = card.findIndex(l => /(?:^|[·•]\s*)contact info$/i.test(l));
  const same = ci >= 0 ? card[ci].replace(/\s*[·•]?\s*contact info$/i, '').trim() : '';
  if (same) city = same;
  else for (let j = ci - 1; j > at && ci > 0; j--) { if (/^[·•]$/.test(card[j])) continue; city = card[j]; break; }
  if (city === headline || city.length > 80 || /[|@#]/.test(city)) city = '';
  if (!city) { const m = String(raw.desc || '').match(/Location:\s*([^·|]+)/i); if (m) city = m[1].trim(); }
  city = city.replace(/,\s*United States(?: of America)?$/i, '');
  // Current role from the Experience section: the first entry dated "… - Present".
  let exTitle = '', exCompany = '';
  const ex = liLines(raw.exp), lines = /^(?:experience\s*)+$/i.test(ex[0] || '') ? ex.slice(1) : ex;
  const d = lines.findIndex(l => LI_DATE.test(l));
  if (d > 0 && /present/i.test(lines[d].match(LI_DATE)[1])) {
    const g = lines.slice(0, d).findIndex(l => LI_GROUP.test(l));
    if (g > 0) { // several roles at one company: company, "Full-time · 5 yrs", role, dates
      exCompany = lines[g - 1];
      for (let j = d - 1; j > g; j--) if (!LI_TYPE_ONLY.test(lines[j])) { exTitle = lines[j]; break; }
    } else { // one role: title, "Company · Full-time", dates
      exTitle = lines[0];
      if (d > 1) exCompany = lines[1].replace(LI_TYPE_TAIL, '').trim();
    }
  }
  // Headline "Head of CX at Acme" / "Founder @Acme | Ex-Amazon".
  const hm = headline.match(/^(.{2,100}?)(?:\s+(?:at|At|AT)\s+|\s*@\s*)([A-Z0-9&][^|,·•–—;()]*)/);
  const hTitle = hm ? hm[1].split(/\s+[|·•]\s+/).pop().trim() : '', hCompany = hm ? hm[2].trim() : '';
  const cur = String(raw.cur || '').match(/current company:\s*(.+?)(?:\.\s*click\b.*)?$/i);
  const pub = String(raw.desc || '').match(/Experience:\s*([^·|]+)/i);
  const company = (cur && cur[1].trim()) || exCompany || hCompany || (pub && pub[1].trim()) || '';
  const eqi = (a, b) => a && b && a.toLowerCase() === b.toLowerCase();
  const designation = (exTitle && (!company || eqi(company, exCompany)) && exTitle) ||
    (hTitle && (!company || eqi(company, hCompany)) && hTitle) || exTitle || firstPart(headline);
  return { headline: headline.slice(0, 200), designation: designation.slice(0, 120), company: company.slice(0, 100), city: city.slice(0, 80) };
}

/* ---------------- Templates ---------------- */
// "Name\n[Subject: …\n]body\n===\nName\n…" -> [{name, subject, body}]
function parseTemplates(s) {
  return String(s || '').split(/^===\s*$/m).map(b => {
    const lines = b.replace(/^\s*\n/, '').split('\n');
    const name = (lines.shift() || '').trim();
    const subject = /^subject:/i.test(lines[0] || '') ? lines.shift().replace(/^subject:\s*/i, '').trim() : '';
    return { name, subject, body: lines.join('\n').trim() };
  }).filter(t => t.name && t.body);
}
const PLACEHOLDER_SRC = '\\{(first|company|me|link)\\}';
const fillVars = (s, v) => String(s).replace(new RegExp(PLACEHOLDER_SRC, 'g'), (m, k) => (v && v[k]) || m);
const placeholdersIn = s => uniq(String(s).match(new RegExp(PLACEHOLDER_SRC, 'g')) || []);
// First name from a display name or an email local part like "jesse.greer"; '' when unsure.
function firstName(name, email) {
  const ok = w => /^[a-zà-ÿ'’-]{2,}$/i.test(w || '');
  const fromName = String(name || '').trim().split(/\s+/)[0];
  if (fromName && !fromName.includes('@') && ok(fromName)) return fromName.charAt(0).toUpperCase() + fromName.slice(1);
  const lp = String(email || '').split('@')[0];
  if (!/[._-]/.test(lp)) return '';
  const w = lp.split(/[._-]/)[0].replace(/\d+/g, '');
  if (!ok(w) || /^(info|hello|hi|hey|contact|support|help|team|sales|admin|office|care|cs|service|orders|mail|customer|no|noreply)$/i.test(w)) return '';
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
}

/* ---------------- Call cadence ---------------- */
// "1, 2, 4, 7" = call on business days 1, 2, 4 and 7 counted from the first call. null when the text is not that.
function parseCadence(spec) {
  const parts = String(spec || '').split(/[\s,;]+/).filter(Boolean);
  if (parts.length < 2 || parts.some(p => !/^\d{1,2}$/.test(p) || +p < 1)) return null;
  const days = [...new Set(parts.map(Number))].sort((a, b) => a - b);
  return days.length < 2 ? null : days;
}
// Business days from this call to the next one. calls = calls made before this one (the row's Call counter).
// After the last step the last gap repeats; without a valid cadence the outcome's own days apply.
function cadenceGap(spec, calls, fallback) {
  const days = parseCadence(spec);
  if (!days) return fallback;
  const i = Math.min(Math.max(Math.floor(+calls) || 0, 0) + 1, days.length - 1);
  return days[i] - days[i - 1];
}

/* ---------------- Daily numbers ---------------- */
// stats (chrome.storage.local) = today's counters at the top level, past days in `days` (the last 35 are kept).
// people: keys of the prospects dialled that day, so "dials to N people" counts each person once.
const STAT_KEYS = ['logged', 'calls', 'connects', 'booked', 'touches'];
const statDay = (c = {}) => {
  const o = {};
  for (const k of STAT_KEYS) o[k] = +c[k] || 0;
  o.people = Array.isArray(c.people) ? c.people.map(String) : [];
  return o;
};
// Moves a stored day that is not `day` into `days` and returns today's record: {date, ...counters, people, days}.
function rollStats(c, day = today()) {
  c = c && typeof c === 'object' ? c : {};
  const days = {}, past = c.days && typeof c.days === 'object' ? c.days : {};
  for (const [d, v] of Object.entries(past)) if (/^\d{4}-\d\d-\d\d$/.test(d) && d !== day) days[d] = statDay(v);
  if (c.date && c.date !== day) days[c.date] = statDay(c);
  for (const d of Object.keys(days).sort().slice(0, -35)) delete days[d];
  return { date: day, ...statDay(c.date === day ? c : {}), days };
}
const personKey = it => {
  it = it || {};
  const k = String(it.email || '').trim().toLowerCase() || liSlug(it.linkedin) ||
    (String(it.company || '').trim() + '|' + String(it.person || '').trim()).toLowerCase();
  return k === '|' ? '' : k;
};
// Today and the week so far (from Monday) as two plain sentences, ready to paste into a message.
function statsReport(c, now = new Date()) {
  const s = rollStats(c, today(now));
  const mon = new Date(now);
  mon.setDate(mon.getDate() - (mon.getDay() + 6) % 7);
  const week = statDay();
  for (const v of [s, ...Object.entries(s.days).filter(([d]) => d >= today(mon)).map(([, v]) => v)]) {
    for (const k of STAT_KEYS) week[k] += v[k];
    week.people.push(...v.people);
  }
  week.people = [...new Set(week.people)];
  const of = (n, one, many) => n + ' ' + (n === 1 ? one : many);
  const day = d => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  const line = v => [
    of(v.calls, 'dial', 'dials') + (v.people.length ? ' to ' + of(v.people.length, 'person', 'people') : ''),
    of(v.connects, 'connect', 'connects') + (v.calls ? ' (' + Math.round(100 * v.connects / v.calls) + '% of dials)' : ''),
    of(v.booked, 'meeting', 'meetings') + ' booked',
    of(v.touches, 'email/LinkedIn touch', 'email/LinkedIn touches'),
    of(v.logged, 'new lead', 'new leads') + ' logged'
  ].join(', ') + '.';
  return day(now) + ': ' + line(s) + '\nWeek so far (from ' + day(mon) + '): ' + line(week);
}

/* ---------------- Do-not-contact ---------------- */
// Entries with @ match one address; others match a domain and its subdomains.
const dncHit = (list, addr) => {
  addr = String(addr || '').toLowerCase().trim();
  if (!addr) return false;
  const dom = addr.split('@').pop();
  return (list || []).some(x => x && (x.includes('@') ? x === addr : dom === x || dom.endsWith('.' + x)));
};
const normDnc = v => {
  v = String(v || '').trim().toLowerCase();
  const m = v.match(/[a-z0-9._%+'-]+@[a-z0-9-]+(\.[a-z0-9-]+)+/);
  if (m) return m[0];
  return siteKey(v);
};
