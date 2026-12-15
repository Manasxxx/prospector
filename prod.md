# Prospector: product requirements

What the product must do, for whom, and how to tell it works. broad.md holds the direction, handoff.md the
current state. When a requirement changes, change it here in the same commit as the code.

## Problem
Prospecting one online store means four tabs and a dozen copy-pastes: the store's site (is it a fit?), LinkedIn
(who to contact?), the lead sheet (is it taken? log it) and Gmail (write, then remember to follow up). Each hop
loses time and invites mistakes: duplicates, wrong columns, contacting someone who asked not to be contacted.

## User
One SDR in Chrome on a Mac, prospecting Shopify and D2C brands, with leads in a Google Sheet (the Tracker) and an
optional read-only deals sheet (the Pipeline). Works long days in short bursts and lives on the keyboard.

## Goals
1. A prospect goes from first look to a logged Tracker row in under 30 seconds, without copy-paste.
2. No duplicate rows and no contact with anyone on the do-not-contact list.
3. Every follow-up due today is visible and closable in one click, with the row updated.
4. Nothing is ever written anywhere except the Tracker tab, and nothing is ever sent.

Targets 1 and 3 are design targets, not measured yet. Measure them in real use and record the numbers here.

## Requirements and acceptance criteria

**R1. Fit check.** On any site, detect the store platform and helpdesk from the requests the page makes.
- The toolbar badge shows green ✓ for Shopify, amber ✓ for another store platform, nothing otherwise.
- The popup names the platform and helpdesks, and shows a competitor note when one is set for that helpdesk.
- No script is injected into ordinary sites to detect.

**R2. Capture.** Fill the draft from the current tab.
- Store site: company name, site, stack, emails and phones on the page and its contact pages, Shopify city.
- LinkedIn profile: name, title and company of the current role, city, profile URL. Read from visible text, so a
  change of LinkedIn's class names does not break it. A field that cannot be read stays empty; it is never guessed
  from unrelated text.
- Values the user typed are never overwritten. A different prospect is offered as a button, never applied silently.

**R3. Log.** One action (button, ⌘↵ in the popup, ⌘⇧L anywhere) writes one row to the Tracker.
- Columns are found by header name. Dropdown columns accept only the sheet's own values.
- Duplicates are checked against the Tracker and the Pipeline (email, LinkedIn, email domain, website, company
  name). A duplicate is shown with its row, owner and stage; "Log anyway" is a deliberate second action.
- A do-not-contact hit blocks the log until confirmed with "Log anyway". Quick-log refuses it outright.
- When the company or its domain is already in the Tracker or the Pipeline, the draft lists the other people logged
  there with owner and stage, so a second contact is a choice, not an accident.

**R4. Follow-ups.** The popup lists the user's rows due today or overdue, oldest first.
- One click records the outcome: it sets the stage and next touch date, counts the touch and adds a dated note.
- With a call cadence set (e.g. 1, 2, 4, 7 business days from the first call), No answer and Voicemail schedule the
  next call from the row's Call counter; after the last step the last gap repeats. Empty: 2 business days.
- Only rows owned by the user can be updated.
- An optional daily reminder notification at a chosen time.

**R5. Gmail.** A Templates button in the compose window.
- Fills {first}, {company}, {me}, {link} and the subject, selects any unfilled placeholder and warns about it.
- Warns when a recipient is on the do-not-contact list. Never sends, never saves a draft by itself.

**R6. Context.** The prospect's local time and whether it is inside the calling window; a bulk fit check for a
pasted list of domains; copy summary.

**R6a. Daily numbers.** Input metrics for a daily or weekly report.
- Counted per outcome button: dials, distinct people dialled, connects (answered calls), meetings booked,
  email/LinkedIn touches; and new leads logged. Kept for 35 days on this Chrome profile.
- One click copies "today" and "week so far (from Monday)" as plain sentences with the connect rate.
- Counts only what was recorded in Prospector; it never claims to be the sheet's total.

**R7. Setup.** A new user is working in four steps: paste the sheet link, copy the pre-filled script, deploy it,
paste its URL. "Test connection" says exactly what is wrong when something is.

**R8. Updates.** A new version pushed to the repository reaches the user's Chrome without manual steps.
- The Mac updater checks every 15 minutes and replaces the extension folder in one step.
- The extension reloads itself only when no Prospector popup or page is open, and says which version is running.
- A release is a raised `version` in manifest.json and a green `./test/run-all.sh`.

## Constraints
- Chrome 116+, Manifest V3, plain JavaScript, no dependencies, no build step.
- The repository is public: no sheet IDs, tokens, names or company data in it.
- One write path, to one tab of one spreadsheet, never row 1. The token never leaves Chrome settings and the
  user's script.
- Accessible: keyboard first, visible focus, WCAG AA contrast in light and dark mode.

## Non-goals
- Sending email, sequences that send, or any automated outreach.
- Scraping LinkedIn beyond the profile open in the tab: no background requests to LinkedIn, no contact details
  that LinkedIn hides.
- A CRM, a server, team features or accounts.

## Open questions
1. Are the Call and Email/ Linkedin columns touch counters? Prospector assumes so from their number format.
2. Should the City column hold the city alone or the full location? Prospector writes LinkedIn's location without
   "United States", because the prospect clock needs the state or country.
3. Is a "connect" any answered call (Connected, Meeting booked, Not interested), as Prospector counts it, or only
   a conversation that went somewhere? Confirm with whoever reads the report.
