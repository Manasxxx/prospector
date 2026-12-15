# Prospector

A Chrome extension for SDRs who prospect online stores and keep their leads in a Google Sheet. It tells you whether a
site is a fit, logs the prospect to your sheet in one click, fills Gmail with your templates, and stops you from
contacting people who opted out.

No server, no account, no tracking. Prospector talks only to a Google Apps Script that you deploy in your own Google
account, and to the sites you check.

## Features

- **Fit check.** Detects the store platform (Shopify, WooCommerce, BigCommerce, Magento, Salesforce Commerce,
  Squarespace, Wix) and the helpdesk (Gorgias, Zendesk, Intercom, Richpanel, Sierra, Decagon, Kustomer and more) from
  the requests a page makes. The toolbar badge shows the result on every site.
- **One-click logging** to your sheet, with a duplicate check against it and, optionally, against a pipeline sheet.
  When the company is already there, the draft lists everyone logged at it, with owner and stage, for multi-threading.
- **Contact finder.** Emails and phone numbers from the page and its contact pages.
- **LinkedIn capture.** Name, title and company of the current role, city and profile link from a LinkedIn
  profile, read from the page's visible text. Email and phone are not on a profile unless LinkedIn shows them to you.
- **Gmail templates.** A button in the compose window inserts your templates, with `{first}`, `{company}`, `{me}`
  and `{link}` filled in. Prospector never sends anything.
- **Do-not-contact guard.** Red badge, warnings in the popup and in Gmail, and a confirmation before logging.
- **Follow-ups.** Today's due rows with one-click outcomes: no answer, voicemail, connected, booked, not interested,
  emailed, snooze. An optional call cadence (Settings, e.g. 1, 2, 4, 7) sets the next call after no answer or voicemail.
- The prospect's local time and calling window, notes per competitor helpdesk, a bulk fit check for a list of
  domains and a daily reminder.
- **Daily numbers.** Dials, people dialled, connects, meetings booked, email/LinkedIn touches and new leads, counted
  from the outcome buttons. Click the counters in the popup's header to copy today and the week so far.

## Install

1. Download or clone this repository.
2. Open `chrome://extensions`, turn on Developer mode, click **Load unpacked** and choose the folder.
3. Open Prospector's settings and follow the **Setup guide** (about 3 minutes).

After pulling a new version, click the reload arrow on Prospector in `chrome://extensions` and reload Gmail.

### Automatic updates on a Mac

```sh
curl -fsSL https://raw.githubusercontent.com/Manasxxx/prospector/main/tools/mac-autoupdate.sh | bash -s install
```

This downloads Prospector to `~/Prospector/extension` and checks GitHub every 15 minutes. Load that folder once
with **Load unpacked**. When a new version lands, Prospector reloads itself as soon as no Prospector popup or page
is open; reload Gmail afterwards. `bash ~/Prospector/extension/tools/mac-autoupdate.sh remove` stops the checks.
A new folder means a new extension ID, so Chrome treats it as a new extension: import your settings file and
paste the token again once.

## Connect your sheet

Your spreadsheet needs a tab named `Tracker`. Prospector matches columns by their header in row 1: Source, Sub source,
Lead Type, SDR Owner, Company name, Person name, Designation, Size of the customer, LinkedIn, Phone, Email, City,
Create Date, Lead Stage, Next Touch Date, Meeting Date, Call, Email/ Linkedin, Comments. Columns it can't find are
skipped, and dropdown values come from the sheet's own data validation.

The Setup guide in Settings takes you through it:
1. Paste your Tracker sheet link, and a pipeline sheet link if you want duplicate checks against it.
2. Click **Copy the script**. The copy already holds a fresh token and your sheet IDs. Paste it into a new project at
   script.google.com and save.
3. Deploy it as a web app (Execute as: Me, Who has access: Anyone) and allow access when Google asks.
4. Paste the web app URL into Settings, save, and click **Test connection**.

## Shortcuts

| Shortcut | Action |
|---|---|
| ⌘⇧K | Open Prospector |
| ⌘⇧L | Log the current page without opening the popup |
| ⌘↵ | Log from the popup |

Use Ctrl instead of ⌘ on Windows and Linux. Change them at `chrome://extensions/shortcuts`.

## Privacy and safety

- The script writes only to the `Tracker` tab of the sheet you configure, and never to its header row. The pipeline
  sheet is only read.
- Prospector never sends email. Templates only fill the compose window.
- Your settings and token stay in Chrome's storage. Exported settings leave the token out.
- Data goes only to your own Apps Script and to the sites you check.

## Development

Plain JavaScript, no dependencies, no build step. Every release raises `version` in manifest.json: automatic
updates compare that number. `./test/run-all.sh` runs the unit tests, the end-to-end tests
(Playwright with Chromium) and an integration test that runs the real Apps Script against in-memory sheets.
[ARCHITECTURE.md](ARCHITECTURE.md) describes the files, storage, messages and the backend API.

## Known limits

- The Gmail button depends on Gmail's page structure. Reload Gmail after installing or updating.
- The do-not-contact list holds about 300 entries (Chrome sync allows 8 KB per setting).
- Values outside your sheet's dropdowns are refused.
- The Call and Email/ Linkedin columns are treated as touch counters.
- Daily numbers count only outcomes recorded in Prospector, on this Chrome profile. Calls logged straight into the
  sheet are not in them.

## License

[MIT](LICENSE)
