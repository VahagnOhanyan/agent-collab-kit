#!/usr/bin/env bash
# Visual Design Tournament — launch ONE competitor for ONE phase (skills/visual-design/SKILL.md, «Tournament»).
#
#   ui-review/tournament.sh compete AGENT RUN                 # first-round concept (phase compete-r0)
#   ui-review/tournament.sh review  AGENT RUN [--phase P]     # peer review of every other concept (review-r0)
#   ui-review/tournament.sh refine  AGENT RUN [--phase P]     # improve own concept from the reviews (refine-r1)
#   ui-review/tournament.sh hybrid  AGENT RUN                 # build the requested hybrid (hybrid-h<N>)
#
# AGENT is a competitor id = its vendor: claude | codex | gemini. Every vendor runs READ-ONLY, the same way the
# kit's verified review launches do (collab/config/agents.json `review_launch`):
#   codex  — codex exec -s read-only, collab MCP disabled, --output-schema (the reply is the JSON object)
#   claude — claude -p --tools Read,Grep,Glob --setting-sources "" --strict-mcp-config with an EMPTY MCP config,
#            --permission-prompts none: no edit, no shell, no hooks, no MCP; stream-json goes to the log so the
#            files it read are visible to the isolation scan
#   gemini — agy --sandbox --agent visual-critic (view_file/grep/find/list only, no MCP)
# None of them writes anything: the reply goes to a private staging directory outside the repository
# (vd.mjs stage-begin), is parsed, validated, rendered by the shared headless browser and sealed there
# (vd.mjs stage-finish); `vd.mjs collect RUN PHASE` moves every sealed result into the run only when all
# participants of the phase are done. Run the three competitors of a phase in parallel (background), then collect.
#
# A missing CLI marks the competitor unavailable for the phase (with the reason); a failed reply is recorded
# as failed (one retry, then mark-unavailable). Nothing is ever substituted: no other vendor, no other model.
#
# Env:
#   VD_MODEL_CLAUDE / VD_MODEL_CODEX / VD_MODEL_GEMINI  model id override; default: the registry rung in
#                     vd-tournament.mjs VENDOR_REF (all L2: opus, sol, gemini-pro-low) via `model.mjs`.
#   VD_CODEX_EFFORT   default: high.   VD_TIMEOUT  seconds per agent call, default 2400 (a Claude-opus concept with the full skill package and the device matrix took over 25 min on 16.10.2026).
#   VD_CODEX / VD_CLAUDE / VD_AGY       binaries (tests only).   KIT_COLLAB_BIN  collab binary (project context).
#   VD_GEMINI_AGENT   visual-critic (default) or readonly-reviewer.
set -euo pipefail
shopt -s nullglob

here="$(cd "$(dirname "$0")" && pwd)"
task="${1:-}"; agent="${2:-}"; run="${3:-}"
usage() { echo "usage: $0 compete|review|refine|hybrid AGENT RUN [--phase PHASE]" >&2; exit 64; }
[ -n "$task" ] && [ -n "$agent" ] && [ -n "$run" ] || usage
shift 3
phase=""
while [ $# -gt 0 ]; do
  case "$1" in
    --phase) phase="${2:-}"; shift 2 ;;
    *) usage ;;
  esac
done
run="$(cd "$run" && pwd)"
repo="$(git -C "$PWD" rev-parse --show-toplevel 2>/dev/null || pwd)"
vd() { node "$here/vd.mjs" "$@"; }

case "$task" in
  compete) phase="${phase:-compete-r0}" ;;
  review)  phase="${phase:-review-r0}" ;;
  refine)  phase="${phase:-refine-r1}" ;;
  hybrid)
    if [ -z "$phase" ]; then
      n="$(node -e 'const t=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(Object.keys(t.hybrids||{}).length)' "$run/tournament.json")"
      [ "$n" -gt 0 ] || { echo "tournament.sh: no hybrid requested — vd.mjs combine, then vd.mjs hybrid-request RUN AUTHOR" >&2; exit 66; }
      phase="hybrid-h$n"
    fi ;;
  *) usage ;;
esac
case "$phase" in "$task"-*) ;; *) echo "tournament.sh: phase $phase is not a $task phase" >&2; exit 64 ;; esac

case "$agent" in
  claude) bin="${VD_CLAUDE:-claude}"; ref=opus; var=VD_MODEL_CLAUDE ;;
  codex)  bin="${VD_CODEX:-codex}"; ref=sol; var=VD_MODEL_CODEX ;;
  gemini) bin="${VD_AGY:-agy}"; ref=gemini-pro-low; var=VD_MODEL_GEMINI ;;
  *) echo "tournament.sh: competitor '$agent' has no launcher (claude, codex, gemini)" >&2; exit 64 ;;
