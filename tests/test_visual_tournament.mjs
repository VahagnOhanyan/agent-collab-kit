// Visual Design Tournament — phases, sealing, the review matrix, rounds, hybrids, the approval gate on
// tournament concepts, series, dashboard, consistency, policy.
// Run: node --test tests/test_visual_tournament.mjs
//
// Self-contained like test_visual_design.mjs: every test builds its own root in a temp dir; no model,
// simulator or collab installation is touched. Headless Chrome is replaced by a fake that writes a PNG
// (VD_CHROME), so "rendered" here means "the shared render step ran and produced the file".

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as vd from '../ui-review/vd-lib.mjs'
import * as vt from '../ui-review/vd-tournament.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
process.env.VD_STAGING_STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-staging-store-'))
process.env.VD_REVOCATIONS_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vd-revocations-')), 'vd-revocations.jsonl')
const uireview = path.join(here, '..', 'ui-review')
const cli = path.join(uireview, 'vd.mjs')

const fakeChromeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-fake-chrome-'))
const fakeChrome = path.join(fakeChromeDir, 'chrome')
fs.writeFileSync(fakeChrome, `#!/usr/bin/env node
const a = process.argv.find((x) => x.startsWith('--screenshot='))
const src = process.argv.at(-1).replace('file://', '')
require('fs').writeFileSync(a.slice(13), 'PNG of ' + require('fs').readFileSync(src, 'utf8').length)
`)
fs.chmodSync(fakeChrome, 0o755)

function root() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-test-'))
  fs.mkdirSync(path.join(dir, '.collab', 'approvals'), { recursive: true })
  return dir
}
function run(rootDir, ...args) {
  const r = spawnSync(process.execPath, [cli, ...args], {
    cwd: rootDir,
    encoding: 'utf8',
    env: { ...process.env, VD_ROOT: rootDir, VD_APPROVALS_DIR: path.join(rootDir, '.collab', 'approvals'), VD_CHROME: fakeChrome, KIT_COLLAB_BIN: '/nonexistent' }
  })
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') }
}
const ok = (r) => assert.equal(r.code, 0, r.out)

const tok = (role, value, token = 'Theme.x') => ({ role, value, token })
function conceptReply(model, name, { html, extra = {}, response } = {}) {
  return {
    model,
    analysis: { weaknesses: ['title too light (top)'], strengths_to_keep: ['map'] },
    concept: {
      name,
      direction: `${name} direction`,
      rationale: [`${name}: hierarchy first`],
      components: [{ name: 'Sheet', parent: '', role: 'container', reuse: 'existing: TripSheet' }],
      typography: [tok('screen title', extra.title || '28 semibold')],
      colors: [tok('card surface', '#111')],
      spacing: [tok('card gap', '12')],
      radii: [tok('sheet corner', extra.radius || '24')],
      materials: [],
      motion: [tok('sheet expand', 'spring 0.35')],
      interactions: ['unchanged: drag sheet'],
      preserved: ['steps list'],
      behaviour_changes: extra.behaviour || [],
      adaptive: ['small phones: one column'],
      accessibility: ['contrast 4.5'],
      risks: ['sheet detents']
    },
    html: html ?? `<!doctype html><html><body style="margin:0;position:relative;width:402px;height:874px;overflow:hidden"><div>${name}</div><img src="../../../brief/baseline-default.png">${'x'.repeat(300)}</body></html>`,
    response: response || { adopted: [], rejected: [], change_summary: [] },
    skills_used: extra.skills_used || [],
    adaptive: extra.adaptive || adaptiveSpec()
  }
}
const adaptiveSpec = (configs = ['standard']) => ({ main_layout: 'm', compact_layout: 'c', expanded_layout: 'e', rearrangement: ['r'], typography_scaling: 't', sheet_adaptation: 's', navigation_adaptation: 'n', safe_area: 'sa', state_preservation: 'sp', foldable: { folded: 'f', unfolded: 'u', half_open: 'h', hinge_rule: 'hr' }, per_configuration: configs.map((c) => ({ config: c, layout: 'compact', notes: '' })) })
const scores = (v = 7) => Object.fromEntries(['compact_usability', 'expanded_composition', 'dynamic_type', 'safe_areas', 'fold_awareness', 'navigation_consistency', 'gesture_conflicts', 'layout_stability', 'adaptation_quality', 'hierarchy', 'typography', 'spacing', 'premium', 'photography', 'map_overlays', 'ux_consistency', 'accessibility', 'platform', 'motion', 'feasibility', 'design_system'].map((k) => [k, v]))
function reviewEntry(author, v = 7) {
  return {
    author,
    strengths: ['clear title, because the size step is 28→17'],
    weaknesses: [{ issue: 'low contrast date', evidence: 'top right', severity: 'minor' }],
    improvements: [{ element: 'date', change: 'secondary label colour', why: 'contrast', priority: 'must' }],
    ux_regressions: [],
    accessibility: [],
    implementation_risks: ['custom detent'],
    scores: scores(v),
    confidence: 'medium',
    summary: `${author} is solid`,
    adaptive_issues: []
  }
}

// begin → write the reply where the vendor would → finish. Returns the begin JSON.
function play(r, dir, phase, agent, reply, { rc = 0, log = '' } = {}) {
  const b = run(r, 'stage-begin', dir, phase, agent, '--vendor', 'codex', '--model', `${agent}-model`)
  ok(b)
  const begin = JSON.parse(b.out)
  if (reply !== undefined) fs.writeFileSync(begin.raw, typeof reply === 'string' ? reply : JSON.stringify(reply))
  if (log) fs.writeFileSync(begin.log, log)
  const f = run(r, 'stage-finish', dir, phase, agent, '--rc', String(rc))
  return { begin, finish: f }
}

function tournamentAtBrief(r, { competitors } = {}) {
  const dir = run(r, 'init', 'trip-detail', '--mode', 'tournament').out.trim()
  fs.writeFileSync(path.join(dir, 'baseline-default.png'), 'png')
  fs.writeFileSync(path.join(dir, 'context.md'), '# Trip detail\nMUST PRESERVE: steps\n')
  const db = path.join(r, 'design-brief.md')
  fs.writeFileSync(db, '# my-app design brief\n')
  ok(run(r, 'mark', dir, 'capture', 'done'))
  ok(run(r, 'brief', dir, '--design-brief', db, '--device', 'iPhone 17e:402x874', '--domains', 'none', '--matrix', 'none', '--adaptive-waiver', 'test fixture without a device matrix', ...(competitors ? ['--competitors', competitors] : [])))
  ok(run(r, 'mark', dir, 'brief', 'done'))
  return dir
}

function tournamentAtCompete(r) {
  const dir = tournamentAtBrief(r)
  for (const a of vt.COMPETITORS) assert.equal(play(r, dir, 'compete-r0', a, conceptReply(`${a}-model`, `${a} concept`)).finish.code, 0)
  ok(run(r, 'collect', dir, 'compete-r0'))
  ok(run(r, 'mark', dir, 'compete', 'done'))
  return dir
}

function reviewAll(r, dir, phase, round = 'r0') {
  const t = vt.readT(dir)
  for (const a of vt.expectedParticipants(t, phase)) {
    const targets = vt.reviewTargets(t, phase, a).map((x) => x.author)
    assert.equal(play(r, dir, phase, a, { model: `${a}-model`, skills_used: [], reviews: targets.map((x) => reviewEntry(x)) }).finish.code, 0)
  }
  ok(run(r, 'collect', dir, phase))
}

function tournamentAtRefine(r) {
  const dir = tournamentAtCompete(r)
  reviewAll(r, dir, 'review-r0')
  ok(run(r, 'mark', dir, 'crossreview', 'done'))
  for (const a of vt.COMPETITORS) {
    const resp = { adopted: [{ from: 'gemini', point: 'date contrast', detail: 'secondary label' }], rejected: [{ from: 'codex', point: 'remove map', detail: 'the map is the product' }], change_summary: ['date uses secondary label'] }
    assert.equal(play(r, dir, 'refine-r1', a, conceptReply(`${a}-model`, `${a} concept`, { response: resp, extra: { radius: '20' } })).finish.code, 0)
  }
  ok(run(r, 'collect', dir, 'refine-r1'))
  ok(run(r, 'mark', dir, 'refine', 'done'))
  return dir
}

// ---------- graph ----------

test('a tournament run has its own stage graph; a studio run is unchanged', () => {
  const r = root()
  const t = run(r, 'init', 'trip-detail', '--mode', 'tournament').out.trim()
  const s = run(r, 'init', 'trip-detail').out.trim()
  assert.deepEqual(Object.keys(vd.readState(t).stages), ['capture', 'brief', 'compete', 'crossreview', 'refine', 'review', 'spec', 'approval', 'implement', 'validate', 'report'])
  assert.equal(vd.readState(t).mode, 'tournament')
  assert.deepEqual(Object.keys(vd.readState(s).stages), vd.STAGE_IDS)
  assert.equal(vd.readState(s).mode, undefined)
  assert.equal(run(r, 'init', 'x', '--mode', 'nope').code, 64)
})

test('compete, crossreview and brief cannot be skipped; compete cannot be done before its phase is collected', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  for (const st of ['brief', 'compete', 'crossreview']) assert.match(run(r, 'mark', dir, st, 'skipped').out, /cannot be skipped/)
  const m = run(r, 'mark', dir, 'compete', 'done')
  assert.equal(m.code, 1)
  assert.match(m.out, /compete-r0 is not collected/)
})

