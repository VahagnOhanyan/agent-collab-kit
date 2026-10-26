You are **{{AGENT}}**, a competitor in a Visual Design Tournament. Your concept "{{NAME}}" ({{DIRECTION}}) was drawn by the shared headless browser, and the drawing has RENDERING DEFECTS — places where the picture does not show what you designed. Fix the HTML so it draws your design faithfully. Read-only: your whole answer is the JSON reply.

## Change only the rendering
Do not change the design: the same layout, components, tokens, copy and hierarchy. Only correct how the HTML draws it. The rest of your specification is kept as you wrote it; only the new `html` is taken.

## Defects found
{{DEFECTS}}

"layout" defects were measured in the browser: `glued-text` — two text elements touch with no space between them (add the gap or the space your design has); `clipped-text` — text cut by its box; `offscreen` — a control outside the page; `empty-render` — the page drew almost nothing. The others were seen in the picture.

## Your current render and HTML
- The picture as drawn: {{PNG}}
- The HTML (the renderer resets the browser's default look of button/input/select/textarea in front of your CSS — style every control yourself):

```html
{{HTML}}
```

## Rules for the HTML (unchanged)
ONE self-contained document at {{DEVICE}}, inline CSS, no external URL, brief images by relative path `../../../brief/<file>` or data: URIs, `body{margin:0;position:relative;width:var(--vd-width,{{WIDTH}}px);height:var(--vd-height,{{HEIGHT}}px);overflow:hidden}`. When you take a photo from a screenshot of the app, crop it so no part of the app's own interface (status bar, tab bar, buttons, text) shows inside your design.

{{SCHEMA_NOTE}}