esac

if ! command -v "$bin" >/dev/null 2>&1; then
  vd mark-unavailable "$run" "$phase" "$agent" "$bin CLI not found on PATH" || true
  echo "tournament.sh: $agent unavailable — $bin not found" >&2
  exit 69
fi
model="${!var:-}"
[ -n "$model" ] || model="$(node "$here/model.mjs" "$ref")" || { echo "tournament.sh: cannot resolve $ref from the model registry" >&2; exit 69; }

# --- cleanup: whatever ends this script ends the vendor's whole process tree, and a participant that was
# begun but not finished is recorded as aborted instead of staying `running` forever (Codex review 16.10.2026,
# finding 12). The vendor runs in its own process group (vgroup), so the group is what gets the signals.
ctxdir="$(mktemp -d)"; chmod 700 "$ctxdir"
vgroup=""; begun=0
# The launch token: stage-begin records it, and the exit trap aborts only a participant still running with it.
launch="$(od -An -N8 -tx1 /dev/urandom | tr -d " \n")"
kill_group() {
  local g="$1"
  [ -n "$g" ] || return 0
  kill -TERM -- "-$g" 2>/dev/null || return 0
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 -- "-$g" 2>/dev/null || return 0; sleep 1; done
  kill -KILL -- "-$g" 2>/dev/null || true
}
on_exit() {
  local rc=$?
  trap - EXIT INT TERM
  kill_group "$vgroup"
  if [ "$begun" = 1 ]; then
    vd stage-abort "$run" "$phase" "$agent" --launch "$launch" "tournament.sh ended (exit $rc) without a finished result" >/dev/null 2>&1 || true
  fi
  rm -rf "$ctxdir"
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
ctx="$ctxdir/project-context.md"; : >"$ctx"
collab_bin="${KIT_COLLAB_BIN:-$HOME/.agent-collab-kit/current/bin/collab}"
if [ -x "$collab_bin" ] && pj="$("$collab_bin" project --json 2>/dev/null)"; then
  f="$(node -e 'try{const p=JSON.parse(process.argv[1]);console.log(require("path").join(p.registryDir,p.projectId,"ui-review.md"))}catch{}' "$pj")"
  [ -n "$f" ] && [ -f "$f" ] && cp "$f" "$ctx"
fi

begun=1
begin="$(vd stage-begin "$run" "$phase" "$agent" --vendor "$agent" --model "$model" --context "$ctx" --launch "$launch")"
get() { node -e 'const o=JSON.parse(process.argv[1]);const v=o[process.argv[2]];console.log(Array.isArray(v)?v.join("\n"):v)' "$begin" "$1"; }
staging="$(get staging)"; prompt_file="$(get prompt)"; schema="$(get schema)"; raw="$(get raw)"; log="$(get log)"
images=(); while IFS= read -r line; do [ -n "$line" ] && images+=("$line"); done < <(get images)
prompt="$(cat "$prompt_file")"
echo "tournament.sh: $agent $phase model=$model staging=$staging" >&2

# Run with a wall-clock limit (macOS has no `timeout`): after VD_TIMEOUT seconds the vendor's whole process
# group gets TERM, then KILL — a vendor CLI's children (a model server, a sandbox helper) go with it instead of
# spending quota or writing the staging directory during a retry. perl's setpgrp puts the call in its own
# group (the group id is its pid); `exec` keeps that pid. The working directory is set by perl too, never by
# a `( cd … )` subshell: bash runs a signal trap only after the foreground command ends, so a TERM to this
# script would wait for the vendor instead of ending it. Here the shell sits in the `wait` builtin, which a
# trapped signal interrupts at once.
limit="${VD_TIMEOUT:-2400}"
with_timeout() { with_timeout_in "" "$@"; }
with_timeout_in() {
  local dir="$1"; shift
  perl -e 'my $d = shift; if (length $d) { chdir $d or die "chdir $d: $!\n" } setpgrp(0, 0); exec @ARGV or die "exec $ARGV[0]: $!\n"' -- "$dir" "$@" &
  local pid=$!
  vgroup="$pid"
  ( trap 'kill "$s" 2>/dev/null; exit 0' TERM; sleep "$limit" & s=$!; wait "$s" && kill_group "$pid" ) &
  local watchdog=$!
  local rc=0
  wait "$pid" || rc=$?
  kill "$watchdog" 2>/dev/null || true
  wait "$watchdog" 2>/dev/null || true
  # The leader is gone; anything it left in its group goes too.
  kill_group "$pid"
  vgroup=""
  return "$rc"
}

# The brief and the run directory are readable; for the first round only the brief is added.
read_dir="$run"; [ "$task" = compete ] && read_dir="$run/brief"
rc=0; reason=""
case "$agent" in
  codex)
    effort="${VD_CODEX_EFFORT:-high}"
    image_args=(); for img in "${images[@]}"; do image_args+=(-i "$img"); done
    with_timeout "$bin" exec --skip-git-repo-check -s read-only -C "$repo" -m "$model" \
      -c "model_reasoning_effort=\"$effort\"" -c "mcp_servers.collab.enabled=false" \
      --output-schema "$schema" -o "$raw" "$prompt" "${image_args[@]}" </dev/null >"$log" 2>&1 || rc=$?
    ;;
  claude)
    mcp="$staging/mcp.json"; printf '{"mcpServers":{}}\n' >"$mcp"
    stream="$staging/agent.log"
    with_timeout_in "$repo" "$bin" -p "$prompt" --model "$model" --setting-sources "" --tools "Read,Grep,Glob" \
        --permission-mode manual --permission-prompts none --strict-mcp-config --mcp-config "$mcp" \
        --add-dir "$read_dir" --output-format stream-json --verbose --json-schema "$(cat "$schema")" \
        </dev/null >"$stream" 2>"$staging/stderr.log" || rc=$?
    # The final event of the stream is the result envelope; keep it as the reply.
    node -e 'const ls=require("fs").readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean);let r=null;for(const l of ls){try{const o=JSON.parse(l);if(o.type==="result")r=l}catch{}}if(r)require("fs").writeFileSync(process.argv[2],r)' "$stream" "$raw" || true
    ;;
  gemini)
    listed="$("$bin" models 2>/dev/null | awk '{print $1}')"
    gagent="${VD_GEMINI_AGENT:-visual-critic}"
    case "$gagent" in visual-critic|readonly-reviewer) ;; *) rc=64; reason="VD_GEMINI_AGENT must be visual-critic or readonly-reviewer" ;; esac
    if [ "$rc" -eq 0 ] && ! printf '%s\n' "$listed" | grep -qx -- "$model"; then
      offered="$(printf '%s\n' "$listed" | grep '^gemini' | tr '\n' ' ' || true)"
      rc=69; reason="model '$model' is not offered by agy (registry drift? agy lists: ${offered:-no gemini model}) — fix the registry or set VD_MODEL_GEMINI; no substitute is used"
    fi
    if [ "$rc" -eq 0 ]; then
      with_timeout_in "$repo" "$bin" --sandbox --agent "$gagent" --add-dir "$read_dir" --model "$model" \
          --output-format json --print-timeout "${limit}s" -p "$prompt" </dev/null >"$raw" 2>"$log" || rc=$?
    fi
    # A long generation (specification + a whole HTML document) dropped its connection to Google mid-stream
    # twice on 16.10.2026 ("operation timed out", "broken pipe") while short calls on the same model worked.
    # Then the same work is redone in two shorter calls on the same model and the same inputs: the reply
    # without the HTML, then the HTML for that reply. Reviews are short and are not split.
    if [ "$rc" -ne 0 ] && [ "$task" != review ] && grep -qiE "broken pipe|operation timed out|connection reset|unexpected EOF|retryable" "$log" "$raw" 2>/dev/null; then
      echo "tournament.sh: gemini $phase — the long call dropped mid-stream; retrying as two shorter calls" >&2
      cp "$log" "$staging/agent.long.log" 2>/dev/null || true
      split1="$prompt