// ---------- brief ----------

test('the brief is fingerprinted: every participant records it, a changed brief file stops the next begin, and a begun brief is locked', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  const brief = JSON.parse(fs.readFileSync(path.join(dir, 'brief', 'brief.json'), 'utf8'))
  assert.deepEqual(brief.files.map((f) => f.name), ['baseline-default.png', 'context.md', 'design-brief.md'])
  const { begin } = play(r, dir, 'compete-r0', 'claude', conceptReply('m', 'A'))
  assert.ok(begin.staging.includes('vd-stage-'))
  assert.equal(vt.readT(dir).phases['compete-r0'].participants.claude.brief_sha256, brief.sha256)
  assert.match(run(r, 'brief', dir, '--design-brief', path.join(r, 'design-brief.md')).out, /locked/)
  fs.appendFileSync(path.join(dir, 'brief', 'context.md'), 'edited\n')
  const b = run(r, 'stage-begin', dir, 'compete-r0', 'codex', '--vendor', 'codex')
  assert.equal(b.code, 1)
  assert.match(b.out, /brief files changed/)
})

test('the prompt every competitor gets is the same apart from its own name, and names the device size', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  const prompts = vt.COMPETITORS.map((a) => {
    const b = JSON.parse(run(r, 'stage-begin', dir, 'compete-r0', a, '--vendor', 'codex', '--model', 'm').out)
    return fs.readFileSync(b.prompt, 'utf8').replaceAll(`**${a}**`, '**X**')
  })
  assert.equal(prompts[0], prompts[1])
  assert.equal(prompts[1], prompts[2])
  assert.match(prompts[0], /var\(--vd-width,402px\);height:var\(--vd-height,874px\)/)
  assert.doesNotMatch(prompts[0], /\{\{[A-Z_]+\}\}/, 'every placeholder is filled')
})

// ---------- sealing ----------

test('sealing: a finished concept stays outside the run until every competitor finished; collect then moves it in', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  const first = play(r, dir, 'compete-r0', 'claude', conceptReply('m', 'Claude A'))
  assert.equal(first.finish.code, 0, first.finish.out)
  assert.ok(fs.existsSync(path.join(first.begin.staging, 'competitors', 'claude', 'r0', 'concept.html.png')), 'rendered in staging')
  assert.ok(!fs.existsSync(path.join(dir, 'competitors')), 'nothing in the run yet')
  assert.ok(!path.resolve(first.begin.staging).startsWith(path.resolve(r)), 'staging is outside the repository')
  play(r, dir, 'compete-r0', 'codex', conceptReply('m', 'Codex B'))
  const c1 = run(r, 'collect', dir, 'compete-r0')
  assert.equal(c1.code, 1)
  assert.match(c1.out, /gemini not begun/)
  run(r, 'stage-begin', dir, 'compete-r0', 'gemini', '--vendor', 'gemini')
  assert.match(run(r, 'collect', dir, 'compete-r0').out, /gemini running/)
  fs.writeFileSync(path.join(vt.getStaging(dir, 'compete-r0', 'gemini'), 'raw.json'), JSON.stringify({ status: 'SUCCESS', response: 'Here:\n' + JSON.stringify(conceptReply('g', 'Gemini C')) }))
  ok(run(r, 'stage-finish', dir, 'compete-r0', 'gemini'))
  const c2 = run(r, 'collect', dir, 'compete-r0')
  ok(c2)
  for (const a of vt.COMPETITORS) for (const f of ['concept.json', 'concept.html', 'concept.html.png']) assert.ok(fs.existsSync(path.join(dir, 'competitors', a, 'r0', f)), `${a}/${f}`)
  assert.ok(!fs.existsSync(first.begin.staging), 'staging removed after collect')
  const concepts = vd.readConcepts(dir)
  assert.deepEqual(concepts.concepts.map((c) => `${c.id}:${c.source.agent}:${c.source.round}`), ['C:claude:r0', 'X:codex:r0', 'G:gemini:r0'])
  assert.equal(concepts.concepts[1].spec_file, 'competitors/codex/r0/concept.json')
  assert.equal(concepts.concepts[1].authors.concept, 'codex/codex-model', 'the launched model, not what the reply claims')
  assert.match(run(r, 'collect', dir, 'compete-r0').out, /already collected/)
  assert.match(run(r, 'stage-begin', dir, 'compete-r0', 'claude', '--vendor', 'claude').out, /already collected/)
})

test('a first-round log that names another competitor\'s files, another run or another staging dir is reported as an isolation breach; the prompt itself is not', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  const clean = play(r, dir, 'compete-r0', 'codex', conceptReply('m', 'B'))
  fs.writeFileSync(clean.begin.log, '') // nothing
  const leaky = play(r, dir, 'compete-r0', 'claude', conceptReply('m', 'A'), { log: 'read .ui-review/trip-detail/2026-10-15-1/concept-E.html and /x/competitors/codex/r0/concept.json' })
  assert.match(leaky.finish.out, /isolation breach.*quarantined/)
  assert.equal(vt.readT(dir).phases['compete-r0'].participants.claude.status, 'failed', 'a breach is quarantined, not sealed')
  assert.ok(!JSON.stringify(vt.readT(dir)).includes('vd-stage-'), 'no staging path in the shared tournament.json')
  const t = vt.readT(dir)
  assert.deepEqual(t.phases['compete-r0'].participants.claude.isolation.hits, ['.ui-review/trip-detail/2026-10-15-1', 'competitors/codex'])
  assert.deepEqual(t.phases['compete-r0'].participants.codex.isolation.hits, [])
  const prompt = fs.readFileSync(leaky.begin.prompt, 'utf8')
  assert.deepEqual(vt.isolationHits(prompt.replace(prompt, ''), { runDir: dir, runId: vd.readState(dir).run_id, agent: 'claude', staging: leaky.begin.staging }), [])
})

// ---------- failures ----------

test('a failed competitor is recorded with its reason, gets one retry, is never replaced; two concepts are the minimum', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  play(r, dir, 'compete-r0', 'claude', conceptReply('m', 'A'))
  play(r, dir, 'compete-r0', 'codex', conceptReply('m', 'B'))
  const f1 = play(r, dir, 'compete-r0', 'gemini', 'quota exhausted, no JSON')
  assert.equal(f1.finish.code, 1)
  assert.match(run(r, 'collect', dir, 'compete-r0').out, /attempt left/)
  const f2 = play(r, dir, 'compete-r0', 'gemini', undefined, { rc: 75 })
  assert.match(f2.finish.out, /exited 75/)
  assert.match(run(r, 'stage-begin', dir, 'compete-r0', 'gemini', '--vendor', 'gemini').out, /failed compete-r0 2 times/)
  ok(run(r, 'collect', dir, 'compete-r0'))
  const t = vt.readT(dir)
  assert.equal(t.phases['compete-r0'].participants.gemini.status, 'failed')
  assert.deepEqual(vd.readConcepts(dir).concepts.map((c) => c.id), ['C', 'X'])
  ok(run(r, 'mark', dir, 'compete', 'done'))
  assert.deepEqual(vt.expectedParticipants(vt.readT(dir), 'review-r0'), ['claude', 'codex'], 'a failed competitor neither reviews nor is reviewed')
})

test('one concept is not a tournament: compete cannot be marked done', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  play(r, dir, 'compete-r0', 'claude', conceptReply('m', 'A'))
  ok(run(r, 'mark-unavailable', dir, 'compete-r0', 'codex', 'Codex weekly limit at 100%'))
  ok(run(r, 'mark-unavailable', dir, 'compete-r0', 'gemini', 'not in the composition'))
  ok(run(r, 'collect', dir, 'compete-r0'))
  const m = run(r, 'mark', dir, 'compete', 'done')
  assert.equal(m.code, 1)
  assert.match(m.out, /only 1 competitor.*codex unavailable \(Codex weekly limit at 100%\)/)
})

test('mark-unavailable needs a reason and cannot overwrite a running or sealed participant', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  assert.equal(run(r, 'mark-unavailable', dir, 'compete-r0', 'codex').code, 64)
  play(r, dir, 'compete-r0', 'codex', conceptReply('m', 'B'))
  assert.match(run(r, 'mark-unavailable', dir, 'compete-r0', 'codex', 'x').out, /sealed/)
})

test('a concept without a self-contained render fails: external URLs, no document, or no renderer', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  assert.match(play(r, dir, 'compete-r0', 'claude', conceptReply('m', 'A', { html: '<html><body><img src="https://cdn.example/x.png">' + 'x'.repeat(300) + '</body></html>' })).finish.out, /external URL/)
  assert.match(play(r, dir, 'compete-r0', 'codex', conceptReply('m', 'B', { html: 'a description of a nice screen' })).finish.out, /not a document/)
  const b = JSON.parse(run(r, 'stage-begin', dir, 'compete-r0', 'gemini', '--vendor', 'codex').out)
  fs.writeFileSync(b.raw, JSON.stringify(conceptReply('g', 'C')))
  const noChrome = spawnSync(process.execPath, [cli, 'stage-finish', dir, 'compete-r0', 'gemini'], { cwd: r, encoding: 'utf8', env: { ...process.env, VD_ROOT: r, VD_CHROME: '/nonexistent/chrome', PATH: '/usr/bin:/bin' } })
  // findChrome may still find a system Chrome on a developer machine; without one the concept must fail.
  if (!fs.existsSync('/Applications/Google Chrome.app') && !fs.existsSync('/Applications/Chromium.app')) assert.match(noChrome.stdout + noChrome.stderr, /render failed/)
})

