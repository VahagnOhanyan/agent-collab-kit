---
name: visual-design
description: Visual Design Studio — audit an existing app screen with several independent agents, generate rendered redesign concepts, let the owner compare and approve one (or a hybrid) through a collab approval, turn it into a machine-readable spec, implement it and validate the result against the concept. Tournament mode — Claude, Codex and Gemini each redesign the screen independently, render it through one shared pipeline, review each other and refine their own concept — for one screen, a group or the entire app, with an app-wide dashboard and a design consistency pass. Use when the owner says "/visual-design <audit|concepts|tournament|preview|approve|hybrid|combine|implement|validate|status|resume|dashboard|consistency> …", "redesign <screen>", "сделай концепции для <экран>", "visual audit of <screen>", "design tournament". Builds on ui-review's scripts; for a quick 3–5 variant pass on one screen ui-review alone is enough.
---

# visual-design — audit → concepts → owner approves → spec → implement → validate

**One run = one screen.** A run lives in `.ui-review/<screen>/<YYYY-MM-DD>-<n>/` (the ui-review run directory, gitignored) with `state.json`. The stage graph, the outputs each stage must produce and the approval gate are kept by `vd.mjs`, not by this text: a stage marked done without its outputs, or anything past `approval` without a granted collab approval for the exact concept, version and artifact fingerprint, is refused.

Scripts — `$HOME/.agent-collab-kit/current/ui-review/`: `vd.mjs` (state, gate, preview, diff), `capture.sh` (simulator screenshot under apple-lock, + `.meta.json`, optional video), `codex.sh audit|concepts|evaluate|refine|validate`, `gemini.sh audit|refine`, `compare.sh`, `tournament.sh compete|review|refine|hybrid` (§T). `VD=$HOME/.agent-collab-kit/current/ui-review`. Everything project-specific comes from the trusted registry (`collab project --json` → `<registryDir>/<projectId>/ui-review.json` and `ui-review.md`) — read `ui-review.md` fully before the first stage; it says how to reach screen states, which simulator is safe to use, where the design system and the decisions log are.

**Hard gate.** No edit to production UI files before the `approval` stage is done. Silence, "looks nice", a question, an agent's recommendation or a finished concept is not approval. Approval is the owner running `collab approve <apr_id>` in their terminal.

## Commands

| Owner says | Do |
|---|---|
| `audit [<screen>]` | §0 → §1 → §2 (new run, or the open run of that screen) |
| `concepts <screen>` | §3 on the screen's latest run (audit must be done) |
| `preview [<run>]` | §4 — rebuild `preview.html`, `open` it |
| `approve <ID> [<run>]` | §5 |
| `combine part=ID,… [<run>]` | §4b — hybrid, then back to §4 |
| `refine-accept <ID> <src:N,…>|- [<run>]` | §4c — accept critics' refinements into a concept, then back to §4 |
| `implement <screen>` | §6 (spec + the one approval) → §7 (only with the gate open) |
| `validate <screen>` | §8 |
| `status` | `node $VD/vd.mjs status` (all runs) or `status <run>` |
| `resume <run>` | `node $VD/vd.mjs next <run>` → continue at that stage; done stages are not repeated |
| `cancel <run> <reason>` | `node $VD/vd.mjs cancel <run> <reason>` |
| `tournament --scope <screen>` | §T on one screen (or `a,b,c` — a series of those screens) |
| `tournament --scope entire-app` | §T0 series plan + estimate → STOP for consent → batches |
| `tournament-next <series>` / `status <series>` | `vd.mjs tournament-next|tournament-status <series>` |
| `hybrid <screen|run> [--author A]` | §T5 (after `combine`) |
| `pick <run> <agent> <round>` | show that competitor's other round (`vd.mjs pick`) — then back to §4/§5 |
| `revise <run> "<why>"` | another refinement round, only with the owner's words: `vd.mjs request-round <run> 2 "<words>"` |
| `revoke <run> <reason>` | `vd.mjs approval-revoke` (before implementation only) |
| `dashboard` | `vd.mjs dashboard` → `open .ui-review/dashboard.html` |
| `consistency` | §T7 |

## Activation policy
`node $VD/vd.mjs policy` → MANUAL · **SUGGEST (default)** · AUTO, from `VD_ACTIVATION` or the project's `ui-review.json` `"visual_design": {"activation": "…"}`. MANUAL: only an explicit command. SUGGEST: when a task is visual (a screen looks wrong, "make it nicer", a redesign request) offer `/visual-design` in one line and do not start it. AUTO: start capture + audit for a visual task on your own; paid concept stages still need the cost named and accepted. In every policy nothing past `approval` happens without the owner's `collab approve`.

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

