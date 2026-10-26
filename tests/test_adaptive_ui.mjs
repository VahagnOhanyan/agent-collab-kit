// Adaptive UI Intelligence — device matrix, concept renders per configuration with layout checks, checks of
// the app's accessibility tree, the adaptive approval gate and owner exceptions.
// Run: node --test tests/test_adaptive_ui.mjs
//
// The layout checker runs in a real headless Chrome when one is installed (it is JavaScript inside the
// page); those tests are skipped otherwise. The tournament flow uses a fake Chrome that answers --dump-dom
// with a report chosen per configuration, so it runs everywhere.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as va from '../ui-review/vd-adaptive.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
process.env.VD_STAGING_STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-staging-store-'))
const cli = path.join(here, '..', 'ui-review', 'vd.mjs')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vda-test-'))
const CHROME = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/opt/pw-browsers/chromium'].find((c) => fs.existsSync(c))

function realBrowser() {
  const prof = tmp()
  return {
    chrome: (h, { width, height, png }) => spawnSync(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${prof}`, `--window-size=${width},${height}`, `--screenshot=${png}`, `file://${h}`]),
    dumpDom: (h, { width, height }) => spawnSync(CHROME, ['--headless=new', '--disable-gpu', `--user-data-dir=${prof}`, `--window-size=${width},${height}`, '--virtual-time-budget=3000', '--dump-dom', `file://${h}`], { encoding: 'utf8' }).stdout
  }
}
const cfg = (id, over = {}) => ({ id, label: id, class: 'compact', width: 402, height: 874, capture: 'auto', mandatory: true, safe: { top: 62, bottom: 34 }, type_scale: 1, ...over })
const halfOpen = cfg('duo-half-open', { class: 'regular', width: 669, height: 951, hinge: { axis: 'horizontal', at: 475.5, width: 27, applies: 'active' }, capture: 'unverified', capture_reason: 'manual posture' })

// ---------- matrix ----------

test('the kit matrix is valid, covers the required classes, and every non-auto configuration says why', () => {
  const m = va.loadMatrix()
  const ids = m.map((c) => c.id)
  for (const id of ['compact', 'standard', 'large', 'duo-folded', 'duo-unfolded', 'duo-half-open', 'ax-xxxl']) assert.ok(ids.includes(id), id)
  for (const c of m) if (c.capture !== 'auto') assert.ok(c.capture_reason, c.id)
  assert.equal(m.find((c) => c.id === 'duo-unfolded').class, 'regular')
  assert.deepEqual(m.find((c) => c.id === 'duo-folded').width, 466)
  assert.match(m.find((c) => c.id === 'duo-half-open').hinge_source, /475\.5/)
})

test('a project override changes, adds and narrows configurations; a manual one without a reason is refused', () => {
  const d = tmp()
  const o = path.join(d, 'o.json')
  fs.writeFileSync(o, JSON.stringify({ overrides: { landscape: { capture: 'n/a', capture_reason: 'the app is portrait-only' } }, add: [cfg('se', { width: 375, height: 667 })], only: ['standard', 'landscape', 'se'] }))
  const m = va.loadMatrix({ override: o })
  assert.deepEqual(m.map((c) => c.id), ['standard', 'landscape', 'se'])
  assert.equal(m[1].capture_reason, 'the app is portrait-only')
  assert.deepEqual(va.renderable(m).map((c) => c.id), ['standard', 'se'], 'n/a is not rendered')
  assert.match(va.matrixProblems([cfg('x', { capture: 'manual' })]).join(), /needs capture_reason/)
})

test('the hinge band follows its axis', () => {
  assert.deepEqual(va.hingeBand(halfOpen), { axis: 'horizontal', at: 475.5, width: 27, x: 0, y: 462, w: 669, h: 27 })
  assert.equal(va.hingeBand({ ...halfOpen, hinge: { ...halfOpen.hinge, axis: 'vertical', at: 300 } }).x, 287)
})

// ---------- layout checks in a real browser ----------

const bad = `<!doctype html><html><head><style>body{margin:0;position:relative;width:var(--vd-width);height:var(--vd-height);overflow:hidden;font:calc(17px * var(--vd-type-scale)) -apple-system}
.a{position:absolute;left:20px;top:100px;width:60px;height:60px}.b{position:absolute;left:40px;top:120px;width:60px;height:60px}
.small{position:absolute;left:200px;top:100px;width:20px;height:20px}
.fold{position:absolute;left:300px;top:465px;width:80px;height:44px}
.off{position:absolute;left:380px;top:300px;width:120px;height:44px}
.top{position:absolute;left:200px;top:10px;width:60px;height:44px}
.t{position:absolute;left:10px;top:600px;width:100px;white-space:nowrap;overflow:hidden}</style></head>
<body><button class=a>One</button><button class=b>Two</button><button class=small>s</button><button class=fold>Fold</button><button class=off>Off</button><button class=top>Top</button><p class=t>Summer across Europe and beyond</p></body></html>`

const good = `<!doctype html><html><head><style>body{margin:0;position:relative;width:var(--vd-width);height:var(--vd-height);overflow:hidden;font:calc(17px * var(--vd-type-scale)) -apple-system}
.map{position:absolute;inset:0;background:#123}.bar{position:absolute;left:16px;right:16px;bottom:calc(var(--vd-safe-bottom) + 16px);display:flex;flex-wrap:wrap;gap:8px}
.bar button{min-width:44px;min-height:44px;font:inherit}
.title{position:absolute;left:16px;right:16px;top:calc(var(--vd-safe-top) + 8px);margin:0;font-size:calc(22px * var(--vd-type-scale));overflow-wrap:anywhere}
[data-vd-hinge] .bar{bottom:auto;top:calc(var(--vd-hinge-at) + var(--vd-hinge-width) / 2 + 16px)}</style></head>
<body><div class=map data-vd-span data-vd-safe=ignore></div><h1 class=title>Summer across Europe</h1><div class=bar><button>Members</button><button>Steps</button><button aria-label="Add">+</button></div><div>a</div><div>b</div></body></html>`

test('the checker finds off-screen, overlapping, too small, safe-area, clipped and on-the-fold elements', { skip: !CHROME && 'no headless Chrome' }, () => {
  const d = tmp()
  fs.writeFileSync(path.join(d, 'concept.html'), bad)
  const r = va.renderMatrix(d, [cfg('standard'), halfOpen], realBrowser())
  const checks = (id) => [...new Set(r.configs[id].report.issues.map((i) => i.check))].sort()
  assert.deepEqual(checks('standard'), ['clipped-text', 'offscreen', 'overlap', 'safe-area', 'small-target'])
  assert.ok(checks('duo-half-open').includes('hinge'))
  assert.ok(!checks('duo-half-open').includes('offscreen'), 'at 669 pt the wide button fits')
  assert.ok(fs.existsSync(path.join(d, 'concept.standard.png')) && fs.existsSync(path.join(d, 'concept.standard.layout.json')))
  assert.ok(!fs.readdirSync(d).some((f) => f.startsWith('.concept.')), 'temporary per-configuration copies are removed')
})

test('a responsive concept passes every configuration, including AX5 text and the active fold', { skip: !CHROME && 'no headless Chrome' }, () => {
  const d = tmp()
  fs.writeFileSync(path.join(d, 'concept.html'), good)
  const configs = [cfg('compact', { width: 390, height: 844, safe: { top: 47, bottom: 34 } }), cfg('ax-xxxl', { type_scale: 3.12 }), cfg('duo-folded', { width: 466, height: 678, safe: { top: 44, bottom: 20 } }), halfOpen]
  const r = va.renderMatrix(d, configs, realBrowser())
  for (const c of configs) assert.deepEqual(r.configs[c.id].report.issues.filter((i) => i.severity !== 'minor'), [], c.id)
})

test('at an accessibility text size, text that does not scale is a dynamic-type failure; status bar and SDK logos are exempt', { skip: !CHROME && 'no headless Chrome' }, () => {
  const page = (css) => `<!doctype html><html><head><style>body{margin:0;width:var(--vd-width);height:var(--vd-height);overflow:hidden}${css}</style></head><body><div data-vd-system><span style="font-size:12px">9:41</span><span style="font-size:12px">mapbox</span></div><h1>Summer across Europe</h1><p>Jun 10 – Jun 16, 2024</p><p>Members and Steps</p><div>a</div><div>b</div></body></html>`
  const ax = cfg('ax-xxxl', { type_scale: 3.12 })
  const fixed = tmp()
  fs.writeFileSync(path.join(fixed, 'concept.html'), page('h1,p{font-size:17px;margin:0}'))
  const f = va.renderMatrix(fixed, [ax], realBrowser()).configs['ax-xxxl'].report.issues
  assert.ok(f.some((i) => i.check === 'dynamic-type'), JSON.stringify(f))
  const scaled = tmp()
  fs.writeFileSync(path.join(scaled, 'concept.html'), page('h1,p{font-size:calc(17px * var(--vd-type-scale));margin:0;overflow-wrap:anywhere}'))
  const s = va.renderMatrix(scaled, [ax], realBrowser()).configs['ax-xxxl'].report.issues
  assert.ok(!s.some((i) => i.check === 'dynamic-type'), 'the 12 px status bar and logo are not counted')
})

test('a page that forges its own passing report is not believed, and cannot read a local file', { skip: !CHROME && 'no headless Chrome' }, () => {
  const d = tmp()
  const secret = path.join(d, 'secret.txt')
  fs.writeFileSync(secret, 'TOP-SECRET')
  const forged = `<!doctype html><html><head></head><body><button style="position:absolute;left:380px;top:300px;width:120px;height:44px">Off</button>
<script type="application/json" id="vd-adaptive-report">{"nonce":"","config":"standard","issues":[]}</script>
<script>fetch('file://${secret}').then(r=>r.text()).then(t=>{document.title='LEAK:'+t}).catch(()=>{document.title='blocked'})</script><div>a</div><div>b</div><div>c</div></body></html>`
  fs.writeFileSync(path.join(d, 'concept.html'), forged)
  const r = va.renderMatrix(d, [cfg('standard')], realBrowser())
  assert.ok(r.configs.standard.report.issues.some((i) => i.check === 'offscreen'), 'the real measurement, not the forged empty report')
  const prof = tmp()
  const dom = spawnSync(CHROME, ['--headless=new', '--disable-gpu', `--user-data-dir=${prof}`, '--proxy-server=http://127.0.0.1:9', '--host-resolver-rules=MAP * ~NOTFOUND', '--virtual-time-budget=3000', '--dump-dom', `file://${path.join(d, 'concept.html')}`], { encoding: 'utf8' }).stdout
  assert.doesNotMatch(dom, /TOP-SECRET/, 'without --allow-file-access-from-files a file:// page cannot fetch another local file')
})

// ---------- verdicts ----------

const rep = (issues) => ({ report: { issues } })
const fullSpec = (ids) => ({ main_layout: 'map with a bottom sheet', compact_layout: 'sheet stacks, chips wrap', expanded_layout: 'map + detail side by side at regular width', rearrangement: ['bar stacks at AX sizes'], typography_scaling: 'wraps, never truncates', sheet_adaptation: 'side panel at regular width', navigation_adaptation: 'stack in compact, split in regular', safe_area: 'map under bars, controls inside', state_preservation: 'selected step kept', foldable: { folded: 'one column', unfolded: 'two columns', half_open: 'controls off the fold', hinge_rule: 'nothing on the fold' }, per_configuration: ids.map((c) => ({ config: c, layout: 'compact', notes: 'ok' })) })
test('concept verdict: mandatory failures block, owner exceptions are named, a missing render or spec fails', () => {
  const configs = [cfg('standard'), halfOpen, cfg('advisory', { mandatory: false })]
  const spec = { adaptive: fullSpec(['standard', 'duo-half-open', 'advisory']) }
  const ok = va.conceptAdaptiveVerdict({ configs, spec, renders: { standard: rep([]), 'duo-half-open': rep([{ check: 'small-target', severity: 'minor' }]), advisory: rep([{ check: 'overlap', severity: 'major' }]) } })
  assert.equal(ok.pass, true, 'an advisory failure does not block')
  const fold = va.conceptAdaptiveVerdict({ configs, spec, renders: { standard: rep([]), 'duo-half-open': rep([{ check: 'hinge', severity: 'blocker' }]) } })
  assert.deepEqual([fold.pass, fold.failing], [false, ['duo-half-open']])
  const acc = va.conceptAdaptiveVerdict({ configs, spec, renders: { standard: rep([]), 'duo-half-open': rep([{ check: 'hinge', severity: 'blocker' }]) }, exceptions: [{ config: 'duo-half-open', check: 'hinge' }] })
  assert.equal(acc.pass, true)
  assert.equal(acc.rows.find((r) => r.config === 'duo-half-open').status, 'accepted')
  assert.deepEqual(va.conceptAdaptiveVerdict({ configs, spec, renders: { standard: rep([]) } }).failing, ['duo-half-open'], 'no render = missing = fail')
  assert.equal(va.conceptAdaptiveVerdict({ configs, spec: {}, renders: { standard: rep([]), 'duo-half-open': rep([]) } }).spec_missing, true)
  const hollow = { adaptive: { ...fullSpec([]), main_layout: '' } }
  assert.equal(va.conceptAdaptiveVerdict({ configs, spec: hollow, renders: { standard: rep([]), 'duo-half-open': rep([]), advisory: rep([]) } }).spec_missing, true, 'empty strings and missing per-configuration entries are not a specification')
})

// ---------- the app's accessibility tree ----------

test('app checks from axe frames: off-screen, overlapping, small and on-the-fold controls; static text ignored', () => {
  const el = (role, x, y, w, h, id) => ({ role, frame: { x, y, width: w, height: h }, AXUniqueId: id, enabled: true, children: [] })
  const tree = [{ role: 'AXApplication', frame: { x: 0, y: 0, width: 669, height: 951 }, children: [el('AXButton', 10, 470, 60, 44, 'fold'), el('AXButton', 600, 100, 100, 44, 'off'), el('AXButton', 100, 100, 50, 50, 'a'), el('AXButton', 110, 110, 50, 50, 'b'), el('AXButton', 300, 300, 30, 30, 'tiny'), el('AXStaticText', 0, 470, 669, 20, 'text')] }]
  const r = va.checkAppTree(tree, halfOpen)
  const by = (c) => r.issues.filter((i) => i.check === c).map((i) => i.element)
  assert.deepEqual(by('hinge'), ['fold'])
  assert.deepEqual(by('offscreen'), ['off'])
  assert.deepEqual(by('overlap'), ['a × b'])
  assert.deepEqual(by('small-target'), ['tiny'])
  assert.ok(r.not_checked.some((x) => /clipped-text/.test(x)), 'what the tree cannot show is said')
  const flat = va.checkAppTree(tree, { ...halfOpen, hinge: { ...halfOpen.hinge, applies: 'flat' } })
  assert.ok(!flat.issues.some((i) => i.check === 'hinge'), 'the fold is not reserved when flat')
})

// ---------- tournament: brief with a matrix, renders, gate, exceptions ----------

function fakeChrome(dir, reports) {
  const f = path.join(dir, 'chrome')
  fs.writeFileSync(f, `#!/usr/bin/env node
const fs = require('fs'); const a = process.argv.slice(2); const src = a.at(-1).replace('file://', '')
const shot = a.find((x) => x.startsWith('--screenshot=')); if (shot) fs.writeFileSync(shot.slice(13), 'png')
if (a.includes('--dump-dom')) { const m = /\\.concept\\.([a-z0-9-]+)\\.html$/.exec(src); const R = ${JSON.stringify(reports)}; const id = m ? m[1] : 'primary'; const nn = (/"nonce":"([^"]*)"/.exec(fs.readFileSync(src, 'utf8')) || [])[1] || ''
  process.stdout.write('<html><body><script type="application/json" id="vd-adaptive-report">' + JSON.stringify({ nonce: nn, config: id, issues: R[id] || [] }) + '</script></body></html>') }
`)
  fs.chmodSync(f, 0o755)
  return f
}
const adaptiveSpec = fullSpec(['standard', 'duo-half-open', 'ax'])
const conceptReply = (name) => ({ model: 'm', analysis: { weaknesses: [], strengths_to_keep: [] }, concept: { name, direction: 'd', rationale: ['r'], components: [], typography: [], colors: [], spacing: [], radii: [], materials: [], motion: [], interactions: [], preserved: [], behaviour_changes: [], adaptive: [], accessibility: [], risks: [] }, html: '<html><body>' + 'x'.repeat(300) + '</body></html>', response: { adopted: [], rejected: [], change_summary: [] }, skills_used: [], adaptive: adaptiveSpec })

function tournament(reports) {
  const root = tmp()
  fs.mkdirSync(path.join(root, '.collab', 'approvals'), { recursive: true })
  const matrix = path.join(root, 'matrix.json')
  fs.writeFileSync(matrix, JSON.stringify({ schema_version: 1, configurations: [cfg('standard'), halfOpen, cfg('ax', { type_scale: 3.12 }), cfg('landscape', { width: 874, height: 402, capture: 'n/a', capture_reason: 'portrait-only app', mandatory: false })] }))
  const env = { ...process.env, VD_ROOT: root, VD_APPROVALS_DIR: path.join(root, '.collab', 'approvals'), VD_CHROME: fakeChrome(root, reports), KIT_COLLAB_BIN: '/nonexistent', VD_REVOCATIONS_FILE: path.join(root, 'revocations.jsonl') }
  const vd = (...a) => {
    const r = spawnSync(process.execPath, [cli, ...a], { cwd: root, encoding: 'utf8', env })
    return { code: r.status, out: (r.stdout || '') + (r.stderr || '') }
  }
  const dir = vd('init', 'trip-detail', '--mode', 'tournament').out.trim()
  fs.writeFileSync(path.join(dir, 'baseline-default.png'), 'png')
  fs.writeFileSync(path.join(dir, 'context.md'), 'ctx')
  fs.writeFileSync(path.join(root, 'db.md'), 'brief')
  vd('mark', dir, 'capture', 'done')
  const b = vd('brief', dir, '--design-brief', path.join(root, 'db.md'), '--domains', 'none', '--matrix', matrix, '--competitors', 'claude,codex')
  assert.equal(b.code, 0, b.out)
  vd('mark', dir, 'brief', 'done')
  return { root, dir, vd }
}
function compete(t) {
  for (const a of ['claude', 'codex']) {
    const b = t.vd('stage-begin', t.dir, 'compete-r0', a, '--vendor', 'codex', '--model', 'm')
    assert.equal(b.code, 0, b.out)
    fs.writeFileSync(JSON.parse(b.out).raw, JSON.stringify(conceptReply(a)))
    const f = t.vd('stage-finish', t.dir, 'compete-r0', a)
    assert.equal(f.code, 0, f.out)
  }
  assert.equal(t.vd('collect', t.dir, 'compete-r0').code, 0)
}
function toReview(t) {
  t.vd('mark', t.dir, 'compete', 'done')
  for (const a of ['claude', 'codex']) {
    const b = JSON.parse(t.vd('stage-begin', t.dir, 'review-r0', a, '--vendor', 'codex').out)
    const author = a === 'claude' ? 'codex' : 'claude'
    const sc = Object.fromEntries(['hierarchy', 'typography', 'spacing', 'premium', 'photography', 'map_overlays', 'ux_consistency', 'accessibility', 'platform', 'motion', 'feasibility', 'design_system', 'compact_usability', 'expanded_composition', 'dynamic_type', 'safe_areas', 'fold_awareness', 'navigation_consistency', 'gesture_conflicts', 'layout_stability', 'adaptation_quality'].map((k) => [k, 6]))
    fs.writeFileSync(b.raw, JSON.stringify({ model: 'm', skills_used: [], reviews: [{ author, strengths: [], weaknesses: [], improvements: [], ux_regressions: [], accessibility: [], implementation_risks: [], scores: sc, confidence: 'low', summary: 's', adaptive_issues: [{ config: 'duo-half-open', issue: 'button on the fold', evidence: 'concept.duo-half-open.png bottom bar', severity: 'blocker' }] }] }))
    assert.equal(t.vd('stage-finish', t.dir, 'review-r0', a).code, 0)
  }
  t.vd('collect', t.dir, 'review-r0')
  t.vd('mark', t.dir, 'crossreview', 'done')
  t.vd('mark', t.dir, 'refine', 'skipped')
  assert.equal(t.vd('preview', t.dir).code, 0)
  assert.equal(t.vd('mark', t.dir, 'review', 'done').code, 0)
}

test('a brief without a device matrix needs the owner\'s waiver, and a matrix that checks too little is refused', () => {
  const root = tmp()
  const env = { ...process.env, VD_ROOT: root, KIT_COLLAB_BIN: '/nonexistent' }
  const vd = (...a) => spawnSync(process.execPath, [cli, ...a], { cwd: root, encoding: 'utf8', env })
  const dir = vd('init', 's', '--mode', 'tournament').stdout.trim()
  fs.writeFileSync(path.join(dir, 'baseline-default.png'), 'png')
  fs.writeFileSync(path.join(dir, 'context.md'), 'c')
  fs.writeFileSync(path.join(root, 'db.md'), 'b')
  assert.equal(vd('brief', dir, '--design-brief', path.join(root, 'db.md'), '--domains', 'none', '--matrix', 'none').status, 64)
  const thin = path.join(root, 'm.json')
  fs.writeFileSync(thin, JSON.stringify({ schema_version: 1, configurations: [cfg('standard'), cfg('adv', { class: 'regular', mandatory: false })] }))
  const r = vd('brief', dir, '--design-brief', path.join(root, 'db.md'), '--domains', 'none', '--matrix', thin)
  assert.equal(r.status, 65)
  assert.match(r.stderr, /no mandatory regular-width.*no mandatory accessibility/)
})

test('every concept is rendered and checked at each renderable configuration; n/a is not rendered; the prompt carries the contract', () => {
  const t = tournament({})
  const b = JSON.parse(t.vd('stage-begin', t.dir, 'compete-r0', 'claude', '--vendor', 'claude').out)
  const p = fs.readFileSync(b.prompt, 'utf8')
  assert.match(p, /rendered by the shared browser at EVERY configuration/)
  assert.match(p, /`duo-half-open` duo-half-open: 669×951 pt, regular width.*FOLD: horizontal band 27 pt at 475\.5 pt/)
  assert.match(p, /Not applicable to this product: `landscape` — portrait-only app/)
  t.vd('stage-abort', t.dir, 'compete-r0', 'claude', 'test')
  compete({ ...t, vd: t.vd })
})

// The owner chooses a concept (refused while its adaptive verdict fails), the spec is written for it, and
// the one approval request then names the verdict. Returns the choose result.
function chooseWithSpec(t, id) {
  const c = t.vd('choose', t.dir, id, 'Владелец: беру этот')
  if (c.code !== 0) return c
  const st = JSON.parse(fs.readFileSync(path.join(t.dir, 'state.json'), 'utf8'))
  fs.writeFileSync(path.join(t.dir, 'spec.json'), JSON.stringify({ spec_version: 1, run_id: st.run_id, concept_id: st.choice.concept, concept_version: st.choice.version, concept_fingerprint: st.choice.fingerprint, screen: 's', tokens: { color: [], typography: [], spacing: [], radius: [], elevation: [] }, components: [], layout: { hierarchy: [], constraints: [], safe_area: 'x', responsive: [] }, interactions: [], motion: [], accessibility: { contrast: 'x', dynamic_type: 'x', hit_targets: 'x', voiceover: [], reduce_motion: 'x' }, assets: [], behaviour_changes: [], design_system_changes: [] }))
  assert.equal(t.vd('mark', t.dir, 'spec', 'done').code, 0)
  return c
}

test('approval needs a passing adaptive verdict; the owner can accept a documented exception, which is part of what is approved', () => {
  const t = tournament({ 'duo-half-open': [{ check: 'hinge', severity: 'blocker', element: 'Steps' }] })
  compete(t)
  const c = JSON.parse(fs.readFileSync(path.join(t.dir, 'concepts.json'), 'utf8')).concepts.find((x) => x.id === 'C')
  assert.equal(c.adaptive_note, 'adaptive: FAIL in duo-half-open')
  for (const f of ['concept.standard.png', 'concept.standard.layout.json', 'concept.duo-half-open.png']) assert.ok(fs.existsSync(path.join(t.dir, 'competitors', 'claude', 'r0', f)), f)
  assert.ok(!fs.existsSync(path.join(t.dir, 'competitors', 'claude', 'r0', 'concept.landscape.png')))
  toReview(t)
  const refused = chooseWithSpec(t, 'C')
  assert.equal(refused.code, 1)
  assert.match(refused.out, /fails in duo-half-open/)
  assert.equal(t.vd('adaptive-accept', t.dir, 'C', 'duo-half-open/hinge').code, 64, 'words required')
  const acc = t.vd('adaptive-accept', t.dir, 'C', 'duo-half-open/hinge', 'Владелец: на сгибе пока оставляем, этап 2')
  assert.match(acc.out, /C@v2: adaptive: pass with owner exceptions duo-half-open\/hinge/)
  assert.equal(chooseWithSpec(t, 'C').code, 0)
  const summary = t.vd('approval-request', t.dir).out.trim()
  assert.match(summary, /— adaptive: pass with owner exceptions duo-half-open\/hinge$/)
  const id = 'apr_adapt1'
  fs.writeFileSync(path.join(t.root, '.collab', 'approvals', `${id}.json`), JSON.stringify({ status: 'granted', action: { summary } }))
  t.vd('approval-link', t.dir, id)
  assert.equal(t.vd('check-approval', t.dir).code, 0)
  // Withdrawing the exception changes the adaptive file → new version → the grant no longer covers it.
  fs.writeFileSync(path.join(t.dir, 'adaptive-exceptions.json'), '{}')
  t.vd('adaptive-accept', t.dir, 'X', 'standard/*', 'unrelated')
  const closed = t.vd('check-approval', t.dir)
  assert.equal(closed.code, 1)
  assert.match(closed.out, /now v3|fingerprint mismatch/)
})

test('a concept that passes everywhere is offered for approval with the pass in the approval text; the device matrix is in the preview', () => {
  const t = tournament({})
  compete(t)
  toReview(t)
  assert.equal(chooseWithSpec(t, 'X').code, 0)
  const s = t.vd('approval-request', t.dir)
  assert.equal(s.code, 0, s.out)
  assert.match(s.out, /adaptive: all 3 mandatory configurations pass/)
  const html = fs.readFileSync(path.join(t.dir, 'preview.html'), 'utf8')
  const data = JSON.parse(html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/)[1])
  assert.ok(data.adaptive && data.adaptive.configs.some((c) => c.id === 'duo-half-open'))
  assert.deepEqual(Object.keys(data.adaptive.concepts).sort(), ['C', 'X'])
  assert.match(html, /Device Matrix/)
  assert.doesNotThrow(() => new Function(html.match(/<script>([\s\S]*?)<\/script>/)[1]))
})

