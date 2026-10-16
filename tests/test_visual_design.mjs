// Visual Design Studio — state, transitions, approval gate, resume, audit merge, preview, schemas.
// Run: node --test tests/test_visual_design.mjs
//
// Self-contained: every test builds its own repo-like root in a temp dir; no model, simulator,
// collab installation or Chrome is touched. vd.mjs is exercised as a CLI (spawn) where the exit
// code is the contract, and vd-lib.mjs directly where the logic is.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as vd from '../ui-review/vd-lib.mjs'
import { firstJsonObject } from '../ui-review/gemini-parse.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const uireview = path.join(here, '..', 'ui-review')
const cli = path.join(uireview, 'vd.mjs')

function root() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-test-'))
  fs.mkdirSync(path.join(dir, '.collab', 'approvals'), { recursive: true })
  return dir
}

function run(rootDir, ...args) {
  const r = spawnSync(process.execPath, [cli, ...args], {
    cwd: rootDir,
    encoding: 'utf8',
    env: { ...process.env, VD_ROOT: rootDir, VD_APPROVALS_DIR: path.join(rootDir, '.collab', 'approvals') }
  })
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') }
}

const png = (dir, name, bytes = 'png') => fs.writeFileSync(path.join(dir, name), bytes)
const json = (dir, name, data) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data, null, 2))

const finding = (id, severity = 'major') => ({
  id, screen: 'trip-detail', state: 'default', screenshot: 'baseline-default.png', axis: 'typography',
  issue: 'title too light', evidence: 'header', severity, user_impact: 'harder to scan', proposal: 'use cardTitle',
  complexity: 'low', confidence: 'medium', files: []
})

// A run advanced to `review` done with three concepts (A,B: codex image + html; C: html only).
function runAtReview(rootDir) {
  const dir = run(rootDir, 'init', 'trip-detail').out.trim()
  png(dir, 'baseline-default.png')
  assert.equal(run(rootDir, 'mark', dir, 'capture', 'done').code, 0)
  json(dir, 'audit-codex.json', { model: 'x', rubric_note: 'n', findings: [finding('X1', 'minor'), finding('X2', 'blocker')] })
  json(dir, 'audit-gemini.json', { model: 'g', rubric_note: 'n', findings: [finding('G1')] })
  assert.equal(run(rootDir, 'merge-audit', dir).code, 0)
  assert.equal(run(rootDir, 'mark', dir, 'audit', 'done').code, 0)
  json(dir, 'explore.json', {
    image_tool: 'image_gen',
    baseline_problems: [],
    variants: [
      { id: 'A', name: 'Refined', direction: 'calm', changes: ['c'], preserved: ['p'], image_path: '', render_prompt: '' },
      { id: 'B', name: 'Premium', direction: 'depth', changes: ['c'], preserved: ['p'], image_path: '', render_prompt: '' }
    ]
  })
  png(dir, 'variant-A.png', 'A-img')
  png(dir, 'variant-B.png', 'B-img')
  fs.writeFileSync(path.join(dir, 'concept-A.html'), '<html>A</html>')
  fs.writeFileSync(path.join(dir, 'concept-C.html'), '<html>C</html>')
  png(dir, 'concept-C.html.png', 'C-png')
  json(dir, 'concepts-meta.json', { C: { name: 'Cinematic', direction: 'photo-first', behaviour_changes: ['tap on cover opens the album'] } })
  assert.equal(run(rootDir, 'concepts-collect', dir).code, 0)
  assert.equal(run(rootDir, 'mark', dir, 'concepts', 'done').code, 0)
  assert.equal(run(rootDir, 'preview', dir).code, 0)
  assert.equal(run(rootDir, 'mark', dir, 'review', 'done').code, 0)
  return dir
}

function grant(rootDir, id, summary, status = 'granted') {
  json(path.join(rootDir, '.collab', 'approvals'), `${id}.json`, { id, status, action: { summary }, resolved_by: 'owner' })
}

function requestAndLink(rootDir, dir, concept, aprId = 'apr_test_1') {
  const r = run(rootDir, 'approval-request', dir, concept)
  assert.equal(r.code, 0, r.out)
  const summary = r.out.trim()
  assert.equal(run(rootDir, 'approval-link', dir, aprId).code, 0)
  return summary
}

