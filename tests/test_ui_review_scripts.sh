#!/usr/bin/env bash
# Tests for the generic ui-review scripts (capture.sh, codex.sh, compare.sh).
#
# Self-contained: builds its own fixtures under tests/.tmp-test-<pid>/ and
# removes them on exit. Never touches a real project, a real simulator, a
# real collab installation, or the real codex CLI — everything is faked.
#
# Run: bash tests/test_ui_review_scripts.sh
set -uo pipefail   # not -e: we want every check to run and be reported

here="$(cd "$(dirname "$0")" && pwd)"
uireview="$(cd "$here/../ui-review" && pwd)"
work="$here/.tmp-test-$$"
mkdir -p "$work"
cleanup() { rm -rf "$work"; }
trap cleanup EXIT

pass=0
fail=0
ok()  { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1"; }

echo "== 1. bash -n on every shipped script =="
for script in capture.sh codex.sh compare.sh gemini.sh; do
  if bash -n "$uireview/$script" 2>"$work/synerr-$script.txt"; then
    ok "bash -n $script"
  else
    bad "bash -n $script: $(cat "$work/synerr-$script.txt")"
  fi
done

echo
echo "== 2. capture.sh --dry-run: newest DerivedData build, nothing launched =="

fx="$work/capture-fixture"
old_app="$fx/home/Library/Developer/Xcode/DerivedData/ProjA-old/Build/Products/Debug-iphonesimulator/TestApp.app"
new_app="$fx/home/Library/Developer/Xcode/DerivedData/ProjB-new/Build/Products/Debug-iphonesimulator/TestApp.app"
mkdir -p "$old_app" "$new_app" "$fx/registry/testproj" "$fx/bin"

: >"$old_app/Info.plist"; : >"$old_app/TestApp"
: >"$new_app/Info.plist"; : >"$new_app/TestApp"
# Distinct, deterministic mtimes: the dir's own mtime is what capture.sh compares.
touch -t 202401010000 "$old_app/Info.plist" "$old_app/TestApp" "$old_app"
touch -t 202501010000 "$new_app/Info.plist" "$new_app/TestApp" "$new_app"

cat >"$fx/registry/testproj/ui-review.json" <<'JSON'
{
  "platform": "ios-simulator",
  "project": "TestApp.xcodeproj",
  "scheme": "TestApp",
  "bundleId": "com.example.testapp",
  "product": "TestApp",
  "device": "iPhone 17 Pro Max"
}
JSON

cat >"$fx/bin/collab" <<SH
#!/usr/bin/env bash
if [ "\$1" = "project" ]; then
  cat <<JSON
{"cwd":"$fx","journalRoot":"$fx","codeRoot":"$fx","stateDir":"$fx/.collab","initialized":true,"projectId":"testproj","registryDir":"$fx/registry","configSource":"registry","ignoredEnv":[],"error":null}
JSON
  exit 0
fi
echo "fake collab: unhandled args: \$*" >&2
exit 1
SH
chmod +x "$fx/bin/collab"

cat >"$fx/bin/xcrun" <<SH
#!/usr/bin/env bash
echo "xcrun \$*" >>"$fx/xcrun.log"
case "\$1 \$2" in
  "simctl list")
    cat <<'JSON'
{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-18-1":[{"name":"iPhone 17 Pro Max","udid":"TEST-UDID-0001","isAvailable":true}]}}
JSON
    exit 0
    ;;
  *)
    echo "fake xcrun: forbidden call during --dry-run: \$*" >&2
    exit 1
    ;;
esac
SH
chmod +x "$fx/bin/xcrun"

cat >"$fx/bin/open" <<SH
#!/usr/bin/env bash
echo "open \$*" >>"$fx/open.log"
echo "fake open: should never be called during --dry-run: \$*" >&2
exit 1
SH
chmod +x "$fx/bin/open"

dry_out="$(HOME="$fx/home" PATH="$fx/bin:$PATH" KIT_COLLAB_BIN="$fx/bin/collab" \
  "$uireview/capture.sh" --dry-run 2>"$work/capture-dryrun.err")"
dry_status=$?

if [ "$dry_status" -eq 0 ]; then
  ok "capture.sh --dry-run exits 0"
else
  bad "capture.sh --dry-run exit=$dry_status stderr=$(cat "$work/capture-dryrun.err")"
fi

if echo "$dry_out" | grep -q "ProjB-new"; then
  ok "capture.sh --dry-run picks the NEWEST DerivedData build"
else
  bad "capture.sh --dry-run did not pick the newest build; output:"$'\n'"$dry_out"
fi

if echo "$dry_out" | grep -q "ProjA-old"; then
  bad "capture.sh --dry-run output unexpectedly mentions the OLDER build"
else
  ok "capture.sh --dry-run output does not mention the older build"
fi

if [ -f "$fx/xcrun.log" ] && grep -Eqv "^xcrun simctl list " "$fx/xcrun.log"; then
  bad "capture.sh --dry-run invoked more than 'simctl list': $(cat "$fx/xcrun.log")"
else
  ok "capture.sh --dry-run never calls xcrun boot/install/launch/screenshot"
fi

