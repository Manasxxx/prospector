#!/usr/bin/env bash
# Stop hook: refuse to end a turn while code changed and handoff.md did not.
# "Changed" = uncommitted edits plus commits not yet pushed. Docs-only changes pass.
input=$(cat)
printf '%s' "$input" | grep -Eq '"stop_hook_active"[[:space:]]*:[[:space:]]*true' && exit 0
cd "${CLAUDE_PROJECT_DIR:-.}" 2>/dev/null || exit 0
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0
changed=$(
  { git diff --name-only HEAD 2>/dev/null
    git ls-files --others --exclude-standard
    git rev-parse --abbrev-ref '@{u}' >/dev/null 2>&1 && git diff --name-only '@{u}' HEAD
  } | sort -u
)
code=$(printf '%s\n' "$changed" | grep -vE '^$|\.md$|^\.claude/|^LICENSE$|^\.gitignore$')
[ -z "$code" ] && exit 0
printf '%s\n' "$changed" | grep -qx 'handoff.md' && exit 0
{
  echo "Docs rule (CLAUDE.md): code changed but handoff.md did not."
  echo "Changed: $(printf '%s ' $code | cut -c1-300)"
  echo "Update handoff.md (state, recent changes, open items, last test run), and context.md, broad.md,"
  echo "prod.md, ARCHITECTURE.md or README.md where their subject changed. Then finish."
} >&2
exit 2
