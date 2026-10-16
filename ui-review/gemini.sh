#!/usr/bin/env bash
# Gemini stage of the Visual Design Studio workflow (skills/visual-design/SKILL.md).
#
#   ui-review/gemini.sh audit  RUN_DIR     # visual critique of baseline-*.png → RUN_DIR/audit-gemini.json
#   ui-review/gemini.sh refine RUN_DIR     # judge every concept with refinements ("X, but change it like this")
#                                          #   → RUN_DIR/refine-gemini.json (refine.schema.json, refine.prompt.md)
#
# Gemini runs as the agy custom agent `visual-critic` (gemini/agents/visual-critic.md): view_file,
# grep_search, find_by_name, list_dir — no shell, no write, no MCP. It sees images through view_file
# (probed 15.10.2026 on agy with gemini-3.8-flash-low: it read the text and colour of a PNG).
#
# The reply is parsed and validated by gemini-parse.mjs. A run that produces no valid JSON writes
# RUN_DIR/<stage>-gemini.failed with the reason; `vd.mjs merge-audit` and the preview report it as a failed source.
#
# Only run it when Gemini is in the composition (collab find_agents) — the skill checks that.
#
# Env:
#   VD_GEMINI_MODEL   model slug for agy; default: the registry's L2 rung `gemini-pro-low` (vd.mjs model) — the
#                     same rung Codex audits on; flash-medium (L1) ran the first pilot but took ~14 min and once
#                     returned an empty reply,
#                     checked against `agy models` — a registry id agy no longer lists is reported as drift
#                     (exit 69), never replaced silently.
#   VD_GEMINI_AGENT   agy agent (default: visual-critic). Until the kit is installed and visual-critic exists in
#                     ~/.gemini/config/agents/, `readonly-reviewer` is the read-only fallback: the same four
#                     read tools, but it inherits MCP (the collab tools) — the prompt forbids calling them.
#   VD_AGY            agy binary (default: agy on PATH); tests only.
#   VD_GEMINI_TIMEOUT print timeout, default 600s.
set -euo pipefail
shopt -s nullglob

here="$(cd "$(dirname "$0")" && pwd)"
stage="${1:-}"; run="${2:-}"
case "$stage" in audit|refine) ;; *) echo "usage: $0 audit|refine RUN_DIR" >&2; exit 64 ;; esac
[ -n "$run" ] || { echo "usage: $0 audit|refine RUN_DIR" >&2; exit 64; }
run="$(cd "$run" && pwd)"
repo="$(git -C "$PWD" rev-parse --show-toplevel 2>/dev/null || pwd)"
agy="${VD_AGY:-agy}"
failed="$run/$stage-gemini.failed"
rm -f "$failed" "$run/$stage-gemini.json"
die() { echo "gemini.sh: $2" | tee "$failed" >&2; exit "$1"; }

command -v "$agy" >/dev/null || die 69 "agy not found"
[ -f "$run/context.md" ] || { echo "gemini.sh: $run/context.md missing" >&2; exit 66; }
baselines=("$run"/baseline*.png)
[ "${#baselines[@]}" -gt 0 ] || { echo "gemini.sh: no baseline*.png in $run" >&2; exit 66; }

if [ -n "${VD_GEMINI_MODEL:-}" ]; then
  model="$VD_GEMINI_MODEL"
else
  model="$(node "$here/vd.mjs" model gemini-pro-low)" || die 69 "cannot resolve gemini-pro-low from the model registry"
fi
listed="$("$agy" models 2>/dev/null | awk '{print $1}')"
if ! printf '%s\n' "$listed" | grep -qx -- "$model"; then
  die 69 "model '$model' is not offered by agy (registry drift? agy lists: $(printf '%s\n' "$listed" | grep '^gemini' | tr '\n' ' ')) — set VD_GEMINI_MODEL or fix the registry"
fi
agent="${VD_GEMINI_AGENT:-visual-critic}"
case "$agent" in visual-critic|readonly-reviewer) ;; *) die 64 "VD_GEMINI_AGENT must be visual-critic or readonly-reviewer (both read-only), got '$agent'" ;; esac
echo "gemini.sh: model=$model agent=$agent" >&2

images=("${baselines[@]}")
if [ "$stage" = refine ]; then
  [ -f "$run/concepts.json" ] || { echo "gemini.sh: $run/concepts.json missing — run vd.mjs concepts-collect first" >&2; exit 66; }
  concept_images=("$run"/variant-*.png "$run"/concept-*.html.png "$run"/hybrid.png)
  [ "${#concept_images[@]}" -gt 0 ] || { echo "gemini.sh: no concept images in $run" >&2; exit 66; }
  images+=("${concept_images[@]}")
fi
image_list=""
for img in "${images[@]}"; do image_list+="- $img"$'\n'; done
schema_text="$(cat "$here/$stage.schema.json")"

if [ "$stage" = refine ]; then
  ids="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).concepts.map((c)=>c.id+"@v"+c.version+" ("+c.name+")").join(", "))' "$run/concepts.json")"
  context="(no project context file — rely on context.md)"
  [ -f "$run/.project-context.md" ] && context="$(cat "$run/.project-context.md")"
  prompt="$(python3 - "$here/refine.prompt.md" "$run" "$ids" "$image_list" "$model" "$context" <<'PY'
import sys
template, run, ids, images, model, context = sys.argv[1:7]
text = open(template, encoding='utf-8').read()
print(text.replace('{{RUN_DIR}}', run).replace('{{VARIANTS}}', ids).replace('{{IMAGES}}', images.rstrip())
          .replace('{{MODEL}}', model).replace('{{PROJECT_CONTEXT}}', context.rstrip()))
PY
)"
  prompt+="
Use only view_file, grep_search, find_by_name, list_dir.
Reply with ONLY one JSON object matching this JSON Schema, nothing else:
${schema_text}"
else
prompt="You are the visual design critic (Gemini) in a read-only audit of ONE app screen.
Open every screenshot below with view_file, then read $run/context.md (screen purpose, states, source files, MUST PRESERVE).
Screenshots (the state is the <state> part of baseline-<state>.png):
${image_list}
Audit: composition, visual hierarchy, typography, spacing and alignment, colour and contrast, iconography, visual density, how photography is presented, consistency between states, premium perception (hierarchy, restraint, polish — not a particular aesthetic). Severity is user impact (blocker/major/minor/nit; taste is nit). Evidence is required: name the region of the screenshot. A claim you cannot point to gets confidence low. Do not give an overall numeric score. Still images do not show motion — do not claim it.
Field model: ${model}. Finding ids G1, G2, …; axis is one of the schema's enum; files may be an empty list.
Do not call any MCP tool (collab or other): this audit uses only view_file, grep_search, find_by_name, list_dir.
Reply with ONLY one JSON object matching this JSON Schema, nothing else:
${schema_text}"
fi

raw="$run/$stage-gemini.raw.json"
set +e
( cd "$repo" && "$agy" --sandbox --agent "$agent" --add-dir "$run" --model "$model" \
    --output-format json --print-timeout "${VD_GEMINI_TIMEOUT:-600s}" -p "$prompt" </dev/null >"$raw" 2>"$run/$stage-gemini.log" )
rc=$?
set -e
[ "$rc" -eq 0 ] || die 75 "agy exited $rc: $(tail -3 "$run/$stage-gemini.log" | tr '\n' ' ')"

node "$here/gemini-parse.mjs" "$raw" "$run/$stage-gemini.json" "$failed" "$stage.schema.json"