test('init creates a numbered run with every stage pending; a second run the same day gets the next number', () => {
  const r = root()
  const a = run(r, 'init', 'trip-detail').out.trim()
  const b = run(r, 'init', 'trip-detail').out.trim()
  assert.match(a, /\.ui-review\/trip-detail\/\d{4}-\d{2}-\d{2}-1$/)
  assert.match(b, /-2$/)
  const st = vd.readState(a)
  assert.deepEqual(Object.keys(st.stages), vd.STAGE_IDS)
  assert.ok(Object.values(st.stages).every((s) => s.status === 'pending'))
  assert.notEqual(run(r, 'init', 'Bad Slug').code, 0)
})

test('a stage cannot run before the stages it needs, nor be marked done without its outputs', () => {
  const r = root()
  const dir = run(r, 'init', 's').out.trim()
  let x = run(r, 'mark', dir, 'audit', 'running')
  assert.equal(x.code, 1)
  assert.match(x.out, /needs capture/)
  x = run(r, 'mark', dir, 'capture', 'done')
  assert.equal(x.code, 1)
  assert.match(x.out, /no baseline-\*\.png/)
  png(dir, 'baseline-default.png')
  assert.equal(run(r, 'mark', dir, 'capture', 'done').code, 0)
  json(dir, 'audit.json', { run_id: 'x', sources: [], findings: [] }) // sources minItems 1 → invalid
  x = run(r, 'mark', dir, 'audit', 'done')
  assert.equal(x.code, 1)
  assert.match(x.out, /does not match audit-merged\.schema\.json/)
})

test('merge-audit numbers findings VD-xx, keeps the source, sorts by severity, records failed and skipped sources', () => {
  const r = root()
  const dir = run(r, 'init', 's').out.trim()
  json(dir, 'audit-codex.json', { model: 'gpt', rubric_note: 'n', findings: [finding('X1', 'nit'), finding('X2', 'blocker')] })
  fs.writeFileSync(path.join(dir, 'audit-gemini.failed'), 'agy exited 1: RESOURCE_EXHAUSTED')
  assert.equal(run(r, 'merge-audit', dir).code, 0)
  const a = JSON.parse(fs.readFileSync(path.join(dir, 'audit.json'), 'utf8'))
  assert.deepEqual(a.findings.map((f) => [f.id, f.severity, f.source_id]), [['VD-02', 'blocker', 'X2'], ['VD-01', 'nit', 'X1']])
  assert.deepEqual(a.sources.map((s) => [s.source, s.status]), [['codex', 'ok'], ['gemini', 'failed'], ['claude', 'skipped']])
  assert.match(a.sources[1].reason, /RESOURCE_EXHAUSTED/)
  assert.deepEqual(vd.validateSchema(a, vd.loadSchema(uireview, 'audit-merged.schema.json')), [])
})

test('merge-audit refuses when no source succeeded — "nobody ran" is not "nothing found"', () => {
  const r = root()
  const dir = run(r, 'init', 's').out.trim()
  fs.writeFileSync(path.join(dir, 'audit-codex.failed'), 'limit')
  const x = run(r, 'merge-audit', dir)
  assert.equal(x.code, 65)
  assert.match(x.out, /no audit source/)
})

test('concepts-collect builds concepts.json from Codex renders and HTML prototypes, with authors and behaviour changes', () => {
  const r = root()
  const dir = runAtReview(r)
  const c = JSON.parse(fs.readFileSync(path.join(dir, 'concepts.json'), 'utf8'))
  assert.deepEqual(c.concepts.map((x) => x.id), ['A', 'B', 'C'])
  const A = c.concepts[0]
  assert.equal(A.codex_image, 'variant-A.png')
  assert.equal(A.html, 'concept-A.html')
  assert.deepEqual(A.authors, { codex_image: 'codex', html: 'claude' })
  assert.deepEqual(c.concepts[2].behaviour_changes, ['tap on cover opens the album'])
  assert.ok(c.concepts.every((x) => x.version === 1))
})

