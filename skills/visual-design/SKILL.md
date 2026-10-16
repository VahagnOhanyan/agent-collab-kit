---
name: visual-design
description: Visual Design Studio — audit an existing app screen with several independent agents, generate rendered redesign concepts (Refined / Premium / Cinematic), let the owner compare and approve one (or a hybrid) through a collab approval, turn it into a machine-readable spec, implement it and validate the result against the concept. Use when the owner says "/visual-design <audit|concepts|preview|approve|combine|implement|validate|status|resume> …", "redesign <screen>", "сделай концепции для <экран>", "visual audit of <screen>". Builds on ui-review's scripts; for a quick 3–5 variant pass on one screen ui-review alone is enough.
---

# visual-design — audit → concepts → owner approves → spec → implement → validate

**One run = one screen.** A run lives in `.ui-review/<screen>/<YYYY-MM-DD>-<n>/` (the ui-review run directory, gitignored) with `state.json`. The stage graph, the outputs each stage must produce and the approval gate are kept by `vd.mjs`, not by this text: a stage marked done without its outputs, or anything past `approval` without a granted collab approval for the exact concept, version and artifact fingerprint, is refused.

Scripts — `$HOME/.agent-collab-kit/current/ui-review/`: `vd.mjs` (state, gate, preview, diff), `capture.sh` (simulator screenshot under apple-lock, + `.meta.json`, optional video), `codex.sh audit|concepts|evaluate|validate`, `gemini.sh audit`, `compare.sh`. `VD=$HOME/.agent-collab-kit/current/ui-review`. Everything project-specific comes from the trusted registry (`collab project --json` → `<registryDir>/<projectId>/ui-review.json` and `ui-review.md`) — read `ui-review.md` fully before the first stage; it says how to reach screen states, which simulator is safe to use, where the design system and the decisions log are.

**Hard gate.** No edit to production UI files before the `approval` stage is done. Silence, "looks nice", a question, an agent's recommendation or a finished concept is not approval. Approval is the owner running `collab approve <apr_id>` in their terminal.

## Commands

| Owner says | Do |
|---|---|
| `audit [<screen>]` | §0 → §1 → §2 (new run, or the open run of that screen) |
| `concepts <screen>` | §3 on the screen's latest run (audit must be done) |
| `preview [<run>]` | §4 — rebuild `preview.html`, `open` it |
| `approve <ID> [<run>]` | §5 |
| `combine part=ID,… [<run>]` | §4b — hybrid, then back to §4 |
| `implement <screen>` | §6 → §7 (only with the gate open) |
| `validate <screen>` | §8 |
| `status` | `node $VD/vd.mjs status` (all runs) or `status <run>` |
| `resume <run>` | `node $VD/vd.mjs next <run>` → continue at that stage; done stages are not repeated |
| `cancel <run> <reason>` | `node $VD/vd.mjs cancel <run> <reason>` |

Mark every stage: `vd.mjs mark <run> <stage> running` before, `done` after (it checks outputs), `failed --note "<why>"` on failure. Report to the owner twice: route + cost before, result at the end.

## Roles — logical, routed by the composition, not by name

| Role | Default holder | Fallback when absent |
|---|---|---|
| Visual design critic (screenshots) | Gemini, `gemini.sh audit` — only if `find_agents` shows it in the composition | Codex audit covers the visual lens; say "Gemini not in the composition" in the report |
| UX & design-system architect, consolidation, HTML prototypes, spec | the lead session (Claude) | — |
| Implementation auditor (SwiftUI/source) and image renderer | Codex: `codex.sh audit` (review rung `sol`), `codex.sh concepts` (render rung `astra`) | No Codex → HTML prototypes only; say so |
| Validation reviewer | Codex `codex.sh validate` + the lead's own reading | the lead alone; say so |

Model rungs come from the registry (`vd.mjs model <ref>`, i.e. `collab models`); never type a model id from memory. **Cost before every paid stage:** `codex.sh concepts` and `evaluate` run on the render rung — one concepts+evaluate pass ≈ half a ChatGPT Plus 5-hour window. Check the Codex remaining limit first (the vendor adapter says where), state the cost and wait for consent. Gemini quota exhaustion (`RESOURCE_EXHAUSTED`) → the source is recorded as failed, continue with the rest.

