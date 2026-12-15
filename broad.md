# Prospector: the broad picture

## Why it exists
An SDR prospecting online stores spends most of a day switching between a store's site, LinkedIn, Gmail and a
lead sheet: checking whether the store is a fit, copying names and emails, checking the sheet for duplicates,
pasting templates and remembering who to call back. Prospector puts all of that in one popup, and the lead
sheet stays the single source of truth.

## Who it is for
One person working in Chrome on a Mac, whose leads live in a Google Sheet. There is no team, no server and no
account. Anyone can install it, connect their own sheet through their own Apps Script, and use it the same way.

## Principles
- **The sheet is the CRM.** Prospector reads from and writes to the user's sheet; it keeps no database of its own.
- **Safe by construction.** One write path, to one tab of one sheet, never the header row. Nothing is ever sent:
  Gmail templates fill the compose window and stop there. Do-not-contact always wins.
- **Lightweight.** Detection uses the network requests a page already makes. Nothing is injected into the sites
  you visit, there are no dependencies and no build step, and data stays in Chrome storage.
- **One keystroke away.** ⌘⇧K opens it, ⌘⇧L logs, ⌘↵ confirms. Every common action takes one click.
- **Honest output.** If something isn't known (no store detected, no contact found, sheet unreachable), it says
  so plainly and never guesses.

## What it does today
Fit check and toolbar badge, contact finder, LinkedIn capture, one-click logging with a duplicate check against
the Tracker and a pipeline sheet, Gmail compose templates, a do-not-contact guard, today's follow-ups with outcome
buttons, the prospect's local time and calling window, notes per competitor, a bulk fit check, daily numbers with a
copyable report, and automatic updates on a Mac.

## Where it could go
These are ideas, not commitments:
1. Detection of revenue-size signals (catalogue size, apps installed) to pre-fill "Size of the customer".
2. Weekly numbers computed from the sheet as well, so calls logged by hand count too.
3. Sequences: multi-step follow-up plans written back to Next Touch Date.
4. More helpdesks and platforms in the vendor table, contributed as one-line entries.
5. A packaged release in the Chrome Web Store (automatic updates for people without the Mac updater).