test('reply extraction: codex object, claude envelope (structured_output or prose), gemini envelope; errors refuse', () => {
  const obj = { model: 'm', skills_used: [], reviews: [] }
  assert.deepEqual(vt.extractReply(JSON.stringify(obj), 'codex'), obj)
  assert.deepEqual(vt.extractReply(JSON.stringify({ type: 'result', result: 'x', structured_output: obj }), 'claude'), obj)
  assert.deepEqual(vt.extractReply(JSON.stringify({ type: 'result', result: 'Sure:\n' + JSON.stringify(obj) }), 'claude'), obj)
  assert.throws(() => vt.extractReply(JSON.stringify({ type: 'result', is_error: true, result: 'Credit balance too low' }), 'claude'), /Credit balance/)
  assert.deepEqual(vt.extractReply(JSON.stringify({ status: 'SUCCESS', response: 'ok ' + JSON.stringify(obj) }), 'gemini'), obj)
  assert.throws(() => vt.extractReply(JSON.stringify({ status: 'RESOURCE_EXHAUSTED', response: '' }), 'gemini'), /RESOURCE_EXHAUSTED/)
})

// ---------- cross-review ----------

test('the review matrix: every competitor reviews every other one and never itself', () => {
  const r = root()
  const dir = tournamentAtCompete(r)
  const m = vt.reviewMatrix(vt.readT(dir), 'review-r0')
  assert.equal(m.length, 6)
  assert.ok(m.every((x) => x.reviewer !== x.author))
  for (const a of vt.COMPETITORS) assert.deepEqual(m.filter((x) => x.reviewer === a).map((x) => x.author).sort(), vt.COMPETITORS.filter((x) => x !== a).sort())
  assert.match(run(r, 'matrix', dir).out, /claude → codex \(r0\)/)
})

test('a review that covers the wrong concepts or scores outside 1..10 is refused; review files are split per pair', () => {
  const r = root()
  const dir = tournamentAtCompete(r)
  assert.match(play(r, dir, 'review-r0', 'claude', { model: 'm', skills_used: [], reviews: [reviewEntry('claude'), reviewEntry('codex')] }).finish.out, /matrix assigns \[codex, gemini\]/)
  assert.match(play(r, dir, 'review-r0', 'codex', { model: 'm', skills_used: [], reviews: [reviewEntry('claude', 11), reviewEntry('gemini')] }).finish.out, /outside 1\.\.10/)
  const r2 = root()
  const d2 = tournamentAtCompete(r2)
  reviewAll(r2, d2, 'review-r0')
  const files = fs.readdirSync(path.join(d2, 'reviews')).sort()
  assert.deepEqual(files, ['claude-on-codex.r0.json', 'claude-on-gemini.r0.json', 'codex-on-claude.r0.json', 'codex-on-gemini.r0.json', 'gemini-on-claude.r0.json', 'gemini-on-codex.r0.json'])
  ok(run(r2, 'mark', d2, 'crossreview', 'done'))
})

test('the refine prompt gives a competitor its own concept and only the reviews of it', () => {
  const r = root()
  const dir = tournamentAtCompete(r)
  reviewAll(r, dir, 'review-r0')
  const b = JSON.parse(run(r, 'stage-begin', dir, 'refine-r1', 'codex', '--vendor', 'codex').out)
  const p = fs.readFileSync(b.prompt, 'utf8')
  assert.match(p, /competitors\/codex\/r0\/concept\.json/)
  assert.match(p, /claude-on-codex\.r0\.json/)
  assert.match(p, /gemini-on-codex\.r0\.json/)
  assert.doesNotMatch(p, /on-claude|on-gemini/)
})

// ---------- rounds ----------

test('refinement: r1 becomes a new version, r0 stays on disk, pick shows r0 again as yet another version', () => {
  const r = root()
  const dir = tournamentAtRefine(r)
  const c = vd.readConcepts(dir).concepts.find((x) => x.id === 'X')
  assert.equal(c.version, 2)
  assert.equal(c.source.round, 'r1')
  assert.deepEqual(c.source.rounds, ['r0', 'r1'])
  assert.ok(c.changes.includes('ROUND r1: date uses secondary label'))
  assert.ok(fs.existsSync(path.join(dir, 'competitors', 'codex', 'r0', 'concept.html')))
  const spec = JSON.parse(fs.readFileSync(path.join(dir, 'competitors', 'codex', 'r1', 'concept.json'), 'utf8'))
  assert.equal(spec.response.rejected[0].detail, 'the map is the product')
  ok(run(r, 'pick', dir, 'codex', 'r0'))
  const back = vd.readConcepts(dir).concepts.find((x) => x.id === 'X')
  assert.equal(back.source.round, 'r0')
  assert.equal(back.version, 3)
})

test('one refinement round by default: a second needs the owner\'s words and the review of r1 first; at most three', () => {
  const r = root()
  const dir = tournamentAtRefine(r)
  assert.match(run(r, 'stage-begin', dir, 'refine-r2', 'codex', '--vendor', 'codex').out, /needs review-r1/)
  reviewAll(r, dir, 'review-r1')
  assert.match(run(r, 'stage-begin', dir, 'refine-r2', 'codex', '--vendor', 'codex').out, /was not requested/)
  assert.equal(run(r, 'request-round', dir, '2').code, 64)
  assert.equal(run(r, 'request-round', dir, '4', 'more').code, 64)
  ok(run(r, 'request-round', dir, '2', 'Владелец: ещё один круг по типографике'))
  ok(run(r, 'stage-begin', dir, 'refine-r2', 'codex', '--vendor', 'codex'))
  assert.match(run(r, 'mark', dir, 'refine', 'done').out, /refine-r2 is not collected/)
})

// ---------- hybrid ----------

test('hybrid: recipe resolved to the rounds the owner saw, built by one competitor, reviewed by the others, approvable as H', () => {
  const r = root()
  const dir = tournamentAtRefine(r)
  ok(run(r, 'combine', dir, 'layout=G,typography=C,cards=X'))
  assert.equal(run(r, 'hybrid-request', dir, 'nobody').code, 64)
  ok(run(r, 'hybrid-request', dir, 'claude', 'Gemini layout, Claude type and motion, Codex cards'))
  const h = vt.readT(dir).hybrids.h1
  assert.deepEqual(h.sources.map((s) => `${s.id}:${s.agent}:${s.round}`), ['G:gemini:r1', 'C:claude:r1', 'X:codex:r1'])
  const b = JSON.parse(run(r, 'stage-begin', dir, 'hybrid-h1', 'claude', '--vendor', 'claude').out)
  const p = fs.readFileSync(b.prompt, 'utf8')
  assert.match(p, /"layout":"G"/)
  assert.match(p, /competitors\/gemini\/r1\/concept\.html\.png/)
  assert.match(run(r, 'stage-begin', dir, 'hybrid-h1', 'codex', '--vendor', 'codex').out, /not a participant/)
  fs.writeFileSync(b.raw, JSON.stringify(conceptReply('m', 'Hybrid', { extra: { behaviour: ['tap card opens album'] }, response: { adopted: [{ from: 'gemini', point: 'layout', detail: 'taken' }], rejected: [], change_summary: ['one radius family: 20'] } })))
  ok(run(r, 'stage-finish', dir, 'hybrid-h1', 'claude'))
  ok(run(r, 'collect', dir, 'hybrid-h1'))
  assert.ok(fs.existsSync(path.join(dir, 'competitors', 'hybrid', 'h1', 'concept.html.png')))
  const H = vd.readConcepts(dir).concepts.find((c) => c.id === 'H')
  assert.equal(H.merge_spec, 'merge-H.json')
  assert.deepEqual(H.behaviour_changes, ['tap card opens album'])
  assert.deepEqual(vt.expectedParticipants(vt.readT(dir), 'review-h1'), ['codex', 'gemini'])
  for (const a of ['codex', 'gemini']) assert.equal(play(r, dir, 'review-h1', a, { model: 'm', skills_used: [], reviews: [reviewEntry('hybrid')] }).finish.code, 0)
  ok(run(r, 'collect', dir, 'review-h1'))
  assert.ok(fs.existsSync(path.join(dir, 'reviews', 'codex-on-hybrid.h1.json')))
})

// ---------- approval gate on tournament concepts ----------

// The owner chooses conceptId, the spec is written for it (done) — the step before the one approval.
function chooseAndSpec(r, dir, conceptId) {
  ok(run(r, 'choose', dir, conceptId, 'Владелец: беру этот'))
  const st = vd.readState(dir)
  fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify({
    spec_version: 1, run_id: st.run_id, concept_id: st.choice.concept, concept_version: st.choice.version, concept_fingerprint: st.choice.fingerprint, screen: 'trip-detail',
    tokens: { color: [], typography: [], spacing: [], radius: [], elevation: [] },
    components: [], layout: { hierarchy: [], constraints: [], safe_area: 'x', responsive: [] }, interactions: [], motion: [],
    accessibility: { contrast: 'x', dynamic_type: 'x', hit_targets: 'x', voiceover: [], reduce_motion: 'x' },
    assets: [], behaviour_changes: [], design_system_changes: []
  }))
  ok(run(r, 'mark', dir, 'spec', 'done'))
}

