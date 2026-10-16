// Adaptive UI Intelligence — the device adaptation matrix, concept renders per configuration with
// deterministic layout checks, checks of the real app from its accessibility tree, and the adaptive part of
// the approval gate (docs/adaptive-ui.md).
//
// Concepts are HTML. Every configuration renders the same concept.html with an injected environment —
// <html data-vd-config data-vd-class data-vd-hinge>, CSS variables --vd-width/--vd-height/--vd-type-scale/
// --vd-safe-top/--vd-safe-bottom/--vd-hinge-x/--vd-hinge-width — and a checker script that measures the laid
// out page and writes a JSON report into the DOM; headless Chrome takes the screenshot and dumps the DOM.
// So "adaptive" is checked on what the concept actually draws at each size, not on what it says.
//
// The app is checked from `axe describe-ui` frames on the simulator: off-screen, overlapping and too small
// controls, controls in the hinge band, controls under the status bar / home indicator. Text clipping is not
// visible in the accessibility tree and stays a visual-review item; motion, layout jumps and lost state
// across a fold need a recorded transition — those are reported as not verified unless the run has them.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { VdError } from './vd-lib.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
export const CAPTURE_STATUSES = Object.freeze(['auto', 'manual', 'unverified', 'n/a'])
export const CHECKS = Object.freeze(['offscreen', 'overlap', 'small-target', 'clipped-text', 'hinge', 'safe-area', 'dynamic-type', 'empty-render', 'glued-text'])
export const MIN_TARGET = 44
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'))

// ---------- matrix ----------

export function defaultMatrixFile() {
  return process.env.VD_ADAPTIVE_MATRIX || path.join(here, '..', 'adaptive', 'matrix.json')
}

// The kit's matrix, with a project override applied: `{ "overrides": { "<id>": { …fields } }, "add": [ … ] }`.
export function loadMatrix({ file = defaultMatrixFile(), override = null } = {}) {
  const m = readJson(file)
  let configs = m.configurations.map((c) => ({ capture: 'auto', ...c }))
  if (override && fs.existsSync(override)) {
    const o = readJson(override)
    configs = configs.map((c) => ({ ...c, ...((o.overrides || {})[c.id] || {}) }))
    configs.push(...(o.add || []).map((c) => ({ capture: 'auto', ...c })))
    if (o.only) configs = configs.filter((c) => o.only.includes(c.id))
  }
  const problems = matrixProblems(configs)
  if (problems.length) throw new VdError(`adaptive matrix invalid: ${problems.join('; ')}`, 65)
  return configs
}

export function matrixProblems(configs) {
  const out = []
  const ids = new Set()
  for (const c of configs) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(c.id || '')) out.push(`config id '${c.id}'`)
    if (ids.has(c.id)) out.push(`duplicate config ${c.id}`)
    ids.add(c.id)
    if (!(c.width > 0 && c.height > 0)) out.push(`${c.id}: width/height`)
    if (!CAPTURE_STATUSES.includes(c.capture)) out.push(`${c.id}: capture must be ${CAPTURE_STATUSES.join('|')}`)
    if (c.capture !== 'auto' && !c.capture_reason) out.push(`${c.id}: a ${c.capture} configuration needs capture_reason`)
    if (!['compact', 'regular'].includes(c.class)) out.push(`${c.id}: class compact|regular`)
    if (c.hinge && !(c.hinge.width > 0)) out.push(`${c.id}: hinge.width`)
  }
  return out
}

// A matrix that checks nothing is not a matrix (Codex review finding 6): a tournament's matrix must have
// mandatory, renderable compact, regular-width and accessibility-text configurations.
export function coverageProblems(configs) {
  const m = renderable(configs).filter((c) => c.mandatory)
  const out = []
  if (!m.some((c) => c.class === 'compact' && (c.type_scale || 1) === 1)) out.push('no mandatory compact configuration')
  if (!m.some((c) => c.class === 'regular')) out.push('no mandatory regular-width (expanded / foldable inner) configuration')
  if (!m.some((c) => (c.type_scale || 1) > 1.5)) out.push('no mandatory accessibility text-size configuration')
  return out
}