test('adaptive-app reports every configuration honestly: checked, missing, manual, unverified, n/a', () => {
  const t = tournament()
  const el = (role, x, y, w, h, id) => ({ role, frame: { x, y, width: w, height: h }, AXUniqueId: id, enabled: true, children: [] })
  fs.writeFileSync(path.join(t.dir, 'device-baseline-standard.png'), 'png')
  fs.writeFileSync(path.join(t.dir, 'device-baseline-standard.ax.json'), JSON.stringify([{ role: 'AXApplication', frame: { x: 0, y: 0, width: 402, height: 874 }, children: [el('AXButton', 10, 100, 44, 44, 'ok')] }]))
  const o = path.join(t.root, '.ui-review')
  fs.mkdirSync(o, { recursive: true })
  fs.writeFileSync(path.join(o, 'adaptive-matrix.json'), JSON.stringify({ only: ['standard', 'large', 'duo-unfolded', 'duo-half-open', 'landscape'], overrides: { landscape: { capture: 'n/a', capture_reason: 'my-app is portrait-only' } } }))
  const r = t.vd('adaptive-app', t.dir, '--stage', 'baseline')
  assert.equal(r.code, 0, r.out)
  const rows = JSON.parse(fs.readFileSync(path.join(t.dir, 'adaptive-baseline.json'), 'utf8')).rows
  const st = Object.fromEntries(rows.map((x) => [x.config, x.status]))
  assert.deepEqual(st, { standard: 'checked: pass', large: 'missing', 'duo-unfolded': 'manual', 'duo-half-open': 'unverified', landscape: 'n/a' })
  assert.match(rows[0].evidence, /not a physical device/)
})

