---
name: feature-lifecycle
description: Carry one feature through Discovery → Specification → Architecture → Design → Planning → Implementation → Verification → Documentation Sync → Done with a version-controlled documentation package (docs/features/<id>/) whose stage gates the engine checks — and go back a stage when something is found. Use when a feature is started, adopted, resumed or finished ("new feature", "доведи функционал", "где мы по функционалу X", "feature lifecycle", "/feature-lifecycle <id>"), and before calling any feature done. Orchestrates feature-spec, architecture design, ux-design-spec, implementation-planner, verify, documentation-sync and handoff.
---

# feature-lifecycle — one feature, one package, stages the engine checks

**Not in Aweiro.** The owner decided on 16.11.2026 that Aweiro does not use this skill or its stages (feature-spec, ux-design-spec, implementation-planner, documentation-sync): a feature there follows the eleven-step order of the project's ADR-0089, and its documents follow the project's own document set. Other projects use it as below.

`ARCH=$HOME/.agent-collab-kit/current/architecture/arch.mjs`, always `node $ARCH feature …` from inside the repository (any worktree: the package read and written is that worktree's). The engine keeps nothing in your head: `node $ARCH feature check <id>` says what the next stage needs, pass/fail with the reason.

Stage procedures (paths relative to this file, for agents that read skills as files): `../feature-spec/SKILL.md`, `../ux-design-spec/SKILL.md`, `../implementation-planner/SKILL.md`, `../documentation-sync/SKILL.md`, `../handoff/SKILL.md`, `../architecture/references/design.md`, `../verify/SKILL.md`; templates — `templates/`.

## The package — read only your feature's

```
docs/spec/<id>.json           rules and use cases (feature-spec) — the specification engine's, unchanged
docs/features/<id>/
  feature.json                the card: stage, size, arch_impact, ux_impact, designs, docs, decisions, questions, discrepancies
  architecture.md · ux.md · plan.md   full packages only (templates in this skill's templates/)
  evidence/<date>-<sha>-<fp>.json     immutable exports of what verified it (`feature evidence`)
  handoffs/<date>-<session>.md        one per session, never overwritten (`feature handoff`)
  history.jsonl               append-only: stages, reconciliations, exports, handoffs, notes
  README.md                   rendered from the card — never edit it
docs/decisions/NNNN-*.md      ADRs — the card links them; a changed decision is a new ADR (Supersedes), never a rewrite
```

What is where, so nothing is said twice: **current behaviour** — the spec's rules (`state: implemented`) and use cases; **intended** — rules `state: planned` (`kind: required`, `source` = who decided); **verified** — not written anywhere by hand: a use case's tick, exported into `evidence/`; **deprecated** — rules `state: deprecated` with a `note`; **architecture** — the design protocol (`architecture` skill, `references/design.md`) plus `architecture.md` for a full package; **progress and history** — the card's stage, `history.jsonl`, `handoffs/`; **decisions** — ADRs and answered questions (`decided_by`).

Context discipline: an agent working on feature X reads X's card, its spec and the documents the card names — not every package, not the whole docs tree.

## Size

`light` — the card and the spec. Small changes, a feature adopted as it is. `full` — plus `architecture.md`, `ux.md`, `plan.md` (or `{ "not_applicable": "<why>" }` for one that truly does not apply). Choose `full` when the feature spans modules, has states and interactions worth writing down, or will be worked on by more than one session. The size changes which documents are required, never the impact gates: a `light` card with `arch_impact: MEDIUM` still needs its design.

## Stages and their gates (cumulative — entering a stage runs the checks of every stage up to it)

| Stage | Do (skill) | Who | Gate to enter |
|---|---|---|---|
| discovery | `feature new <id> --title … --size … --arch-impact … --ux-impact … [--paths …]`; read code, docs, ADRs; list questions in the card | lead; scouting → `Explore` on a cheap model | card valid, linked decisions exist |
| spec | `feature-spec` | lead writes; owner answers questions | spec valid, ≥1 rule and use case, every requirement has a use case |
| architecture | `architecture` → `references/design.md` (`design classify` → … → gate); `architecture.md` for full | lead; critic = reviewer of another family via the journal | LOW, or the card's `designs` exist; full: architecture document |
| design | `ux-design-spec` | lead; `ux_reviewer` when ux_impact HIGH | ux_impact NONE, or the UX document |
| planning | `implementation-planner` | lead; plan challenged by the project's plan reviewer | MEDIUM/HIGH: every design `eligible`; full: plan document |
| implementation | the plan; implementer subagents / another vendor in a worktree, per the project's rules | implementers | no open questions (answered with `decided_by`, or dropped with a reason) |
| verification | `verify`; `usecase verify <id>`; owner ticks manual use cases | verifier (never the author) | no planned rule without `deferred`; every implemented requirement confirmed by code or test |
| sync | `documentation-sync`; `feature evidence <id>` | lead | no open discrepancies; every live use case tested/manual; evidence exported for this exact code |
| done | `feature synced <id>`, then `feature stage <id> done` | lead | reconciliation fresh; every design complete |

Enter: `node $ARCH feature stage <id> <stage>`. A refusal (exit 65) lists what fails — fix it or go back; do not edit `stage` or `synced` in the card by hand. **Back**: `feature stage <id> <earlier> --reason "…"` — always allowed, the reason goes into the history. Adopting an existing feature at a later stage: `feature new <id> … --stage <s> --reason "…"` — the same checks.

## What needs the owner

- **Product requirements are never invented.** A gap is a question in the card (`questions[]`, `status: open`); it blocks implementation until the owner answers. Write their words into `answer` and `decided_by: "owner, <date>, <where>"`. A requirement rule names its `source`.
- **Consequential architecture** is decided through the design protocol: its gate, the critic's review, `design approve` (owner, at their terminal) for a risk class. The card links the design; it never approves on its own.
- **A discrepancy** (the code does not do what a requirement says) is written in `discrepancies[]`, not quietly resolved either way. `accepted` needs `decided_by` — the owner's.
- Manual use cases: give the owner the whole command `node $ARCH usecase verify <id> --manual --note "what, on what"`.

## Parallel sessions

One writer of the card and the history per integration cycle: the lead session. Implementers and reviewers in worktrees write only their own handoff (`feature handoff <id> --session <slug>`). The engine locks a feature for each write and writes whole files, so two processes on one checkout cannot lose an update. For branches, tell the project to add `docs/features/*/history.jsonl merge=union` to `.gitattributes` (it is the project's file — propose it, do not write it unasked). After integrating a branch, `feature check <id>` again: evidence and reconciliation are fingerprints, so they hold or not on the merged code.

## At the end of a session

`feature handoff <id> --session <slug>` → fill «Сделано», «Принятые решения», «Вопросы и блокеры», «Следующие шаги» (see the `handoff` skill). Add with `git add -f` if `*.md` is ignored in the project.