if [ -f "$fx/open.log" ]; then
  bad "capture.sh --dry-run called 'open' (would boot the Simulator app)"
else
  ok "capture.sh --dry-run never calls 'open -a Simulator'"
fi

echo
echo "== 2b. capture.sh: a non-ios-simulator platform is a clear error, not a crash =="

wfx="$work/capture-fixture-web"
mkdir -p "$wfx/registry/webproj" "$wfx/bin"
cat >"$wfx/registry/webproj/ui-review.json" <<'JSON'
{
  "platform": "web",
  "project": "web-app",
  "scheme": "web",
  "bundleId": "com.example.web",
  "product": "web",
  "device": "n/a"
}
JSON
cat >"$wfx/bin/collab" <<SH
#!/usr/bin/env bash
if [ "\$1" = "project" ]; then
  cat <<JSON
{"cwd":"$wfx","journalRoot":"$wfx","codeRoot":"$wfx","stateDir":"$wfx/.collab","initialized":true,"projectId":"webproj","registryDir":"$wfx/registry","configSource":"registry","ignoredEnv":[],"error":null}
JSON
  exit 0
fi
exit 1
SH
chmod +x "$wfx/bin/collab"

web_err="$(KIT_COLLAB_BIN="$wfx/bin/collab" "$uireview/capture.sh" --dry-run 2>&1 1>/dev/null)"
web_status=$?
if [ "$web_status" -ne 0 ] && echo "$web_err" | grep -qi "only drives ios-simulator"; then
  ok "capture.sh gives a clear error for platform=web and exits non-zero"
else
  bad "capture.sh platform-mismatch handling: status=$web_status err=$web_err"
fi

echo
echo "== 3. codex.sh argument assembly (fake codex records argv) =="

cfx="$work/codex-fixture"
repo="$cfx/repo"
mkdir -p "$repo"
if ! git init -q "$repo" 2>"$work/git-init.err"; then
  bad "git init for the codex.sh fixture repo: $(cat "$work/git-init.err")"
else
  rundir="$repo/.ui-review/testscreen/run1"
  mkdir -p "$rundir" "$cfx/registry/testproj" "$cfx/bin"
  printf '# context\nMUST PRESERVE: nothing special for this test.\n' >"$rundir/context.md"
  : >"$rundir/baseline-default.png"

  printf 'PROJECT-CONTEXT-MARKER-12345\nDesign system: fake, for tests only.\n' \
    >"$cfx/registry/testproj/ui-review.md"

  cat >"$cfx/bin/collab" <<SH
#!/usr/bin/env bash
if [ "\$1" = "project" ]; then
  cat <<JSON
{"cwd":"$cfx","journalRoot":"$cfx","codeRoot":"$repo","stateDir":"$cfx/.collab","initialized":true,"projectId":"testproj","registryDir":"$cfx/registry","configSource":"registry","ignoredEnv":[],"error":null}
JSON
  exit 0
fi
exit 1
SH
  chmod +x "$cfx/bin/collab"

  argv_log="$cfx/codex-argv.log"
  : >"$argv_log"
  cat >"$cfx/bin/codex" <<SH
#!/usr/bin/env bash
# Fake codex: records full argv, then writes minimal valid JSON to the -o path.
{
  printf 'ARGC=%s\n' "\$#"
  i=0
  for a in "\$@"; do i=\$((i + 1)); printf 'ARG[%s]=%s\n' "\$i" "\$a"; done
} >>"$argv_log"
out=""
prev=""
for a in "\$@"; do
  if [ "\$prev" = "-o" ]; then out="\$a"; fi
  prev="\$a"
done
if [ -n "\$out" ]; then
  case " \$* " in
    *refine.schema.json*) printf '{"model":"m","concepts":[],"pick":{"base_concept_id":"A","refinements":[],"borrow":[],"why":"w"},"risks":[]}' >"\$out" ;;
    *) printf '{"image_tool":"NONE","baseline_problems":[],"variants":[]}' >"\$out" ;;
  esac
