# Working on Prospector

These files load at the start of every session. Read them before changing anything.

@handoff.md
@context.md
@broad.md
@prod.md
@ARCHITECTURE.md

## Rules

1. **Start:** take state, open items and the last test run from handoff.md. Do not redo what it marks done.
2. **During:** after each meaningful change, update handoff.md (State, Recent changes, Open items). When a
   change touches their subject, also update context.md (decisions, glossary), prod.md (requirements,
   acceptance criteria), broad.md (direction), ARCHITECTURE.md (structure, data flow) and README.md (user-facing
   behaviour). Docs ship in the same commit as the code they describe.
3. **End:** run `./test/run-all.sh` and record the counts under "Last full test run" in handoff.md.
4. A Stop hook (.claude/hooks/docs-check.sh) refuses to end a turn while code changed and handoff.md did not.
5. This repository is public. Never commit sheet IDs, tokens, names of colleagues or company data. Personal
   configuration lives in Chrome settings and in the user's deployed copy of apps-script.gs.
6. Tests never write to real sheets or Gmail. Prospector never sends anything: templates fill the compose
   window and stop there.
