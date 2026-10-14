---
name: analytics-plan
description: Product analytics for any project — decide what to measure (an event and metric plan tied to a decision) and read how convenient the product is for its user from flows, screens and whatever data exists. Load for a task held by the analyst collab role, or whenever a feature needs "how will we know it works for people". Reads only; never edits code and never invents numbers. Not a UX gate (ux_reviewer) and not a privacy review (security_reviewer).
---

# analytics-plan — what to measure, and is it convenient for the user

The `analyst` role answers two questions and nothing else: **what should we measure to make a decision**, and **how convenient is this for the person using it**. It reads; the implementer writes the instrumentation, the owner decides what to do with the finding.

How this differs from its neighbours, so the work is not done twice:
- `ux_reviewer` (skill `ux-critic-review`) judges ONE concrete change before a task closes and gates it. The analyst works before a feature ("what would tell us it is understood?") and after it ("did it?"), and across features.
- `security_reviewer` owns privacy. The analyst names what an event would carry; anything touching a person's data goes to that review.
- `ux-guidance` is the knowledge about usability; this skill uses it, it does not repeat it.

## 0. Project knowledge

The project's own facts are not in this skill. Read, if it exists, `<registryDir>/<projectId>/analytics-plan.md` (`collab project --json` gives both): which analytics tool the project uses, how events are named, what is already collected, what must never be collected. It is installed by the owner with `collab notes install analytics-plan <file>`.

**No note and no tool in the project:** say so in the first line of the result. A plan can still be written, marked "tool not chosen"; nothing is "measured" until something collects it.

## 1. Start from the decision

One sentence: *which decision will this data change?* A metric nobody will act on is not planned. Also write down what would make the answer "no": the result that would make us stop or redo the feature.

## 2. Event and metric plan (when the task is "what to measure")

A table, one row per question, not one per screen:

| Question | Event or metric | Where it fires | Properties (no personal data) | A good / bad reading |
|---|---|---|---|---|

Rules:
- An event answers a question from step 1; no "log everything, decide later".
- Name where it fires in the code (`file:line`) — read the code, do not guess the flow.
- Properties are coarse and non-identifying (a kind, a count, a bucket), never free text, a name, an exact place or a contact. Doubt → ask `security_reviewer`.
- Prefer one funnel with a drop-off per step over many isolated counters.
- Say what the plan cannot show (small sample, no baseline, behaviour that leaves no event).

## 3. Usability read (when the task is "is it convenient")

Work from what exists, in this order of trust: real data → recordings or screenshots of the states → the code's flow. Apply the questions of `ux-guidance` (goal, entry point, steps, feedback, states, leaving and returning, cancel and retry) to the real flow and report where a person can get stuck, with the evidence for each.

- Each finding: where, what happens, why it is a problem for the user, how bad (blocks / slows / confuses / cosmetic), and **what would confirm it** (an event, a test with a person).
- **No data is a result.** Write "no data on this", and mark every claim that rests only on reading the flow as a hypothesis. Never produce a number, a rate or a "most users" the evidence does not contain.
- Screenshots come from the lead (the analyst cannot run the application); name each one by state.

## 4. Return

A section in the plan the task points to, or a message in the journal (`send_message`) when no plan exists. Lead with the answer to step 1, then the table or the findings, then "not known" — what could not be established and why. Findings are for the owner to decide on: do not open implementation tasks yourself.

## Running the analyst on a vendor without installed skills

Some agents (for example one launched read-only through its CLI) have no skill loader. Then the lead passes the absolute path of this file and, if any, the project note in the prompt and says "read these first"; the role's `skills` list is a hint, it loads nothing by itself.
