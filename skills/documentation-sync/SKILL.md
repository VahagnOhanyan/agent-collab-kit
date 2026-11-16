---
name: documentation-sync
description: Reconcile a feature's documentation with its implemented code — re-read the code under the spec's paths, update rules (implemented / planned / deprecated, file:line evidence), use cases, architecture and UX documents and the plan's progress, record discrepancies, export the verification evidence and record the reconciliation by fingerprint so later code changes are caught. Use at the sync stage of feature-lifecycle, after code of a done feature changed (`feature sync-check` is red), or when asked "синхронизируй документацию", "docs sync", "документация отстала от кода".
---

# documentation-sync — never say "the docs are in sync" without the engine's record

`ARCH=$HOME/.agent-collab-kit/current/architecture/arch.mjs`. "Synchronized" means one thing: `feature synced <id>` recorded the fingerprints of the code and of the documents, after the sync stage's checks passed. Anything else is "not reconciled", said as such.

## Steps

1. **What changed.** `git log --oneline <synced.head>..HEAD -- <spec paths>` and `git diff` against it (the card's `synced.head` — origin only; freshness is the fingerprint). For a feature never reconciled: the whole code under `paths`. Many files → a cheap read-only scout returns `file:line` facts; you judge.
2. **Rules.** For each rule: still true where its evidence says? Move the evidence line, confirm, or change it: built → `state: implemented` with evidence; dropped → `state: deprecated` + `note`; changed meaning → a new text (ticks that relied on it go to "check again" — that is intended). New behaviour found in code with no rule → an `observed` rule. Code that contradicts a `required` rule → a `discrepancies[]` entry, not a silent fix of either.
3. **Use cases** of changed rules: still the right steps and expectation? Run the ones with a test (`usecase verify <id>`, on committed code); give the owner the manual ones as whole commands.
4. **Architecture / UX / plan** (full): update what is no longer true; mark finished milestones with commits. A changed architectural decision is a new ADR (`Supersedes`) and, for MEDIUM/HIGH, `design amend` — not an edit that erases the old reason.
5. `node $ARCH spec check <id>` → `node $ARCH feature evidence <id>` → `node $ARCH feature check <id> --for sync`. Red → fix, or report what blocks and why.
6. `node $ARCH feature synced <id>`; then `feature stage <id> done` when its checks pass.

## The check that catches drift

`node $ARCH feature sync-check` — every `done` feature whose code or documents changed since its reconciliation is red (exit 65); features in progress are listed, not failed; a repository with no packages passes and nothing is written. The `verify` skill runs it before any "done". A red done feature is reconciled again, or sent back: `feature stage <id> implementation --reason "…"`.