test('adaptive-app does not judge a display that is off or a tree in another coordinate space', { skip: spawnSync('which', ['magick']).status !== 0 && 'no ImageMagick' }, () => {
  const t = tournament()
  const el = (x, id) => ({ role: 'AXButton', frame: { x, y: 10, width: 44, height: 44 }, AXUniqueId: id, enabled: true, children: [] })
  const o = path.join(t.root, '.ui-review')
  fs.mkdirSync(o, { recursive: true })
  fs.writeFileSync(path.join(o, 'adaptive-matrix.json'), JSON.stringify({ only: ['standard', 'large'] }))
  spawnSync('magick', ['-size', '30x30', 'xc:black', path.join(t.dir, 'device-baseline-standard.png')])
  fs.writeFileSync(path.join(t.dir, 'device-baseline-standard.ax.json'), JSON.stringify([{ role: 'AXApplication', frame: { x: 0, y: 0, width: 402, height: 874 }, children: [el(10, 'a')] }]))
  spawnSync('magick', ['-size', '30x30', 'gradient:', path.join(t.dir, 'device-baseline-large.png')])
  fs.writeFileSync(path.join(t.dir, 'device-baseline-large.ax.json'), JSON.stringify([{ role: 'AXApplication', frame: { x: 0, y: 0, width: 440, height: 956 }, children: [el(700, 'x'), el(760, 'y'), el(10, 'z')] }]))
  assert.equal(t.vd('adaptive-app', t.dir, '--stage', 'baseline').code, 0)
  const st = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(t.dir, 'adaptive-baseline.json'), 'utf8')).rows.map((x) => [x.config, x.status]))
  assert.deepEqual(st, { standard: 'blank', large: 'mismatch' })
})

test('glued text: two labels drawn touching are a defect, the same labels with a space are not', { skip: !CHROME && 'no headless Chrome' }, () => {
  const page = (sep) => `<!doctype html><html><head></head><body style="margin:0;width:402px;height:874px;font:17px -apple-system"><div style="display:flex;padding:40px"><span>My story</span>${sep}<span>Published</span></div><p>a</p><p>b</p><p>c</p><p>d</p></body></html>`
  const one = (html) => {
    const d = tmp()
    fs.writeFileSync(path.join(d, 'concept.html'), html)
    return va.renderMatrix(d, [cfg('standard', { safe: { top: 0, bottom: 0 } })], realBrowser()).configs.standard.report.issues.filter((i) => i.check === 'glued-text')
  }
  const glued = one(page(''))
  assert.equal(glued.length, 1)
  assert.match(glued[0].element, /My story \| Published/)
  assert.deepEqual(one(page('<span style="width:6px"></span>')), [])
})
