# Architecture skills — what each step reads, and what overrides them

Registry: `architecture-skills/registry.json` (audit: `docs/architecture-skills.md`). The skills are vocabulary and checklists for the default order of the `development` skill (`skills/development/SKILL.md`; the always-loaded short form is `rules/development.md`) (and, when the owner asks for it, for the seats of `design.md`); they never change who decides, what is checked, or where documents live. A project's own bindings — its paths, its ADR register, its boundaries — are in the project's rules, not here.

```sh
export VD_SKILLS_REGISTRY=$HOME/.agent-collab-kit/current/architecture-skills/registry.json
export VD_SKILLS_CACHE=$HOME/.agent-collab-kit/architecture-skills
node $HOME/.agent-collab-kit/current/ui-review/skills-cli.mjs select --stage implement --domains ddd,boundaries   # files for a brief
```

## Precedence

1. The project's architecture documents, rules and decisions (its layout, dependency direction, SDK placement, backend layers).
2. The kit's rules and their procedures: `rules/development.md` with the `development` skill (the order and the approach), `rules/modules.md` with the `modules` skill (a cut is paid for by the tests it makes fast), `rules/terminology.md`, `rules/orchestration.md` with the `orchestration` skill.
3. The skill. Where a skill disagrees with 1 or 2, the skill is wrong for this project; say so on the page instead of following it.

## Where the skills enter the default order (the `development` skill)

- **Step 3 — the second shape, blind** (a shape decision only): the other vendor gets the owner's architecture if there is one, the task, the client–server seam below and the skill files of the table below — never the lead's draft.
- **Step 4 — experts**: each reads the skills of its side (UX — `skills/ux-guidance`; data and security — `persistence-design`, `idempotency-design-for-apis`; tests — `codebase-design`; platform — `codebase-design`).
- **Step 5 — the plan page**: the lead writes the boundary decisions with these skills, answers the client–server seam for every command a screen sends, and scores the eight points before code.
- **Step 6 — the one plan review**: the other vendor gets this file, the page and the same skill files, with the eight points as its rubric; it tries to refute every boundary decision.
- Later steps take no skill of their own; the stage review scores the eight points again.

| Point of the score | Skills to read | Question the page answers |
|---|---|---|
| 1. boundaries and ownership of state | `service-boundaries`, `domain-driven-design` (aggregate questions), `persistence-design` (ownership review) | who owns each piece of state and each write; how long it lives |
| 2. one truth | `domain-driven-design`, `persistence-design` (read guidance) | is any copy a projection with a freshness rule, or a second model that can drift |
| 3. simplicity | `codebase-design` (deletion test), `domain-driven-design` (choosing a rule mechanism) | is this the smallest mechanism — transaction script, constraint, policy — before an aggregate or a layer |
| 4. the contract held by a mechanism | `backward-compatibility-strategy`, `idempotency-design-for-apis` | which type, constraint, test or shared sample both sides read holds it |
| 5. tests and deliberate breaks, refusals and races | `codebase-design` (interface is the test surface), `idempotency-design-for-apis` (atomic claim, in-flight duplicate) | which test proves each rule, which break must fail it, which race is tested |
| 6. the architecture document matches the code | — | which document lines change in the same commit |
| 7. checked on the screen, failure paths included | `idempotency-design-for-apis`, `backward-compatibility-strategy` | what the user sees on a retry, a timeout, a refused or stale write |
| 8. the next feature fits without reworking the model | `domain-driven-design` (strategic model), `service-boundaries` (validate a candidate boundary) | name the next feature and what it would have to change |

Native installs (any session, any project): `service-boundaries`, `persistence-design` — advisory text with no instructions about files or agents. Brief-only, because their upstream text creates files, picks document locations or starts agents: `domain-driven-design`, `codebase-design`, `adr-md`, `backward-compatibility-strategy`, `idempotency-design-for-apis`. Put the selected files in the brief by path; nobody is told to "use the skills" in general.

## Client–server seam — for every command a screen sends

Applies in every project with a client. A missing line is a major finding, for the experts and for the plan review.

1. **The write's answer is final.** After success the client reads nothing: the answer carries everything any visible screen shows that the command changed — including another entity's card or a list row, not only "the affected entity".
2. **Retry by key.** "Try again" resends the same key; the server returns the stored answer (see the idempotency correction below).
3. **Data for display, not ids.** Everything the server names to a screen — in a prompt, a refusal, a conflict — comes with what the screen shows (name, time, status); the client never reads to find a name.
4. **The client does not compensate for the server.** A new client state "re-read / guess / wait" needs a reason on the page; the default fix of a screen finding is a change to what the server returns.