function grant(r, dir, conceptId) {
  ok(run(r, 'preview', dir))
  ok(run(r, 'mark', dir, 'review', 'done'))
  chooseAndSpec(r, dir, conceptId)
  const summary = run(r, 'approval-request', dir).out.trim()
  const id = `apr_t${Math.random().toString(36).slice(2, 8)}`
  fs.writeFileSync(path.join(r, '.collab', 'approvals', `${id}.json`), JSON.stringify({ status: 'granted', action: { summary } }))
  ok(run(r, 'approval-link', dir, id))
  return id
}

test('no tournament concept reaches a spec without the owner\'s choice nor implementation without the grant; editing the concept JSON after the grant closes the gate', () => {
  const r = root()
  const dir = tournamentAtRefine(r)
  ok(run(r, 'preview', dir))
  ok(run(r, 'mark', dir, 'review', 'done'))
  assert.equal(run(r, 'mark', dir, 'spec', 'running').code, 1)
  assert.equal(run(r, 'mark', dir, 'approval', 'done').code, 1)
  grant(r, dir, 'X')
  ok(run(r, 'check-approval', dir))
  ok(run(r, 'mark', dir, 'approval', 'done'))
  const f = path.join(dir, 'competitors', 'codex', 'r1', 'concept.json')
  const spec = JSON.parse(fs.readFileSync(f, 'utf8'))
  spec.concept.behaviour_changes = []
  fs.writeFileSync(f, JSON.stringify(spec))
  const c = run(r, 'check-approval', dir)
  assert.equal(c.code, 1)
  assert.match(c.out, /fingerprint mismatch/)
})

test('approval-revoke closes the gate for good: the same granted record cannot be linked again', () => {
  const r = root()
  const dir = tournamentAtRefine(r)
  const id = grant(r, dir, 'C')
  ok(run(r, 'check-approval', dir))
  assert.equal(run(r, 'approval-revoke', dir).code, 64)
  ok(run(r, 'approval-revoke', dir, 'Владелец передумал'))
  assert.equal(run(r, 'check-approval', dir).code, 1)
  ok(run(r, 'approval-request', dir, 'C'))
  ok(run(r, 'approval-link', dir, id))
  const c = run(r, 'check-approval', dir)
  assert.equal(c.code, 1)
  assert.match(c.out, /revoked/)
})

test('the preview of a tournament shows rounds, the review matrix and responses, and its script parses', () => {
  const r = root()
  const dir = tournamentAtRefine(r)
  ok(run(r, 'preview', dir))
  const html = fs.readFileSync(path.join(dir, 'preview.html'), 'utf8')
  const data = JSON.parse(html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/)[1])
  assert.equal(data.device.width, 402, 'the brief device')
  assert.deepEqual(data.tournament.competitors.map((c) => c.rounds.map((x) => x.round).join('+')), ['r0+r1', 'r0+r1', 'r0+r1'])
  assert.equal(data.tournament.reviews.length, 6)
  assert.equal(data.tournament.reviews[0].average, 7)
  assert.doesNotThrow(() => new Function(html.match(/<script>([\s\S]*?)<\/script>/)[1]))
  assert.match(html, /своё не ревьюит/)
})

// ---------- series ----------

function inventory(r) {
  const st = (id, capturable = 'auto') => ({ id, description: id, env: {}, steps: [], masks: [], capturable })
  const sc = (id, states) => ({ id, name: id, entry_point: 'X.swift:1', navigation_path: [], test_data: 'seed', devices: ['iPhone 17e'], orientations: ['portrait'], dependencies: [], components: [], states })
  const inv = { project: 'p', screens: [sc('trip-detail', [st('default'), st('album', 'manual')]), sc('feed', [st('default')]), sc('profile', [st('default')]), sc('paywall', [st('default', 'unreachable')])] }
  const f = path.join(r, 'inventory.json')
  fs.writeFileSync(f, JSON.stringify(inv))
  return f
}

test('a series over the entire app: capturable screens in batches, an estimate, nothing launched; next creates tournament runs', () => {
  const r = root()
  const inv = inventory(r)
  const p = run(r, 'tournament-plan', '--scope', 'entire-app', '--inventory', inv, '--batch', '2')
  ok(p)
  assert.match(p.out, /3 screen\(s\) in 2 batch\(es\)/)
  assert.match(p.out, /Nothing was launched/)
  const id = fs.readdirSync(path.join(r, '.ui-review', 'tournaments'))[0].replace('.json', '')
  const s = vt.readSeries(r, id)
  assert.deepEqual(s.batches, [['trip-detail', 'feed'], ['profile']])
  assert.deepEqual(s.skipped, [{ id: 'paywall', reason: 'no capturable state' }])
  assert.equal(s.estimate.agent_calls.codex.calls, 9)
  assert.deepEqual(s.screens['trip-detail'].manual_states, ['album'])
  assert.ok(!fs.existsSync(path.join(r, '.ui-review', 'trip-detail')), 'planning creates no run')
  ok(run(r, 'tournament-next', id))
  const runs = vd.listRuns(r)
  assert.deepEqual(runs.map((x) => `${x.state.screen}:${x.state.mode}`).sort(), ['feed:tournament', 'trip-detail:tournament'])
  ok(run(r, 'tournament-next', id))
  assert.equal(vd.listRuns(r).length, 2, 'a batch still open is returned again, not a new one')
  assert.match(run(r, 'tournament-status', id).out, /trip-detail.*capture/)
  ok(run(r, 'tournament-cancel', id, 'not now'))
  assert.ok(vd.listRuns(r).every((x) => x.state.cancelled))
  assert.equal(run(r, 'tournament-next', id).code, 1)
  assert.equal(run(r, 'tournament-plan', '--scope', 'nope', '--inventory', inv).code, 64)
})

test('series timings come from finished tournaments once a pilot ran', () => {
  const r = root()
  tournamentAtRefine(r)
  const m = vt.measuredSeconds(r)
  assert.ok('codex/compete' in m && 'codex/refine' in m)
  const s = vt.planSeries(r, { scope: 'feed', inventory: inventory(r) })
  assert.ok(!s.estimate.assumed_timings.includes('codex/compete'))
})

// ---------- dashboard, consistency, policy ----------

test('dashboard covers runs, competitors, series and inventory coverage; its script parses', () => {
  const r = root()
  const dir = tournamentAtRefine(r)
  vt.planSeries(r, { scope: 'entire-app', inventory: inventory(r) })
  const d = run(r, 'dashboard', '--inventory', path.join(r, 'inventory.json'))
  ok(d)
  const html = fs.readFileSync(path.join(r, '.ui-review', 'dashboard.html'), 'utf8')
  const data = JSON.parse(html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/)[1])
  const tr = data.runs.find((x) => x.mode === 'tournament')
  assert.equal(tr.competitors.length, 3)
  assert.equal(tr.concepts.length, 3)
  assert.ok(tr.concepts[0].image.startsWith('trip-detail/'), 'image paths are relative to .ui-review/')
  assert.equal(data.series.length, 1)
  assert.deepEqual(data.coverage.find((c) => c.screen === 'trip-detail').states.map((s) => s.captured), [true, false])
  assert.doesNotThrow(() => new Function(html.match(/<script>([\s\S]*?)<\/script>/)[1]))
  assert.ok(dir)
})

test('consistency compares the approved concepts of different screens and proposes, never applies', () => {
  const r = root()
  const a = tournamentAtRefine(r)
  grant(r, a, 'X')
  // A second screen whose approved concept draws the sheet corner differently.
  const b = run(r, 'init', 'feed', '--mode', 'tournament').out.trim()
  fs.writeFileSync(path.join(b, 'baseline-default.png'), 'png')
  fs.writeFileSync(path.join(b, 'context.md'), 'feed')
  ok(run(r, 'mark', b, 'capture', 'done'))
  ok(run(r, 'brief', b, '--design-brief', path.join(r, 'design-brief.md'), '--device', 'p:402x874', '--domains', 'none', '--matrix', 'none', '--adaptive-waiver', 'test fixture without a device matrix', '--competitors', 'claude,codex'))
  for (const ag of ['claude', 'codex']) play(r, b, 'compete-r0', ag, conceptReply('m', ag, { extra: { radius: '32', title: '28 semibold' } }))
  ok(run(r, 'collect', b, 'compete-r0'))
  ok(run(r, 'mark', b, 'brief', 'done'))
  ok(run(r, 'mark', b, 'compete', 'done'))
  reviewAll(r, b, 'review-r0')
  ok(run(r, 'mark', b, 'crossreview', 'done'))
  ok(run(r, 'mark', b, 'refine', 'skipped'))
  grant(r, b, 'C')
  ok(run(r, 'consistency'))
  const c = JSON.parse(fs.readFileSync(path.join(r, '.ui-review', 'consistency.json'), 'utf8'))
  assert.equal(c.screens.length, 2)
  const corner = c.conflicts.find((k) => k.role === 'sheet corner')
  assert.ok(corner, JSON.stringify(c.conflicts))
  assert.deepEqual(corner.uses.map((u) => u.value).sort(), ['20', '32'])
  assert.ok(!c.conflicts.some((k) => k.role === 'screen title'), 'equal values are not a conflict')
  assert.match(fs.readFileSync(path.join(r, '.ui-review', 'consistency.md'), 'utf8'), /новая версия и новое одобрение/)
  ok(run(r, 'check-approval', a)) // proposing changed nothing
})

