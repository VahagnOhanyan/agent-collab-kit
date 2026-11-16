---
name: feature-spec
description: Write or update a feature's specification — requirements as numbered rules (observed / required, planned / implemented / deprecated, each with its place in the code or its source), use cases with steps, expected result and edge cases, and the open questions for the owner — in docs/spec/<id>.json, rendered and validated by the engine. Use at the specification stage of feature-lifecycle, when behaviour changes, or when asked "опиши требования", "сценарии", "acceptance criteria", "feature spec" for one feature.
---

# feature-spec — what the feature must do, checkable, with who decided it

The file format is the specification engine's: read `~/.agent-collab-kit/current/skills/architecture/references/spec.md` (rules, use cases, ticks) — it is not repeated here. `ARCH=$HOME/.agent-collab-kit/current/architecture/arch.mjs`. Read only this feature's card and spec, and the documents the card names.

## Steps

1. **Words first.** The terminology table (term → name in code → what the user sees) is agreed with the owner before any rule is written; rules use those words.
2. **What it does now** (an existing feature): rules `kind: observed`, read from the code, `confirmed_by: code|test` with `file:line`. Cheap scout for reading many files; you confirm each rule yourself.
3. **What it must do**: rules `kind: required` with `source` — the owner's words, an ADR, a document. New behaviour not built yet: `state: planned`, `confirmed_by: none`. **No source, no requirement**: a gap you would have to guess is a question in the card (`questions[]`, `status: open`), not a rule.
4. **Use cases** — for every requirement at least one (the engine refuses the spec stage otherwise): concrete `steps`, one `expected`, the `rules` it exercises, a `test` (configured runner + plain args) where a test can prove it. Cover the main path, the edges — empty, offline, interrupted, permission denied, concurrent — and what must NOT happen. What only a device shows has no test: it is ticked by the owner by hand.
5. **Acceptance criteria** are the use cases' `expected`; the plan points to them by id rather than restating them.
6. **Changing behaviour later**: change the rule's text (the engine makes every tick that relied on it "check again"), or deprecate it (`state: deprecated`, `note` — why, what replaced it) and add a new rule. Do not delete a rule other documents or ADRs cite.
7. **When code and requirement disagree** — both rules stay, and a `discrepancies[]` entry goes into the card for the owner.
8. `node $ARCH spec check <id>` (validates, renders the `.md`), then `node $ARCH feature check <id> --for spec`.

## Done when

`feature check <id> --for spec` passes; every open question is in the card; nothing in the spec is a requirement without a source.