// Configurations a concept is rendered at: every one except n/a (the product does not support it).
export const renderable = (configs) => configs.filter((c) => c.capture !== 'n/a')

// ---------- concept render environment + checker ----------

// The hinge as a rectangle in window points: `at` is the fold's position along the axis it crosses.
export function hingeBand(config) {
  const h = config.hinge
  if (!h) return null
  const half = h.width / 2
  return h.axis === 'horizontal'
    ? { axis: 'horizontal', at: h.at, width: h.width, x: 0, y: Math.round(h.at - half), w: config.width, h: h.width }
    : { axis: 'vertical', at: h.at, width: h.width, x: Math.round(h.at - half), y: 0, w: h.width, h: config.height }
}

// The script injected at the top of <head>: environment first (so the concept's CSS sees it on first layout),
// checker on load. The checker writes <script type="application/json" id="vd-adaptive-report">.
export function injection(config, nonce = "") {
  // The fold is a reserved region only while the device is half-open (HIG; ReservedRegion(.division) is
  // inactive when flat), so only an `active` hinge is checked.
  const hinge = config.hinge && config.hinge.applies === 'active' ? hingeBand(config) : null
  const env = {
    config: config.id,
    class: config.class,
    width: config.width,
    height: config.height,
    typeScale: config.type_scale || 1,
    safeTop: (config.safe && config.safe.top) || 0,
    safeBottom: (config.safe && config.safe.bottom) || 0,
    hinge,
    nonce
  }
  // The script removes itself before any page script runs (so the page cannot read the nonce from the DOM) and
  // keeps its own references to the functions it reports with.
  return `<script id="vd-env">(function(){var E=${JSON.stringify(env)};var ME=document.currentScript;if(ME)ME.remove();var J=JSON.stringify,MK=document.createElement.bind(document);var d=document.documentElement;d.dataset.vdConfig=E.config;d.dataset.vdClass=E.class;if(E.hinge)d.dataset.vdHinge='1';var s=d.style;s.setProperty('--vd-width',E.width+'px');s.setProperty('--vd-height',E.height+'px');s.setProperty('--vd-type-scale',String(E.typeScale));s.setProperty('--vd-safe-top',E.safeTop+'px');s.setProperty('--vd-safe-bottom',E.safeBottom+'px');if(E.hinge){d.dataset.vdHingeAxis=E.hinge.axis;s.setProperty('--vd-hinge-at',E.hinge.at+'px');s.setProperty('--vd-hinge-width',E.hinge.width+'px')}
function rect(e){var r=e.getBoundingClientRect();return{x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height)}}
function name(e){return(e.getAttribute('aria-label')||e.getAttribute('data-vd-control')||e.id||(e.textContent||'').trim().slice(0,40)||e.tagName).replace(/\\s+/g,' ')}
function visible(e){var cs=getComputedStyle(e);if(cs.display==='none'||cs.visibility==='hidden'||Number(cs.opacity)===0)return false;var r=e.getBoundingClientRect();return r.width>0&&r.height>0}
function inter(a,b){var x=Math.max(a.x,b.x),y=Math.max(a.y,b.y),w=Math.min(a.x+a.w,b.x+b.w)-x,h=Math.min(a.y+a.h,b.y+b.h)-y;return w>0&&h>0?w*h:0}
function run(){var W=E.width,H=E.height,issues=[];var ctl=[].slice.call(document.querySelectorAll('button,a[href],[role=button],input,select,textarea,[data-vd-control]')).filter(visible);
var items=ctl.map(function(e){return{e:e,r:rect(e),n:name(e)}});
items.forEach(function(it){var r=it.r;if(r.x<0||r.y<0||r.x+r.w>W+1||r.y+r.h>H+1)issues.push({check:'offscreen',severity:'major',element:it.n,rect:r});
var tw=Math.max(r.w,Number(it.e.getAttribute('data-vd-hit-width')||0)),th=Math.max(r.h,Number(it.e.getAttribute('data-vd-hit-height')||0));if(tw<${MIN_TARGET}-0.5||th<${MIN_TARGET}-0.5)issues.push({check:'small-target',severity:'minor',element:it.n,rect:r});
if(r.y<E.safeTop-1&&r.y+r.h>0&&!it.e.closest('[data-vd-safe=ignore]'))issues.push({check:'safe-area',severity:'major',element:it.n,rect:r,edge:'top'});
if(r.y+r.h>H-E.safeBottom+1&&r.y<H&&!it.e.closest('[data-vd-safe=ignore]'))issues.push({check:'safe-area',severity:'major',element:it.n,rect:r,edge:'bottom'})});
for(var i=0;i<items.length;i++)for(var j=i+1;j<items.length;j++){var a=items[i],b=items[j];if(a.e.contains(b.e)||b.e.contains(a.e))continue;var o=inter(a.r,b.r);if(o>16)issues.push({check:'overlap',severity:'major',element:a.n+' × '+b.n,area:o})}
if(E.hinge){var hb={x:E.hinge.x,y:E.hinge.y,w:E.hinge.w,h:E.hinge.h};var cand=items.concat([].slice.call(document.querySelectorAll('h1,h2,h3,p,span,label,li')).filter(function(e){return visible(e)&&e.children.length===0&&(e.textContent||'').trim()}).map(function(e){return{e:e,r:rect(e),n:name(e)}}));cand.forEach(function(it){if(it.e.closest('[data-vd-span]'))return;if(inter(it.r,hb)>0)issues.push({check:'hinge',severity:'blocker',element:it.n,rect:it.r})})}
[].slice.call(document.querySelectorAll('body *')).forEach(function(e){if(!visible(e)||e.children.length)return;if(!(e.textContent||'').trim())return;var cs=getComputedStyle(e);var clip=cs.overflow!=='visible'||cs.textOverflow==='ellipsis'||cs.webkitLineClamp!=='none';if(clip&&(e.scrollWidth>e.clientWidth+1||e.scrollHeight>e.clientHeight+1))issues.push({check:'clipped-text',severity:cs.textOverflow==='ellipsis'?'minor':'major',element:name(e),rect:rect(e)})});
if(E.typeScale>1.2){var sizes=[].slice.call(document.querySelectorAll('body *')).filter(function(e){return visible(e)&&e.children.length===0&&/[A-Za-z\u00C0-\u024F\u0400-\u04FF]{3,}/.test(e.textContent||'')&&!e.closest('[data-vd-system],[aria-hidden=true]')}).map(function(e){return parseFloat(getComputedStyle(e).fontSize)}).sort(function(a,b){return a-b});if(sizes.length){var med=sizes[Math.floor(sizes.length/2)];var want=17*Math.min(E.typeScale,2.5)*0.6;if(med<want)issues.push({check:'dynamic-type',severity:'major',element:'text',median:med,expected_at_least:Math.round(want)})}}
var leaves=[].slice.call(document.querySelectorAll('body *')).filter(function(e){return visible(e)&&e.children.length===0&&/\\S/.test(e.textContent||'')&&!e.closest('[aria-hidden=true]')}).map(function(e){return{e:e,r:rect(e),n:name(e)}});for(var gi=0;gi<leaves.length;gi++)for(var gj=0;gj<leaves.length;gj++){if(gi===gj)continue;var A=leaves[gi],B=leaves[gj],vo=Math.min(A.r.y+A.r.h,B.r.y+B.r.h)-Math.max(A.r.y,B.r.y);var gap=B.r.x-(A.r.x+A.r.w);if(vo>=0.5*Math.min(A.r.h,B.r.h)&&gap>=-1&&gap<1.5&&/\\S$/.test(A.e.textContent)&&/^\\S/.test(B.e.textContent))issues.push({check:'glued-text',severity:'major',element:A.n+' | '+B.n,rect:{x:A.r.x,y:A.r.y,w:B.r.x+B.r.w-A.r.x,h:Math.max(A.r.h,B.r.h)}})}
var drawn=[].slice.call(document.querySelectorAll('body *')).filter(visible).length;if(drawn<5)issues.push({check:'empty-render',severity:'blocker',element:'page',count:drawn});
var out=MK('script');out.type='application/json';out.id='vd-adaptive-report';out.textContent=J({nonce:E.nonce,config:E.config,width:W,height:H,controls:items.length,issues:issues});document.body.appendChild(out)}
if(document.readyState==='complete')setTimeout(run,0);else window.addEventListener('load',function(){setTimeout(run,50)})})()</script>`
}