test('activation policy: SUGGEST by default, the env or ui-review.json can set MANUAL or AUTO, anything else is refused', () => {
  const r = root()
  assert.match(run(r, 'policy').out, /^SUGGEST/)
  const cfg = path.join(r, 'ui-review.json')
  fs.writeFileSync(cfg, JSON.stringify({ visual_design: { activation: 'auto' } }))
  const env = (extra) => spawnSync(process.execPath, [cli, 'policy'], { cwd: r, encoding: 'utf8', env: { ...process.env, VD_ROOT: r, ...extra } })
  assert.match(env({ VD_UI_REVIEW_JSON: cfg }).stdout, /^AUTO: .*still needs the owner's collab approval/)
  assert.match(env({ VD_ACTIVATION: 'manual' }).stdout, /^MANUAL/)
  assert.equal(env({ VD_ACTIVATION: 'always' }).status, 65)
})

test('the tournament schemas follow strict structured-output rules, and every prompt placeholder is one stageBegin fills', () => {
  let rootSchema
  const strict = (s, where) => {
    // OpenAI's structured output refuses a $ref with any sibling keyword (pilot 16.10: `$ref cannot have keywords {'description'}`).
    if (s.$ref) assert.deepEqual(Object.keys(s), ['$ref'], `${where}: $ref must stand alone`)
    if (s.$ref) s = rootSchema.$defs[s.$ref.replace('#/$defs/', '')]
    if (s.type === 'object' && s.properties) {
      assert.equal(s.additionalProperties, false, `${where}: additionalProperties`)
      assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort(), `${where}: required`)
      for (const [k, v] of Object.entries(s.properties)) strict(v, `${where}.${k}`)
    }
    if (s.items) strict(s.items, `${where}[]`)
    assert.ok(!('minimum' in s) && !('maximum' in s), `${where}: no numeric bounds in a codex output schema`)
  }
  for (const f of ['tournament-concept.schema.json', 'tournament-review.schema.json', 'tournament-render-fix.schema.json', 'tournament-render-qa.schema.json']) {
    rootSchema = vd.loadSchema(uireview, f)
    strict(rootSchema, f)
  }
  const known = new Set(['AGENT', 'RUN_DIR', 'BRIEF_DIR', 'BRIEF_SHA', 'DEVICE', 'WIDTH', 'HEIGHT', 'MODEL', 'PROJECT_CONTEXT', 'TARGETS', 'OWN', 'REVIEWS', 'RECIPE', 'NOTE', 'SCHEMA_NOTE', 'IMAGES', 'SKILLS', 'ADAPTIVE', 'CHROME', 'DNA', 'TRAVEL'])
  for (const t of ['compete', 'review', 'refine', 'hybrid']) {
    const text = fs.readFileSync(path.join(uireview, `tournament-${t}.prompt.md`), 'utf8')
    for (const m of text.matchAll(/\{\{([A-Z_]+)\}\}/g)) assert.ok(known.has(m[1]), `${t}: {{${m[1]}}}`)
  }
})

// ---------- adaptive design is mandatory (owner, 26.10.2026, reverses 16.10.2026) ----------

test('a concept must carry the full adaptive design: a missing one or an empty main layout fails the reply', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  const { adaptive, ...noAdaptive } = conceptReply('claude-model', 'claude concept')
  assert.ok(adaptive)
  const a = play(r, dir, 'compete-r0', 'claude', noAdaptive).finish
  assert.equal(a.code, 1)
  assert.match(a.out, /missing 'adaptive'/)
  const b = play(r, dir, 'compete-r0', 'codex', conceptReply('codex-model', 'codex concept', { extra: { adaptive: { ...adaptiveSpec(), main_layout: '  ' } } })).finish
  assert.equal(b.code, 1)
  assert.match(b.out, /adaptive\.main_layout is empty/)
  const { foldable, ...thin } = adaptiveSpec()
  assert.ok(foldable)
  const c = play(r, dir, 'compete-r0', 'gemini', conceptReply('gemini-model', 'gemini concept', { extra: { adaptive: thin } })).finish
  assert.equal(c.code, 1)
  assert.match(c.out, /missing 'foldable'/)
})

test('the adaptive verdict reaches concepts.json, the preview and the approval text, and is part of what is approved', () => {
  const r = root()
  const dir = tournamentAtRefine(r)
  ok(run(r, 'preview', dir))
  ok(run(r, 'mark', dir, 'review', 'done'))
  const C = JSON.parse(fs.readFileSync(path.join(dir, 'concepts.json'), 'utf8')).concepts.find((c) => c.id === 'C')
  assert.match(C.adaptive_note, /^adaptive: waived by the owner — test fixture/)
  assert.equal(C.adaptive_risk, undefined)
  chooseAndSpec(r, dir, 'C')
  const s = run(r, 'approval-request', dir)
  assert.equal(s.code, 0, s.out)
  assert.match(s.out.trim(), /^visual-design: implement concept C@v\d+ .* — concept sha256:[0-9a-f]{64} — spec\.json sha256:[0-9a-f]{64} — adaptive: waived by the owner — test fixture without a device matrix$/)
  // The note is in the fingerprinted words: softening it after the request is a different concept.
  const fp = vd.readState(dir).approval.fingerprint
  assert.notEqual(vd.conceptFingerprint(dir, { ...C, adaptive_note: 'adaptive: all 5 mandatory configurations pass' }), fp)
})

test('reviews score the adaptive axes and list adaptive issues with the configuration; the risk-note field is gone', () => {
  const s = JSON.parse(fs.readFileSync(path.join(uireview, 'tournament-review.schema.json'), 'utf8'))
  const it = s.properties.reviews.items
  for (const k of ['compact_usability', 'expanded_composition', 'dynamic_type', 'safe_areas', 'fold_awareness', 'navigation_consistency', 'gesture_conflicts', 'layout_stability', 'adaptation_quality']) assert.ok(it.properties.scores.required.includes(k), k)
  assert.ok(it.required.includes('adaptive_issues'))
  assert.equal(it.properties.adaptive_risk_check, undefined)
  const c = JSON.parse(fs.readFileSync(path.join(uireview, 'tournament-concept.schema.json'), 'utf8'))
  assert.ok(c.required.includes('adaptive') && !c.required.includes('adaptive_risk'))
  for (const k of ['main_layout', 'compact_layout', 'expanded_layout', 'rearrangement', 'typography_scaling', 'sheet_adaptation', 'navigation_adaptation', 'safe_area', 'state_preservation', 'foldable', 'per_configuration']) assert.ok(c.properties.adaptive.required.includes(k), k)
})

// ---------- the run lock (Codex review 16.10.2026, finding 9) ----------

test('the lock is taken over only from a dead holder of this host — never because it is old', () => {
  const now = Date.now()
  const old = now - 3600e3
  const host = os.hostname()
  const alive = () => true
  const dead = () => false
  assert.equal(vt.lockTakeoverAllowed({ pid: 1, host }, old, now, { alive }), false, 'old but alive')
  assert.equal(vt.lockTakeoverAllowed({ pid: 1, host }, now, now, { alive: dead }), true, 'dead holder')
  assert.equal(vt.lockTakeoverAllowed({ pid: 1, host: 'other-host' }, old, now, { alive: dead }), false, 'another host')
  assert.equal(vt.lockTakeoverAllowed({ empty: true }, now - 1000, now), false, 'still writing its name')
  assert.equal(vt.lockTakeoverAllowed({ empty: true }, old, now), true, 'never wrote its name')
  assert.equal(vt.lockTakeoverAllowed(null, old, now), false)
})

test('a live holder keeps the lock however old it is; a dead holder\'s lock is taken over', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  const lock = path.join(dir, vt.LOCK_FILE)
  const sleeper = spawn('sleep', ['30'])
  try {
    fs.writeFileSync(lock, JSON.stringify({ pid: sleeper.pid, host: os.hostname(), token: 'theirs', at: '2026-10-16T00:00:00Z', cmd: 'stage-finish' }))
    const old = new Date(Date.now() - 3600e3)
    fs.utimesSync(lock, old, old)
    const x = spawnSync(process.execPath, [cli, 'mark-unavailable', dir, 'compete-r0', 'gemini', 'quota'], { cwd: r, encoding: 'utf8', env: { ...process.env, VD_ROOT: r, VD_LOCK_WAIT_MS: '300' } })
    assert.equal(x.status, 75, x.stderr)
    assert.match(x.stderr, new RegExp(`locked by pid ${sleeper.pid}`))
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).token, 'theirs', 'the live holder\'s lock is untouched')
  } finally {
    sleeper.kill('SIGKILL')
  }
  const gone = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
  fs.writeFileSync(lock, JSON.stringify({ pid: gone.pid, host: os.hostname(), token: 'dead', at: 'x', cmd: 'x' }))
  ok(run(r, 'mark-unavailable', dir, 'compete-r0', 'gemini', 'quota'))
  assert.ok(!fs.existsSync(lock))
})

test('release removes only the holder\'s own lock', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  const lock = path.join(dir, vt.LOCK_FILE)
  vt.withLock(dir, () => {
    assert.equal(vt.readLockOwner(lock).pid, process.pid)
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'someone-else' }))
  })
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).token, 'someone-else')
})