test('a concept whose artifacts change becomes a new version; unchanged ones keep theirs', () => {
  const r = root()
  const dir = runAtReview(r)
  png(dir, 'variant-A.png', 'A-img-redrawn')
  assert.equal(run(r, 'concepts-collect', dir).code, 0)
  const c = JSON.parse(fs.readFileSync(path.join(dir, 'concepts.json'), 'utf8'))
  assert.equal(c.concepts.find((x) => x.id === 'A').version, 2)
  assert.equal(c.concepts.find((x) => x.id === 'B').version, 1)
})

test('approval gate: nothing past approval moves without a request', () => {
  const r = root()
  const dir = runAtReview(r)
  const x = run(r, 'mark', dir, 'approval', 'done')
  assert.equal(x.code, 1)
  assert.match(x.out, /approval gate closed: no approval requested/)
  assert.equal(run(r, 'check-approval', dir).code, 1)
})

test('approval gate: a pending or denied collab approval keeps it closed', () => {
  const r = root()
  const dir = runAtReview(r)
  const summary = requestAndLink(r, dir, 'B')
  grant(r, 'apr_test_1', summary, 'pending')
  let x = run(r, 'mark', dir, 'approval', 'done')
  assert.equal(x.code, 1)
  assert.match(x.out, /'pending', not 'granted'/)
  grant(r, 'apr_test_1', summary, 'denied')
  x = run(r, 'check-approval', dir)
  assert.equal(x.code, 1)
  assert.match(x.out, /'denied'/)
})

test('approval gate: a granted approval of a different action does not open it', () => {
  const r = root()
  const dir = runAtReview(r)
  const summary = requestAndLink(r, dir, 'B')
  grant(r, 'apr_test_1', summary.replace('concept B@v1', 'concept A@v1'))
  const x = run(r, 'check-approval', dir)
  assert.equal(x.code, 1)
  assert.match(x.out, /approves a different action/)
})

test('approval gate: granted for the exact concept and fingerprint opens it; later stages then move', () => {
  const r = root()
  const dir = runAtReview(r)
  const summary = requestAndLink(r, dir, 'B')
  assert.match(summary, /^visual-design: implement concept B@v1 \(Premium\) of run trip-detail\/.+ — artifacts sha256:[0-9a-f]{16}$/)
  grant(r, 'apr_test_1', summary)
  assert.equal(run(r, 'check-approval', dir).code, 0)
  assert.equal(run(r, 'mark', dir, 'approval', 'done').code, 0)
  assert.equal(run(r, 'mark', dir, 'spec', 'running').code, 0)
})

test('approval gate: changing the approved concept\'s pixels after the grant closes it again', () => {
  const r = root()
  const dir = runAtReview(r)
  const summary = requestAndLink(r, dir, 'B')
  grant(r, 'apr_test_1', summary)
  assert.equal(run(r, 'mark', dir, 'approval', 'done').code, 0)
  png(dir, 'variant-B.png', 'B-img-tweaked')
  const y = run(r, 'check-approval', dir)
  assert.equal(y.code, 1)
  assert.match(y.out, /fingerprint mismatch/)
})

test('approval gate: editing state.json to a fresh fingerprint does not reopen it (the granted text is the truth)', () => {
  const r = root()
  const dir = runAtReview(r)
  const summary = requestAndLink(r, dir, 'B')
  grant(r, 'apr_test_1', summary)
  png(dir, 'variant-B.png', 'B-img-swapped-after-grant')
  const st = vd.readState(dir)
  const concepts = vd.readConcepts(dir)
  st.approval.fingerprint = vd.conceptFingerprint(dir, concepts.concepts.find((c) => c.id === 'B'))
  vd.writeState(dir, st)
  const x = run(r, 'check-approval', dir)
  assert.equal(x.code, 1)
  assert.match(x.out, /does not describe concept B@v1 as it is on disk/)
})

test('approval gate: pointing state.json at another concept does not reopen it', () => {
  const r = root()
  const dir = runAtReview(r)
  const summary = requestAndLink(r, dir, 'B')
  grant(r, 'apr_test_1', summary)
  const st = vd.readState(dir)
  const A = vd.readConcepts(dir).concepts.find((c) => c.id === 'A')
  st.approval.concept = 'A'
  st.approval.fingerprint = vd.conceptFingerprint(dir, A)
  vd.writeState(dir, st)
  assert.equal(run(r, 'check-approval', dir).code, 1)
  assert.equal(run(r, 'mark', dir, 'approval', 'done').code, 1)
})

