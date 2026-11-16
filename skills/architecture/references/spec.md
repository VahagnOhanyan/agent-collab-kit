# Specification, use cases, documents — written while the architecture is read

Reading a feature's code to judge its architecture is most of the work of knowing what the feature does. That knowledge is written down in the same pass, one feature at a time, so that it outlives the refactoring: the owner can re-check how things work, write new use cases from it, and decide to change a rule knowing what the rule is.

`ARCH=$HOME/.agent-collab-kit/current/architecture/arch.mjs`. The spec lives in the repository, under git: `<spec.dir>/<feature>.json` (default `docs/spec/`). The `.md` beside it is rendered by the engine — edit the json, never the md.

## When

In `audit`, after a feature's findings were checked against the code (§1.3 of the skill), and again whenever a task changes a feature's behaviour or structure — the spec is part of that task's diff. Not the whole product at once: the features the pipeline is working on, in that order.

The feature ids are the project's own list of features if it has one (its `architecture.md` says where); otherwise name them once and keep the names.

## The file

```json
{
  "feature": "road-album",
  "title": "Дорожный альбом",
  "summary": "one paragraph: what it is for the user",
  "paths": ["App/Features/RoadAlbum/**", "Modules/Domain/Sources/Album/**"],
  "rules": [
    { "id": "road-album-R1", "kind": "observed", "text": "A step belongs to one traveller; every photo of the step is theirs.",
      "confirmed_by": "test", "evidence": ["Modules/Domain/Sources/Album/StepOwner.swift:41", "Modules/Domain/Tests/StepOwnerTests.swift:12"] },
    { "id": "road-album-R2", "kind": "required", "source": "ADR-0048", "text": "…", "confirmed_by": "code", "evidence": ["…:88"] },
    { "id": "road-album-R3", "text": "The cover stays out while the list scrolls.", "confirmed_by": "none", "note": "seen on a device, no single place in the code decides it" }
  ],
  "usecases": [
    { "id": "road-album-UC1", "title": "Opening the album of a finished trip",
      "steps": ["Open a finished trip", "Pull the album sheet up"], "expected": "Photos are grouped by step, newest step last",
      "rules": ["road-album-R1"], "test": { "runner": "ios", "args": ["RoadAlbumGroupingTests/testFinishedTrip"] } },
    { "id": "road-album-UC2", "title": "…", "steps": ["…"], "expected": "…", "rules": ["road-album-R3"] }
  ]
}
```

**`paths`** — the feature's code. They decide when a tick goes stale, so be exact: too wide and every unrelated commit unticks the feature; too narrow and a real change is missed.

**Rules** say how it works **now**. One statement each, checkable, in the product's words.
- `kind: "observed"` (default) — what the code does. `kind: "required"` — what the product must do, with `source` (the owner's decision, a decision record). When the code and a requirement disagree, write both rules and raise it with the owner; do not quietly pick one.
- `confirmed_by`: `code` (you read it there — give `file:line`), `test` (a test pins it — name the test file too), `none` (believed, not found in one place; say why in `note`). A wall of `none` is honest; a `code` without evidence is refused.
- A rule copied from an old document is `none` until you have seen it in the code. Numbers are re-measured, not copied.

**`state`** (optional; default `implemented`) — where the rule stands in the product's life: `planned` (not built yet; `confirmed_by: none`; `deferred: "<why>"` if it stays out of the current iteration), `implemented`, `deprecated` (`note` required — why, or what replaced it; its old evidence is kept as history and need not exist any more). "Verified" is never a state: it is the tick of the use cases that exercise the rule. A tick stands on the use case **and the text of the rules it names** — rewriting one of those rules makes the tick `recheck`.

**Use cases** are what a user does and what must happen: concrete steps, one expected result, the rules it exercises. Cover the feature's main path, its edges (empty, offline, interrupted, permission denied) and what must NOT happen.
- `test` names a runner from the project's config (`spec.runners`, owner-installed) and plain arguments — which test. A use case cannot bring its own command.
- No `test` → it can only be ticked by hand. That is the right answer for what only a device shows (gestures, map, camera, animation); do not invent a test that asserts nothing to get a tick.

`node $ARCH spec check [<feature>]` validates and renders the `.md`. `node $ARCH spec status` — features, use cases, statuses.

## Ticks

A tick is never written by hand into the file. It is a record the engine keeps and reads back:

| Status | Means |
|---|---|
| `tested` | `node $ARCH usecase verify <id>` ran the use case's test through the runner, on committed code of the feature, and it passed |
| `manual` | the owner ran `node $ARCH usecase verify <id> --manual --note "what, on what"` at their terminal |
| `recheck` | there is a record, but the use case was rewritten since, or the feature's `paths` have commits or uncommitted changes the record did not see |
| `none` | never verified, or its last test run was red (a red run removes the tick) |

Run a use case's test when its code is committed — the engine refuses otherwise. Each run is machine time: verify the use cases a task touched, not all of them every time. Tell the owner which use cases are waiting for a manual check and give them the whole command.

## Documents

Every source the audit reads gets a verdict, recorded for the version that was read:

```json
{ "verdicts": [
  { "path": "docs/audit/X.md", "hash": "<from audit's source_hashes>", "verdict": "current", "features": ["road-album"] },
  { "path": "docs/audit/Y.md", "hash": "…", "verdict": "superseded", "reason": "rewritten after the sheet was rebuilt", "replaced_by": "docs/audit/X.md", "features": ["road-album"] },
  { "path": "docs/old/Z.md", "hash": "…", "verdict": "obsolete", "reason": "describes the router removed in 3d6b4fc" }
] }
```
`node $ARCH sources --file <json>`.

- `current` — still true and still the place to read it. `superseded` — a later document says it better (name it). `obsolete` — about code or a plan that is gone.
- **Before a document is called obsolete, what is still true in it is moved into the spec** (as rules, with fresh evidence) or into a finding. A verdict is not a way to lose knowledge.
- A decision record is never obsolete because it is old: it is `current`, or `superseded` by the record that replaced it.
- `features` ties the document to features. From then on, `next` hands a task of that feature its `read_first` list: the spec and the documents not judged obsolete. Read those before planning — that is what they were kept for.

Nothing is deleted by the pipeline. `node $ARCH sources archive --list` shows what would move and why; the move itself (`sources archive`, into `spec.archive_dir`, with a manifest; `sources unarchive` brings the last run back) is the owner's, at their terminal. Give them the list first.