SPLIT MODE, part 1 of 2: reply with the complete JSON object, but set \"html\" to the empty string \"\" — the HTML is asked for in part 2."
      rc=0
      with_timeout_in "$repo" "$bin" --sandbox --agent "$gagent" --add-dir "$read_dir" --model "$model" \
          --output-format json --print-timeout "${limit}s" -p "$split1" </dev/null >"$staging/part1.json" 2>"$log" || rc=$?
      if [ "$rc" -eq 0 ]; then
        node --input-type=module -e '
          import fs from "node:fs"; import { firstJsonObject } from "'"$here"'/gemini-parse.mjs"
          const env = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); const o = firstJsonObject(env.response || "")
          if (!o) process.exit(65); fs.writeFileSync(process.argv[2], JSON.stringify({ ...o, html: undefined }, null, 2))' "$staging/part1.json" "$staging/spec-part1.json" || rc=65
      fi
      if [ "$rc" -eq 0 ]; then
        split2="$prompt
SPLIT MODE, part 2 of 2: your specification from part 1 is in $staging/spec-part1.json — read it with view_file. Now reply with ONLY a JSON object {\"html\": \"<the one self-contained HTML document of exactly that specification, following every rendering rule above>\"}."
        with_timeout_in "$repo" "$bin" --sandbox --agent "$gagent" --add-dir "$read_dir" --add-dir "$staging" --model "$model" \
            --output-format json --print-timeout "${limit}s" -p "$split2" </dev/null >"$staging/part2.json" 2>>"$log" || rc=$?
      fi
      if [ "$rc" -eq 0 ]; then
        # Merge into the envelope stage-finish expects; the record says the reply came in two calls.
        node --input-type=module -e '
          import fs from "node:fs"; import { firstJsonObject } from "'"$here"'/gemini-parse.mjs"
          const spec = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
          const p2 = firstJsonObject(JSON.parse(fs.readFileSync(process.argv[2], "utf8")).response || "")
          if (!p2 || typeof p2.html !== "string") process.exit(65)
          fs.writeFileSync(process.argv[3], JSON.stringify({ status: "SUCCESS", response: JSON.stringify({ ...spec, html: p2.html }), split: "two calls after a dropped long call" }))' "$staging/spec-part1.json" "$staging/part2.json" "$raw" || { rc=65; reason="split mode: part 2 had no html"; }
      fi
    fi
    ;;
esac
[ "$rc" -ne 0 ] && [ -z "$reason" ] && reason="$agent exited $rc: $(tail -c 400 "$log" 2>/dev/null | tr '\n' ' ')"

# --- render check: defects of the drawing go back to the same author before anyone sees the concept ---
# (vd-tournament.mjs renderCheck). Only html changes in a fix; at most two fixes; what remains is recorded.
fix_call() {
  local fj="$1" fprompt fschema fraw flog fimg
  fprompt="$(node -e 'console.log(JSON.parse(process.argv[1]).prompt)' "$fj")"
  fschema="$(node -e 'console.log(JSON.parse(process.argv[1]).schema)' "$fj")"
  fraw="$(node -e 'console.log(JSON.parse(process.argv[1]).raw)' "$fj")"
  flog="$(node -e 'console.log(JSON.parse(process.argv[1]).log)' "$fj")"
  fimg="$(node -e 'console.log(JSON.parse(process.argv[1]).image)' "$fj")"
  local text; text="$(cat "$fprompt")"
  rm -f "$fraw"
  case "$agent" in
    codex)
      with_timeout "$bin" exec --skip-git-repo-check -s read-only -C "$repo" -m "$model" \
        -c "model_reasoning_effort=\"${VD_CODEX_EFFORT:-high}\"" -c "mcp_servers.collab.enabled=false" \
        --output-schema "$fschema" -o "$fraw" "$text" -i "$fimg" </dev/null >"$flog" 2>&1 ;;
    claude)
      local fmcp="$staging/mcp.json"; [ -f "$fmcp" ] || printf '{"mcpServers":{}}\n' >"$fmcp"
      with_timeout_in "$repo" "$bin" -p "$text" --model "$model" --setting-sources "" --tools "Read,Grep,Glob" \
        --permission-mode manual --permission-prompts none --strict-mcp-config --mcp-config "$fmcp" \
        --add-dir "$staging" --add-dir "$read_dir" --output-format json --json-schema "$(cat "$fschema")" \
        </dev/null >"$fraw" 2>"$flog" ;;
    gemini)
      with_timeout_in "$repo" "$bin" --sandbox --agent "${VD_GEMINI_AGENT:-visual-critic}" --add-dir "$staging" --add-dir "$read_dir" --model "$model" \
        --output-format json --print-timeout "${limit}s" -p "$text" </dev/null >"$fraw" 2>"$flog" ;;
  esac
}
if [ "$rc" -eq 0 ] && [ "$task" != review ] && [ "${VD_RENDER_CHECK:-on}" != off ]; then
  fixes=0
  while :; do
    chk=0; vd render-check "$run" "$phase" "$agent" >&2 || chk=$?
    [ "$chk" -eq 1 ] || break                     # 0 = clean or nothing to draw; other = could not check
    [ "$fixes" -lt 2 ] || { echo "tournament.sh: $agent $phase — render defects remain after $fixes fix(es); recorded" >&2; break; }
    fixes=$((fixes + 1))
    fj="$(vd render-fix-begin "$run" "$phase" "$agent")" || break
    echo "tournament.sh: $agent $phase — render fix $fixes" >&2
    frc=0; fix_call "$fj" || frc=$?
    vd render-fix-apply "$run" "$phase" "$agent" --rc "$frc" >&2 || break
  done
fi

fin=0
vd stage-finish "$run" "$phase" "$agent" --rc "$rc" ${reason:+--reason "$reason"} || fin=$?
[ "$fin" -eq 0 ] && exit 0
exit 1