## 0. Scope and inventory
- Screen → root view files and entry point; nobody else editing them (`git status`, recent `git log`, live collab claims) — a live claim or uncommitted foreign work on those files: tell the owner before capture, it shows in the screenshots.
- Inventory: `.ui-review/inventory.json` (schema `inventory.schema.json`, `vd.mjs check-json .ui-review/inventory.json inventory.schema.json`). Build it with an `Explore` subagent on the cheap rung: entry point `file:line`, navigation path, deterministic test data (fixtures / seeded dev user — never the owner's private content), devices, orientations, components, and per state: launch env, steps, masks for dynamic regions, and `capturable: auto|manual|unreachable`. A SwiftUI `View` is not a screen; list only states a user reaches.
- `vd.mjs init <screen>` → run directory.

**Devices.** Every device class in the inventory is a requirement, not a nice-to-have: capture it (§1), list it under "Devices" in `context.md` so every concept says how it adapts (`ADAPTIVE:` lines), cover it in `spec.json` `layout.responsive`, and capture it again in §8. Foldables (e.g. iPhone Duo): one capture per display (`capture.sh --display <screen ID>`; `simctl io <udid> enumerate` lists them); the unfolded state can only be set in the simulator window, so ask the owner for it. Adapt to available space, never to a device name. The rules for foldables are Apple's HIG «Designing for iPhone Duo», condensed with their API consequences in `docs/visual-design.md` («Складные телефоны»); implementation follows the `swiftui-iphone-duo` skill if installed. Put the rules that bind the screen into `context.md` so every agent judges against them.

## 1. Capture → `baseline-<state>.png` (+ `.meta.json`)
`$VD/capture.sh <run>/baseline-<state>.png --env K=V … [--wait-for REGEX] [--record SECONDS]` per `auto` state. It takes the machine lock itself; if the lock is busy, say who holds it (`/tmp/apple-dev.lock.owner`) before waiting. States that need a tap or drag: drive the simulator (MCP simulator tools or the project's automation), then `capture.sh … --no-launch`; for `manual` states ask the owner and say they were reached by hand. Read every PNG — a login screen or a spinner is not the state. `vd.mjs mark <run> capture done`.

## 2. Audit — independent sources, then one list
1. Write `context.md` (same sections as ui-review step 2; cite files; MUST PRESERVE / CAN CHANGE).
2. In parallel, independently: `codex.sh audit <run>` (background) · `gemini.sh audit <run>` (background, if in composition) · your own UX/design-system audit → `audit-claude.json` (schema `audit.schema.json`: user journeys, navigation consistency, component hierarchy, sheets/overlays/transitions, design-system weaknesses). Do not read the others before writing yours.
3. `vd.mjs merge-audit <run>` → `audit.json` (`VD-xx`, source kept, failed/skipped sources recorded). Then consolidate in chat: duplicates across sources, contradictions, false positives you checked against code — refute before you relay. No overall score; the rubric axes are in the schema. `mark audit done`.

## 3. Concepts — real visual artifacts
1. After consent: `codex.sh concepts <run>` → `explore.json` + `variant-A|B|C.png` (Refined / Premium / Cinematic). `image_tool: NONE` or a missing PNG → say which concept has no render; never call a description a mockup.
2. Your HTML prototype per concept → `concept-<ID>.html`: one self-contained file at the device's point size (`ui-review.json` device; e.g. 440×956), using the project's real token values (the design-tokens file `ui-review.md` names), the real copy and the baseline's data. Exact layout, not decoration: every control has the function it has in the app. `vd.mjs render-html <run> --width <pt> --height <pt>` → `concept-<ID>.html.png` (headless Chrome). Put the whole layout in `body{position:relative;width:<pt>px;height:<pt>px;overflow:hidden}`: headless Chrome's window is wider than a phone, and absolutely positioned elements otherwise anchor to the window and spill out. Read each PNG.
3. `concepts-meta.json` (optional): per ID `name`, `direction`, `changes`, `preserved`, `behaviour_changes` (anything that changes what a gesture does or where navigation leads — approved separately), and `_parts` (the hybrid parts, default typography/color/cards/sheet/overlays/motion).
4. `vd.mjs concepts-collect <run>` → `concepts.json`; a concept whose files changed gets a new version. `mark concepts done`.

## 4. Review — the owner compares
`codex.sh evaluate <run>` (render rung; the cost was named in §3) → `evaluate.json` (+ `hybrid.png`). Your critique → `claude-critique.md` (agree/disagree with Codex and why, for THIS codebase). `vd.mjs preview <run>` → `preview.html`, `open` it: current vs concepts per state, Codex render / HTML prototype / its PNG, zoom, findings with severity filter, scores, and a picker that produces the command to paste back. The page writes nothing. `mark review done`.

**4b. Hybrid.** `vd.mjs combine <run> typography=A,cards=B,sheet=C` → `merge-H.json` + warnings (behaviour changes dragged in, mixed scales). Write `concept-H.html` as ONE coherent design resolving those warnings (not a collage), render it, `concepts-collect`, rebuild the preview, `mark review done` again.

## 5. Approval — STOP
Show the owner (their language): the preview, each concept in one line, the score table, Codex's and your position, behaviour changes needing separate approval, implementation impact (files, tokens, components, risk). Ask for exactly one of: approve <ID> · combine … · another iteration (with what) · reject all. Then stop.
When they choose: `vd.mjs approval-request <run> <ID>` prints the action summary → collab `request_user_approval` with `action` = that summary **verbatim**, the run path in `details` and the cost in `cost_estimate` → `vd.mjs approval-link <run> <apr_id>` → tell the owner: `collab approve <apr_id>`. Their words go to `vd.mjs feedback <run> "<verbatim>"`. `vd.mjs mark <run> approval done` succeeds only once it is granted; changing the concept's files afterwards closes the gate again (new version, new approval).

## 6. Spec → `spec.json`
From the approved concept: tokens (each an existing design-system token or `new: true` with a reason — no literals), components (reuse / modify / new with files), layout, safe area, responsive rules (small/large phones, Dynamic Type, long localized text), interactions (each `unchanged_from_today` or listed in `behaviour_changes`), motion (token, duration, curve, Reduce Motion), accessibility, assets. Extend the project's design system; never start a competing one. `vd.mjs check-json <run>/spec.json spec.schema.json`; `mark spec done` (refused if the spec names another concept or version).

## 7. Implement — only with the gate open
`vd.mjs check-approval <run>` must print `open` immediately before the first edit. Then the project's own procedure for app code: plan (the project's plan rules; this is user-facing code — heavy class where the project says so), a collab task with `approval_id`, `claim_task`/`claim_files`, branch/worktree only if the project's rules allow, one writer per shared component or token file (serialize, don't parallelize, anything touching central tokens), the project's implementer subagent if it has one. Business logic, navigation and public interfaces stay unless the spec lists an approved change. Commit only on request. `mark implement done`.

