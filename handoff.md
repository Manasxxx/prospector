# Handoff

The state of Prospector and what to do next. Update this file at the end of every working session.

## State (15 Dec 2026, version 1.1.0)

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
4. If apps-script.gs changed: Settings > Copy the script, paste it over the old code in the script editor, then
   Deploy > Manage deployments > Edit > New version > Deploy. The URL stays the same.

## Open items, highest first

1. Real-world check of Gmail compose, LinkedIn capture and logging against the real sheet. Fix whatever differs
   from the fakes.
2. Detection misses a store on its very first page load about 1 time in 20 in tests. The popup recovers by reading
   the page's own resource list. The toolbar badge has no such fallback; adding one costs a script injection per
   page.
3. Dates: Create Date and next-touch dates use the Mac's local date, while the due list uses the sheet's time zone.
   Rows logged around midnight can differ by a day when the two zones differ.
4. Yuma detection (`yuma.ai`) is unverified: Yuma may leave no trace on a store's own site.
5. Chrome sometimes leaves ⌘⇧L unassigned. Set it at `chrome://extensions/shortcuts`.
6. Treating the Call and Email/ Linkedin columns as touch counters is an inference from their number format.
   Confirm it with the sheet's owner.
7. Fonts: Inter and Lora are used only when installed on the Mac. Bundling them (both SIL OFL) would make the look
   identical everywhere.

## Recent changes

- Contact-finder regexes are linear-time (2 MB in ~10 ms instead of minutes). Page downloads are size-capped.
- The background accepts messages only from the extension's own pages. Backend URL must be an Apps Script /exec URL.
- The popup asks "Log anyway" before logging a do-not-contact prospect.
- Sheet IDs, names and company wording moved out of the code into Settings and the script copy. The Pipeline is
  optional. Setup is 4 steps: paste the sheet link, copy the script, deploy, paste the URL.
- New theme tokens in ui/base.css.

## Last full test run
