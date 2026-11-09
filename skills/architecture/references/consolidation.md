# Logic consolidation — one rule, one owner

Duplicated business logic is found by meaning, not by text. Two functions with different names in different layers that both decide "is this step finished" are one rule with two owners; two functions with the same body that format two unrelated things are a coincidence.

## Finding candidates

1. **Shape** — `arch.mjs dupes '<glob>' …` lists function pairs whose bodies match after every identifier and number is erased (different names, same logic). `--threshold 0.8` and `--min-tokens 40` by default; lower them for short rules. It is a list for judgement: it finds copies, not rules written twice in different ways.
2. **Vocabulary** — the same domain words in several places: grep the rule's nouns and verbs (status names, phase names, thresholds, units), the same literal constants, the same `switch` over one enum in many files.
3. **Admissions in the code** — comments like "mirrors", "keep in sync with", "same as", "copy of"; tests that assert the same table in two suites.
4. **Second consumers** — a rule the screen computes and the export, the widget, the notification or the server compute again.
5. **Scatter** — one aspect whose change touches many files that only pass data along: the owner is missing, and each stop on the way re-derives a piece of it.

A scout on a cheap model collects candidates with `file:line`; a strong model decides.

## Deciding: are these the same rule?

For each candidate set answer, from the code:
- **Same inputs and the same meaning of the output?** If one copy answers for a draft and the other for a published thing, they may differ on purpose.
- **Do they change together?** History is evidence: `git log` for commits that touched one and should have touched the other — or did, every time.
- **Do they already disagree?** A difference between the copies is either a bug in one (the consolidation fixes it — say which behaviour wins and get that decided, because it changes behaviour) or the proof they are two rules.
- **Who should own it?** The lowest layer that has all the inputs and no knowledge of presentation. If the project has decided who owns rules both sides compute, that decision stands.

## When not to consolidate

- The copies are alike today and belong to things that will diverge.
- The shared version needs a flag, a mode or a callback to serve both callers — that is two rules in one function.
- The only gain is fewer lines.
- The owner would become a place where unrelated responsibilities meet, or a function nobody can read at once.
- The cost of the cut (public API, injection, a new layer) is not paid back by tests that get simpler or defects that become impossible.

Record such a finding as `wontfix` with the reason. That is a result.

## The task

A `consolidation` (or `scatter`) task in the roadmap names:

```json
"consolidation": {
  "owner": "path/of/the/file/that/owns/the/rule",
  "removed": ["oldFunctionName", "OtherCopyName"],
  "consumers": ["files/that/now/call/the/owner"]
}
```

and its plan says: the invariant in one sentence; every consumer and how it reaches the owner; which behaviour wins where the copies differed; the test that pins the rule at its owner (a table of cases, written **before** the copies are removed and green on the old code); one deliberate break of the owner that the test must catch.

`arch.mjs check` then verifies mechanically that the owner exists and that none of the `removed` names is left anywhere in the tree — a consolidation that leaves the old copy "for now" does not pass. Muting the old path with a condition instead of removing it is not consolidation.