test('approval gate: dropping a behaviour change the owner saw closes it, like redrawing the image', () => {
  const r = root()
  const dir = runAtReview(r)
  const summary = requestAndLink(r, dir, 'C')
  grant(r, 'apr_test_1', summary)
  assert.equal(run(r, 'check-approval', dir).code, 0)
  const file = path.join(dir, 'concepts.json')
  const c = JSON.parse(fs.readFileSync(file, 'utf8'))
  c.concepts.find((k) => k.id === 'C').behaviour_changes = []
  fs.writeFileSync(file, JSON.stringify(c))
  const x = run(r, 'check-approval', dir)
  assert.equal(x.code, 1)
  assert.match(x.out, /fingerprint mismatch/)
})

test('a hybrid inherits the behaviour changes of the concepts it takes parts from', () => {
  const r = root()
  const dir = runAtReview(r)
  assert.equal(run(r, 'combine', dir, 'typography=A,sheet=C').code, 0)
  fs.writeFileSync(path.join(dir, 'concept-H.html'), '<html>H</html>')
  assert.equal(run(r, 'concepts-collect', dir).code, 0)
  const H = vd.readConcepts(dir).concepts.find((k) => k.id === 'H')
  assert.deepEqual(H.behaviour_changes, ['C: tap on cover opens the album'])
})

test('validate cannot be skipped, and cannot be done while validate.json has a blocking mismatch', () => {
  const state = vd.newState({ runId: 'x', screen: 'x' })
  for (const s of ['capture', 'audit', 'concepts', 'review', 'approval', 'spec', 'implement']) state.stages[s].status = 'done'
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-val-'))
  assert.match(vd.transitionBlocker(state, dir, 'validate', 'skipped', { schemaDir: uireview }), /cannot be skipped/)
  const mismatch = (severity, cls) => ({ class: cls, severity, description: 'd', evidence: 'e', component: '' })
  json(dir, 'validate.json', { model: 'm', summary: 's', states: [{ state: 'default', mismatches: [mismatch('major', 'typography')] }] })
  assert.match(vd.transitionBlocker(state, dir, 'validate', 'done', { schemaDir: uireview }), /1 blocking mismatch/)
  json(dir, 'validate.json', { model: 'm', summary: 's', states: [{ state: 'default', mismatches: [mismatch('major', 'dynamic_content'), mismatch('minor', 'spacing')] }] })
  assert.equal(vd.transitionBlocker(state, dir, 'validate', 'done', { schemaDir: uireview }), null)
})

test('paths: render-html refuses ids that are not one capital letter; a run id with .. does not resolve', () => {
  const r = root()
  const dir = runAtReview(r)
  const x = run(r, 'render-html', dir, '../x')
  assert.equal(x.code, 64)
  assert.equal(run(r, 'status', '../trip-detail/../../etc').code, 66)
})

test('approval gate cannot be skipped', () => {
  const r = root()
  const dir = runAtReview(r)
  for (const stage of ['approval', 'spec', 'implement']) {
    const x = run(r, 'mark', dir, stage, 'skipped')
    assert.equal(x.code, 1, stage)
    assert.match(x.out, /cannot be skipped|needs/)
  }
})

