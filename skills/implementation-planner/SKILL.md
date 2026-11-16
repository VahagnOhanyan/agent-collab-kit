---
name: implementation-planner
description: Turn a feature's approved specification and architecture into an implementation plan — milestones tied to rule and use-case ids, tasks with files, owners and levels, dependencies, the testing strategy (which test proves which use case, which mutation guards the riskiest invariant, what only a person can check) — written to docs/features/<id>/plan.md and to the session's plan file. Use at the planning stage of feature-lifecycle, or when asked "план реализации", "milestones", "разбей на задачи" for one feature.
---

# implementation-planner — milestones the spec can check

Template: `~/.agent-collab-kit/current/skills/feature-lifecycle/templates/plan.md`. The orchestration rule's plan format (levels, route, estimate, assignments, «Тесты», «Проверка») applies to every task; this file is the feature's durable plan that the per-task plans point to.

## Steps

1. Read the card, the spec, `architecture.md` and the design's contract (`design status <id>`), `ux.md`. Nothing else unless the card names it.
2. Milestones: each implements named rules and ends with named use cases passing. A milestone that ticks no use case is not verifiable — merge or split it.
3. Tasks: files (what it may touch), level L0–L3 by the orchestration rule, who (implementer subagent, another vendor in a worktree, the lead) with the model ref, dependencies. Tasks of a MEDIUM/HIGH design follow its slices (`design slices`).
4. Testing strategy: for every use case — its test (existing or to write first), or "by hand: owner, on <device>". One deliberate break per risky invariant, with the test that must catch it. The project's mutation ceiling applies.
5. Plan review: the project's plan reviewer before the first edit; findings answered in a new version `(v2)` with a «what changed» line — the old text is not rewritten silently.
6. Link it: `"docs": { "plan": "docs/features/<id>/plan.md" }`; `node $ARCH feature check <id> --for planning`. Progress: tick milestones' `Status` as work lands, with commits.