fi
exit 0
SH
  chmod +x "$cfx/bin/codex"

  (
    cd "$repo" && \
    PATH="$cfx/bin:$PATH" KIT_COLLAB_BIN="$cfx/bin/collab" \
    "$uireview/codex.sh" explore "$rundir" 4 \
      >"$work/codex-stdout.log" 2>"$work/codex-stderr.log"
  )
  codex_status=$?

  if [ "$codex_status" -eq 0 ]; then
    ok "codex.sh explore exits 0 against the fake codex"
  else
    bad "codex.sh explore exit=$codex_status; stderr: $(cat "$work/codex-stderr.log")"
  fi

  if grep -q "PROJECT-CONTEXT-MARKER-12345" "$argv_log" 2>/dev/null; then
    ok "codex.sh substitutes {{PROJECT_CONTEXT}} from the registry's ui-review.md"
  else
    bad "codex.sh did not pass the project's ui-review.md content to codex"
  fi

  if grep -q '{{PROJECT_CONTEXT}}' "$argv_log" 2>/dev/null; then
    bad "codex.sh left the {{PROJECT_CONTEXT}} placeholder unsubstituted"
  else
    ok "no unsubstituted {{PROJECT_CONTEXT}} placeholder reaches codex"
  fi

  if grep -Eq '^ARG\[[0-9]+\]=mcp_servers\.collab\.enabled=false$' "$argv_log" 2>/dev/null; then
    ok "codex.sh passes -c mcp_servers.collab.enabled=false"
  else
    bad "codex.sh did not pass mcp_servers.collab.enabled=false"
  fi

  if grep -Eq '^ARG\[[0-9]+\]=gpt-6-astra$' "$argv_log" 2>/dev/null; then
    ok "codex.sh defaults UI_REVIEW_MODEL to gpt-6-astra"
  else
    bad "codex.sh did not default the model to gpt-6-astra"
  fi

  prompt_line="$(grep -n 'PROJECT-CONTEXT-MARKER-12345' "$argv_log" 2>/dev/null | head -1 | cut -d: -f1)"
  first_i_line="$(grep -nE '^ARG\[[0-9]+\]=-i$' "$argv_log" 2>/dev/null | head -1 | cut -d: -f1)"
  if [ -n "$prompt_line" ] && [ -n "$first_i_line" ] && [ "$prompt_line" -lt "$first_i_line" ]; then
    ok "codex.sh places the prompt BEFORE the first -i (the variadic-flag bug is avoided)"
  else
    bad "codex.sh prompt/-i ordering: prompt_line=$prompt_line first_i_line=$first_i_line"
  fi

  echo
  echo "== 4. codex.sh Visual Design stages: model rung from the registry, own schema and output =="

  cat >"$cfx/models.json" <<'JSON'
{"models":[{"ref":"sol","id":"test-sol-id"},{"ref":"astra","id":"test-astra-id"}]}
JSON
  run_stage() { # run_stage <stage> [extra args…] → exit status; argv appended to $argv_log
    : >"$argv_log"
    ( cd "$repo" && PATH="$cfx/bin:$PATH" KIT_COLLAB_BIN="$cfx/bin/collab" KIT_MODELS_JSON="$cfx/models.json" \
        "$uireview/codex.sh" "$@" >"$work/codex-stage.log" 2>&1 )
  }

  if run_stage audit "$rundir" && grep -Eq '^ARG\[[0-9]+\]=test-sol-id$' "$argv_log" && grep -q 'audit.schema.json' "$argv_log" && grep -q 'audit-codex.json' "$argv_log"; then
    ok "codex.sh audit runs on the registry's sol rung with audit.schema.json → audit-codex.json"
  else
    bad "codex.sh audit: $(cat "$work/codex-stage.log")"
  fi

  if run_stage concepts "$rundir" && grep -Eq '^ARG\[[0-9]+\]=test-astra-id$' "$argv_log" && grep -q 'Refined' "$argv_log" && grep -q 'explore.schema.json' "$argv_log"; then
    ok "codex.sh concepts renders on the astra rung with the fixed Refined/Premium/Cinematic directions"
  else
    bad "codex.sh concepts: $(cat "$work/codex-stage.log")"
  fi

  if UI_REVIEW_MODEL=owner-pick run_stage audit "$rundir" && grep -Eq '^ARG\[[0-9]+\]=owner-pick$' "$argv_log"; then
    ok "UI_REVIEW_MODEL still overrides the registry rung"
  else
    bad "UI_REVIEW_MODEL override ignored"
  fi

  if run_stage validate "$rundir" A; then
    bad "codex.sh validate without after-*.png must refuse"
  else
    ok "codex.sh validate refuses without after-*.png"
  fi
  : >"$rundir/after-default.png"; : >"$rundir/concept-A.html.png"
  if run_stage validate "$rundir" A && grep -q 'validate.schema.json' "$argv_log" && grep -q 'concept-A.html.png' "$argv_log" && grep -q 'after-default.png' "$argv_log"; then
    ok "codex.sh validate passes baseline + concept + after images with validate.schema.json"
  else
    bad "codex.sh validate: $(cat "$work/codex-stage.log")"
  fi

  if run_stage refine "$rundir"; then
    bad "codex.sh refine without concepts.json must refuse"
  else
    ok "codex.sh refine refuses without concepts.json"
  fi
  printf '%s' '{"run_id":"r","parts":[],"concepts":[{"id":"A","name":"Refined","version":1,"direction":"d","codex_image":"","html":"","html_image":"concept-A.html.png","changes":[],"preserved":[],"behaviour_changes":[],"authors":{}}]}' >"$rundir/concepts.json"
  if run_stage refine "$rundir" && grep -Eq '^ARG\[[0-9]+\]=test-sol-id$' "$argv_log" && grep -q 'refine.schema.json' "$argv_log" && grep -q 'refine-codex.json' "$argv_log" \
     && grep -q 'concept-A.html.png' "$argv_log" && grep -q 'A@v1 (Refined)' "$argv_log"; then
    ok "codex.sh refine judges the concepts on the sol rung with refine.schema.json → refine-codex.json"
  else
    bad "codex.sh refine: $(cat "$work/codex-stage.log")"
  fi
  rm -f "$rundir/concepts.json"

  echo
  echo "== 5. gemini.sh: fake agy, JSON pulled out of prose, drift and failures are recorded =="

  cat >"$cfx/bin/agy" <<SH
