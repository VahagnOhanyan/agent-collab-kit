# Architecture skills in the design protocol — what each seat reads, and what overrides them

Registry: `architecture-skills/registry.json` (audit: `docs/architecture-skills.md`). The skills are vocabulary and checklists for the seats of `design.md`; they never change who decides, what the engine checks, or where documents live.

```sh
export VD_SKILLS_REGISTRY=$HOME/.agent-collab-kit/current/architecture-skills/registry.json
export VD_SKILLS_CACHE=$HOME/.agent-collab-kit/architecture-skills
node $HOME/.agent-collab-kit/current/ui-review/vd.mjs skills select --stage implement --domains ddd,boundaries   # files for a brief
```

## Precedence

1. The project's architecture documents, rules and decisions. Aweiro: `docs/architecture/architecture.md` (layout, dependency direction, SDK placement), `docs/backend/architecture-rules.md` (routes → controller → services → presenters, cross-domain only through the service layer and its allowlist), `.claude/rules/`, its decisions — `docs/decisions/0088-*`, `0089-*` decide how architecture work is done there.
2. The kit's rules: `rules/modules.md` (a cut is paid for by the tests it makes fast), `rules/terminology.md`, `rules/orchestration.md`.
3. The skill. Where a skill disagrees with 1 or 2, the skill is wrong for this project; say so in the proposal instead of following it.

## Which seat reads what

`roles` in the registry (design protocol; for Aweiro the table in the Aweiro section replaces it): architects always read `ddd`, `boundaries`, `codebase`, `decisions`; `persistence` when `backend/prisma/**` is touched; `compatibility` and `idempotency` when a public interface (`shared/**`, contracts, a `/v2` route) changes. The critic and the guardian read the same lenses they will judge by. Put the selected files in the brief by path; a seat is not told to "use its skills" in general.

Native installs (any session, any project): `service-boundaries`, `persistence-design` — advisory text with no instructions about files or agents. Brief-only, because their upstream text creates files, picks document locations or starts agents: `domain-driven-design`, `codebase-design`, `adr-md`, `backward-compatibility-strategy`, `idempotency-design-for-apis`.

## Overrides — these sentences win over the skill text