test('a render runs outside the lock; a participant aborted while it rendered is not sealed by the late result', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  const begin = JSON.parse(run(r, 'stage-begin', dir, 'compete-r0', 'claude', '--vendor', 'codex', '--model', 'm').out)
  fs.writeFileSync(begin.raw, JSON.stringify(conceptReply('m', 'claude concept')))
  let lockedDuringRender = null
  const render = (html, d) => {
    lockedDuringRender = fs.existsSync(path.join(dir, vt.LOCK_FILE))
    // The owner stops the participant while its render is still running.
    vt.stageAbort(dir, 'compete-r0', 'claude', 'owner stopped it')
    fs.writeFileSync(path.join(d, 'concept.html.png'), 'png')
  }
  assert.throws(() => vt.stageFinish(dir, vd.readState(dir), 'compete-r0', 'claude', { schemaDir: uireview, render }), /changed while it was being finished/)
  assert.equal(lockedDuringRender, false)
  const p = vt.readT(dir).phases['compete-r0'].participants.claude
  assert.equal(p.status, 'failed')
  assert.match(p.reason, /aborted: owner stopped it/)
  assert.equal(p.finishing, undefined)
})

test('a second finisher of the same participant is refused while the first is alive', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  const begin = JSON.parse(run(r, 'stage-begin', dir, 'compete-r0', 'codex', '--vendor', 'codex', '--model', 'm').out)
  fs.writeFileSync(begin.raw, JSON.stringify(conceptReply('m', 'codex concept')))
  let second = null
  const render = (html, d) => {
    second = run(r, 'stage-finish', dir, 'compete-r0', 'codex')
    fs.writeFileSync(path.join(d, 'concept.html.png'), 'png')
  }
  const res = vt.stageFinish(dir, vd.readState(dir), 'compete-r0', 'codex', { schemaDir: uireview, render })
  assert.equal(res.ok, true)
  assert.equal(second.code, 1)
  assert.match(second.out, /already being finished by pid/)
  assert.equal(vt.readT(dir).phases['compete-r0'].participants.codex.status, 'sealed')
})

// ---------- Codex review round 2 (16.10.2026) ----------

test('a tampered staging record cannot make collect remove an arbitrary directory', () => {
  const r = root()
  const dir = tournamentAtBrief(r, { competitors: 'claude,codex' })
  const victim = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-victim-'))
  fs.writeFileSync(path.join(victim, 'precious.txt'), 'keep me')
  run(r, 'stage-begin', dir, 'compete-r0', 'claude', '--vendor', 'codex', '--model', 'm')
  run(r, 'mark-unavailable', dir, 'compete-r0', 'codex', 'quota')
  const store = path.join(process.env.VD_STAGING_STORE, `${crypto.createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 24)}.json`)
  assert.ok(vt.getStaging(dir, 'compete-r0', 'claude'))
  const rec = JSON.parse(fs.readFileSync(store, 'utf8'))
  rec['compete-r0/claude'] = victim
  fs.writeFileSync(store, JSON.stringify(rec))
  ok(run(r, 'stage-abort', dir, 'compete-r0', 'claude', 'test'))
  ok(run(r, 'mark-unavailable', dir, 'compete-r0', 'claude', 'test'))
  // collect removes a non-sealed participant's staging directory — the tampered one here.
  const c = run(r, 'collect', dir, 'compete-r0')
  assert.notEqual(c.code, 0)
  assert.match(c.out, /not trusted/)
  assert.equal(fs.readFileSync(path.join(victim, 'precious.txt'), 'utf8'), 'keep me')
  assert.match(vt.stagingProblem(victim) || '', /not a vd-stage-\* directory/)
})

test('a tournament brief without a device matrix is refused unless the owner waives it in his own words; several devices are fine', () => {
  const r = root()
  const dir = run(r, 'init', 'trip-detail', '--mode', 'tournament').out.trim()
  fs.writeFileSync(path.join(dir, 'baseline-default.png'), 'png')
  fs.writeFileSync(path.join(dir, 'context.md'), 'c')
  fs.writeFileSync(path.join(r, 'db.md'), 'b')
  ok(run(r, 'mark', dir, 'capture', 'done'))
  const base = ['--design-brief', path.join(r, 'db.md'), '--device', 'a:402x874', '--device', 'b:440x956', '--domains', 'none']
  const x = run(r, 'brief', dir, ...base, '--matrix', 'none')
  assert.equal(x.code, 64)
  assert.match(x.out, /adaptive design is mandatory/)
  // The library refuses it too, not only the command line.
  assert.throws(() => vt.buildBrief(dir, vd.readState(dir), { devices: [{ name: 'p', width: 402, height: 874 }], designBrief: path.join(r, 'db.md'), competitors: ['claude', 'codex'] }), /adaptive design is mandatory/)
  const y = run(r, 'brief', dir, ...base)
  assert.equal(y.code, 0, y.out)
  assert.match(y.out, /matrix: compact, standard/)
  const brief = JSON.parse(fs.readFileSync(path.join(dir, 'brief', 'brief.json'), 'utf8'))
  assert.ok(brief.matrix.length >= 5)
  assert.equal(brief.devices.length, 2)
})

test('a run built while a tournament chose the style only (no matrix, no waiver) takes no new phase; its risk-note concepts stay approvable', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  const bf = path.join(dir, 'brief', 'brief.json')
  const brief = JSON.parse(fs.readFileSync(bf, 'utf8'))
  fs.writeFileSync(bf, JSON.stringify({ ...brief, matrix: null, adaptive_waiver: null }))
  const b = run(r, 'stage-begin', dir, 'compete-r0', 'claude', '--vendor', 'codex', '--model', 'm')
  assert.equal(b.code, 1)
  assert.match(b.out, /no device matrix .* new phases need a new run/)
  assert.doesNotThrow(() => vd.adaptiveGate(dir, { id: 'A', version: 1, source: { agent: 'claude' }, adaptive_risk: 'high: a dense strip' }))
  assert.throws(() => vd.adaptiveGate(dir, { id: 'A', version: 1, source: { agent: 'claude' } }), /no adaptive verdict and no owner waiver/)
})

test('an approval request for a concept whose adaptive verdict was dropped from concepts.json is refused', () => {
  const r = root()
  const dir = tournamentAtRefine(r)
  ok(run(r, 'preview', dir))
  ok(run(r, 'mark', dir, 'review', 'done'))
  // The escape is the brief's own waiver, not a note a concept carries (Codex review 26.10.2026, ADAPTIVE-GATE):
  // with the waiver gone from the brief and no verdict, the concept is refused whatever its note says.
  const bf = path.join(dir, 'brief', 'brief.json')
  const brief = JSON.parse(fs.readFileSync(bf, 'utf8'))
  delete brief.adaptive_waiver
  fs.writeFileSync(bf, JSON.stringify(brief))
  const x = run(r, 'choose', dir, 'C', 'беру C')
  assert.equal(x.code, 1)
  assert.match(x.out, /no adaptive verdict and no owner waiver/)
})

test('a review without adaptive issues or scores on the adaptive axes is refused', () => {
  const r = root()
  const dir = tournamentAtCompete(r)
  const t = vt.readT(dir)
  const noIssues = vt.reviewTargets(t, 'review-r0', 'claude').map((x) => { const { adaptive_issues, ...e } = reviewEntry(x.author); return e })
  const a = play(r, dir, 'review-r0', 'claude', { model: 'm', skills_used: [], reviews: noIssues }).finish
  assert.equal(a.code, 1)
  assert.match(a.out, /missing 'adaptive_issues'/)
  ok(run(r, 'stage-retry', dir, 'review-r0', 'claude', 'test'))
  const noAxes = vt.reviewTargets(t, 'review-r0', 'claude').map((x) => { const e = reviewEntry(x.author); delete e.scores.fold_awareness; return e })
  const b = play(r, dir, 'review-r0', 'claude', { model: 'm', skills_used: [], reviews: noAxes }).finish
  assert.equal(b.code, 1)
  assert.match(b.out, /missing 'fold_awareness'/)
})