#!/usr/bin/env bash
if [ "\$1" = models ]; then printf 'gemini-test-flash\tGemini Test\nclaude-x\tX\n'; exit 0; fi
printf '%s\n' "\$@" >"$cfx/agy-argv.log"
mode="\$(cat "$cfx/agy-mode" 2>/dev/null)"
if [ "\$mode" = refine ]; then
  cat "$cfx/refine-reply.json"
elif [ "\$mode" = prose ]; then
  printf '{"status":"SUCCESS","response":"I looked at it. Nothing to report in JSON."}'
else
  printf '%s' '{"status":"SUCCESS","response":"Here is the audit:\\n{\\"model\\":\\"gemini-test-flash\\",\\"rubric_note\\":\\"n\\",\\"findings\\":[{\\"id\\":\\"G1\\",\\"screen\\":\\"s\\",\\"state\\":\\"default\\",\\"screenshot\\":\\"baseline-default.png\\",\\"axis\\":\\"typography\\",\\"issue\\":\\"title {weak}\\",\\"evidence\\":\\"top\\",\\"severity\\":\\"minor\\",\\"user_impact\\":\\"u\\",\\"proposal\\":\\"p\\",\\"complexity\\":\\"low\\",\\"confidence\\":\\"medium\\",\\"files\\":[]}]}\\nDone."}'
fi
SH
  chmod +x "$cfx/bin/agy"
  gem() { ( cd "$repo" && VD_AGY="$cfx/bin/agy" "$@" "$uireview/gemini.sh" audit "$rundir" >"$work/gem.log" 2>&1 ); }

  if gem env VD_GEMINI_MODEL=gemini-test-flash && [ -f "$rundir/audit-gemini.json" ] && grep -q '"G1"' "$rundir/audit-gemini.json" \
     && grep -qx 'visual-critic' "$cfx/agy-argv.log" && grep -qx -- '--sandbox' "$cfx/agy-argv.log"; then
    ok "gemini.sh extracts the JSON audit from prose and runs agy as the sandboxed visual-critic agent"
  else
    bad "gemini.sh happy path: $(cat "$work/gem.log")"
  fi

  echo prose >"$cfx/agy-mode"
  gem env VD_GEMINI_MODEL=gemini-test-flash; st=$?
  if [ "$st" -eq 65 ] && [ -f "$rundir/audit-gemini.failed" ] && [ ! -f "$rundir/audit-gemini.json" ]; then
    ok "gemini.sh records a reply without JSON as a failed source (exit 65)"
  else
    bad "gemini.sh prose reply: status=$st $(cat "$work/gem.log")"
  fi
  rm -f "$cfx/agy-mode"

  gem env VD_GEMINI_MODEL=gemini-3.6-gone; st=$?
  if [ "$st" -eq 69 ] && grep -q 'registry drift' "$rundir/audit-gemini.failed" 2>/dev/null; then
    ok "gemini.sh reports a model agy does not offer as drift (exit 69), no silent substitute"
  else
    bad "gemini.sh drift: status=$st $(cat "$work/gem.log")"
  fi

  # refine: concepts in, per-concept refinements out, validated against refine.schema.json.
  printf '%s' '{"run_id":"r","parts":[],"concepts":[{"id":"A","name":"Refined","version":1,"direction":"d","codex_image":"variant-A.png","html":"","html_image":"","changes":[],"preserved":[],"behaviour_changes":[],"authors":{}}]}' >"$rundir/concepts.json"
  printf 'png' >"$rundir/variant-A.png"
  node -e '
const s = { visual_quality: 4, ux_clarity: 4, product_fit: 4, design_system_consistency: 4, ios_nativeness: 4, accessibility: 3, implementation_ease: 4, maintainability: 4, regression_safety: 4, functional_preservation: 5 }
const r = { element: "step card title", change: "cardTitle, two lines", why: "reads first", finding_ids: ["VD-01"], behaviour_change: false }
const reply = { model: "gemini-test-flash", concepts: [{ concept_id: "A", verdict: "refine", keep: ["map"], refinements: [r], scores: s, notes: "" }], pick: { base_concept_id: "A", refinements: [r], borrow: [], why: "w" }, risks: [] }
process.stdout.write(JSON.stringify({ status: "SUCCESS", response: "My verdict:\n" + JSON.stringify(reply) + "\nThanks." }))' >"$cfx/refine-reply.json"
  echo refine >"$cfx/agy-mode"
  if ( cd "$repo" && VD_AGY="$cfx/bin/agy" VD_GEMINI_MODEL=gemini-test-flash "$uireview/gemini.sh" refine "$rundir" >"$work/gem.log" 2>&1 ) \
     && grep -q '"verdict": "refine"' "$rundir/refine-gemini.json" && grep -q 'variant-A.png' "$cfx/agy-argv.log" && grep -q 'A@v1 (Refined)' "$cfx/agy-argv.log"; then
    ok "gemini.sh refine shows the concepts to Gemini and keeps a reply that matches refine.schema.json"
  else
    bad "gemini.sh refine: $(cat "$work/gem.log")"
  fi
  rm -f "$cfx/agy-mode"
  ( cd "$repo" && VD_AGY="$cfx/bin/agy" VD_GEMINI_MODEL=gemini-test-flash "$uireview/gemini.sh" refine "$rundir" >"$work/gem.log" 2>&1 ); st=$?
  if [ "$st" -eq 65 ] && [ -f "$rundir/refine-gemini.failed" ] && [ ! -f "$rundir/refine-gemini.json" ] && grep -q 'refine.schema.json' "$rundir/refine-gemini.failed"; then
    ok "gemini.sh refine records a reply of the wrong shape as a failed source, not as 'no refinements'"
  else
    bad "gemini.sh refine wrong shape: status=$st $(cat "$work/gem.log")"
  fi

  echo
  echo "== 6. capture.sh drives the simulator only under apple-lock =="

  cat >"$fx/bin/fake-lock" <<SH
