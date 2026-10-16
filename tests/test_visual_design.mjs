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
    env: { ...process.env, VD_ROOT: rootDir, VD_APPROVALS_DIR: path.join(rootDir, '.collab', 'approvals'), VD_REVOCATIONS_FILE: path.join(rootDir, 'revocations.jsonl') }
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
  assert.match(summary, /^visual-design: approve the style of concept B@v1 \(Premium\) of run trip-detail\/.+ — artifacts sha256:[0-9a-f]{64}$/)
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
  let root
  const strict = (s, where) => {
    if (s.$ref) s = root.$defs[s.$ref.replace('#/$defs/', '')]
    if (s.type === 'object' && s.properties) {
      assert.equal(s.additionalProperties, false, `${where}: additionalProperties`)
      assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort(), `${where}: required`)
      for (const [k, v] of Object.entries(s.properties)) strict(v, `${where}.${k}`)
    }
    if (s.items) strict(s.items, `${where}[]`)
  }
  for (const f of ['audit.schema.json', 'validate.schema.json', 'explore.schema.json', 'refine.schema.json']) {
    root = vd.loadSchema(uireview, f)
    strict(root, f)
  }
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

// ---------- refinements ("X, but change it like this") ----------

const scores5 = { visual_quality: 4, ux_clarity: 4, product_fit: 4, design_system_consistency: 4, ios_nativeness: 4, accessibility: 3, implementation_ease: 4, maintainability: 4, regression_safety: 4, functional_preservation: 5 }
const refinement = (element, behaviour = false) => ({ element, change: `${element}: change`, why: 'w', finding_ids: ['VD-01'], behaviour_change: behaviour })
function refineReply(model, pickBase = 'B') {
  return {
    model,
    concepts: [
      { concept_id: 'A', verdict: 'drop', keep: [], refinements: [], scores: scores5, notes: '' },
      { concept_id: 'B', verdict: 'refine', keep: ['card'], refinements: [refinement('sheet colour'), refinement('playback reveal', true)], scores: scores5, notes: 'n' },
      { concept_id: 'C', verdict: 'keep', keep: ['photo'], refinements: [], scores: scores5, notes: '' }
    ],
    pick: { base_concept_id: pickBase, refinements: [refinement('dates line')], borrow: [{ from_concept_id: 'C', element: 'cover', why: 'w' }], why: 'w' },
    risks: ['r']
  }
}

test('refine.schema.json accepts a full critic reply and refuses one without refinements per concept', () => {
  const schema = vd.loadSchema(uireview, 'refine.schema.json')
  assert.deepEqual(vd.validateSchema(refineReply('g'), schema), [])
  const bad = refineReply('g')
  delete bad.concepts[1].refinements
  assert.ok(vd.validateSchema(bad, schema).some((e) => /missing 'refinements'/.test(e)))
  const badVerdict = refineReply('g')
  badVerdict.concepts[0].verdict = 'maybe'
  assert.ok(vd.validateSchema(badVerdict, schema).length)
})

test('gemini-parse validates against the schema it is given (refine) and writes the reply', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-parse-'))
  const raw = path.join(dir, 'raw.json')
  fs.writeFileSync(raw, JSON.stringify({ status: 'SUCCESS', response: 'Here:\n' + JSON.stringify(refineReply('g')) + '\nbye' }))
  const r = spawnSync(process.execPath, [path.join(uireview, 'gemini-parse.mjs'), raw, path.join(dir, 'out.json'), path.join(dir, 'fail'), 'refine.schema.json'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /pick B \+ 1 refinement/)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8')).concepts.length, 3)
})

test('accepting refinements makes a new concept version; behaviour ones are listed as behaviour changes', () => {
  const r = root()
  const dir = runAtReview(r)
  json(dir, 'refine-gemini.json', refineReply('g'))
  json(dir, 'refine-codex.json', refineReply('c'))
  const a = run(r, 'refine-accept', dir, 'B', 'gemini:1,gemini:2,codex:p1')
  assert.equal(a.code, 0, a.out)
  assert.equal(run(r, 'concepts-collect', dir).code, 0)
  const c = JSON.parse(fs.readFileSync(path.join(dir, 'concepts.json'), 'utf8'))
  const B = c.concepts.find((x) => x.id === 'B')
  assert.equal(B.version, 2)
  assert.ok(B.changes.includes('REFINE (gemini): sheet colour — sheet colour: change'))
  assert.ok(B.changes.includes('REFINE (codex): dates line — dates line: change'))
  assert.deepEqual(B.behaviour_changes, ['REFINE (gemini): playback reveal — playback reveal: change'])
  assert.equal(B.authors.refinements, 'gemini, codex')
  assert.equal(c.concepts.find((x) => x.id === 'A').version, 1)
  // a re-collect without a change keeps v2; clearing the list is again a new version
  assert.equal(run(r, 'concepts-collect', dir).code, 0)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'concepts.json'), 'utf8')).concepts.find((x) => x.id === 'B').version, 2)
  assert.equal(run(r, 'refine-accept', dir, 'B', '-').code, 0)
  assert.equal(run(r, 'concepts-collect', dir).code, 0)
  const B3 = JSON.parse(fs.readFileSync(path.join(dir, 'concepts.json'), 'utf8')).concepts.find((x) => x.id === 'B')
  assert.equal(B3.version, 3)
  assert.ok(!B3.changes.some((x) => x.startsWith('REFINE')))
})