test('the renderer neutralises the browser\'s default control look before the concept\'s own CSS, for every competitor', () => {
  assert.match(vt.withBaseStyle('<!doctype html><html><head><style>.x{}</style></head><body><button>a</button></body></html>'), /<head><style id="vd-base">button,input,select,textarea\{-webkit-appearance:none;appearance:none;background:none;border:0/)
  assert.ok(vt.withBaseStyle('<html><body></body></html>').startsWith('<html><style id="vd-base">'))
  const once = vt.withBaseStyle('<html><head></head></html>')
  assert.equal(vt.withBaseStyle(once), once)
  // The concept's CSS comes after the reset, so its own button styles win.
  const h = vt.withBaseStyle('<html><head><style>button{background:red}</style></head></html>')
  assert.ok(h.indexOf('id="vd-base"') < h.indexOf('background:red'))
  const r = root()
  const dir = tournamentAtBrief(r)
  assert.equal(play(r, dir, 'compete-r0', 'claude', conceptReply('m', 'claude concept')).finish.code, 0)
  ok(run(r, 'mark-unavailable', dir, 'compete-r0', 'gemini', 'x'))
  ok(run(r, 'mark-unavailable', dir, 'compete-r0', 'codex', 'x'))
  ok(run(r, 'collect', dir, 'compete-r0'))
  assert.match(fs.readFileSync(path.join(dir, 'competitors', 'claude', 'r0', 'concept.html'), 'utf8'), /id="vd-base"/)
})

// ---------- render check (owner, 16.10.2026: rendering defects are fixed before anyone sees the concept) ----------

test('render check: measured and seen defects are recorded; a fix takes only the new html; what remains is on the participant', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  const begin = JSON.parse(run(r, 'stage-begin', dir, 'compete-r0', 'claude', '--vendor', 'codex', '--model', 'm').out)
  const reply = conceptReply('m', 'claude concept')
  fs.writeFileSync(begin.raw, JSON.stringify(reply))
  let glued = true
  const measure = (html, outDir) => {
    const png = path.join(outDir, 'concept.html.png')
    fs.writeFileSync(png, 'png')
    assert.match(fs.readFileSync(html, 'utf8'), /id="vd-base"/)
    return { png, report: { issues: glued ? [{ check: 'glued-text', severity: 'major', element: 'My story | Published' }, { check: 'small-target', severity: 'minor', element: 'x' }, { check: 'overlap', severity: 'major', element: 'tab × like' }] : [] } }
  }
  const look = () => ({ defects: glued ? [{ what: 'a second tab bar under the first', where: 'bottom' }] : [], model: 'haiku-x' })
  const c1 = vt.renderCheck(dir, 'compete-r0', 'claude', { schemaDir: uireview, measure, look })
  // Overlap (a floating bar over content is how iOS draws) and minor small targets are not rendering defects.
  assert.deepEqual(c1.defects.map((d) => d.check || d.what), ['glued-text', 'a second tab bar under the first'])
  const fix = vt.renderFixBegin(dir, 'compete-r0', 'claude', { schemaDir: uireview })
  const prompt = fs.readFileSync(fix.prompt, 'utf8')
  assert.match(prompt, /1\. glued-text: My story \| Published/)
  assert.match(prompt, /2\. a second tab bar under the first — bottom/)
  assert.match(prompt, /Do not change the design/)
  // The author's fix reply tries to sneak in a changed specification: only html is taken.
  fs.writeFileSync(fix.raw, JSON.stringify({ html: reply.html.replace('</body>', '<i>fixed</i></body>'), concept: { name: 'sneaky' } }))
  assert.equal(vt.renderFixApply(dir, 'compete-r0', 'claude', { schemaDir: uireview }).applied, true)
  const now = JSON.parse(fs.readFileSync(begin.raw, 'utf8'))
  assert.equal(now.concept.name, 'claude concept')
  assert.match(now.html, /<i>fixed<\/i>/)
  glued = false
  assert.deepEqual(vt.renderCheck(dir, 'compete-r0', 'claude', { schemaDir: uireview, measure, look }).defects, [])
  const fin = vt.stageFinish(dir, vd.readState(dir), 'compete-r0', 'claude', { schemaDir: uireview, render: (h, d) => fs.writeFileSync(path.join(d, 'concept.html.png'), 'png') })
  assert.equal(fin.ok, true)
  const p = vt.readT(dir).phases['compete-r0'].participants.claude
  assert.deepEqual({ checks: p.render_check.checks, fixes: p.render_check.fixes, remaining: p.render_check.remaining }, { checks: 2, fixes: 1, remaining: [] })
})

test('render fixes are bounded: a third fix is refused and the remaining defects stay recorded', () => {
  const r = root()
  const dir = tournamentAtBrief(r)
  const begin = JSON.parse(run(r, 'stage-begin', dir, 'compete-r0', 'codex', '--vendor', 'codex', '--model', 'm').out)
  const reply = conceptReply('m', 'codex concept')
  fs.writeFileSync(begin.raw, JSON.stringify(reply))
  const measure = (html, outDir) => ({ png: path.join(outDir, 'concept.html.png'), report: { issues: [{ check: 'clipped-text', severity: 'major', element: 'caption' }] } })
  for (let i = 0; i < vt.MAX_RENDER_FIXES; i++) {
    vt.renderCheck(dir, 'compete-r0', 'codex', { schemaDir: uireview, measure })
    const fix = vt.renderFixBegin(dir, 'compete-r0', 'codex', { schemaDir: uireview })
    fs.writeFileSync(fix.raw, JSON.stringify({ html: reply.html }))
    vt.renderFixApply(dir, 'compete-r0', 'codex', { schemaDir: uireview })
  }
  vt.renderCheck(dir, 'compete-r0', 'codex', { schemaDir: uireview, measure })
  assert.throws(() => vt.renderFixBegin(dir, 'compete-r0', 'codex', { schemaDir: uireview }), /already had 2 render fixes/)
  const s = vt.renderCheckSummary(vt.getStaging(dir, 'compete-r0', 'codex'))
  assert.deepEqual([s.fixes, s.remaining.map((d) => d.check)], [2, ['clipped-text']])
})