- **No new glossaries.** `domain-driven-design` and `adr-md` create or hand terms to `GLOSSARY.md`. Do not. Agreed terms live where `rules/terminology.md` and the project put them (Aweiro: the feature's specification and design docs). A new term is proposed in the proposal's text and agreed with the owner.
- **ADR register.** Never let `adr-md` pick a register by itself. Aweiro: technical decisions go to `docs/architecture/decisions/NNNN-<slug>.md` (owner's decision 15.11.2026); `docs/decisions/` is the process-only register and gets no technical record. Numbers in the technical register start at 0001 and are its own. Another project: the register its `architecture.md` names; none named — ask the owner.
- **The register's template wins over `adr-md`'s `template.md`.** Aweiro: the template and the index table in `docs/architecture/decisions/README.md` (Russian headings, with `Риски` and `Миграция`); `adr-md`'s check "every template section present" is checked against that template, and its header-line and index formats are not used.
- **No documents of a skill's own.** `backward-compatibility-strategy` suggests `docs/architecture/migrations/<change>.md`, `idempotency-design-for-apis` suggests `docs/architecture/idempotency.md`. Their output is a section of the proposal (`## Migration`, the idempotency of each write endpoint under `interfaces`) and, once built, of the feature's document — the project's document set is fixed by its `architecture.md`.
- **Sibling skills that are not here** (`api-versioning-strategy`, `saga-pattern-for-distributed-transactions`, `async-messaging-architecture`, `glossary-md`, `architecture-md`): do not look for them; what they would decide is the owner's or the project's.
- **"Add a compatibility gate in CI" is not an instruction.** `backward-compatibility-strategy` and `service-boundaries` recommend schema-diff gates and dependency linters. A proposal names which existing check, test or database constraint proves the change. A new gate is written only where the project allows agents to write gates — Aweiro does not (ADR-0089, point 6): there a class of errors is closed by a test beside the code or a constraint in the database.
- **One Prisma schema.** `service-boundaries` assumes a module never reads another's internal schema. The backend has one `backend/prisma/schema.prisma` for every domain: ownership of a table is which domain's `services` write it, and another domain reaches it through that domain's service layer and the allowlist of `docs/backend/architecture-rules.md`. Splitting the schema is a decision of its own, with its gain measured (`rules/modules.md`), never a side effect of a boundary proposal.
- **ADR format is `adr-md`'s**: at least two options, each argued as its supporters would; consequences with at least one positive and one negative; context citing real paths; accepted records are not rewritten — a change of mind is a new record that supersedes. Statuses: Draft, Proposed, Accepted, Deprecated, Superseded. A record is **Proposed** until the owner accepts it; an agent never marks one Accepted.
- **No own fan-out.** `codebase-design` suggests parallel sub-agents for interface drafts ("design it twice"); the eralmansouri `design-review` (not installed) runs lenses as sub-agents. Seats are started only by the lead through `design brief`, so the journal and the engine see them. In a project without the design protocol (Aweiro) "design it twice" is the lead comparing the variants on its one page, not agents.
- **No test deletion from a skill's advice.** Replacing tests of a shallow module with tests at the deepened interface is a slice of the plan, with the old tests' coverage shown to be kept; never a side effect.
- **Read-only git only** (`git log`, `git show`) inside a seat. Nothing that changes the repository.
- **Mobile clients.** `backward-compatibility-strategy` has no client-version floor. For an iOS client: every response change is additive until the oldest build still in use is retired; a removal names the minimum client version that no longer reads the field and how the server knows it (build header or explicit endpoint), and is a separate, later task.
- **Idempotency corrections.** An in-flight duplicate gets `409` with `Retry-After`, not `425`. A key left `in_progress` has a lease and a recovery path. The dedup record and the side effect commit in one PostgreSQL transaction, or the side effect goes through an outbox; a Redis-only dedup store is a cache, not a guarantee. BullMQ jobs: a stable `jobId` plus an idempotent handler, because delivery is at-least-once.

## What every proposal contains (MEDIUM and HIGH, in the design protocol)

For projects that run `design.md`. Aweiro does not — see the next section.

The engine's contract fields stay as `design.md` lists them. Inside them, every proposal covers:

| Section | Where in the contract | Minimum |
|---|---|---|
| Alternatives | `tradeoffs_rejected` | at least two real options plus "leave it as it is", each with why it lost — MEDIUM included |
| Trade-offs | `tradeoffs_rejected` | what the chosen shape costs, not only what it gains |
| Risks | `concurrency_errors` + a `## Risks` heading in the proposal | each risk with likelihood, impact, the signal that shows it and the mitigation |
| Module boundaries | `responsibilities`, `dependency_rules` | owner of every state transition; allowed imports as `forbid_import` rules |
| Testability | `fitness` + a `## Testability` heading | which tests become possible at which level and the seam each one uses |
| Migration | `integration` + a `## Migration` heading | expand → migrate → verify → contract, the rollback of each step, data that moves; "none" said with a reason |
| ADRs | `adrs` | a path in the project's register for every decision a later reader would ask "why" about |

The critic's brief carries this table: a missing row is a major finding.

## Aweiro — the skills under ADR-0089 and ADR-0088

Owner's decision 16.11.2026: in Aweiro the design protocol is **off** — no `design classify`, no panel, no alternative architect, no guardians on slices, no `arch_impact` in the plan, and agents write **no new gates**. The owner's architecture is the design; the lead writes **one contract on a page** (what it adds at the boundaries: the write's answer, retry and idempotency, old consumers, failures and how they are checked on the screen), gets **one** Codex review of the plan, scores the plan out of 10 on ADR-0088's eight points before code (below 9 — the plan is redone), builds one end-to-end slice first, and a boundary decision that moves the score goes to the owner in one line with its price. Read `docs/decisions/0089-*.md` and `0088-*.md` in the project; they win over this section.

The skills are what the lead thinks with while writing that page and scoring it — nothing in them adds a document, a stage, a seat or a check.

| ADR-0088 point | Skills to read | Question the page answers |
|---|---|---|
| 1. boundaries and ownership of state | `service-boundaries`, `domain-driven-design` (aggregate questions), `persistence-design` (ownership review) | who owns each piece of state and each write; how long it lives |
| 2. one truth | `domain-driven-design`, `persistence-design` (read guidance) | is any copy a projection with a freshness rule, or a second model that can drift |
| 3. simplicity | `codebase-design` (deletion test), `domain-driven-design` (choosing a rule mechanism) | is this the smallest mechanism — transaction script, constraint, policy — before an aggregate or a layer |
| 4. the contract held by a mechanism | `backward-compatibility-strategy`, `idempotency-design-for-apis` | which test, shared fixture, strict schema or database constraint holds it — not a new gate |
| 5. tests and mutations, refusals and races | `codebase-design` (interface is the test surface), `idempotency-design-for-apis` (atomic claim, in-flight duplicate) | which test proves each rule, which mutation must fail it, which race is tested |
| 6. the architecture document matches the code | — | the page says which document lines change in the same commit (ADR-0081) |
| 7. checked on the screen, failure paths included | `idempotency-design-for-apis`, `backward-compatibility-strategy` | what the user sees on a retry, a timeout, a refused or stale write |
| 8. the next feature fits without reworking the model | `domain-driven-design` (strategic model), `service-boundaries` (validate a candidate boundary) | name the next feature and what it would have to change |

**A shape decision gets a blind second shape** (ADR-0090): a new data or state model, a change of state owner, a public contract (`/v2`, `backend/prisma/schema.prisma`, `shared/`) or a new module. Before the lead writes its page, Codex — read-only, with the owner's architecture, the task and the skill files of the table above, never the lead's draft — writes half a page: owner of each state and write, the write's answer, retry and idempotency, old consumers, failures on the screen. The lead then writes its page and compares both on the eight points; where Codex's is stronger it is taken or put to the owner in one line. One call, not a review round; the one plan review still follows. Ordinary tasks: no second shape.

**A contract is held by a test, not a gate** (ADR-0090): ADR-0088 point 4's mechanism is a test beside the code, a shared fixture both sides read (`shared/fixtures/status-model-reads.json`: the backend checks its answer against it, `AweiroCore` decodes it), a strict schema or a database constraint. A new enum value that reaches `/v2` goes into the shared fixture in the same commit.

**Lines of the page.** Alternatives (at least two plus "leave it as it is"), trade-offs, risks, module boundaries, testability and migration are **lines of the same page**, a sentence or a short table each — not sections that grow into versions. A choice among them that moves the score is the owner's one-line question.

**Technical ADRs** — `docs/architecture/decisions/` in `adr-md`'s discipline (two options at least, consequences good and bad, `Proposed` until the owner accepts): only for a boundary decision that outlives the feature, written in the same commit as the code; most pages need none.

**Boundaries the page states, taken from the project's own rules** (`docs/architecture/architecture.md`, `docs/backend/architecture-rules.md`) — named on the page, checked by the existing tests and checks, never by a new script:

- Mapbox nowhere in `Aweiro/`; `FirebaseAuth` only in `Aweiro/Features/Auth/Infrastructure/FirebaseAuthProvider.swift`, `FirebaseCore` only in `Aweiro/App/AppLaunch.swift`.
- A feature names no type of another feature; `Modules/AweiroCore` names no SwiftUI, UIKit or SDK.
- Backend: routes → controller → services → presenters; a controller never touches Prisma; `utils` never imports `domains`; another domain only through its service layer and the allowlist.

The Codex plan review is given this section and the selected skill files by path, with the eight points as its rubric.