test('approval gate: accepting a refinement after the grant closes it — the owner approved the concept without it', () => {
  const r = root()
  const dir = runAtReview(r)
  json(dir, 'refine-gemini.json', refineReply('g'))
  const summary = requestAndLink(r, dir, 'B')
  grant(r, 'apr_test_1', summary)
  assert.equal(run(r, 'check-approval', dir).code, 0)
  assert.equal(run(r, 'refine-accept', dir, 'B', 'gemini:1').code, 0)
  assert.equal(run(r, 'concepts-collect', dir).code, 0)
  assert.equal(run(r, 'check-approval', dir).code, 1)
})

test('refine-accept refuses refs that do not point at a refinement of that concept', () => {
  const r = root()
  const dir = runAtReview(r)
  json(dir, 'refine-gemini.json', refineReply('g'))
  fs.writeFileSync(path.join(dir, 'refine-codex.failed'), 'agy exited 1')
  const cases = [
    ['B', 'gemini:3', /has 2 refinement/],
    ['B', 'gemini:0', /must be/],
    ['A', 'gemini:p1', /pick is B, not A/],
    ['B', 'codex:1', /refine-codex failed/],
    ['B', 'other:1', /no refine-other\.json/],
    ['Z', 'gemini:1', /no concept 'Z'/]
  ]
  for (const [id, ref, re] of cases) {
    const x = run(r, 'refine-accept', dir, id, ref)
    assert.notEqual(x.code, 0, ref)
    assert.match(x.out, re, ref)
  }
  assert.ok(!fs.existsSync(path.join(dir, 'refinements-accepted.json')), 'a refused ref writes nothing')
})

test('preview shows every critic\'s refinements and accepted ones, reports a failed critic, and its script parses', () => {
  const r = root()
  const dir = runAtReview(r)
  json(dir, 'refine-gemini.json', refineReply('g'))
  fs.writeFileSync(path.join(dir, 'refine-codex.failed'), 'quota')
  assert.equal(run(r, 'refine-accept', dir, 'B', 'gemini:1').code, 0)
  assert.equal(run(r, 'preview', dir).code, 0)
  const html = fs.readFileSync(path.join(dir, 'preview.html'), 'utf8')
  const data = JSON.parse(html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/)[1])
  assert.equal(data.refines.gemini.status, 'ok')
  assert.equal(data.refines.gemini.pick.base_concept_id, 'B')
  assert.deepEqual(data.refines.codex, { status: 'failed', reason: 'quota' })
  assert.deepEqual(data.accepted.B.map((x) => x.ref), ['gemini:1'])
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  assert.doesNotThrow(() => new Function(script), 'the page script is valid JavaScript')
  assert.match(html, /Доработки оценщиков/)
})

test('a hybrid takes a source\'s accepted behaviour refinement in the same collect, and a second collect keeps its version', () => {
  const r = root()
  const dir = runAtReview(r)
  json(dir, 'refine-gemini.json', refineReply('g'))
  assert.equal(run(r, 'refine-accept', dir, 'B', 'gemini:2').code, 0)
  assert.equal(run(r, 'combine', dir, 'typography=B,sheet=C').code, 0)
  fs.writeFileSync(path.join(dir, 'concept-H.html'), '<html>H</html>')
  assert.equal(run(r, 'concepts-collect', dir).code, 0)
  const H1 = vd.readConcepts(dir).concepts.find((k) => k.id === 'H')
  assert.deepEqual(H1.behaviour_changes, ['B: REFINE (gemini): playback reveal — playback reveal: change', 'C: tap on cover opens the album'])
  assert.equal(run(r, 'concepts-collect', dir).code, 0)
  const H2 = vd.readConcepts(dir).concepts.find((k) => k.id === 'H')
  assert.equal(H2.version, H1.version)
  assert.deepEqual(H2.behaviour_changes, H1.behaviour_changes)
})

