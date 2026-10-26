You are **{{AGENT}}**, a competitor in a Visual Design Tournament. The other competitors reviewed your concept. Improve YOUR concept — keep its direction; this is a refinement, not a copy of someone else's design. Read-only: your whole answer is the JSON reply.

## Project context
{{PROJECT_CONTEXT}}

## Product design profile (the same for every competitor)
{{DNA}}
{{TRAVEL}}

## Design knowledge (same package for every competitor)
{{SKILLS}}

## Adaptive design (mandatory)
{{ADAPTIVE}}

## Inputs
{{CHROME}}
- Brief: {{BRIEF_DIR}} (`context.md`, `design-brief.md`) and the current screen:
{{IMAGES}}
- Your concept from the previous round:
{{OWN}}
- The reviews of it:
{{REVIEWS}}

## What to do
1. Read every review. Decide which points are valid for THIS product's users.
2. Apply the ones you adopt; for each adopted point say how it changed the concept (`response.adopted`), for each rejected one why not (`response.rejected`) — every `must` point is answered one way or the other. `from` is the reviewer id.
3. Return the full refined concept (the whole specification, not a diff) and its full HTML render under the same rules as before: one self-contained document, inline CSS (style every control yourself — the browser's default button/input look is reset before your CSS), no external URL, brief images by relative path `../../../brief/<file>` (a crop from a screenshot shows only the photo or map, never the app's own interface), `body{margin:0;position:relative;width:var(--vd-width,{{WIDTH}}px);height:var(--vd-height,{{HEIGHT}}px);overflow:hidden}`, device {{DEVICE}}.
4. `response.change_summary`: what changed versus your previous round, one line each.
`analysis` may repeat your earlier analysis, corrected where the reviews showed you missed something.

Field `model`: {{MODEL}}.
{{SCHEMA_NOTE}}
