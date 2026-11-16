---
name: architecture
description: Architecture rehabilitation pipeline — audit a repository's architecture from the audits, plans and decisions it already has, keep a dependency-aware roadmap, and carry it out one small verified improvement at a time (plan → independent plan review → isolated worktree → checks → independent code review → repair → integrate → next task), with state that survives any session. Use when the owner says "/architecture <init|audit|plan|run|status|pause|resume|report>", "оздоровление архитектуры", "architecture rehabilitation", "continue the architecture roadmap", or asks to consolidate duplicated logic across a codebase as a programme rather than one fix. Never starts on its own, and `run` is only ever the owner's word. ALSO the heavy design-first protocol for ONE task (engine, role panel, guardians on slices) — ONLY when the owner asks for it by name for that task ("/architecture design <task>"); it is not the default since 16.11.2026: the default way to design is the rule development.md (plan page, blind second shape, experts, eight-point score) and references/skills.md. Read references/design.md only when the owner asked for the protocol.
---

# architecture — audit → roadmap → small verified improvements, resumable

**The engine keeps the state; this text only says what to do at each step.** `ARCH=$HOME/.agent-collab-kit/current/architecture/arch.mjs`, always called as `node $ARCH <command>` (a path in the variable, not a command line — zsh does not split it), from anywhere inside the repository. One repository has one pipeline, stored in `<git-common-dir>/architecture-pipeline/` (never tracked, shared by all worktrees): `state.json`, `events.jsonl`, `evidence/`.

What the engine does itself, so that nobody's word is needed for it: it **runs the checks**, **runs the reviewer** (`codex exec -s read-only`, model from `collab models` by the task's level) and **integrates**. A stage changes only on a record the engine made, bound to the commit it saw; a commit after a check or a review voids both. You cannot mark a test passed or a review approved — and you must not try to get the same effect by editing the state, the config or the evidence by hand. If the engine refuses, the refusal is the result: report it.

Honest boundary: the engine is a process with the owner's rights, like the journal — it does not stop someone who edits its files. What it removes is the *accidental* and the *convenient* false "done".

## Commands

| Owner says | Do |
|---|---|
| `init` | §0 |
| `audit` | §1 — reads, measures, records findings. Changes no code |
| `plan` | §2 — roadmap from the findings, then the independent roadmap review |
| `run [supervised\|autonomous]` | §3 — the loop. **Only on the owner's explicit word, every time** |
| `status` | `node $ARCH status` — stages, what runs, what waits for the owner |
| `pause [reason]` | `node $ARCH pause --reason "…"` — nothing new is handed out; work in flight stays at its stage |
| `resume` | `node $ARCH resume` → continue §3 at whatever `next` says. Done stages are not repeated |
| `report` | `node $ARCH report` — verified improvements (with their evidence), remaining work, metrics, assessment |
| `spec [<feature>]` / "что проверено", "сценарии" | `node $ARCH spec status` — features, use cases and their ticks (`references/spec.md`). The owner sees the same in the panel: `collab ui` → «Сценарии»; progress of the run → «Архитектура» |
| `design <task>` — **only on the owner's word for this task**; the default design process is the `development` skill (`rules/development.md` in short) | **Read `references/design.md`** — architecture first for one task: `node $ARCH design classify` → `design next` loop. Needs no roadmap, no `init` and no owner's `run`: it is part of doing a task, not a programme |
| a feature's whole lifecycle — its documentation package, stages, reconciliation | `feature-lifecycle` skill (`node $ARCH feature …`): the card links this skill's specification and designs, it never replaces them |
| "проверь сценарий <id>" | `node $ARCH usecase verify <id>` (runs its test). By hand it is the owner's: give them `node $ARCH usecase verify <id> --manual --note "…"` (asks to type the id) |
| "убери устаревшие документы" | `node $ARCH sources archive --list`, show it; the move is the owner's: `node $ARCH sources archive` (asks to type `archive`; nothing is deleted, `sources unarchive` brings it back) |

