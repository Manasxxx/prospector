# Handoff

The state of Prospector and what to do next. Update this file at the end of every working session.

## State (15 Dec 2026, version 1.3.0)

- **Works:** the full feature set in README.md. Logging, follow-ups and outcomes need the user's Apps Script
  deployed (Settings > Setup guide). Everything else works as soon as the extension is loaded.
- **Tests:** `./test/run-all.sh` runs 8 suites: unit (shared helpers, Apps Script), background, popup, Gmail,
  settings, bulk, and an integration suite that runs the real extension against the real script on in-memory sheets.
  The last full run is recorded at the end of this file.
- **Not yet verified in real use:** live Gmail (the compose button relies on Gmail's page structure), live LinkedIn
  profiles, the deployed Apps Script against a real sheet, and macOS notifications. The tests cover all of these
  with fakes only.
- **Design:** ui/base.css holds every colour, radius and font as tokens (a warm neutral theme with Inter and Lora,
  pill buttons and a pale-blue focus ring). Pages use only those tokens.

## Where personal data lives (never in this repository)

- Chrome settings (`chrome.storage.sync`): Tracker and pipeline links, owner name, templates, notes, the
  do-not-contact list and the token. Settings > Export/Import moves them between profiles, without the token.
- The user's deployed copy of apps-script.gs: token and sheet IDs. "Copy the script" fills them in.

## Daily workflow

1. Edit on the Mac in the cloned folder, or ask an assistant to change the code here.
2. Commit to `main` and push. GitHub Desktop: Commit, then Push origin.
3. To get changes made elsewhere: Pull origin, then reload Prospector in `chrome://extensions` and reload Gmail.
   With the Mac updater (README, "Automatic updates") the copy in ~/Prospector/extension updates itself within
   about 20 minutes of a push. Every release must raise `version` in manifest.json, or nothing updates.
4. If apps-script.gs changed: Settings > Copy the script, paste it over the old code in the script editor, then
   Deploy > Manage deployments > Edit > New version > Deploy. The URL stays the same.

## Open items, highest first

1. Self-reload is unverified in real Chrome. In the test browser `chrome.runtime.reload()` removes an extension
   loaded from the command line, so the reload itself cannot be tested here; the rest (version check, waiting while
   a Prospector page is open, the update notification, the Mac updater's download and swap) is tested. Hot-reload
   tools for unpacked extensions rely on the same call. Check: after the first push following the install, the
   "Prospector updated to X" notification should appear within about 20 minutes. If it does not, the updater still
   replaced the files (see ~/Prospector/update.log) and the reload arrow in `chrome://extensions` finishes the job.
2. Real-world check of Gmail compose, LinkedIn capture and logging against the real sheet. Fix whatever differs
   from the fakes. LinkedIn: the parser is built on LinkedIn's known layout (location before "Contact info",
   "Current company:" label, Experience dates). It has not been run on a live profile. If a field stays empty
   on a real profile, save the page (⌘S, "Webpage, Complete") and add it as a test fixture.
3. Detection misses a store on the first page loaded right after install. It happened in 3 of 5 background-suite
   runs on 15 Dec (it was about 1 in 20 earlier). The popup recovers by reading the page's own resource list. The
   toolbar badge has no such fallback; adding one costs a script injection per page.
4. Dates: Create Date and next-touch dates use the Mac's local date, while the due list uses the sheet's time zone.
   Rows logged around midnight can differ by a day when the two zones differ.
5. Yuma detection (`yuma.ai`) is unverified: Yuma may leave no trace on a store's own site.
6. Chrome sometimes leaves ⌘⇧L unassigned. Set it at `chrome://extensions/shortcuts`.
7. Treating the Call and Email/ Linkedin columns as touch counters is an inference from their number format.
   Confirm it with the sheet's owner.
8. Fonts: Inter and Lora are used only when installed on the Mac. Bundling them (both SIL OFL) would make the look
   identical everywhere.

## Recent changes

- 1.3.0: automatic updates. tools/mac-autoupdate.sh installs to ~/Prospector/extension and checks GitHub every
  15 minutes; Prospector reloads itself when the files on disk carry a new version and no Prospector page is open.
- Daily numbers: dials, people dialled (each once a day), connects (Connected, Meeting booked and Not interested
  outcomes; an assumption: these are the calls where someone answered), meetings booked, email/LinkedIn touches and
  new leads, with 35 days of history. Clicking the popup's counters copies today and the week so far as two
  sentences, ready for a daily or weekly report.
- The fallback Sub source list no longer holds company event names. The old values stay in git history; removing
  them from history would need a force-push.
- LinkedIn capture now fills title and company of the current role and the city, not only the name. It reads
  visible text, so a change of LinkedIn's class names no longer empties the fields. A company or city already
  in the draft (from the store's site) is kept.
- CLAUDE.md loads the five docs at session start; a Stop hook blocks ending a turn with code changed and
  handoff.md untouched. prod.md holds requirements and acceptance criteria.
- Contact-finder regexes are linear-time (2 MB in ~10 ms instead of minutes). Page downloads are size-capped.
- The background accepts messages only from the extension's own pages. Backend URL must be an Apps Script /exec URL.
- The popup asks "Log anyway" before logging a do-not-contact prospect.
- Sheet IDs, names and company wording moved out of the code into Settings and the script copy. The Pipeline is
  optional. Setup is 4 steps: paste the sheet link, copy the script, deploy, paste the URL.
- New theme tokens in ui/base.css.

## Last full test run

15 Dec 2026, version 1.3.0, `./test/run-all.sh`, one pass with no re-runs:
unit shared pass · Apps Script 23/23 · background 70/70 · popup 85/85 · Gmail 53/53 · settings 29/29 · bulk 15/15 ·
integration 24/24. The updater script was run against the public repository: install, no-op on the same version,
update from a stale version (stale files removed), and an unreachable repository (exits quietly). Its launchd plist
parses with Python's plistlib; launchd itself was not run (no Mac here).