test('a brief may carry the app\'s chrome skeleton and ready-cut assets; both are fingerprinted and named in the prompt', () => {
  const r = root()
  const dir = run(r, 'init', 'feed', '--mode', 'tournament').out.trim()
  fs.writeFileSync(path.join(dir, 'baseline-default.png'), 'png')
  fs.writeFileSync(path.join(dir, 'context.md'), 'c')
  fs.writeFileSync(path.join(r, 'db.md'), 'b')
  fs.writeFileSync(path.join(r, 'chrome.html'), '<html><body><div class="tabbar"></div><main id="screen"></main></body></html>')
  const as = path.join(r, 'assets')
  fs.mkdirSync(path.join(as, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(as, 'post-photo.jpg'), 'jpg')
  fs.writeFileSync(path.join(as, 'avatar.png'), 'png')
  fs.symlinkSync('/etc/hosts', path.join(as, 'hosts.png'))
  ok(run(r, 'mark', dir, 'capture', 'done'))
  ok(run(r, 'brief', dir, '--design-brief', path.join(r, 'db.md'), '--device', 'p:402x874', '--domains', 'none', '--chrome', path.join(r, 'chrome.html'), '--assets', as, '--competitors', 'claude,codex'))
  const brief = JSON.parse(fs.readFileSync(path.join(dir, 'brief', 'brief.json'), 'utf8'))
  assert.deepEqual(brief.files.map((f) => f.name).filter((n) => /chrome|assets/.test(n)), ['assets/avatar.png', 'assets/post-photo.jpg', 'chrome.html'])
  const b = JSON.parse(run(r, 'stage-begin', dir, 'compete-r0', 'claude', '--vendor', 'codex', '--model', 'm').out)
  const p = fs.readFileSync(b.prompt, 'utf8')
  assert.match(p, /Start from .*brief\/chrome\.html — the app's own chrome/)
  assert.match(p, /Ready-cut images in .*brief\/assets\/ .*: avatar\.png, post-photo\.jpg\./)
  // Without them the prompt says so plainly.
  assert.equal(vt.chromeText(path.join(r, 'nowhere')), '(no shared chrome skeleton or assets in this brief)')
})

// ---------- travel design intelligence and the product design profile ----------

// A tournament brief of a travel product: a design DNA file and a skill package whose domains include travel.
function travelTournament(r) {
  const dir = run(r, 'init', 'trip-detail', '--mode', 'tournament').out.trim()
  fs.writeFileSync(path.join(dir, 'baseline-default.png'), 'png')
  fs.writeFileSync(path.join(dir, 'context.md'), 'c')
  fs.writeFileSync(path.join(r, 'db.md'), 'b')
  fs.writeFileSync(path.join(r, 'dna.md'), '# Design DNA\n## Confirmed\n- group trips\n## Proposed directions\n- editorial albums\n')
  ok(run(r, 'mark', dir, 'capture', 'done'))
  const pkg = (dest) => {
    fs.mkdirSync(dest, { recursive: true })
    fs.writeFileSync(path.join(dest, 'INDEX.md'), '# index')
    return { domains: ['swiftui', 'travel'], skills: [{ id: 'travel-design-intelligence', files: ['SKILL.md'], digest: 'kit' }], dropped: [], bytes: 1 }
  }
  vt.buildBrief(dir, vd.readState(dir), { devices: [{ name: 'p', width: 402, height: 874 }], designBrief: path.join(r, 'db.md'), competitors: ['claude', 'codex', 'gemini'], skills: pkg, dna: path.join(r, 'dna.md'), adaptiveWaiver: 'test fixture without a device matrix' })
  ok(run(r, 'mark', dir, 'brief', 'done'))
  return dir
}

test('a travel brief gives every competitor the same design DNA and the travel guidance; the prompts differ only by name', () => {
  const r = root()
  const dir = travelTournament(r)
  const brief = JSON.parse(fs.readFileSync(path.join(dir, 'brief', 'brief.json'), 'utf8'))
  assert.equal(brief.travel, true)
  assert.ok(brief.files.some((f) => f.name === 'design-dna.md'), 'the DNA is inside the fingerprint')
  const prompts = vt.COMPETITORS.map((a) => fs.readFileSync(JSON.parse(run(r, 'stage-begin', dir, 'compete-r0', a, '--vendor', 'codex', '--model', 'm').out).prompt, 'utf8'))
  for (const p of prompts) {
    assert.match(p, /design-dna\.md fully — the product's design profile\. Its CONFIRMED part/)
    assert.match(p, /travel-design-intelligence \(pillars Travel Editorial, Cinematic Journey, Modern Explorer — applied by the function of THIS screen/)
  }
  const norm = (p, a) => p.split(a).join('AGENT')
  assert.equal(norm(prompts[0], 'claude'), norm(prompts[1], 'codex'))
  assert.equal(norm(prompts[1], 'codex'), norm(prompts[2], 'gemini'))
})

test('a travel review must score the travel axes and answer every travel question with evidence; the preview shows it', () => {
  const r = root()
  const dir = travelTournament(r)
  for (const a of vt.COMPETITORS) assert.equal(play(r, dir, 'compete-r0', a, conceptReply(`${a}-model`, `${a} concept`)).finish.code, 0)
  ok(run(r, 'collect', dir, 'compete-r0'))
  ok(run(r, 'mark', dir, 'compete', 'done'))
  const t = vt.readT(dir)
  const b = JSON.parse(run(r, 'stage-begin', dir, 'review-r0', 'claude', '--vendor', 'codex', '--model', 'm').out)
  assert.match(b.schema, /reply\.schema\.json$/)
  assert.match(fs.readFileSync(b.prompt, 'utf8'), /`travel_evidence`: one entry for EACH question below[\s\S]*map_understanding: Does the map support geographic understanding/)
  const travelScores = Object.fromEntries(vt.TRAVEL_SCORES.map((k) => [k, 8]))
  const evidence = vt.TRAVEL_QUESTIONS.map(([id]) => ({ question: id, verdict: 'partly', evidence: 'the album strip, bottom third', recommendation: 'set the place name in cardSubtitle above the strip' }))
  const entries = (withTravel, ev = evidence) => vt.reviewTargets(t, 'review-r0', 'claude').map((x) => {
    const e = reviewEntry(x.author)
    return withTravel ? { ...e, scores: { ...e.scores, ...travelScores }, travel_evidence: ev } : e
  })
  // Without the travel part the reply does not match the travel schema.
  fs.writeFileSync(b.raw, JSON.stringify({ model: 'm', skills_used: [], reviews: entries(false) }))
  let f = run(r, 'stage-finish', dir, 'review-r0', 'claude')
  assert.equal(f.code, 1)
  assert.match(f.out, /missing 'travel_evocation'|missing 'travel_evidence'/)
  // A question answered without evidence is refused too.
  ok(run(r, 'stage-retry', dir, 'review-r0', 'claude', 'test'))
  const b2 = JSON.parse(run(r, 'stage-begin', dir, 'review-r0', 'claude', '--vendor', 'codex', '--model', 'm').out)
  fs.writeFileSync(b2.raw, JSON.stringify({ model: 'm', skills_used: [], reviews: entries(true, evidence.map((e) => (e.question === 'storytelling' ? { ...e, evidence: ' ' } : e))) }))
  f = run(r, 'stage-finish', dir, 'review-r0', 'claude')
  assert.equal(f.code, 1)
  assert.match(f.out, /travel rubric without evidence for: storytelling/)
  // Complete: sealed, and the read model and the preview carry the travel verdicts.
  for (const a of ['codex', 'gemini']) {
    const bb = JSON.parse(run(r, 'stage-begin', dir, 'review-r0', a, '--vendor', 'codex', '--model', 'm').out)
    const targets = vt.reviewTargets(t, 'review-r0', a).map((x) => ({ ...reviewEntry(x.author), scores: { ...reviewEntry(x.author).scores, ...travelScores }, travel_evidence: evidence }))
    fs.writeFileSync(bb.raw, JSON.stringify({ model: 'm', skills_used: [], reviews: targets }))
    assert.equal(run(r, 'stage-finish', dir, 'review-r0', a).code, 0)
  }
  ok(run(r, 'mark-unavailable', dir, 'review-r0', 'claude', 'test'))
  ok(run(r, 'collect', dir, 'review-r0'))
  const rv = vt.tournamentView(dir).reviews.find((x) => x.reviewer === 'codex')
  assert.equal(rv.travel_average, 8)
  assert.equal(rv.travel_evidence.length, 10)
  ok(run(r, 'preview', dir))
  assert.match(fs.readFileSync(path.join(dir, 'preview.html'), 'utf8'), /Как дизайн путешествий/)
})

test('a brief without the travel domain keeps the generic review: no travel axes required', () => {
  const brief = { travel: false }
  const s = vt.reviewSchema(uireview, brief)
  assert.ok(!s.properties.reviews.items.required.includes('travel_evidence'))
  assert.ok(!s.properties.reviews.items.properties.scores.required.includes('travel_evocation'))
  assert.equal(vt.travelText(brief, 'review'), '(not a travel-product brief — no travel rubric)')
})

test('a hybrid recipe may name the travel pillar of each part; the author is told, and mixing pillars warns to keep one product', () => {
  const r = root()
  const dir = tournamentAtRefine(r)
  assert.equal(run(r, 'combine', dir, 'layout=X@explorer,typography=C@poster').code, 64)
  const c = run(r, 'combine', dir, 'layout=X@explorer,typography=C@editorial,motion=G@cinematic')
  ok(c)
  assert.match(c.out, /takes several pillars \(explorer, editorial, cinematic\).*ONE product/)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'merge-H.json'), 'utf8')).pillars, { layout: 'explorer', typography: 'editorial', motion: 'cinematic' })
  ok(run(r, 'hybrid-request', dir, 'codex', 'Владелец: карта от Codex, типографика от Claude'))
  const b = JSON.parse(run(r, 'stage-begin', dir, 'hybrid-h1', 'codex', '--vendor', 'codex', '--model', 'm').out)
  assert.match(fs.readFileSync(b.prompt, 'utf8'), /"layout":"X — as explorer","typography":"C — as editorial","motion":"G — as cinematic"/)
})

test('the dashboard shows each concept\'s design rationale and its reviewers\' travel score', () => {
  const r = root()
  const dir = tournamentAtRefine(r)
  ok(run(r, 'dashboard'))
  const html = fs.readFileSync(path.join(r, '.ui-review', 'dashboard.html'), 'utf8')
  const data = JSON.parse(html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/)[1])
  const run0 = data.runs.find((x) => x.run_id === vd.readState(dir).run_id)
  assert.deepEqual(run0.concepts.find((k) => k.id === 'C').rationale, ['claude concept: hierarchy first'])
  assert.match(html, /путешествия/)
})

// ---------- Codex review 26.10.2026 (round 1) ----------

test('the library refuses a matrix that checks nothing and a blank waiver, as the command line does (MATRIX-COVERAGE)', () => {
  const r = root()
  const dir = run(r, 'init', 'trip-detail', '--mode', 'tournament').out.trim()
  fs.writeFileSync(path.join(dir, 'baseline-default.png'), 'png')
  fs.writeFileSync(path.join(dir, 'context.md'), 'c')
  fs.writeFileSync(path.join(r, 'db.md'), 'b')
  ok(run(r, 'mark', dir, 'capture', 'done'))
  const opts = { devices: [{ name: 'p', width: 402, height: 874 }], designBrief: path.join(r, 'db.md'), competitors: ['claude', 'codex'] }
  const nothing = [{ id: 'skipped', capture: 'n/a', capture_reason: 'all skipped', class: 'compact', width: 10, height: 10 }]
  assert.throws(() => vt.buildBrief(dir, vd.readState(dir), { ...opts, matrix: nothing }), /checks too little/)
  assert.throws(() => vt.buildBrief(dir, vd.readState(dir), { ...opts, adaptiveWaiver: '   ' }), /owner's words, not a blank/)
  vt.buildBrief(dir, vd.readState(dir), { ...opts, matrix: nothing, adaptiveWaiver: 'the owner: one size only for this test' })
})

test('the adaptive gate decides from the run brief, not from fields a concept carries (ADAPTIVE-GATE)', () => {
  const r = root()
  const dir = path.join(r, 'gate-run')
  fs.mkdirSync(path.join(dir, 'brief'), { recursive: true })
  const brief = (b) => fs.writeFileSync(path.join(dir, 'brief', 'brief.json'), JSON.stringify(b))
  const c = (over) => ({ id: 'C', version: 1, source: { agent: 'claude' }, ...over })
  // A matrix tournament: a typed waiver note or a risk note is no verdict.
  brief({ matrix: [{ id: 'compact' }], adaptive_waiver: null })
  assert.throws(() => vd.adaptiveGate(dir, c({ adaptive_risk: 'low: fine' })), /no adaptive verdict/)
  assert.throws(() => vd.adaptiveGate(dir, c({ adaptive_note: 'adaptive: waived by the owner — me' })), /no adaptive verdict/)
  // A waiver run: only the brief's own non-blank words excuse it.
  brief({ matrix: null, adaptive_waiver: 'the owner: phone only' })
  vd.adaptiveGate(dir, c({}))
  // A style-first run: a blank risk note does not count.
  brief({ matrix: null, adaptive_waiver: null })
  assert.throws(() => vd.adaptiveGate(dir, c({ adaptive_risk: '  ' })), /no adaptive verdict and no owner waiver/)
  vd.adaptiveGate(dir, c({ adaptive_risk: 'high: the strip cannot hold AX5' }))
  // No brief at all: refused.
  fs.rmSync(path.join(dir, 'brief', 'brief.json'))
  assert.throws(() => vd.adaptiveGate(dir, c({ adaptive_risk: 'low: fine' })), /no brief\/brief\.json/)
})