test('spec must be for the approved concept and version, and match spec.schema.json', () => {
  const r = root()
  const dir = runAtReview(r)
  const summary = requestAndLink(r, dir, 'B')
  grant(r, 'apr_test_1', summary)
  assert.equal(run(r, 'mark', dir, 'approval', 'done').code, 0)
  const st = vd.readState(dir)
  const spec = {
    spec_version: 1, run_id: st.run_id, concept_id: 'A', concept_version: 1, concept_fingerprint: st.approval.fingerprint, screen: 'trip-detail',
    tokens: { color: [], typography: [{ role: 'title', token: 'TravelTypography.cardTitle', new: false, reason: '' }], spacing: [], radius: [], elevation: [] },
    components: [], layout: { hierarchy: [], constraints: [], safe_area: 'x', responsive: [] }, interactions: [], motion: [],
    accessibility: { contrast: 'x', dynamic_type: 'x', hit_targets: 'x', voiceover: [], reduce_motion: 'x' },
    assets: [], behaviour_changes: [], design_system_changes: []
  }
  json(dir, 'spec.json', spec)
  let x = run(r, 'mark', dir, 'spec', 'done')
  assert.equal(x.code, 1)
  assert.match(x.out, /spec\.json is for concept A@v1, the approval is for B@v1/)
  json(dir, 'spec.json', { ...spec, concept_id: 'B', tokens: { ...spec.tokens, typography: [{ role: 'title', token: 'x' }] } })
  x = run(r, 'mark', dir, 'spec', 'done')
  assert.equal(x.code, 1)
  assert.match(x.out, /missing 'new'/)
  json(dir, 'spec.json', { ...spec, concept_id: 'B' })
  assert.equal(run(r, 'mark', dir, 'spec', 'done').code, 0)
})

test('re-running concepts drops the approval and re-opens later stages', () => {
  const r = root()
  const dir = runAtReview(r)
  const summary = requestAndLink(r, dir, 'B')
  grant(r, 'apr_test_1', summary)
  assert.equal(run(r, 'mark', dir, 'approval', 'done').code, 0)
  assert.equal(run(r, 'mark', dir, 'concepts', 'running').code, 0)
  const st = vd.readState(dir)
  assert.equal(st.approval, null)
  assert.equal(st.stages.review.status, 'pending')
  assert.equal(st.stages.approval.status, 'pending')
})

test('resume: next names the first unfinished stage and done stages are not repeated', () => {
  const r = root()
  const dir = runAtReview(r)
  const x = run(r, 'next', dir)
  assert.equal(x.code, 0)
  assert.match(x.out, /^approval \(pending\)/)
  const st = vd.readState(dir)
  assert.deepEqual(['capture', 'audit', 'concepts', 'review'].map((s) => st.stages[s].attempts), [0, 0, 0, 0])
  assert.match(run(r, 'status').out, /next: approval/)
  // resolvable by run id as well as by directory
  assert.equal(run(r, 'next', st.run_id).code, 0)
})

test('cancel stops every further transition', () => {
  const r = root()
  const dir = run(r, 'init', 's').out.trim()
  png(dir, 'baseline-default.png')
  assert.equal(run(r, 'cancel', dir, 'owner', 'changed', 'mind').code, 0)
  const x = run(r, 'mark', dir, 'capture', 'done')
  assert.equal(x.code, 1)
  assert.match(x.out, /cancelled/)
  assert.match(run(r, 'next', dir).out, /cancelled: owner changed mind/)
})

test('validation is bounded: a fourth validate attempt is refused and the gate names blocking mismatches', () => {
  const state = vd.newState({ runId: 'x', screen: 'x' })
  for (const s of ['capture', 'audit', 'concepts', 'review', 'approval', 'spec', 'implement']) state.stages[s].status = 'done'
  state.stages.validate.attempts = vd.MAX_VALIDATE_ATTEMPTS
  assert.match(vd.transitionBlocker(state, '/nonexistent', 'validate', 'running', { schemaDir: uireview }), /escalate/)
  const verdict = vd.validationVerdict({
    states: [{ state: 'default', mismatches: [
      { class: 'dynamic_content', severity: 'major', description: 'other photo', evidence: '', component: '' },
      { class: 'typography', severity: 'major', description: 'title weight', evidence: '', component: 'Header.swift' },
      { class: 'spacing', severity: 'minor', description: '2pt', evidence: '', component: '' }
    ] }]
  })
  assert.equal(verdict.pass, false)
  assert.deepEqual(verdict.blocking.map((b) => b.class), ['typography'])
})

