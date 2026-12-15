# Prospector: architecture and contracts

Chrome MV3 extension (Chrome, min version 116; built on a Mac) for an SDR who prospects Shopify/D2C brands and keeps
leads in a Google Sheet. Plain JS, no dependencies, no build step, no frameworks. Small and readable.

## Hard rules (every agent)
1. Never send anything to anybody: no email sends or drafts, no chat posts, no sharing. Git pushes go only to this
   repository. Reading the user's data with connectors is allowed; writing through any connector is not.
2. The extension writes to exactly one spreadsheet: the user's Tracker (`TRACKER_ID` in apps-script.gs), tab `Tracker`,
   and only through `apps-script.gs`. An optional pipeline spreadsheet (`PIPELINE_ID`, `PIPELINE_TAB`) may be READ for
   duplicate checks, never written. No other sheet. No sheet IDs, people or company data in this public repository:
   they live in the user's Chrome settings and in their deployed copy of the script.
3. Tests never touch real Google sheets or real Gmail. Use test/mock-backend.js, fixtures and Playwright routes.
4. Never put page/email/sheet data into innerHTML. Use textContent / DOM building. Escape when building HTML for Gmail insert.
5. No content scripts on arbitrary sites. Detection is network-based in bg.js. Only Gmail gets a content script.
6. File ownership: edit only your own files. shared.js, manifest.json, ui/base.css, test/harness.js belong to the
   orchestrator: you may ADD a small helper to shared.js or fix a clear bug in it, but never change an existing
   function's signature or meaning, and list every such change in your final report.