## 8. Validate — bounded loop
`vd.mjs mark <run> validate running` (attempt counter; a 4th attempt is refused — escalate instead).
1. Rebuild per the project; capture the same states with the same flags → `after-<state>.png`.
2. `vd.mjs diff <run> <state> --concept <ID> --inventory .ui-review/inventory.json` → `pixels-<state>.json` + diff images (masked; a signal, not a verdict).
3. `codex.sh validate <run> <ID>` → `validate-codex.json`; read concept vs after yourself; write `validate.json` (schema `validate.schema.json`): per state, mismatches classified layout / typography / spacing / missing_element / color / asset / dynamic_content / rendering_artifact / interaction / motion / accessibility, each with the responsible component.
4. Interaction and motion: drive sheet expand/collapse, drags, transitions, modal present/dismiss, album scroll, media switching, interruption and rapid repeats; record (`capture.sh --record`) where motion matters. Timing and frame pacing claims need a measurement (the project's UI-motion tests, Instruments) — never infer them from stills; otherwise list them as not verified.
5. Accessibility: contrast, Dynamic Type (largest sizes), hit targets, VoiceOver labels, Reduce Motion, small and large devices.
6. `vd.mjs validate-gate <run>`: pass → `mark validate done`; fail → fix only the named components, rebuild, re-run from step 1. After 3 attempts: stop, report what still fails and why.
7. The project's own gates and targeted tests (its verify procedure); independent `verifier` subagent.

## 9. Report → `report.md`
What was verified by evidence (which states, which tests ran, which did not), what is approximate (mockup vs native rendering), what was not verified (motion timing without a measurement, devices not tried, manual states), sources that failed. `mark report done`. Only what the owner approved goes to the project's decisions log (path from `ui-review.md`).

## Other projects
Nothing here names a project. A new app needs: its registry `ui-review.json` (+ `ui-review.md`: how to reach states, safe simulator, design tokens path, decisions log), and an inventory built in §0. Non-simulator platforms: the owner supplies screenshots (§1, §8); every other stage is unchanged.