**Devices.** Every device class in the inventory is a requirement, not a nice-to-have: capture it (§1), list it under "Devices" in `context.md` (in a tournament concepts only name their adaptive risk; the chosen one is adapted afterwards), cover it in `spec.json` `layout.responsive`, and capture it again in §8. Foldables (e.g. iPhone Duo): one capture per display (`capture.sh --display <screen ID>`; `simctl io <udid> enumerate` lists them); the unfolded state can only be set in the simulator window, so ask the owner for it. Adapt to available space, never to a device name. The rules for foldables are Apple's HIG «Designing for iPhone Duo», condensed with their API consequences in `docs/visual-design.md` («Складные телефоны»); implementation follows the `swiftui-iphone-duo` skill if installed. Put the rules that bind the screen into `context.md` so every agent judges against them.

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

Critics also judge every concept **with refinements** — the owner wants "X, but not as drawn: change it like this", not bare scores: `gemini.sh refine <run>` (Gemini in the composition; `visual-critic`, rung `gemini-pro-low`; ask about the owner's Google quota first) and `codex.sh refine <run>` (review rung `sol`, it only reads images) → `refine-gemini.json` / `refine-codex.json` (`refine.schema.json`): per concept `verdict` keep/refine/drop, `keep[]`, `refinements[]` (element, change, why, audit `finding_ids`, `behaviour_change`), scores; plus `pick` = base + refinements + `borrow[]`. A failed critic leaves `refine-<src>.failed`, shown as failed. The preview lists them under each concept, numbered, with checkboxes that build the accept command.

**4c. Accepting refinements.** `vd.mjs refine-accept <run> <ID> gemini:2,codex:p1` (`src:N` — N-th refinement for that concept, `src:pN` — of the critic's pick, only if the pick is that concept; `-` clears) → `refinements-accepted.json`; `concepts-collect` adds them to the concept's `changes` as `REFINE (<src>): …` (behaviour ones also to `behaviour_changes`), so the concept gets a new version and the owner approves it *with* the refinements. The image is not redrawn — say so; redraw (`concept-<ID>.html` v2) when a refinement changes the picture materially. Rebuild the preview, show it again, `mark review done`.

**4b. Hybrid.** `vd.mjs combine <run> typography=A,cards=B,sheet=C` → `merge-H.json` + warnings (behaviour changes dragged in, mixed scales). Write `concept-H.html` as ONE coherent design resolving those warnings (not a collage), render it, `concepts-collect`, rebuild the preview, `mark review done` again.

## 5. Approval — STOP
Show the owner (their language): the preview, each concept in one line, the score table, Codex's and your position, behaviour changes needing separate approval, implementation impact (files, tokens, components, risk). Ask for exactly one of: approve <ID> · combine … · another iteration (with what) · reject all. Then stop.
When they choose: `vd.mjs choose <run> <ID> "<owner's words verbatim>"` records the choice — not a grant — and their words also go to `vd.mjs feedback <run> "<verbatim>"`. Then §6 writes the spec for exactly that concept, and ONE approval covers both (§6, end).

## 6. Spec → `spec.json`
From the approved concept: tokens (each an existing design-system token or `new: true` with a reason — no literals), components (reuse / modify / new with files), layout, safe area, responsive rules (small/large phones, Dynamic Type, long localized text), interactions (each `unchanged_from_today` or listed in `behaviour_changes`), motion (token, duration, curve, Reduce Motion), accessibility, assets. Extend the project's design system; never start a competing one. `vd.mjs check-json <run>/spec.json spec.schema.json`; `mark spec done` (refused if the spec names another concept or version).
**The one approval — STOP.** `vd.mjs approval-request <run>` prints the action summary — it names the chosen concept's full artifact fingerprint and spec.json's sha256 → collab `request_user_approval` with `action` = that summary **verbatim**, the run path and what the spec adds beyond the picture (navigation, behaviour, new components, new tokens) in `details`, the cost in `cost_estimate` → `vd.mjs approval-link <run> <apr_id>` → tell the owner: `collab approve <apr_id>`. `vd.mjs mark <run> approval done` succeeds only once it is granted; any change of the concept or the spec afterwards closes the gate again. `vd.mjs approval-revoke <run> "<owner's words>"` (before implementation) writes the grant into the revocation journal outside the repository (`~/.agent-collab-kit/vd-revocations.jsonl`); a revoked grant never opens the gate again, whatever the run's `state.json` says.

## 7. Implement — only with the gate open
Design knowledge for implementation: `vd.mjs skills select --stage implement --domains <the screen's domains>,prototyping[,performance]` names the installed skills to activate (and the implementer subagent's prompt names them too); the project's design system wins over every skill.

`vd.mjs check-approval <run>` must print `open` immediately before the first edit; `mark implement running` refuses without it. Then the project's own procedure for app code: plan (the project's plan rules; this is user-facing code — heavy class where the project says so), a collab task with `approval_id`, `claim_task`/`claim_files`, branch/worktree only if the project's rules allow, one writer per shared component or token file (serialize, don't parallelize, anything touching central tokens), the project's implementer subagent if it has one. Business logic, navigation and public interfaces stay unless the spec lists an approved change. Commit only on request. `mark implement done`.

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

## T. Tournament — several competitors, one screen
`vd.mjs init <screen> --mode tournament`. Stages: capture → **brief → compete → crossreview → refine** → review → approval → spec → implement → validate → report; everything from `review` on is §4–§9 unchanged (same gate, same spec, same validation). Competitors are the vendors in the composition (`find_agents`) that `tournament.sh` can launch: `claude`, `codex`, `gemini`. All compete on the L2 rung (`opus`, `sol`, `gemini-pro-low`), all as **complete designers** — no "Claude architects, Codex implements" here. A competitor not in the composition is left out of `--competitors` and reported as such; never replaced by another vendor or model.

**Cost before launch.** Per screen each competitor makes 3 calls (compete, review, refine) = 9 calls; a hybrid adds 1 + 2 reviews, an extra round 6. Check the Codex limit (the vendor adapter says where) and ask about the owner's Google quota for Gemini; name both, wait for consent.

**T1. Brief.** Capture (§1). Write `context.md` (§2.1) and, once per app, `.ui-review/design-brief.md`: the product's design language and tokens (from the design system the project notes name), the platform, the devices, and the non-negotiables — preserve functionality, business logic, navigation, critical interaction semantics, accessibility, supported devices. It constrains; it does not prescribe an aesthetic. `vd.mjs brief <run> --design-brief .ui-review/design-brief.md --device "<name>:<W>x<H>" [--device …] --competitors claude,codex,gemini` copies baselines + both texts into `brief/` and fingerprints them; every participant records that fingerprint, a changed brief stops the next begin, and once a phase began the brief is locked. `mark brief done`.
The brief also carries the **design-skill package** (`docs/design-skills.md`): `--domains auto` (default; the screen's domains from the inventory, `vd.mjs skills domains <screen>`) or `--domains maps,sheets,…` or `none`. Baseline skills (SwiftUI, typography, accessibility) are always in; specialised ones (maps, photography, sheets, liquid-glass, motion, gestures, foldables) only for their domains; duplicates are dropped by the registry. The package is inside the fingerprint, so every competitor reads the same guidance; each reply names what it relied on in `skills_used`, and `tournament.json` keeps per participant `skills.declared / unknown / read_in_log`. A missing cache → `vd.mjs skills sync` first.

**Adaptive is mandatory** (owner decision 26.10.2026, reverses 16.10.2026 "style first, adaptation after"; `docs/adaptive-ui.md`). The brief carries the device matrix (`--matrix default|FILE|none`; kit `adaptive/matrix.json` + project `.ui-review/adaptive-matrix.json`, `vd.mjs device-matrix`); `--matrix none` needs `--adaptive-waiver "<the owner's words>"`. Every concept must fill `adaptive` (main/compact/expanded layouts, rearrangement rules, type scaling, sheet, navigation, safe area, state preservation, foldable, one entry per configuration) and its ONE HTML adapts through the `--vd-*` CSS variables: it is rendered and measured at EVERY configuration (concept.<config>.png + .layout.json) — a single static frame is not accepted. Cross-review scores the adaptive axes and lists `adaptive_issues` with the configuration id. The verdict (`adaptive/<ID>.json`, `adaptive_note`) is part of the concept and of the approval text; `choose` and `approval-request` refuse a failing concept unless the owner accepts exceptions (`vd.mjs adaptive-accept RUN ID config/check… "<words>"`). The tournament skill package carries the adaptive and foldables domains again. Before the tournament, check the app as it is: `$VD/adaptive.sh <run> --stage baseline --env …` (simulators under the lock; `manual` configurations only after the owner prepares them, `--include-manual`); after implementation the same with `--stage after` (§8). Report simulator evidence as simulator evidence.

**T2. Compete (independent).** In parallel, in the background: `$VD/tournament.sh compete <agent> <run>` for each competitor. Each runs read-only (Codex sandbox, Claude with Read/Grep/Glob and no MCP/settings, Gemini as `visual-critic`), writes nothing, and its reply (analysis, full specification, ONE self-contained HTML render) is validated, rendered by the shared headless Chrome at every brief device and **sealed outside the repository**. `vd.mjs collect <run> compete-r0` moves results in only when every competitor is finished, failed or `mark-unavailable <run> compete-r0 <agent> "<reason>"`; a failed one may be retried once. Read every `competitors/<agent>/r0/concept.html.png` before going on — a broken render is a failed concept, say so. An **isolation** hit (a first-round log naming another competitor's files, another run or another staging dir) is reported to the owner with the concept; it is a sealing-and-scan guarantee, not a sandbox. `mark compete done` needs two concepts.

**T3. Cross-review.** `vd.mjs matrix <run>` — every competitor reviews every other one, never itself. `tournament.sh review <agent> <run>` ×N in parallel → `collect <run> review-r0` → `reviews/<reviewer>-on-<author>.r0.json` (strengths with reasons, weaknesses/regressions/accessibility with evidence and severity, concrete improvements with priority, 12 scores, confidence). `mark crossreview done`.

**T4. Refine.** `tournament.sh refine <agent> <run>` ×N → `collect <run> refine-r1` → `competitors/<agent>/r1/` with `response.adopted/rejected/change_summary`; r0 stays, the letter shows r1 as a new version (`pick <run> <agent> r0` shows r0 again). One round by default; another only with the owner's words (`request-round <run> 2 "<words>"` → review-r1 → refine-r2; at most 3). `mark refine done`. Then §4: `vd.mjs preview <run>` (rounds side by side, the review matrix, responses, isolation warnings, device switch) and the dashboard; §5 approval as always.

**T5. Hybrid.** The owner names parts ("Gemini's layout, Claude's typography and motion, Codex's cards") → `vd.mjs combine <run> layout=G,typography=C,motion=C,cards=X` → `vd.mjs hybrid-request <run> <author> "<owner's words>"` (author: the competitor the owner names, else the one whose part is the layout) → `tournament.sh hybrid <author> <run>` → `collect <run> hybrid-h1` → `tournament.sh review <agent> <run> --phase review-h1` for every other competitor → `collect <run> review-h1` → preview, §5. The hybrid is one coherent design; what could not be kept is in its `change_summary`. Letters: C = Claude, X = Codex, G = Gemini, H = hybrid.

**T0. Series — several screens or the entire app.** Inventory first (§0): for the entire app an `Explore` subagent on the cheap rung maps every reachable screen, modal, sheet and significant state into `.ui-review/inventory.json`. `vd.mjs tournament-plan --scope entire-app [--batch 3]` writes `.ui-review/tournaments/<id>.json` — screens with a capturable state, batches, calls per vendor, time (measured from earlier tournaments where they exist) — and launches nothing. **Stop: show the estimate, wait for the owner's go.** Then per batch: `vd.mjs tournament-next <id>` creates the batch's tournament runs; run T1–T4 for each (competitors of different screens may run concurrently, one capture at a time under the machine lock); report the batch, ask before the next one. `tournament-status`, `tournament-cancel <id> <reason>`. Never start a series on installation or on your own.

**T7. Consistency.** Once several screens are approved (or requested: `--pending`): `vd.mjs consistency` → `.ui-review/consistency.{json,md}` — same role drawn differently across screens, new tokens, screens without machine-readable tokens. Propose harmonisation to the owner; a change to an approved concept is a new version and a new approval, never a silent override. Before implementation, the approved specs extend ONE design system (§6).

## Other projects
Nothing here names a project. A new app needs: its registry `ui-review.json` (+ `ui-review.md`: how to reach states, safe simulator, design tokens path, decisions log), and an inventory built in §0. Non-simulator platforms: the owner supplies screenshots (§1, §8); every other stage is unchanged.
