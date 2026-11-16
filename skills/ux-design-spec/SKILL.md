---
name: ux-design-spec
description: Write a feature's UX specification — surfaces with agreed terms, every state (empty, loading, error, offline, permission, partial) and how it is entered and left, interactions and what is deliberately impossible, visual requirements by design-system name, accessibility and adaptive layout — into docs/features/<id>/ux.md, before the UI is built. Use at the design stage of feature-lifecycle when ux_impact is above NONE, or when asked "UX спецификация", "состояния экрана", "ux design spec" for one feature. Not a redesign tool (ui-review, visual-design) and not the UX review (ux-critic-review).
---

# ux-design-spec — how it behaves for the person, written before it is built

Template: `~/.agent-collab-kit/current/skills/feature-lifecycle/templates/ux.md`. The project's design system and its design decisions always win; read the project's design rule first.

## Steps

1. Load `ux-guidance` and read only the references of this feature's `ux_domains`.
2. Fill the template from the spec's use cases: every use case's steps happen on some surface in some state — if one does not, a state or a surface is missing.
3. **States table** is the core: a state × event view of the screen. For anything with async work or state between events, write who owns each piece of state and when it ends (the project's rule for stateful mechanisms, where it has one) — then the table.
4. Visual requirements name tokens and components of the design system, never literal values. A new look of an existing screen goes through the owner's approval (`ui-review` / `visual-design`), not through this file.
5. Questions about behaviour the owner has not decided go into the card's `questions[]` — do not pick a behaviour silently.
6. Link it: `"docs": { "ux": "docs/features/<id>/ux.md" }` in the card; `node $ARCH feature check <id> --for design`.
7. After implementation: ux_impact HIGH (or MEDIUM with an ambiguous interaction) → `ux-critic-review` by the `ux_reviewer` role; a screenshot where it adds something (`ui-shot`).
