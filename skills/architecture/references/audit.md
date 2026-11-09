# Incremental audit — from what the project already knows

The cheapest finding is one somebody already wrote down. The most expensive mistake is to act on one that is no longer true. The audit does both halves: it reuses, and it re-verifies.

## 1. Sources

`sources` in the config are globs for what earlier work left: architecture audits, remediation plans, roadmaps, debt inventories, decision records, review backlogs. `arch.mjs audit` hashes them and returns only `to_read` — new, or changed since the content was last digested. A document is *digested* when `findings --file` names it in `digested_sources`; until then it is listed every time.

Group `to_read` by subsystem and give each group to a read-only scout on a cheap model. Ask for, per finding: the id **as the document writes it**, one-line statement, `file:line` the document cites, the document's own status marker quoted, and what later document it says supersedes it. Ask for the document's roadmap items the same way. The scout does not judge.

Prefix ids with a short source tag so two audits' "A1" do not collide (`ios1005-A1`). Keep `source` (path) and `source_ref` (the id in the document).

## 2. Freshness — a finding is a claim about today's code

A document's date is not the finding's truth. For each candidate decide one of:

| Status | When |
|---|---|
| `open` | You opened the cited code now and the defect is there. Evidence: current `file:line` |
| `fixed` | The code no longer has it. Note the commit or the task that closed it if the history shows it |
| `outdated` | The code it describes is gone or reshaped so the finding no longer means anything |
| `wontfix` | A recorded decision says so. Cite the decision |
| `unverified` | Not checked yet, or cannot be checked from code (needs a device, production data). Never planned on |

Rules that keep this honest:
- A number in an audit (lines, counts, cycles) is re-measured, not copied.
- A finding that a later audit or a decision record contradicts takes the later one's side, and says so in `note`.
- Batch verification is the `adversarial-audit` procedure: one agent per finding whose job is to **refute** it from code and history. Zero survivors is a valid result.
- `stale_findings` from `arch.mjs audit` are open findings whose evidence files changed since verification: verify them again before any task is planned on them (the engine refuses the plan otherwise).

## 3. What no document names

- **Duplicated and scattered logic** — `references/consolidation.md`.
- **Structure** — the project's own gates first (import-layer checks, ratchet baselines, module boundary checks): their numbers are the baseline `metrics`, and a ratchet's largest counter is usually a finding nobody had to discover.
- **Size as a symptom, not a finding** — the largest files and the functions with the deepest nesting are where to look, not what to report. The finding is the mixed responsibility or the second owner you find inside.
- **Cycles and reach-ins** — the build system's dependency list, plus a grep for one layer's type names in another layer.

Do not gate what needs judgement, and do not report what a cheap approximation flagged without opening the code.

## 4. Baseline

`metrics` are measured at the first audit (`baseline`) and at each later one. They are the measured half of progress; the 0–10 assessment is the judged half. Report them separately and never let the judged number paper over a measured one that got worse.

## 5. Decisions are part of the inventory

Decision records are sources too, but they produce constraints, not findings: for each one that bounds architecture (module boundaries, who owns a duplicated rule, what must not be re-opened), note it once in the audit report and attach it to every task it constrains. The rationale travels with the task.