test('a critic that writes ids as B@v1 is read as B, so its refinements can be accepted', () => {
  const r = root()
  const dir = runAtReview(r)
  const reply = refineReply('c')
  for (const c of reply.concepts) c.concept_id += '@v1'
  reply.pick.base_concept_id = 'B@v1'
  reply.pick.borrow[0].from_concept_id = 'C@v1'
  json(dir, 'refine-codex.json', reply)
  const x = run(r, 'refine-accept', dir, 'B', 'codex:1,codex:p1')
  assert.equal(x.code, 0, x.out)
  const refines = vd.readRefines(dir, uireview)
  assert.equal(refines.codex.pick.borrow[0].from_concept_id, 'C')
})

// ---------- revocation journal and the spec approval (Codex review 16.10.2026, findings 7 and 8) ----------

// A run with the style of B approved and a final spec.json; returns the spec approval's summary (not granted).
function runAtSpec(r) {
  const dir = runAtReview(r)
  grant(r, 'apr_style', requestAndLink(r, dir, 'B', 'apr_style'))
  assert.equal(run(r, 'mark', dir, 'approval', 'done').code, 0)
  const st = vd.readState(dir)
  json(dir, 'spec.json', {
    spec_version: 1, run_id: st.run_id, concept_id: 'B', concept_version: 1, concept_fingerprint: st.approval.fingerprint, screen: 'trip-detail',
    tokens: { color: [], typography: [{ role: 'title', token: 'TravelTypography.cardTitle', new: false, reason: '' }], spacing: [], radius: [], elevation: [] },
    components: [], layout: { hierarchy: [], constraints: [], safe_area: 'x', responsive: [] }, interactions: [], motion: [],
    accessibility: { contrast: 'x', dynamic_type: 'x', hit_targets: 'x', voiceover: [], reduce_motion: 'x' },
    assets: [], behaviour_changes: [], design_system_changes: []
  })
  assert.equal(run(r, 'mark', dir, 'spec', 'done').code, 0)
  return dir
}

test('implement needs a second grant for the exact spec.json; the style grant alone does not open it', () => {
  const r = root()
  const dir = runAtSpec(r)
  let x = run(r, 'mark', dir, 'implement', 'running')
  assert.equal(x.code, 1)
  assert.match(x.out, /the spec is not approved yet/)
  const s = run(r, 'spec-approval-request', dir)
  assert.equal(s.code, 0, s.out)
  const summary = s.out.trim()
  assert.match(summary, /^visual-design: implement spec\.json sha256:[0-9a-f]{64} of run trip-detail\/.+ — the style of concept B@v1 approved in apr_style$/)
  // The style grant re-linked as the spec grant is not a spec approval.
  assert.equal(run(r, 'spec-approval-link', dir, 'apr_style').code, 0)
  assert.match(run(r, 'check-approval', dir, '--spec').out, /needs its own grant/)
  assert.equal(run(r, 'spec-approval-link', dir, 'apr_spec').code, 0)
  assert.match(run(r, 'mark', dir, 'implement', 'running').out, /apr_spec not found/)
  grant(r, 'apr_spec', summary)
  assert.equal(run(r, 'check-approval', dir, '--spec').code, 0)
  assert.equal(run(r, 'mark', dir, 'implement', 'running').code, 0)
})

test('a spec changed after its grant closes the implement gate: unapproved navigation cannot ride on the style approval', () => {
  const r = root()
  const dir = runAtSpec(r)
  const summary = run(r, 'spec-approval-request', dir).out.trim()
  run(r, 'spec-approval-link', dir, 'apr_spec')
  grant(r, 'apr_spec', summary)
  assert.equal(run(r, 'check-approval', dir, '--spec').code, 0)
  const spec = JSON.parse(fs.readFileSync(path.join(dir, 'spec.json'), 'utf8'))
  spec.interactions.push({ element: 'cover', gesture: 'tap', result: 'opens a new album screen', behaviour_change: true })
  json(dir, 'spec.json', spec)
  // Editing the recorded hash in state.json does not help: the granted text names the bytes.
  const st = vd.readState(dir)
  st.spec_approval.sha256 = vd.specSha(dir)
  vd.writeState(dir, st)
  const x = run(r, 'mark', dir, 'implement', 'running')
  assert.equal(x.code, 1)
  assert.match(x.out, /does not describe spec\.json as it is on disk/)
})

test('a transition check without the spec result cannot open implement', () => {
  const r = root()
  const dir = runAtSpec(r)
  const st = vd.readState(dir)
  const style = vd.checkApproval(st, dir, path.join(r, '.collab', 'approvals'), { revocations: path.join(r, 'revocations.jsonl') })
  assert.equal(style.ok, true)
  assert.match(vd.transitionBlocker(st, dir, 'implement', 'running', { approvalCheck: style }), /needs the spec approval as well/)
})