Owner-only, at their own terminal (the engine refuses an agent's shell and asks for a word typed back): `node $ARCH design approve|except|unblock <id>`, `node $ARCH approve <task>`, `node $ARCH unblock <task>` (or `unblock roadmap`), **a second `run` while one is open** (it is a new budget and lifts any hold), and `init --config <other file>` on a live pipeline. Give the owner the complete command line and say what it will ask them to type (the task id; `roadmap`; `run`; `config`); never work around it.

## §0 init

1. `collab project --json` (if the project is connected). Read `<registryDir>/<projectId>/architecture.md` fully if it exists — it says where this project's audits and decisions live, which checks are its own, and what it has decided about worktrees and integration.
2. Config: a connected project's is `<registryDir>/<projectId>/architecture.json`, installed by the owner — `node $ARCH init --config <that path>`. If it does not exist, **draft** one (fields: `architecture/arch-lib.mjs`, `DEFAULT_CONFIG`) from the project's own gates — its CI workflows, test scripts, ratchet baselines as `metrics`, where its audits live as `sources` — show it to the owner, and give them one command: `collab notes install architecture.json <draft>`. The `checks` are commands that will run with the owner's rights on every task; that is why you do not install them yourself. A repository that is not connected: `node $ARCH init` writes a default config into the state directory — say plainly that such a config is not owner-installed.
3. `node $ARCH status`. Nothing else happens at init.

## §1 audit — incremental, from what already exists

Read `references/audit.md` first. In short:

1. `node $ARCH audit` → `to_read` (sources that are new or changed since they were last digested), `stale_findings` (recorded findings whose code changed since they were verified), the measured metrics. **Unchanged, digested sources are not read again.**
2. Sources → findings. Reading is reconnaissance: a read-only scout on a cheap model per group of documents, returning findings with ids as the document writes them, `file:line`, and the document's own status. Not the lead's context.
3. **Every finding is checked against the code as it is now** before it is recorded `open`: a strong model (this is judgement), or the `adversarial-audit` skill for a batch — one agent per finding, tasked with refuting it. A finding the code no longer supports is `fixed` or `outdated`, not dropped: the roadmap must show what earlier work already closed.
4. What no document names: `node $ARCH dupes '<glob>'…` for consolidation candidates (`references/consolidation.md`), and the project's own gates and ratchets for the rest. New findings get the same check as old ones.
5. `node $ARCH findings --file <json>` — `{ findings: [{ id, title, kind, severity, status, source, source_ref, evidence: ["file:line"], note }], digested_sources: [{ path, hash }] }` with the `hash` that `audit` gave for that path in `source_hashes` — a document that changed after it was read is refused, not marked read. `open` without `evidence` is refused; use `unverified` (a task cannot be planned on it).
6. **Write down what you learned, in the same pass** — read `references/spec.md`. For each feature whose code you read: its specification (`docs/spec/<feature>.json`: rules of how it works now, each with its place in the code; use cases with their steps and expected result), validated and rendered with `node $ARCH spec check`; and a verdict on every document you read (`current` / `superseded` / `obsolete`, with the features it is about) with `node $ARCH sources --file <json>`. What is still true in an obsolete document goes into the spec before the verdict.
7. Report to the owner: what earlier audits found, what is already done, what is outdated, what is new, the baseline numbers, which features now have a specification and how many of their use cases are verified, and which documents are ready for the archive (`node $ARCH sources archive --list`). No code was changed.

## §2 plan — the roadmap

1. From the `open` findings, write tasks. A task is **the smallest change that is valuable on its own and verifiable on its own**: one owner established, one cycle cut, one duplicated rule consolidated. Fields: `id, title, kind, level (L0–L3), risk_class (none|destructive|data|security|production|financial), findings[], depends_on[], files[] (what it may change — this is what keeps parallel tasks apart), acceptance[], checks[] (names from the config) and/or extra_checks[{name, argv}], value 1–5, effort 1–5`. A `consolidation` or `scatter` task also names `consolidation: { owner, removed[], consumers[] }` — the engine greps the code for `removed` when the task is checked. `files` are binding: the engine fails the checks of a task whose commits touch anything outside them. Once a task is past `pending` its definition is fixed — changed work is a new id.
2. Order by what stands on what: `depends_on` puts foundations first; within that, high value at low risk. The project's decisions (ADRs) are constraints, not suggestions — a task that contradicts one is not written, it is raised with the owner. Keep the reason a past decision was made next to the task that touches it.
3. Not on the roadmap: rewrites, abstractions "for later", merging things that only look alike, a module split whose test gain was not measured. Simplicity, cohesion, one owner, one source of truth — where it pays.
4. `node $ARCH roadmap --file <json>` (add `"author": "<vendor>/<model>"`), then `node $ARCH review-roadmap`. `changes_requested` → fix the roadmap for **all** findings at once, record it again, one more review. The roadmap's review belongs to its content: any later edit voids it and stops task work until it is reviewed again.
5. Show the owner the roadmap (`node $ARCH report`) and the price of running it (number of tasks × reviews, machine time of the checks). Stop. `run` is theirs to say.

## §3 run — the loop

`node $ARCH run [--mode supervised|autonomous]` opens a run (a budget of reviews and machine time), then repeat: **`node $ARCH next` → do exactly that → `node $ARCH next`**. Never keep the plan of the loop in your head; `next` is the plan.

| `next` says | Do |
|---|---|
| `write_plan <task>` | Read `read_first` if the action carries it (the feature's specification and the documents about it that are still worth reading) — then look at the whole area (existing code, the audits and decisions behind the task's findings). The plan names the rules and use cases of the specification the task touches; if behaviour or structure changes, the specification is updated in the task's own diff. Write the plan file: what moves where, what is removed, behaviour that must not change, the regression tests (existing or to add first), one deliberate break (mutation) for the riskiest invariant, what is out of scope. `node $ARCH plan <task> --file <plan.md> --author <vendor>/<model>` (who wrote the plan; a reviewer of the same vendor is refused) |
| `review_plan <task>` | `node $ARCH review <task> --kind plan`. `changes_requested` → rewrite the plan for all findings, record, review again (bounded; then `blocked`) |
| `await_approval <task>` | Tell the owner what waits and the command: `node $ARCH approve <task>`. Go on with other tasks; do not wait in a loop |
| `start <task>` | `node $ARCH start <task> --author <vendor>/<model>` → the worktree. Project rules about worktrees (who may create them, clone hooks) come from `architecture.md`; if the project makes its own, create it that way and `--adopt <path>` |
| `implement` / `repair <task>` | In the task's worktree only, inside the task's `files`. Regression tests first. Delegate by level: routine work → an implementer subagent on the ordinary model with the plan's **absolute path**; cross-module or state/concurrency → a strong model. For `repair`, the findings are in the review output the engine names — fix **all** blocking ones in one pass. Commit in the worktree (the engine checks commits, not working files) |
| then | `node $ARCH check <task>` — the engine runs the checks on the worktree's HEAD. Red → fix, commit, check again (bounded; then `blocked`) |
| `review_code <task>` | `node $ARCH review <task> --kind code` |
| `integrate <task>` | `node $ARCH integrate <task>` — rebases onto the base if it moved, re-runs the checks on the rebased commit, verifies the change is the reviewed one, fast-forwards the base to exactly that commit. Never merge the branch by hand: the pipeline refuses to call verified what it did not integrate |
| `report_to_owner <task>` | Supervised mode: report this task (what changed, evidence, what was not checked) and stop. `node $ARCH continue` only after the owner answers — until then every command that would do work on another task is refused, not only `next` |
| `restore <task>` | The task's worktree was removed: `node $ARCH restore <task>` makes it again from the task's branch; checks and reviews already recorded still stand for their commits |
| `cleanup <task>` | The task is done, its worktree or branch is still there: `node $ARCH cleanup <task>`. If it says what is left, look before removing by hand — a worktree git will not remove has something git does not know |
| `wait` | Something of this task is already running in another process. Take another action or stop. "The base branch is busy" (exit 75) from `integrate` or `rollback` is the same: one change of the base at a time, try again when the other ends |
| `paused` · `budget_exhausted` · `stalled` | Stop and report to the owner what is done, what is blocked and why. A new `run` (a new budget) or an `unblock` is their word |
| `final_audit` | Every task is finished: `node $ARCH audit` at this commit, settle every stale or unverified finding (§1.3), then assess — `node $ARCH assess --file {assessor, dimensions:[{name, score 0–10, weight, evidence[]}]}` over modularity, coupling and cycles, ownership and single source of truth, complexity, state and concurrency, testability, dead weight, reliability and security. The assessor is a strong model that did not write the changes. A score without evidence is refused |
| `replan` | Below target or a blocker is open: extend the roadmap (§2) from what the final audit found |
| `complete` | `node $ARCH report` to the owner |

**Parallel work.** `next` hands out at most `concurrency` tasks whose `files` do not overlap any active task. One writer per worktree; subagents working on different tasks at once each get their own worktree and never touch the main checkout.

**Modes.** `supervised` holds after every integrated task. `autonomous` goes on to the next ready task without asking. In both: owner approval gates (`risk_class` other than `none`, level `L3`, or every task if the project's config says so), the budgets and the retry limits are the same, and nothing here grants a push, a deploy, a migration of user data or anything else the project reserves for the owner.

**Blocked is not failed.** Past the repair or retry limit a task becomes `blocked` with its reason; its dependents wait; everything else goes on. Two repair rounds with real findings in one mechanism mean the shape was decided too low — the question for the owner (or a stronger model) is the shape, not the next patch.

**Rollback.** `node $ARCH rollback <task> --reason "…"` reverts an integrated task with a new commit (dependents first). Post-integration checks that fail do this on their own and the task ends `rolled_back`.

## What to tell the owner, and when

Before `run`: the route (who does which step, on which model) and the estimate. At a hold, a stop or the end: `node $ARCH report`, plus what was **not** checked. Between those — only approvals, budget and blocks. Reviews made by a stand-in reviewer are marked as such by the engine; never present one as a real review.

## With a collab journal

In a connected project the journal still owns claims and the owner's view of work in flight, and the order matters, because the journal's claim guard only binds a worktree the journal knows: (1) create one journal task per roadmap task, its description naming the plan's absolute path and the pipeline task id — with `needs_review: false` unless the project's `architecture.md` says the journal's own review is also required (the journal defaults to `true`, and then refuses to complete a task whose review happened here and not there); (2) make the worktree **through the journal** (`collab worktree add <journal-task>`), not with a bare `start`; (3) `node $ARCH start <task> --author … --adopt <that path>`; (4) `claim_files` the task's `files` before the first edit; (5) close the journal task when the engine says `done` — its evidence is the engine's (`node $ARCH report`, `evidence/<task>/`). If a step fails half-way, `next` and the journal task's status say where: finish that step, do not start over. Whether the journal's own review gate is also required for such a task is the project's rule (`architecture.md`); the pipeline's independent review is not a second copy of it.
