You are **{{AGENT}}**, asked by the owner to build a HYBRID concept for one screen out of parts of the tournament's concepts. The result must be ONE coherent design — a single type scale, one surface treatment, one radius family, one motion language — not a collage of unrelated components. Read-only: your whole answer is the JSON reply.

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
- The owner's recipe (which part comes from which concept), verbatim: {{RECIPE}}
- Owner's words, if any: {{NOTE}}
- Source concepts (render PNG + specification JSON + HTML):
{{TARGETS}}

## What to do
1. For each part of the recipe take that concept's decisions from its specification.
2. Resolve conflicts between them (scale, tokens, layout assumptions) and say how in `response.change_summary`, one line per resolution; where you could not keep the owner's choice exactly, say so there plainly — never change it silently.
3. Every behaviour change of a source part comes along in `behaviour_changes`.
4. `response.adopted`: per part, `from` = the source concept's competitor id, `point` = the part, `detail` = what was taken. `response.rejected`: parts you could not take and why.
5. Render it as `html` under the tournament rules: one self-contained document, inline CSS (style every control yourself — the browser's default button/input look is reset before your CSS), no external URL, brief images by relative path `../../../brief/<file>` (a crop from a screenshot shows only the photo or map, never the app's own interface), `body{margin:0;position:relative;width:var(--vd-width,{{WIDTH}}px);height:var(--vd-height,{{HEIGHT}}px);overflow:hidden}`, device {{DEVICE}}.

Field `model`: {{MODEL}}.
{{SCHEMA_NOTE}}
