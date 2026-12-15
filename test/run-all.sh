#!/usr/bin/env bash
# Runs every suite once, one browser at a time. Prints counts per suite and any failing check; exit 1 if any fail.
cd "$(dirname "$0")/.." || exit 1
fail=0
for t in test/unit/shared.test.js test/unit/apps-script.test.js test/e2e/bg.spec.js test/e2e/popup.spec.js \
         test/e2e/gmail.spec.js test/e2e/options.spec.js test/e2e/bulk.spec.js test/e2e/integration.spec.js; do
  out=$(node "$t" 2>&1); code=$?
  printf '%-34s exit %s  pass %3s  fail %s\n' "$t" "$code" "$(grep -cE '^\s*PASS' <<<"$out")" "$(grep -cE '^\s*FAIL' <<<"$out")"
  if [ "$code" -ne 0 ]; then fail=1; grep -E '^\s*FAIL' <<<"$out" | head -10; fi
done
exit $fail
