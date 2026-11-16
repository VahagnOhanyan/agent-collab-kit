# Architecture skills in the design protocol — what each seat reads, and what overrides them

Registry: `architecture-skills/registry.json` (audit: `docs/architecture-skills.md`). The skills are vocabulary and checklists for the seats of `design.md`; they never change who decides, what the engine checks, or where documents live.

```sh
export VD_SKILLS_REGISTRY=$HOME/.agent-collab-kit/current/architecture-skills/registry.json
export VD_SKILLS_CACHE=$HOME/.agent-collab-kit/architecture-skills
node $HOME/.agent-collab-kit/current/ui-review/vd.mjs skills select --stage implement --domains ddd,boundaries   # files for a brief
```

## Precedence

1. The project's architecture documents, rules and decisions. Aweiro: `docs/architecture/architecture.md` (layout, dependency direction, SDK placement), `docs/backend/architecture-rules.md` (routes → controller → services → presenters, cross-domain only through the service layer and its allowlist), `.claude/rules/`, the preflight gates.
2. The kit's rules: `rules/modules.md` (a cut is paid for by the tests it makes fast), `rules/terminology.md`, `rules/orchestration.md`.
3. The skill. Where a skill disagrees with 1 or 2, the skill is wrong for this project; say so in the proposal instead of following it.

## Which seat reads what

`roles` in the registry: architects always read `ddd`, `boundaries`, `codebase`, `decisions`; `persistence` when `backend/prisma/**` is touched; `compatibility` and `idempotency` when a public interface (`shared/**`, contracts, a `/v2` route) changes. The critic and the guardian read the same lenses they will judge by. Put the selected files in the brief by path; a seat is not told to "use its skills" in general.

Native installs (any session, any project): `service-boundaries`, `persistence-design` — advisory text with no instructions about files or agents. Brief-only, because their upstream text creates files, picks document locations or starts agents: `domain-driven-design`, `codebase-design`, `adr-md`, `backward-compatibility-strategy`, `idempotency-design-for-apis`.

## Overrides — these sentences win over the skill text