test('combine writes a hybrid recipe and warns about behaviour changes it drags in; unknown concepts are refused', () => {
  const r = root()
  const dir = runAtReview(r)
  assert.notEqual(run(r, 'combine', dir, 'typography=Z').code, 0)
  const x = run(r, 'combine', dir, 'typography=A,cards=B,sheet=C')
  assert.equal(x.code, 0)
  assert.match(x.out, /behaviour changes come along/)
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'merge-H.json'), 'utf8'))
  assert.deepEqual(m.recipe, { typography: 'A', cards: 'B', sheet: 'C' })
  // The hybrid becomes a concept once it has an artifact, and its recipe is part of what is approved.
  fs.writeFileSync(path.join(dir, 'concept-H.html'), '<html>H</html>')
  assert.equal(run(r, 'concepts-collect', dir).code, 0)
  const c = JSON.parse(fs.readFileSync(path.join(dir, 'concepts.json'), 'utf8'))
  const H = c.concepts.find((k) => k.id === 'H')
  assert.equal(H.merge_spec, 'merge-H.json')
  assert.ok(vd.conceptFiles(dir, H).some((f) => f.endsWith('merge-H.json')))
})

test('preview embeds every concept, finding and source, and cannot be broken out of by data', () => {
  const r = root()
  const dir = runAtReview(r)
  json(path.join(dir), 'concepts-meta.json', { C: { name: '</script><script>alert(1)</script>', direction: 'x' } })
  assert.equal(run(r, 'concepts-collect', dir).code, 0)
  assert.equal(run(r, 'preview', dir).code, 0)
  const html = fs.readFileSync(path.join(dir, 'preview.html'), 'utf8')
  const data = JSON.parse(html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/)[1])
  assert.deepEqual(data.concepts.map((c) => c.id), ['A', 'B', 'C'])
  assert.equal(data.findings.length, 3)
  assert.deepEqual(data.sources.map((s) => s.status), ['ok', 'ok', 'skipped'])
  assert.equal((html.match(/<\/script>/g) || []).length, 2, 'only the two real script tags close')
  assert.match(html, /ничего не записывает/)
})

test('firstJsonObject finds the JSON in a prose reply, braces inside strings included', () => {
  assert.deepEqual(firstJsonObject('Sure! {"a":"x}y","b":{"c":1}} trailing {"no":1}'), { a: 'x}y', b: { c: 1 } })
  assert.equal(firstJsonObject('no json here'), null)
  assert.deepEqual(firstJsonObject('{broken {"ok":true}'), { ok: true })
})

test('every schema the workflow ships is itself valid JSON and the validator supports its $refs', () => {
  for (const f of fs.readdirSync(uireview).filter((x) => x.endsWith('.schema.json'))) {
    const s = JSON.parse(fs.readFileSync(path.join(uireview, f), 'utf8'))
    assert.equal(s.type, 'object', f)
  }
  const spec = vd.loadSchema(uireview, 'spec.schema.json')
  assert.deepEqual(vd.validateSchema({ role: 'r', token: 't', new: false, reason: '' }, { $ref: '#/$defs/token' }, '$', spec), [])
})

test('the codex output schemas follow strict structured-output rules (every property required, no extras)', () => {
  // codex exec --output-schema rejects a schema with optional properties.
  const strict = (s, where) => {
    if (s.type === 'object' && s.properties) {
      assert.equal(s.additionalProperties, false, `${where}: additionalProperties`)
      assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort(), `${where}: required`)
      for (const [k, v] of Object.entries(s.properties)) strict(v, `${where}.${k}`)
    }
    if (s.items) strict(s.items, `${where}[]`)
  }
  for (const f of ['audit.schema.json', 'validate.schema.json', 'explore.schema.json']) strict(vd.loadSchema(uireview, f), f)
})

test('model resolves a registry ref and refuses an unknown one', () => {
  const r = root()
  const models = path.join(r, 'models.json')
  fs.writeFileSync(models, JSON.stringify({ models: [{ ref: 'sol', id: 'gpt-x-sol' }] }))
  const ok = spawnSync(process.execPath, [cli, 'model', 'sol'], { encoding: 'utf8', env: { ...process.env, KIT_MODELS_JSON: models } })
  assert.equal(ok.stdout.trim(), 'gpt-x-sol')
  const bad = spawnSync(process.execPath, [cli, 'model', 'nope'], { encoding: 'utf8', env: { ...process.env, KIT_MODELS_JSON: models } })
  assert.equal(bad.status, 65)
})