## Files
| File | Owner (vertical) | Purpose |
|---|---|---|
| manifest.json, shared.js, ui/base.css, test/harness.js, test/unit/shared.test.js | orchestrator | contracts, helpers, tokens, harness |
| bg.js | Background | detection, badge, context/enrich, API client, index, due, alarms, quick-log, notifications, stats |
| popup.html, popup.js | Popup | draft prospect UI, logging, site card, contacts, due list with outcomes |
| gmail.js, gmail.css | Gmail | compose Templates button, warnings, removal-request detection, add-sender-to-draft |
| apps-script.gs, test/mock-backend.js, test/unit/apps-script.test.js | Backend | Google Apps Script web app + Node mock of the same API + unit tests with fake SpreadsheetApp |
| options.html, options.js, bulk.html, bulk.js, README.md | Settings | settings, templates/DNC/notes editors, setup guide, bulk fit-check page, docs |
| test/e2e/*.spec.js | each vertical writes its own; QA owns the full suite | Playwright tests |
| tools/mac-autoupdate.sh | orchestrator | Mac updater: downloads main to ~/Prospector/extension, launchd check every 15 min |

## shared.js (read it; summary)
Constants: `TRACKER_URL` (set from the `trackerUrl` setting by `getSettings()`), `rowUrl(gid,row)` ('' until the Tracker's address is known), `DEFAULTS` (sync settings), `getSettings()`, `FALLBACK_LISTS`
(Tracker dropdowns), `HEADERS` (draft key -> Tracker header), `LIST_FIELDS`, `STICKY`, `OUTCOMES`, `CLOSED_STAGES`, `VENDORS`.
Helpers: `freshDraft`, `toRow(draft, settings, date)`, `mergeCtx(draft, ctx) -> {d, offer?}`, `summaryLine`, `today()`,
`addBusinessDays(n)`, `ddmm`, `zoneFor(text)`, `localTime(tz)`, `inCallWindow(tz, hours)`, `toRe`, `vendorFor(url)`,
`addSignal(site, vendor)`, `detectHtml(html)`, `fitOf(site)`, `hostname`, `emailDomain`, `companyKey`, `liSlug`, `siteKey`,
`keysFor(record)`, `contactsFrom(text)`, `htmlText(html)`, `companyFrom(title, og, host)`,
`liProfile({person, headline, card[], exp[], cur, desc}) -> {headline, designation, company, city}`, `parseTemplates`, `fillVars`,
`placeholdersIn`, `firstName(name, email)`, `dncHit(list, addr)`, `normDnc(v)`,
`STAT_KEYS`, `rollStats(stats, day) -> today's record with past days in days`, `personKey(item)`, `statsReport(stats, now) -> text`.
Each OUTCOMES entry has `counts`: the STAT_KEYS it adds 1 to; `cadence: true` (No answer, Voicemail) takes its next touch
from the cadence setting: `parseCadence(text) -> [days] or null`, `cadenceGap(text, callsBefore, fallback) -> business days`.

## Tracker tab (your Tracker spreadsheet > Tracker), header row 1
`Source | Sub source | Lead Type | SDR Owner | AE (if any) | Company name | Person name | Designation | Size of the customer |
LinkedIn | Phone | Email | City | Create Date | Lead Stage | Next Touch Date | Meeting Date | Call | Email/ Linkedin | Comments`
Strict dropdowns on Source, Sub source, Lead Type, SDR Owner, Size of the customer, Lead Stage (values: FALLBACK_LISTS).
Formats: Phone = text '@'; Create Date / Next Touch Date = date dd/MM/yyyy; Meeting Date is formatted as PERCENT in the
sheet (so set 'dd/MM/yyyy' on the cell before writing a date); Call and Email/ Linkedin are touch counters (numbers).
~7,650 rows. There is no website column: the draft's domain + stack go into Comments as `Website: acme.com (Shopify, Gorgias)`.
Columns are located by header NAME, never by letter.

## Draft object (chrome.storage.local `draft`)
`{site, stack, company, person, designation, email, phone, linkedin, city, size, source, subsource, leadType, stage, next, comments}`
(all strings; `next` = YYYY-MM-DD). `sticky` = {source, subsource, leadType} remembered after a successful log.

## Storage
- sync: the `DEFAULTS` keys (trackerUrl, pipelineUrl, pipelineTab, endpoint, token, owner, me, link, remind, remindAt, callHours, cadence, autoscan, dnc[], notes, templates).
- local: `draft`, `sticky`, `meta {lists, gid, at}`, `due {items, gid, at}`, `people {email: [first, company]}`,
  `index {at, map: {key: [sheet, row, owner, stage, next, person, company]}, team: {c:/d: key: [[sheet, row, owner, stage, person]]}}`
  (team only for keys with two rows or more),
  `stats {date, logged, calls, connects, booked, touches, people[], days: {YYYY-MM-DD: same without date/days}}`
  (people = personKey of each prospect dialled that day; the last 35 days are kept).
- session: `sites {host: {p, k, h[]}}` (detection), `x:<host>` (enrich cache).

## Runtime messages: popup/options/bulk/gmail -> bg (`chrome.runtime.sendMessage({type, ...})`)
| type | request | response |
|---|---|---|
| context | `{tabId}` | `{host, origin, url, site:{p,k,h[]}, fit:{level,label}, dnc, page, match, notes[]}`; `page` = `{kind:'site', company, emails[], phones[]}` or `{kind:'linkedin', person, designation, company, city, linkedin}` (from `liProfile`) or `{kind:'other'}`; `match` = index hit or null; for non-http tabs `{host:''}` |
| enrich | `{host, origin, needContacts}` | `{shop: {name, city, country, products} or null, more: {emails[], phones[]} or null}` |
| log | `{draft, force, quiet}` | backend `log` response (+ bg updates stats/people/index; notification unless quiet) |
| meta | `{refresh}` | `{ok, lists, gid}` (cached 24 h) |
| due | `{refresh}` | `{ok, items, gid, at}` (cached; refresh calls the backend) |
| update | `{item, outcome, meetingDate}` | backend `update` response; `outcome` = OUTCOMES id; bg computes set/inc/note |
| lookup | `{draft}` | `{match, team}` from the local index via keysFor; `team` = `[{sheet, row, owner, stage, person}]` at the draft's company/domain, newest first, max 15 |
| index | `{refresh}` | `{ok, count, at}` |
| dnc | `{value}` | `{ok, list}` (adds normDnc(value) to sync dnc) |
| stats | `{}` | `{date, logged, calls}` |
Errors: `{ok:false, error:'human sentence'}`. The bg never throws to callers.

## Backend API (apps-script.gs web app; test/mock-backend.js implements the same)
POST JSON `{token, action, ...}` to the /exec URL; response JSON. Wrong token -> `{ok:false, error:'Wrong token'}`.
- `meta` -> `{ok, lists: {header: [values]}, gid, headers}` (lists read live from row-2 data validation).
- `due {owner}` -> `{ok, items: [{row, company, person, designation, email, phone, linkedin, city, stage, next, calls, emails}], people: [[email, person, company]], gid}`;
  items = rows with SDR Owner == owner, Next Touch Date <= today, stage not in CLOSED_STAGES, sorted by next asc, max 300.
- `log {row: {header: value}, force}` -> added: `{ok, status:'added', row, gid, skipped: [unknown headers]}`;
  duplicate (unless force): `{ok, status:'exists', match: {sheet, row, why, person, company, owner, stage, next}, gid}`.
  Dedup order: same email, same LinkedIn slug, same non-free email domain, same website domain (Tracker Comments `Website: x`,
  Pipeline `Domains`), same companyKey. Writes the next empty row of Tracker; Phone '@'; date headers from YYYY-MM-DD to Date
  with 'dd/MM/yyyy'; strings starting with = + - @ get a leading apostrophe; LockService around the write.
- `update {row, key: {email, company, linkedin}, owner, set: {'Lead Stage', 'Next Touch Date', 'Meeting Date'}, inc, note}` ->
  `{ok, row, stage, next, calls, emails}`. Re-finds the row if row numbers moved (by key, among owner's rows); refuses rows whose
  SDR Owner != owner; only those three headers may be set ('' clears a date); inc in {'Call','Email/ Linkedin'} adds 1;
  note is appended to Comments as `DD/MM/YYYY: note` joined with ' | '.
- `index {}` -> `{ok, at, entries: [[key, sheet, row, owner, stage, next, person, company]]}`: first one entry per key per sheet
  (bottom-most row), then up to 14 more per company/domain key for its other rows. For Tracker (all owners) and
  Pipeline (owner = Sales AE, stage = Deal Stage, email = Work Email, site = Domains). Keys exactly as shared.js keysFor.

## Self-update (bg.js + tools/mac-autoupdate.sh)
An unpacked extension runs the files in its folder. The Mac updater compares the version in GitHub's manifest.json
with the local one and, when they differ, downloads the branch and swaps the folder in one rename (never half old,
half new). In bg.js the `files` alarm (every 5 min) runs `checkFiles()`: it fetches the manifest from disk and, when
its version differs from the running one and no POPUP or TAB context of the extension is open, calls
`chrome.runtime.reload()`. `onInstalled` with reason `update` and a new version notifies "Prospector updated to X".
Content scripts in open Gmail tabs keep the old code until Gmail is reloaded.

## Badge (bg.js)
Priority: DNC red `!` > in Tracker/Pipeline blue (`✓` if store else `•`) > Shopify green `✓` > other store amber `✓` > none.
Tooltip (action title): platform, helpdesks, Tracker owner/stage when known. No badge on non-store sites.

## Features (all verticals)
Fit check (badge + popup), log to Tracker with dedup + "Log anyway", Gmail templates button (compose) with
{first} {company} {me} {link} and optional Subject line, placeholder selection and unfilled-placeholder warning,
do-not-contact (settings list, compose warning, removal-request bar, red badge, popup asks "Log anyway", quick-log refuses), LinkedIn capture,
contact finder (page + /pages/contact|/contact|/contact-us + Shopify /meta.json), due-today list with call/touch outcomes
(updates the row), morning notification (alarm at remindAt), already-in-Tracker/Pipeline check, prospect local clock and
call window, competitor notes, bulk fit-check page, copy summary, Gmail "add sender to draft", today counters, Mac shortcuts
(Cmd+Shift+K popup, Cmd+Shift+L quick-log, Cmd+Enter log in popup), Notification Center confirmations, light/dark mode.

## Design
Use ui/base.css classes and tokens only (no new colors). base.css is a neutral theme built to be swapped for a brand's
design tokens in one place. Popup width 380px, max height 600px. Calm, dense, readable; no emojis in UI text
except the badge glyphs. Mac-native feel: system font, subtle borders, kbd hints.

## Testing
- Unit: `node test/unit/<name>.test.js` (plain assert, no frameworks).
- E2E: Playwright via `test/harness.js` (`const h = await require('../harness').launch()`); new-headless Chromium with the
  extension loaded. `h.base` serves test/fixtures. `h.fake(glob, file)` serves a fixture at a real origin (mail.google.com,
  linkedin.com, shop domains). `h.popup(tabId)` opens popup.html?tab=ID. `h.sw` is the service worker (sw.evaluate can call
  bg.js globals). The harness already answers every non-local http(s) request with an empty 200 (nothing leaves the
  machine); `h.fake`/`h.fakeJson(glob, obj)` registered later take precedence. Routes also apply to fetches made by the
  extension service worker (verified). webRequest still sees routed requests (verified: url, tabId, initiator, frameId).
  Mock backend: `node test/mock-backend.js` prints `MOCK_BACKEND <url>`; token `test-token`.
- Run E2E files with `node test/e2e/<name>.spec.js`; exit code 0 = pass. Each spec prints a PASS/FAIL line per check.