test('a revoked grant stays revoked: restoring state.json does not reopen the gate', () => {
  const r = root()
  const dir = runAtSpec(r)
  const before = fs.readFileSync(path.join(dir, 'state.json'), 'utf8')
  const x = run(r, 'approval-revoke', dir, 'Владелец передумал')
  assert.equal(x.code, 0, x.out)
  assert.match(x.out, /style apr_style/)
  const journal = fs.readFileSync(path.join(r, 'revocations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(journal.map((j) => [j.approval_id, j.kind]), [['apr_style', 'style']])
  // The attack from the review: put the old approval back and drop every tombstone from the run.
  fs.writeFileSync(path.join(dir, 'state.json'), before)
  const c = run(r, 'check-approval', dir)
  assert.equal(c.code, 1)
  assert.match(c.out, /apr_style was revoked at .* \(Владелец передумал\)/)
  assert.equal(run(r, 'mark', dir, 'spec', 'running').code, 1)
})

test('revoking after a spec grant journals both grants', () => {
  const r = root()
  const dir = runAtSpec(r)
  const summary = run(r, 'spec-approval-request', dir).out.trim()
  run(r, 'spec-approval-link', dir, 'apr_spec')
  grant(r, 'apr_spec', summary)
  const before = fs.readFileSync(path.join(dir, 'state.json'), 'utf8')
  assert.equal(run(r, 'approval-revoke', dir, 'нет').code, 0)
  fs.writeFileSync(path.join(dir, 'state.json'), before)
  assert.match(run(r, 'check-approval', dir, '--spec').out, /revoked/)
  const ids = fs.readFileSync(path.join(r, 'revocations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).approval_id)
  assert.deepEqual(ids.sort(), ['apr_spec', 'apr_style'])
})

test('the style approval text carries the full fingerprint, so a state.json fingerprint cannot stand in for it', () => {
  const r = root()
  const dir = runAtReview(r)
  const summary = requestAndLink(r, dir, 'B')
  const fp = vd.readState(dir).approval.fingerprint
  assert.ok(summary.includes(`sha256:${fp}`))
  assert.equal(fp.length, 64)
})

test('a damaged revocation journal keeps every gate closed (fail closed)', () => {
  const r = root()
  const dir = runAtSpec(r)
  assert.equal(run(r, 'check-approval', dir).code, 0)
  fs.writeFileSync(path.join(r, 'revocations.jsonl'), '{"approval_id":"apr_other"}\nnot json\n')
  const x = run(r, 'check-approval', dir)
  assert.equal(x.code, 1)
  assert.match(x.out, /revocation journal .* is damaged at line 2/)
})

test('spec.json must name the approved style\'s fingerprint', () => {
  const r = root()
  const dir = runAtReview(r)
  grant(r, 'apr_style', requestAndLink(r, dir, 'B', 'apr_style'))
  assert.equal(run(r, 'mark', dir, 'approval', 'done').code, 0)
  const st = vd.readState(dir)
  json(dir, 'spec.json', {
    spec_version: 1, run_id: st.run_id, concept_id: 'B', concept_version: 1, concept_fingerprint: '0'.repeat(64), screen: 'trip-detail',
    tokens: { color: [], typography: [], spacing: [], radius: [], elevation: [] },
    components: [], layout: { hierarchy: [], constraints: [], safe_area: 'x', responsive: [] }, interactions: [], motion: [],
    accessibility: { contrast: 'x', dynamic_type: 'x', hit_targets: 'x', voiceover: [], reduce_motion: 'x' },
    assets: [], behaviour_changes: [], design_system_changes: []
  })
  const x = run(r, 'mark', dir, 'spec', 'done')
  assert.equal(x.code, 1)
  assert.match(x.out, /names concept fingerprint 0000000000000000…, the approved style is/)
})

test('status names the missing spec approval once the spec is done', () => {
  const r = root()
  const dir = runAtSpec(r)
  assert.match(run(r, 'status', dir).out, /spec apr {2}not requested — vd\.mjs spec-approval-request/)
})

test('a concept from a run built before "style first" still holds to its adaptive verdict', () => {
  const r = root()
  const dir = runAtReview(r)
  const f = path.join(dir, 'concepts.json')
  const doc = JSON.parse(fs.readFileSync(f, 'utf8'))
  doc.concepts.find((c) => c.id === 'B').adaptive_file = 'adaptive/B.json'
  fs.writeFileSync(f, JSON.stringify(doc))
  fs.mkdirSync(path.join(dir, 'adaptive'))
  json(path.join(dir, 'adaptive'), 'B.json', { verdict: { pass: false, failing: ['ax-xxxl'] } })
  const x = run(r, 'approval-request', dir, 'B')
  assert.equal(x.code, 1)
  assert.match(x.out, /fails in ax-xxxl/)
  json(path.join(dir, 'adaptive'), 'B.json', { verdict: { pass: true, failing: [] } })
  assert.equal(run(r, 'approval-request', dir, 'B').code, 0)
})