#!/usr/bin/env bash
printf '%s\n' "\$@" >"$work/lock-argv.log"
exit 0
SH
  chmod +x "$fx/bin/fake-lock"
  ( HOME="$fx/home" KIT_COLLAB_BIN="$fx/bin/collab" APPLE_LOCK_BIN="$fx/bin/fake-lock" "$uireview/capture.sh" "$work/x.png" --env A=B >/dev/null 2>&1 )
  if [ -f "$work/lock-argv.log" ] && grep -q 'capture.sh$' "$work/lock-argv.log" && grep -qx -- '--env' "$work/lock-argv.log" && grep -qx 'A=B' "$work/lock-argv.log"; then
    ok "capture.sh re-runs itself through apple-lock with its original arguments"
  else
    bad "capture.sh did not go through apple-lock: $(cat "$work/lock-argv.log" 2>/dev/null)"
  fi

  ( HOME="$fx/home" KIT_COLLAB_BIN="$fx/bin/collab" APPLE_LOCK_BIN="$fx/bin/no-such-lock" "$uireview/capture.sh" "$work/x.png" >/dev/null 2>&1 ); st=$?
  if [ "$st" -eq 69 ]; then
    ok "capture.sh refuses (exit 69) when apple-lock is missing"
  else
    bad "capture.sh without apple-lock: status=$st"
  fi
fi

echo
echo "== 7. tournament.sh: three fake vendors, read-only argv, replies parsed and sealed, missing CLI = unavailable =="

