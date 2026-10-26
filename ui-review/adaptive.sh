#!/usr/bin/env bash
# Adaptive UI check of the REAL app across the device adaptation matrix (docs/adaptive-ui.md).
#
#   ui-review/adaptive.sh RUN --stage baseline|after [--config ID …] [--include-manual] [--env K=V …] [--wait-for REGEX] [--dry-run]
#
# For every matrix configuration whose capture is `auto` (and `manual` ones with --include-manual, after the
# owner prepared them — e.g. unfolded the Duo in the beta DeviceHub): set the Dynamic Type category, capture
# the screen through capture.sh (boot, install the newest build, launch with --env, screenshot — under the
# machine lock), dump the accessibility tree with axe, put the text size back. Writes
#   RUN/device-<stage>-<config>.png (+ .meta.json) and RUN/device-<stage>-<config>.ax.json
# and then `vd.mjs adaptive-app RUN --stage <stage>` turns them into RUN/adaptive-<stage>.json, where every
# configuration has a status: checked, manual (not prepared), unverified (no tool), n/a (with the reason).
# A simulator capture is a simulator capture: nothing here is reported as a physical-device result.
#
# Env: VD_AXE (axe binary; default: the copy bundled with mobilebuildmcp), APPLE_LOCK_BIN, BETA_DEVELOPER_DIR
#      (default /Applications/Xcode-beta.app/Contents/Developer), VD_ADAPTIVE_MATRIX, VD_ADAPTIVE_OVERRIDE.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
run="${1:-}"; shift || true
[ -n "$run" ] || { echo "usage: $0 RUN --stage baseline|after [--config ID …] [--include-manual] [--env K=V …] [--dry-run]" >&2; exit 64; }
run="$(cd "$run" && pwd)"
stage=""; only=(); manual=0; dry=0; envs=(); waitfor=()
while [ $# -gt 0 ]; do
  case "$1" in
    --stage) stage="$2"; shift 2 ;;
    --config) only+=("$2"); shift 2 ;;
    --include-manual) manual=1; shift ;;
    --env) envs+=(--env "$2"); shift 2 ;;
    --wait-for) waitfor=(--wait-for "$2"); shift 2 ;;
    --dry-run) dry=1; shift ;;
    *) echo "adaptive.sh: unknown option $1" >&2; exit 64 ;;
  esac
done
case "$stage" in baseline|after) ;; *) echo "adaptive.sh: --stage baseline|after" >&2; exit 64 ;; esac
axe="${VD_AXE:-$(find "$HOME/.npm/_npx" -path '*mobilebuildmcp/bundled/axe' -type f 2>/dev/null | head -1)}"
[ "$dry" = 1 ] || [ -x "$axe" ] || { echo "adaptive.sh: axe not found (set VD_AXE)" >&2; exit 69; }
lock="${APPLE_LOCK_BIN:-$HOME/.agent-collab-kit/current/bin/apple-lock}"
beta="${BETA_DEVELOPER_DIR:-/Applications/Xcode-beta.app/Contents/Developer}"
override="${VD_ADAPTIVE_OVERRIDE:-$(git -C "$PWD" rev-parse --show-toplevel 2>/dev/null)/.ui-review/adaptive-matrix.json}"

# One line per configuration: id \t capture \t simulator \t xcode \t display \t content_size
plan="$(node -e '
import(process.argv[1]).then(({ loadMatrix }) => {
  for (const c of loadMatrix({ override: process.argv[2] })) console.log([c.id, c.capture, c.simulator || "", c.xcode || "main", c.display || "", c.content_size || "large"].join("|"))
})' "$here/vd-adaptive.mjs" "$override")"

# The plan is read from fd 3: a command inside the loop that reads stdin (seen 26.10.2026 — after the first
# configuration the loop ended silently, the rest never captured) cannot swallow the remaining lines.
while IFS="|" read -r id capture sim xcode display csize <&3; do
  [ -n "$id" ] || continue
  if [ "${#only[@]}" -gt 0 ] && ! printf '%s\n' "${only[@]}" | grep -qx -- "$id"; then continue; fi
  if [ "$capture" != auto ] && ! { [ "$capture" = manual ] && [ "$manual" = 1 ]; }; then
    echo "adaptive.sh: $id — $capture (skipped; recorded as such)"; continue
  fi
  dev_env=(); [ "$xcode" = beta ] && dev_env=(DEVELOPER_DIR="$beta")
  disp=(); [ -n "$display" ] && disp=(--display "$display")
  out="$run/device-$stage-$id.png"
  if [ "$dry" = 1 ]; then
    echo "adaptive.sh: $id → $sim (${xcode}${display:+, display $display}, text $csize) → $out"; continue
  fi
  udid="$(env "${dev_env[@]+"${dev_env[@]}"}" xcrun simctl list devices available -j | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);for(const l of Object.values(j.devices))for(const d of l)if(d.name===process.argv[1]){console.log(d.udid);return}})' "$sim")"
  [ -n "$udid" ] || { echo "adaptive.sh: $id — simulator '$sim' not found; recorded as missing" >&2; continue; }
  # Booted by us → shut down by us afterwards; a simulator someone else had running is left running.
  was_booted="$(env "${dev_env[@]+"${dev_env[@]}"}" xcrun simctl list devices -j | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);for(const l of Object.values(j.devices))for(const d of l)if(d.udid===process.argv[1]){console.log(d.state==="Booted"?1:0);return}console.log(0)})' "$udid")"
  env "${dev_env[@]+"${dev_env[@]}"}" "$lock" xcrun simctl boot "$udid" 2>/dev/null || true
  env "${dev_env[@]+"${dev_env[@]}"}" "$lock" xcrun simctl ui "$udid" content_size "$csize"
  if env "${dev_env[@]+"${dev_env[@]}"}" UI_REVIEW_DEVICE="$sim" "$here/capture.sh" "$out" --install "${envs[@]+"${envs[@]}"}" "${waitfor[@]+"${waitfor[@]}"}" "${disp[@]+"${disp[@]}"}" >"$run/device-$stage-$id.log" 2>&1; then
    # A freshly booted simulator often refuses the first automation session ("Timed out creating the simulator
    # remote automation session", seen 16.10.2026): up to three attempts, 10 s apart.
    ok=0
    for attempt in 1 2 3; do
      if "$axe" describe-ui --udid "$udid" >"$run/device-$stage-$id.ax.json" 2>>"$run/device-$stage-$id.log" && [ -s "$run/device-$stage-$id.ax.json" ]; then ok=1; break; fi
      sleep 10
    done
    [ "$ok" = 1 ] || { rm -f "$run/device-$stage-$id.ax.json"; echo "adaptive.sh: $id — axe failed 3 times (see log)" >&2; }
    echo "adaptive.sh: $id captured"
  else
    echo "adaptive.sh: $id — capture failed (see device-$stage-$id.log)" >&2
  fi
  [ "$csize" = large ] || env "${dev_env[@]+"${dev_env[@]}"}" "$lock" xcrun simctl ui "$udid" content_size large || true
  [ "$was_booted" = 1 ] || env "${dev_env[@]+"${dev_env[@]}"}" "$lock" xcrun simctl shutdown "$udid" 2>/dev/null || true
done 3<<<"$plan"

[ "$dry" = 1 ] || node "$here/vd.mjs" adaptive-app "$run" --stage "$stage"