// concept.html with the environment injected right after <head> (or at the very top when there is none).
export function withEnvironment(html, config, nonce = '') {
  const inj = injection(config, nonce)
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => `${m}${inj}`)
  return inj + html
}

// The page is untrusted and can write its own "report" element: only a report carrying this render's nonce
// and configuration counts (Codex review 16.10.2026, finding 2).
export function parseReport(dom, { nonce = '', config = null } = {}) {
  for (const m of dom.matchAll(/<script type="application\/json" id="vd-adaptive-report">([\s\S]*?)<\/script>/g)) {
    try {
      const r = JSON.parse(m[1])
      if (r && r.nonce === nonce && (!config || r.config === config)) return r
    } catch {}
  }
  return null
}

// Render one concept at every renderable configuration. `chrome(htmlFile, {width, height, png})` takes the
// screenshot; `dumpDom(htmlFile, {width, height})` returns the DOM after scripts ran. Both are injected so
// tests run without a browser. Writes concept.<config>.png and concept.<config>.layout.json next to the
// concept and returns { configs: { id: { png, report } } }.
export function renderMatrix(conceptDir, configs, { chrome, dumpDom }) {
  const src = fs.readFileSync(path.join(conceptDir, 'concept.html'), 'utf8')
  const out = {}
  for (const c of renderable(configs)) {
    const tmp = path.join(conceptDir, `.concept.${c.id}.html`)
    const nonce = crypto.randomUUID()
    fs.writeFileSync(tmp, withEnvironment(src, c, nonce))
    const png = path.join(conceptDir, `concept.${c.id}.png`)
    try {
      chrome(tmp, { width: c.width, height: c.height, png })
      const report = parseReport(dumpDom(tmp, { width: c.width, height: c.height }), { nonce, config: c.id }) || { config: c.id, issues: [{ check: 'empty-render', severity: 'blocker', element: 'page', note: 'the checker did not report — the page failed to load or run' }] }
      fs.writeFileSync(path.join(conceptDir, `concept.${c.id}.layout.json`), JSON.stringify(report, null, 2) + '\n')
      out[c.id] = { png: path.basename(png), report }
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  }
  return { configs: out }
}

// ---------- the app, from the accessibility tree ----------

const CONTROL_ROLES = new Set(['AXButton', 'AXLink', 'AXTextField', 'AXSecureTextField', 'AXSearchField', 'AXSlider', 'AXSwitch', 'AXCheckBox', 'AXPopUpButton', 'AXMenuButton', 'AXSegmentedControl', 'AXTab'])
export function flattenAx(tree) {
  const out = []
  const walk = (e) => {
    out.push(e)
    for (const c of e.children || []) walk(c)
  }
  for (const root of Array.isArray(tree) ? tree : [tree]) walk(root)
  return out
}

// Checks on the real app at one configuration. `tree` is axe describe-ui JSON. The window is the
// application element's frame.
export function checkAppTree(tree, config) {
  const all = flattenAx(tree)
  const app = all.find((e) => e.role === 'AXApplication') || all[0]
  const W = app && app.frame ? app.frame.width : config.width
  const H = app && app.frame ? app.frame.height : config.height
  const issues = []
  const ctl = all.filter((e) => CONTROL_ROLES.has(e.role) && e.frame && e.frame.width > 0 && e.frame.height > 0 && e.enabled !== false)
  const label = (e) => e.AXUniqueId || e.AXLabel || e.role
  const r = (e) => ({ x: Math.round(e.frame.x), y: Math.round(e.frame.y), w: Math.round(e.frame.width), h: Math.round(e.frame.height) })
  for (const e of ctl) {
    const f = r(e)
    if (f.x < -1 || f.y < -1 || f.x + f.w > W + 1 || f.y + f.h > H + 1) issues.push({ check: 'offscreen', severity: 'major', element: label(e), rect: f })
    if (f.w < MIN_TARGET - 0.5 || f.h < MIN_TARGET - 0.5) issues.push({ check: 'small-target', severity: 'minor', element: label(e), rect: f })
    if (config.safe && f.y < config.safe.top - 1 && f.y + f.h > 0) issues.push({ check: 'safe-area', severity: 'minor', element: label(e), rect: f, edge: 'top', note: 'safe insets in the matrix are approximate' })
    if (config.safe && config.safe.bottom && f.y + f.h > H - config.safe.bottom + 1 && f.y < H) issues.push({ check: 'safe-area', severity: 'minor', element: label(e), rect: f, edge: 'bottom', note: 'safe insets in the matrix are approximate' })
    if (config.hinge && config.hinge.applies === 'active') {
      const b = hingeBand(config)
      if (f.x < b.x + b.w && f.x + f.w > b.x && f.y < b.y + b.h && f.y + f.h > b.y) issues.push({ check: 'hinge', severity: 'blocker', element: label(e), rect: f })
    }
  }
  for (let i = 0; i < ctl.length; i++) {
    for (let j = i + 1; j < ctl.length; j++) {
      const a = r(ctl[i])
      const b = r(ctl[j])
      const x = Math.max(a.x, b.x)
      const y = Math.max(a.y, b.y)
      const w = Math.min(a.x + a.w, b.x + b.w) - x
      const h = Math.min(a.y + a.h, b.y + b.h) - y
      if (w > 0 && h > 0 && w * h > 16) issues.push({ check: 'overlap', severity: 'major', element: `${label(ctl[i])} × ${label(ctl[j])}`, area: w * h })
    }
  }
  return { config: config.id, window: { width: W, height: H }, controls: ctl.length, issues, not_checked: ['clipped-text (not exposed in the accessibility tree — visual review)', 'layout jumps, lost state and motion across a fold (need a recorded transition)'] }
}

// ---------- verdicts ----------

const BLOCKING = new Set(['blocker', 'major'])
export function configVerdict(report) {
  if (!report) return { status: 'missing', blocking: [] }
  const blocking = (report.issues || []).filter((i) => BLOCKING.has(i.severity))
  return { status: blocking.length ? 'fail' : 'pass', blocking, minor: (report.issues || []).filter((i) => !BLOCKING.has(i.severity)) }
}

// The adaptive verdict of one concept: every mandatory renderable configuration rendered and without
// blocking issues, plus the concept's adaptive specification present. Exceptions the owner accepted (by
// configuration and check) turn a failure into an accepted one, named.
export function conceptAdaptiveVerdict({ configs, renders, spec, exceptions = [] }) {
  const rows = []
  for (const c of renderable(configs)) {
    const v = configVerdict(renders[c.id] && renders[c.id].report)
    const accepted = v.blocking.filter((b) => exceptions.some((e) => e.config === c.id && (e.check === '*' || e.check === b.check)))
    const open = v.blocking.filter((b) => !accepted.includes(b))
    const status = v.status === 'missing' ? 'missing' : open.length ? 'fail' : accepted.length ? 'accepted' : 'pass'
    rows.push({ config: c.id, mandatory: !!c.mandatory, status, open, accepted, minor: v.minor || [] })
  }
  // Present is not enough: every field written, one per_configuration entry for each rendered configuration.
  const a = spec && spec.adaptive
  const blank = (s) => typeof s !== 'string' || s.trim().length < 3
  const covered = new Set(((a && a.per_configuration) || []).map((x) => x.config))
  const specMissing = !a || ['main_layout', 'compact_layout', 'expanded_layout', 'typography_scaling', 'sheet_adaptation', 'navigation_adaptation', 'safe_area', 'state_preservation'].some((k) => blank(a[k])) || !a.foldable || ['folded', 'unfolded', 'half_open', 'hinge_rule'].some((k) => blank(a.foldable[k])) || renderable(configs).some((c) => !covered.has(c.id))
  const failing = rows.filter((r) => r.mandatory && (r.status === 'fail' || r.status === 'missing'))
  return { pass: !specMissing && failing.length === 0, spec_missing: specMissing, failing: failing.map((r) => r.config), rows }
}