if bash -n "$uireview/tournament.sh" 2>"$work/synerr-t.txt"; then ok "bash -n tournament.sh"; else bad "bash -n tournament.sh: $(cat "$work/synerr-t.txt")"; fi
tfx="$work/tournament"
trepo="$tfx/repo"; tbin="$tfx/bin"
mkdir -p "$trepo" "$tbin"
git -C "$trepo" init -q
models="$tfx/models.json"
printf '%s' '{"models":[{"ref":"opus","id":"test-opus"},{"ref":"sol","id":"test-sol"},{"ref":"gemini-pro-low","id":"test-argon"}]}' >"$models"
# One valid concept reply, reused by every fake vendor.
node -e '
const tok = { role: "r", value: "v", token: "t" }
const c = { name: "N", direction: "d", rationale: ["x"], components: [], typography: [tok], colors: [tok], spacing: [], radii: [], materials: [], motion: [], interactions: [], preserved: [], behaviour_changes: [], adaptive: [], accessibility: [], risks: [] }
const reply = { model: "fake", analysis: { weaknesses: [], strengths_to_keep: [] }, concept: c, html: "<html><body style=\"width:402px;height:874px\">" + "x".repeat(300) + "</body></html>", response: { adopted: [], rejected: [], change_summary: [] }, skills_used: [], adaptive: { main_layout: "m", compact_layout: "c", expanded_layout: "e", rearrangement: [], typography_scaling: "t", sheet_adaptation: "s", navigation_adaptation: "n", safe_area: "sa", state_preservation: "sp", foldable: { folded: "f", unfolded: "u", half_open: "h", hinge_rule: "hr" }, per_configuration: [] } }
require("fs").writeFileSync(process.argv[1], JSON.stringify(reply))' "$tfx/reply.json"
cat >"$tbin/codex" <<SH
#!/usr/bin/env bash
printf '%s\n' "\$@" >"$tfx/codex-argv.log"
out=""; prev=""; for a in "\$@"; do [ "\$prev" = -o ] && out="\$a"; prev="\$a"; done
cp "$tfx/reply.json" "\$out"
SH
cat >"$tbin/claude" <<SH
#!/usr/bin/env bash
printf '%s\n' "\$@" >"$tfx/claude-argv.log"
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"brief/context.md"}}]}}'
node -e 'const r=require("fs").readFileSync(process.argv[1],"utf8");console.log(JSON.stringify({type:"result",is_error:false,result:"done",structured_output:JSON.parse(r)}))' "$tfx/reply.json"
SH
cat >"$tbin/agy" <<SH
#!/usr/bin/env bash
if [ "\$1" = models ]; then printf 'test-argon\tArgon\n'; exit 0; fi
printf '%s\n' "\$@" >"$tfx/agy-argv.log"
node -e 'const r=require("fs").readFileSync(process.argv[1],"utf8");console.log(JSON.stringify({status:"SUCCESS",response:"Here it is:\n"+r}))' "$tfx/reply.json"
SH
cat >"$tbin/chrome" <<'SH'
#!/usr/bin/env bash
for a in "$@"; do case "$a" in --screenshot=*) printf png >"${a#--screenshot=}" ;; esac; done
SH
chmod +x "$tbin"/*
tenv=(env VD_RENDER_CHECK=off VD_STAGING_STORE="$tfx/staging-store" VD_ROOT="$trepo" KIT_MODELS_JSON="$models" VD_CHROME="$tbin/chrome" KIT_COLLAB_BIN=/nonexistent VD_CODEX="$tbin/codex" VD_CLAUDE="$tbin/claude" VD_AGY="$tbin/agy")
tdir="$(cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" init trip-detail --mode tournament)"
printf png >"$tdir/baseline-default.png"; printf '# ctx\n' >"$tdir/context.md"; printf '# brief\n' >"$tfx/design.md"
( cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" mark "$tdir" capture done >/dev/null && "${tenv[@]}" node "$uireview/vd.mjs" brief "$tdir" --design-brief "$tfx/design.md" --device "p:402x874" --domains none --matrix none --adaptive-waiver "shell test" >/dev/null )
for a in claude codex gemini; do
  ( cd "$trepo" && "${tenv[@]}" "$uireview/tournament.sh" compete "$a" "$tdir" >"$work/t-$a.log" 2>&1 ) &
done
wait
if ( cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" collect "$tdir" compete-r0 >"$work/t-collect.log" 2>&1 ) \
   && [ -f "$tdir/competitors/claude/r0/concept.html.png" ] && [ -f "$tdir/competitors/codex/r0/concept.html.png" ] && [ -f "$tdir/competitors/gemini/r0/concept.html.png" ]; then
  ok "tournament.sh runs three competitors in parallel; each reply is parsed, rendered, sealed and collected"
else
  bad "tournament.sh compete: $(cat "$work"/t-*.log)"
fi
if grep -qx -- '-s' "$tfx/codex-argv.log" && grep -qx read-only "$tfx/codex-argv.log" && grep -qx 'mcp_servers.collab.enabled=false' "$tfx/codex-argv.log" && grep -qx test-sol "$tfx/codex-argv.log" && grep -q 'tournament-concept.schema.json' "$tfx/codex-argv.log"; then
  ok "codex competes read-only, without collab, on the registry's sol rung, with the concept schema"
else
  bad "codex argv: $(cat "$tfx/codex-argv.log")"
fi
if grep -qx 'Read,Grep,Glob' "$tfx/claude-argv.log" && grep -qx -- '--strict-mcp-config' "$tfx/claude-argv.log" && grep -qx -- '--setting-sources' "$tfx/claude-argv.log" && grep -qx test-opus "$tfx/claude-argv.log" \
   && grep -qx 'none' "$tfx/claude-argv.log" && grep -q '/brief$' "$tfx/claude-argv.log" && ! grep -qE '^(Edit|Write|Bash)' "$tfx/claude-argv.log"; then
  ok "claude competes with Read/Grep/Glob only, no settings, an empty MCP config, no prompts, on opus, reading the brief"
else
  bad "claude argv: $(cat "$tfx/claude-argv.log")"
fi
if grep -qx -- '--sandbox' "$tfx/agy-argv.log" && grep -qx visual-critic "$tfx/agy-argv.log" && grep -qx test-argon "$tfx/agy-argv.log"; then
  ok "gemini competes as the sandboxed visual-critic agent on the argon rung"
else
  bad "agy argv: $(cat "$tfx/agy-argv.log")"
fi
tdir2="$(cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" init feed --mode tournament)"
printf png >"$tdir2/baseline-default.png"; printf '# ctx\n' >"$tdir2/context.md"
( cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" brief "$tdir2" --design-brief "$tfx/design.md" --domains none --matrix none --adaptive-waiver "shell test" >/dev/null )
( cd "$trepo" && "${tenv[@]}" VD_CODEX="$tbin/no-such-codex" "$uireview/tournament.sh" compete codex "$tdir2" >"$work/t-missing.log" 2>&1 ); st=$?
if [ "$st" -eq 69 ] && grep -q '"status": "unavailable"' "$tdir2/tournament.json" && grep -q 'not found on PATH' "$tdir2/tournament.json"; then
  ok "a missing vendor CLI marks that competitor unavailable with the reason (exit 69), nothing substituted"
else
  bad "tournament.sh missing CLI: status=$st $(cat "$work/t-missing.log")"
fi
printf 'other-model\tX\n' >"$tfx/agy-models"
cat >"$tbin/agy-drift" <<SH
#!/usr/bin/env bash
if [ "\$1" = models ]; then cat "$tfx/agy-models"; exit 0; fi
echo should-not-run >"$tfx/agy-drift-ran"
SH
chmod +x "$tbin/agy-drift"
( cd "$trepo" && "${tenv[@]}" VD_AGY="$tbin/agy-drift" "$uireview/tournament.sh" compete gemini "$tdir2" >"$work/t-drift.log" 2>&1 ); st=$?
if [ "$st" -ne 0 ] && [ ! -f "$tfx/agy-drift-ran" ] && grep -q 'registry drift' "$tdir2/tournament.json"; then
  ok "a Gemini model agy does not offer fails the competitor as drift; agy is not called with another model"
else
  bad "tournament.sh drift: status=$st $(cat "$work/t-drift.log")"
fi

tdir3="$(cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" init album --mode tournament)"
printf png >"$tdir3/baseline-default.png"; printf '# ctx\n' >"$tdir3/context.md"
( cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" brief "$tdir3" --design-brief "$tfx/design.md" --domains none --matrix none --adaptive-waiver "shell test" >/dev/null )
cat >"$tbin/agy-flaky" <<SH
#!/usr/bin/env bash
if [ "\$1" = models ]; then printf 'test-argon\tArgon\n'; exit 0; fi
p=""; prev=""; for a in "\$@"; do [ "\$prev" = -p ] && p="\$a"; prev="\$a"; done
case "\$p" in
  *"part 1 of 2"*) node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));r.html="";console.log(JSON.stringify({status:"SUCCESS",response:JSON.stringify(r)}))' "$tfx/reply.json" ;;
  *"part 2 of 2"*) echo "\$p" | grep -q "spec-part1.json" || exit 9; node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify({status:"SUCCESS",response:JSON.stringify({html:r.html})}))' "$tfx/reply.json" ;;
  *) echo 'request failed: write tcp: write: broken pipe' >&2; exit 3 ;;
esac
SH
chmod +x "$tbin/agy-flaky"
( cd "$trepo" && "${tenv[@]}" VD_AGY="$tbin/agy-flaky" "$uireview/tournament.sh" compete gemini "$tdir3" >"$work/t-split.log" 2>&1 ); st=$?
if [ "$st" -eq 0 ] && grep -q 'two shorter calls' "$work/t-split.log" && grep -q '"status": "sealed"' "$tdir3/tournament.json"; then
  ok "a Gemini concept whose long call drops mid-stream is redone as two shorter calls on the same model and sealed"
else
  bad "tournament.sh split mode: status=$st $(cat "$work/t-split.log")"
fi


echo "== 8. tournament.sh ends the vendor's whole process tree; an interrupted participant is aborted, not left running =="
# A vendor CLI that starts a child (a model server, a helper) and then hangs.
cat >"$tbin/codex-hang" <<SH
#!/usr/bin/env bash
sleep 300 &
echo \$! >"$tfx/hang-child.pid"
sleep 300
SH
chmod +x "$tbin/codex-hang"
tdir4="$(cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" init stats --mode tournament)"
printf png >"$tdir4/baseline-default.png"; printf '# ctx\n' >"$tdir4/context.md"
( cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" brief "$tdir4" --design-brief "$tfx/design.md" --domains none --matrix none --adaptive-waiver "shell test" >/dev/null )
rm -f "$tfx/hang-child.pid"
( cd "$trepo" && "${tenv[@]}" VD_TIMEOUT=2 VD_CODEX="$tbin/codex-hang" "$uireview/tournament.sh" compete codex "$tdir4" >"$work/t-timeout.log" 2>&1 ); st=$?
child="$(cat "$tfx/hang-child.pid" 2>/dev/null || echo 0)"
if [ "$st" -ne 0 ] && [ "$child" != 0 ] && ! kill -0 "$child" 2>/dev/null && grep -q '"status": "failed"' "$tdir4/tournament.json"; then
  ok "a timed-out vendor's child process dies with it, and the participant is failed"
else
  kill "$child" 2>/dev/null
  bad "tournament.sh timeout: status=$st child=$child alive=$(kill -0 "$child" 2>/dev/null && echo yes || echo no) $(cat "$work/t-timeout.log")"
fi
rm -f "$tfx/hang-child.pid"
# Claude's call runs in the repository directory; a TERM must end it at once, not after the vendor (VD_TIMEOUT only bounds a regression).
tdir5="$(cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" init album2 --mode tournament)"
printf png >"$tdir5/baseline-default.png"; printf '# ctx\n' >"$tdir5/context.md"
( cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" brief "$tdir5" --design-brief "$tfx/design.md" --domains none --matrix none --adaptive-waiver "shell test" >/dev/null )
"${tenv[@]}" VD_TIMEOUT=20 VD_CLAUDE="$tbin/codex-hang" bash -c 'cd "$1" && exec "$2/tournament.sh" compete claude "$3"' _ "$trepo" "$uireview" "$tdir5" >"$work/t-int.log" 2>&1 &
tpid=$!
for _ in $(seq 1 50); do [ -s "$tfx/hang-child.pid" ] && break; sleep 0.2; done
child="$(cat "$tfx/hang-child.pid" 2>/dev/null || echo 0)"
kill -TERM "$tpid"
wait "$tpid" 2>/dev/null; st=$?
sleep 1
if [ "$child" != 0 ] && ! kill -0 "$child" 2>/dev/null && grep -q 'aborted: tournament.sh ended (exit 143) without a finished result' "$tdir5/tournament.json"; then
  ok "a terminated tournament.sh ends the vendor's tree (the call that runs in the repository directory too) and records the participant as aborted"
else
  kill "$child" 2>/dev/null
  bad "tournament.sh TERM: status=$st child=$child $(cat "$work/t-int.log") $(grep -o '"status": "[a-z]*"' "$tdir5/tournament.json")"
fi
# A second launch for a participant that is already running is refused at stage-begin — and its exit trap
# must not abort the first one (the trap aborts only its own launch token).
rm -f "$tfx/hang-child.pid"
tdir6="$(cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" init album3 --mode tournament)"
printf png >"$tdir6/baseline-default.png"; printf '# ctx\n' >"$tdir6/context.md"
( cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" brief "$tdir6" --design-brief "$tfx/design.md" --domains none --matrix none --adaptive-waiver "shell test" >/dev/null )
"${tenv[@]}" VD_TIMEOUT=20 VD_CLAUDE="$tbin/codex-hang" bash -c 'cd "$1" && exec "$2/tournament.sh" compete claude "$3"' _ "$trepo" "$uireview" "$tdir6" >/dev/null 2>&1 &
first=$!
for _ in $(seq 1 50); do [ -s "$tfx/hang-child.pid" ] && break; sleep 0.2; done
( cd "$trepo" && "${tenv[@]}" VD_CLAUDE="$tbin/codex-hang" "$uireview/tournament.sh" compete claude "$tdir6" >"$work/t-second.log" 2>&1 ); st=$?
still="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).phases["compete-r0"].participants.claude.status)' "$tdir6/tournament.json")"
kill -TERM "$first" 2>/dev/null; wait "$first" 2>/dev/null
if [ "$st" -ne 0 ] && grep -q 'already running' "$work/t-second.log" && [ "$still" = running ]; then
  ok "a second launch refused at stage-begin leaves the running participant alone"
else
  bad "second launch: status=$st participant=$still $(cat "$work/t-second.log")"
fi

echo "== 9. render check: a defect of the drawing goes back to the same author, only html changes, the result is recorded =="
# A browser whose measurement reports glued text until the html carries the fix marker "FIXED".
cat >"$tbin/chrome-rc" <<'SH'
#!/usr/bin/env bash
src=""; for a in "$@"; do case "$a" in --screenshot=*) printf png >"${a#--screenshot=}" ;; file://*) src="${a#file://}" ;; esac; done
for a in "$@"; do
  if [ "$a" = --dump-dom ]; then
    nonce="$(grep -o '"nonce":"[^"]*"' "$src" | head -1 | cut -d'"' -f4)"
    if grep -q FIXED "$src"; then issues='[]'; else issues='[{"check":"glued-text","severity":"major","element":"My story | Published","rect":{"x":10,"y":100,"w":120,"h":20}}]'; fi
    printf '<html><body><script type="application/json" id="vd-adaptive-report">{"nonce":"%s","config":"render-check","issues":%s}</script></body></html>' "$nonce" "$issues"
  fi
done
SH
# A Codex that answers the concept call with the shared reply and the fix call with the same html + "FIXED".
cat >"$tbin/codex-rc" <<SH
#!/usr/bin/env bash
printf '%s\n' "\$@" >>"$tfx/codex-rc-argv.log"
out=""; prev=""; schema=""; for a in "\$@"; do [ "\$prev" = -o ] && out="\$a"; [ "\$prev" = --output-schema ] && schema="\$a"; prev="\$a"; done
case "\$schema" in
  *render-fix*) node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));require("fs").writeFileSync(process.argv[2],JSON.stringify({html:r.html.replace("</body>","<i>FIXED</i></body>")}))' "$tfx/reply.json" "\$out" ;;
  *) cp "$tfx/reply.json" "\$out" ;;
esac
SH
chmod +x "$tbin/chrome-rc" "$tbin/codex-rc"; rm -f "$tfx/codex-rc-argv.log"
tdir7="$(cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" init album4 --mode tournament)"
printf png >"$tdir7/baseline-default.png"; printf '# ctx\n' >"$tdir7/context.md"
( cd "$trepo" && "${tenv[@]}" node "$uireview/vd.mjs" brief "$tdir7" --design-brief "$tfx/design.md" --domains none --matrix none --adaptive-waiver "shell test" >/dev/null )
( cd "$trepo" && "${tenv[@]}" VD_RENDER_CHECK=on VD_RENDER_QA=off VD_CHROME="$tbin/chrome-rc" VD_CODEX="$tbin/codex-rc" "$uireview/tournament.sh" compete codex "$tdir7" >"$work/t-rc.log" 2>&1 ); st=$?
rcj="$(node -e 'const t=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify(t.phases["compete-r0"].participants.codex.render_check))' "$tdir7/tournament.json")"
if [ "$st" -eq 0 ] && grep -q 'render fix 1' "$work/t-rc.log" && grep -q 'render-fix.schema.json' "$tfx/codex-rc-argv.log" && grep -qx -- '-i' "$tfx/codex-rc-argv.log" \
   && printf '%s' "$rcj" | grep -q '"fixes":1' && printf '%s' "$rcj" | grep -q '"remaining":\[\]'; then
  ok "a glued-text defect goes back to the author, the fixed html is drawn clean, the participant records 1 fix and nothing remaining"
else
  bad "render check loop: status=$st rc=$rcj $(cat "$work/t-rc.log")"
fi
echo
echo "== summary: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
