# Context for anyone working on Prospector (people and AI assistants)

Read this first, then ARCHITECTURE.md for the contracts and handoff.md for the current state.

## The workflow it serves
1. Open a prospect's store. The badge says whether it runs Shopify or another platform, and which helpdesk it uses.
2. Open the popup (⌘⇧K). It shows the company, any contacts it found, the prospect's local time and whether the
   company is already in the Tracker or the pipeline.
3. Add the person, often captured from their LinkedIn profile, and log the row (⌘↵).
4. Reach out from Gmail with a template, or call. Record the outcome with one click. That sets the stage and the
   next touch date and counts the touch.
5. Each day the follow-ups list (and an optional reminder) shows the rows that are due.

## Glossary
- **Tracker**: the user's lead sheet, tab `Tracker`. It is the only thing Prospector writes to.
- **Pipeline**: an optional second sheet of deals. Prospector only reads it, to catch duplicates.
- **Owner**: the user's name in the SDR Owner column. Follow-ups and outcome updates touch only the owner's rows.
- **Stage / Next Touch Date**: Lead Stage and the date of the next follow-up. Closed stages leave the due list.
- **Touch counters**: the Call and Email/ Linkedin columns, each +1 per recorded touch.
- **Daily numbers**: dials, people dialled, connects, meetings booked, touches and new leads per day, from the
  outcome buttons. A connect is an answered call.
- **Cadence**: the call days counted from the first call (e.g. 1, 2, 4, 7). No answer and Voicemail use it.
- **Team**: everyone logged at one company or domain, shown in the draft for multi-threading.
- **Fit**: a store platform was detected (Shopify ranks first). The helpdesk is the competitor context.
- **DNC**: the do-not-contact list of emails and domains. It wins over everything else.

## Decisions and why
- **Apps Script backend, not OAuth in the extension.** Writing to a Google Sheet needs the owner's consent.
  A personal Apps Script web app needs no Google Cloud project and no review, and it runs as the user. A shared
  token keeps others out.
- **Network-based detection.** A content script on every site would be heavy and intrusive. `webRequest` sees the
  platform's and helpdesk's own requests, filtered by match patterns in the browser.
- **One write function** (`write_` in apps-script.gs) checks the spreadsheet id and the tab name before every write.
- **No personal data in this repository.** Sheet links, the owner's name, templates, notes and the token live in
  Chrome settings (import/export in Settings) and in the user's deployed copy of the script.
- **Plain JS, no build step.** Anyone can read it, load it unpacked and change it.
- **Updates through the folder, not the Web Store.** The Web Store needs a developer account and a review for
  every release. Instead a launchd job on the Mac replaces the unpacked folder, and the extension reloads itself.
  The folder lives in ~/Prospector because macOS asks for permission before background jobs touch Desktop,
  Documents or Downloads, and its path must stay fixed because Chrome derives an unpacked extension's ID from it.
- **Daily numbers live in Chrome.** Counting in the sheet would mean an extra column or tab, and Prospector writes
  only to the Tracker's own columns. The cost: numbers are per Chrome profile and miss calls logged by hand.
- **LinkedIn from visible text.** The profile parser reads lines of text ("· Contact info", "Jan 2023 - Present",
  "Current company: X") instead of class names, which LinkedIn renames. No extra requests to LinkedIn.

## Environment
- Chrome 116 or later on macOS. Linux and Windows should work but aren't the target.
- Tests: Node 18+, Playwright with Chromium; `./test/run-all.sh`. Tests never touch real Google services.
- Sync: the repository is cloned on the user's Mac (GitHub Desktop). After a pull, reload the extension at
  `chrome://extensions` and reload Gmail.

## Rules for contributors and assistants
- CLAUDE.md loads handoff.md, context.md, broad.md, prod.md and ARCHITECTURE.md at the start of every session.
  Update them as the work happens, in the same commit as the code. A Stop hook enforces handoff.md.
- Never send email, messages or anything else on the user's behalf.
- Never write to any sheet other than the configured Tracker tab, and never to its header row.
- Never commit sheet IDs, tokens, names or company data.
- Never put page, email or sheet text into innerHTML.
- Keep it small: no dependencies, no frameworks, no build step.
- Keep the tests green and add tests for new behaviour.
