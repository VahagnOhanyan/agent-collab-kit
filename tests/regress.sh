#!/bin/bash
# Every node test file of the kit except the installer's (tests/test_install_*.mjs — they install what is committed)
# and the shell-script suites (tests/test_ui_review_*.sh, run on their own). One line of the runner's counters per
# group; the exit is non-zero if a group's runner failed, has a failure, or executed no test at all (only skips).
set -u
cd "$(dirname "$0")/.." || exit 1
status=0
run() {
  local name=$1
  shift
  local out code tests fail skipped
  # The counters below are TAP lines, so the reporter is named: Node 26 prints `spec` by default even into a pipe,
  # and a green run then has no "# tests" line — every group read as "?" and the script answered 1.
  out=$(node --test --test-reporter=tap "$@" 2>&1)
  code=$?
  tests=$(printf '%s\n' "$out" | sed -n 's/^# tests //p' | tail -1)
  fail=$(printf '%s\n' "$out" | sed -n 's/^# fail //p' | tail -1)
  skipped=$(printf '%s\n' "$out" | sed -n 's/^# skipped //p' | tail -1)
  printf '%-34s exit %-3s tests %-4s fail %-3s skipped %s\n' "$name" "$code" "${tests:-?}" "${fail:-?}" "${skipped:-?}"
  printf '%s\n' "$out" | grep '^not ok' || true
  if [ "$code" != 0 ] || [ "${fail:-1}" != 0 ] || [ $(( ${tests:-0} - ${skipped:-0} )) -le 0 ]; then status=1; fi
}
kit=()
for f in tests/test_*.mjs; do
  case "$f" in tests/test_install_*) ;; *) kit+=("$f") ;; esac
done
run 'kit (tests/, without installer)' "${kit[@]}"
run 'journal (collab/test)' collab/test/*.test.mjs
run 'owner panel (ui/test)' ui/test/*.test.mjs
exit $status