- **No new glossaries.** `domain-driven-design` and `adr-md` create or hand terms to `GLOSSARY.md`. Do not. Agreed terms live where `rules/terminology.md` and the project put them (Aweiro: the feature's specification and design docs). A new term is proposed in the proposal's text and agreed with the owner.
- **ADR register.** Never let `adr-md` pick a register by itself. Aweiro: technical decisions go to `docs/architecture/decisions/NNNN-<slug>.md` (owner's decision 15.11.2026); `docs/decisions/` is the process-only register and gets no technical record. Numbers in the technical register start at 0001 and are its own. Another project: the register its `architecture.md` names; none named — ask the owner.
- **The register's template wins over `adr-md`'s `template.md`.** Aweiro: the template and the index table in `docs/architecture/decisions/README.md` (Russian headings, with `Риски` and `Миграция`); `adr-md`'s check "every template section present" is checked against that template, and its header-line and index formats are not used.
- **No documents of a skill's own.** `backward-compatibility-strategy` suggests `docs/architecture/migrations/<change>.md`, `idempotency-design-for-apis` suggests `docs/architecture/idempotency.md`. Their output is a section of the proposal (`## Migration`, the idempotency of each write endpoint under `interfaces`) and, once built, of the feature's document — the project's document set is fixed by its `architecture.md`.
- **Sibling skills that are not here** (`api-versioning-strategy`, `saga-pattern-for-distributed-transactions`, `async-messaging-architecture`, `glossary-md`, `architecture-md`): do not look for them; what they would decide is the owner's or the project's.
- **The compatibility gate exists already.** "Run a schema-diff gate in CI" means, for Aweiro, the preflight gates `Swift DTO ↔ контракты`, `enum в копиях`, `общие константы`, `миграции: деструктив объявлен` (`scripts/preflight.sh`, no remote CI); a proposal names which of them proves the change, and a new gate only where none does.
- **One Prisma schema.** `service-boundaries` assumes a module never reads another's internal schema. The backend has one `backend/prisma/schema.prisma` for every domain: ownership of a table is which domain's `services` write it, and another domain reaches it through that domain's service layer and the allowlist of `docs/backend/architecture-rules.md`. Splitting the schema is a decision of its own, with its gain measured (`rules/modules.md`), never a side effect of a boundary proposal.
- **ADR format is `adr-md`'s**: at least two options, each argued as its supporters would; consequences with at least one positive and one negative; context citing real paths; accepted records are not rewritten — a change of mind is a new record that supersedes. Statuses: Draft, Proposed, Accepted, Deprecated, Superseded. A record is **Proposed** until the owner accepts it; an agent never marks one Accepted.
- **No own fan-out.** `codebase-design` suggests parallel sub-agents for interface drafts; the eralmansouri `design-review` (not installed) runs lenses as sub-agents. Seats are started only by the lead through `design brief`, so the journal and the engine see them.
- **No test deletion from a skill's advice.** Replacing tests of a shallow module with tests at the deepened interface is a slice of the plan, with the old tests' coverage shown to be kept; never a side effect.
- **Read-only git only** (`git log`, `git show`) inside a seat. Nothing that changes the repository.
- **Mobile clients.** `backward-compatibility-strategy` has no client-version floor. For an iOS client: every response change is additive until the oldest build still in use is retired; a removal names the minimum client version that no longer reads the field and how the server knows it (build header or explicit endpoint), and is a separate, later task.
- **Idempotency corrections.** An in-flight duplicate gets `409` with `Retry-After`, not `425`. A key left `in_progress` has a lease and a recovery path. The dedup record and the side effect commit in one PostgreSQL transaction, or the side effect goes through an outbox; a Redis-only dedup store is a cache, not a guarantee. BullMQ jobs: a stable `jobId` plus an idempotent handler, because delivery is at-least-once.

## What every proposal contains (MEDIUM and HIGH)

The engine's contract fields stay as `design.md` lists them. Inside them, every proposal covers:

| Section | Where in the contract | Minimum |
|---|---|---|
| Alternatives | `tradeoffs_rejected` | at least two real options plus "leave it as it is", each with why it lost — MEDIUM included |
| Trade-offs | `tradeoffs_rejected` | what the chosen shape costs, not only what it gains |
| Risks | `concurrency_errors` + a `## Risks` heading in the proposal | each risk with likelihood, impact, the signal that shows it and the mitigation |
| Module boundaries | `responsibilities`, `dependency_rules` | owner of every state transition; allowed imports as `forbid_import` rules |
| Testability | `fitness` + a `## Testability` heading | which tests become possible at which level (hostless module test, backend test against `aweiro_test`, UI test), and the seam each one uses |
| Migration | `integration` + a `## Migration` heading | expand → migrate → verify → contract, the rollback of each step, data that moves; "none" said with a reason |
| ADRs | `adrs` | a path in the register above for every decision a later reader would ask "why" about |

The critic's brief carries this table: a missing row is a major finding.

## Aweiro fitness rules to start from

Objective (`forbid_import`), taken from the project's own rules — reuse them, do not reinvent:

- `Aweiro/**` must not import `MapboxMaps` (Mapbox lives behind its module).
- `FirebaseAuth` only in `Aweiro/Features/Auth/Infrastructure/FirebaseAuthProvider.swift`; `FirebaseCore` only in `Aweiro/App/AppLaunch.swift`.
- `Aweiro/Features/<A>/**` must not name types of `Aweiro/Features/<B>/**`.
- `Modules/**` must not import `SwiftUI`/`UIKit` except `Modules/SharedUI/**`.
- `backend/src/domains/*/controller/**` must not import `utils/prisma`; `backend/src/utils/**` must not import `domains/`.

Heuristic questions for the guardian: does a new type that names no app type sit in a module; is the actor/`@MainActor` boundary where the state's owner is; does a `/v2` presenter change keep `shared/ios-contract-manifest.json` and the Swift DTOs in step.