Old consumers, the lost-answer path in the first slice and "one rule in one place" are already rules elsewhere (`backward-compatibility-strategy`, the `development` skill step 8, `api-change`).

## Overrides — these sentences win over the skill text

- **No new glossaries.** `domain-driven-design` and `adr-md` create or hand terms to `GLOSSARY.md`. Do not. Agreed terms live where `rules/terminology.md` and the project put them. A new term is proposed on the page and agreed with the owner.
- **ADR register.** Never let `adr-md` pick a register by itself: it would take the first of `docs/adr`, `docs/decisions`, … that exists, and a project's process register is not a technical one. The register is the one the project's rules name; none named — ask the owner.
- **The register's template wins over `adr-md`'s `template.md`**, when the project has one: `adr-md`'s check "every template section present" is checked against the project's template, and its header-line and index formats are not used.
- **ADR discipline is `adr-md`'s**: at least two options, each argued as its supporters would; consequences with at least one positive and one negative; context citing real paths; accepted records are not rewritten — a change of mind is a new record that supersedes. A record is **Proposed** until the owner accepts it; an agent never marks one Accepted. ADRs are few: only for a decision that outlives the feature (the `development` skill, «Решения и ADR»).
- **No documents of a skill's own.** `backward-compatibility-strategy` suggests `docs/architecture/migrations/<change>.md`, `idempotency-design-for-apis` suggests `docs/architecture/idempotency.md`. Their output is a line of the plan page (migration, the idempotency of each write) and, once built, of the feature's document — the project fixes its document set.
- **Sibling skills that are not here** (`api-versioning-strategy`, `saga-pattern-for-distributed-transactions`, `async-messaging-architecture`, `glossary-md`, `architecture-md`): do not look for them; what they would decide is the owner's or the project's.
- **"Add a compatibility gate in CI" is not an instruction.** `backward-compatibility-strategy` and `service-boundaries` recommend schema-diff gates and dependency linters. The page names which existing check, test or database constraint proves the change, in the order type → database → test beside the code; no new gate (`rules/orchestration.md`, «Гейтов нет — только тесты»).
- **One shared database schema.** `service-boundaries` assumes a module never reads another's internal schema. Where a project has one schema for all its backend modules, ownership of a table is which module's services write it, and another module reaches it through that module's service layer; splitting the schema is a decision of its own, with its gain measured (`rules/modules.md`), never a side effect of a boundary proposal.
- **No own fan-out.** `codebase-design` suggests parallel sub-agents for interface drafts ("design it twice"); the eralmansouri `design-review` (not installed) runs lenses as sub-agents. Agents are started only by the lead, as the order says (the blind second shape, the experts); "design it twice" is step 3, not an extra fan-out.
- **No test deletion from a skill's advice.** Replacing tests of a shallow module with tests at the deepened interface is a slice of the plan, with the old tests' coverage shown to be kept; never a side effect.
- **Read-only git only** (`git log`, `git show`) for an agent that reads. Nothing that changes the repository.
- **Mobile clients.** `backward-compatibility-strategy` has no client-version floor. For a mobile client: every response change is additive until the oldest build still in use is retired; a removal names the minimum client version that no longer reads the field and how the server knows it (build header or explicit endpoint), and is a separate, later task.
- **Idempotency corrections.** A version-conditional write (`If-Match`, a version in the body) is idempotent in **state**, not in **response**: `idempotency-design-for-apis` line 21 calls it idempotent by construction, but a retry after a lost response gets a conflict instead of the first answer, and the client is left to guess what happened. A command a person can retry ("Try again", a resend after a timeout) carries a key, and the server replays the stored answer. A working key is never removed without its replacement. An in-flight duplicate gets `409` with `Retry-After`, not `425`. A key left `in_progress` has a lease and a recovery path. The dedup record and the side effect commit in one database transaction, or the side effect goes through an outbox; a cache-only dedup store (Redis) is not a guarantee. Queue jobs: a stable job id plus an idempotent handler, because delivery is at-least-once.

## In the heavy protocol (`design.md`, only on the owner's word)

The registry's `roles` name the participants of the default order (the lead, the blind second shape, the four experts), not the engine's seats; a seat reads the skills of its side as step 4 above lists them. The engine's contract fields stay as `design.md` lists them; inside them every proposal covers the same lines as the plan page of the `development` skill — alternatives (two plus "leave it as it is") and trade-offs in `tradeoffs_rejected`, risks in `concurrency_errors`, owners of every state transition in `responsibilities` and `dependency_rules`, testability in `fitness`, migration in `integration`, ADR paths in `adrs` — and the client–server seam above. The critic's brief carries this list: a missing line is a major finding.
