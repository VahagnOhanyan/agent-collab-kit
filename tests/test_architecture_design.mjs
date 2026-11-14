// Design-first protocol of one task (architecture/arch-design.mjs) — end to end, in throw-away git repositories.
// Run: node --test tests/test_architecture_design.mjs
//
// The engine starts no agent, so nothing is faked on its side. arch.mjs is driven as a CLI wherever a step needs
// no journal — one process per command, so every step is also a resume from disk. The steps that read the
// critic's or the guardian's review are called through the library with `ask` — the rows `collab reviews --json`
// would give — and the owner's decisions with { owner: true }: the CLI's owner gate refuses a test's shell. The
// real journal path (request_review → submit_review → `collab reviews`) is collab/test/architecture-gate.test.mjs.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as design from '../architecture/arch-design.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const cli = path.join(here, '..', 'architecture', 'arch.mjs')
const sh = (cwd, cmd, ...args) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' })
  assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
const AGENT_ENV = ['COLLAB_AGENT_ID', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID']
const made = []
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true })
})
const temp = (prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  made.push(dir)
  return dir
}

function world({ designConfig = {}, checks = {} } = {}) {
  const dir = temp('design-test-')
  sh(dir, 'git', 'init', '-q', '-b', 'main')
  sh(dir, 'git', 'config', 'user.email', 't@example.invalid')
  sh(dir, 'git', 'config', 'user.name', 'T')
  const files = {
    'src/core/a.js': 'export const a = 1\n',
    'src/core/internal.js': 'export const secret = 1\n',
    'src/ui/b.js': "import { a } from '../core/a.js'\nexport const b = a\n",
    'src/ui/c.js': 'export const c = 3\n',
    'api/contract.json': '{}\n',
    'package.json': '{"dependencies":{}}\n',
    'check.js': "process.exit(require('fs').existsSync('BROKEN') ? 1 : 0)\n",
    'docs/adr/0001-layers.md': '# ui depends on core, never on its internals\n'
  }
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
  sh(dir, 'git', 'add', '-A')
  sh(dir, 'git', 'commit', '-q', '-m', 'init')
  const aux = temp('design-aux-')
  const cfg = path.join(aux, 'architecture.json')
  const write = (over = {}) => fs.writeFileSync(cfg, JSON.stringify({
    base: 'main',
    checks: { unit: { argv: ['node', 'check.js'] }, ...checks },
    design: {
      modules: { core: ['src/core/**'], ui: ['src/ui/**'], net: ['src/net/**'] },
      module_roots: ['src/*'], public_interfaces: ['api/**'], sdk_manifests: ['package.json'],
      scope: 'strict',
      // The machine's own panel settings must not reach a test: every key is the test's own.
      panel: { threshold: 'off', optional: { ux: false, security: false, platform: false }, final_reviewer: 'codex' },
      ...designConfig, ...over
    }
  }))
  write()
  const env = { ...process.env }
  for (const key of AGENT_ENV) delete env[key]
  const run = (...args) => {
    const r = spawnSync(process.execPath, [cli, 'design', ...args, '--json'], { cwd: dir, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })
    let json = null
    try {
      json = JSON.parse(r.stdout)
    } catch {}
    return { code: r.status, json, out: r.stdout + r.stderr }
  }
  const ok = (...args) => {
    const r = run(...args)
    assert.equal(r.code, 0, `design ${args.join(' ')}: ${r.out}`)
    return r.json
  }
  const put = (name, data) => {
    const f = path.join(aux, name)
    fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data))
    return f
  }
  const stateFile = (id) => path.join(dir, '.git', 'architecture-pipeline', 'design', id, 'state.json')
  let serial = 0
  const w = {
    dir, aux, run, ok, put, config: write,
    // The journal, as the engine reads it: the rows of `collab reviews --task … --json`.
    journal: [],
    ask: () => w.journal,
    // A reviewer answers a request the engine printed (`request`): the row the journal would then hold.
    answer: (request, verdict, findings = [], over = {}) => {
      const row = { id: `rev_${++serial}`, task_id: request.task_id, slot: request.slot, instructions: request.instructions, verdict, reviewer: 'codex', independence: 'independent', submitted_at: new Date(Date.now() + serial * 1000).toISOString(), summary: `${verdict} (${findings.length} findings)`, findings, ...over }
      w.journal.push(row)
      return row
    },
    lib: (fn, id, ...args) => fn(design.open(dir, id), ...args),
    critique: (id) => w.lib(design.critique, id, { ask: w.ask }),
    sliceCheck: (id, slice, by) => w.lib(design.sliceCheck, id, slice, by, { ask: w.ask }),
    complete: (id) => w.lib(design.complete, id, { ask: w.ask }),
    gate: (id) => w.lib(design.gate, id, { ask: w.ask }),
    // `next` and `status` read the journal first; here the test's journal, through the library.
    next: (id) => design.nextActions(design.refresh(design.open(dir, id), { ask: w.ask })),
    status: (id) => design.status(design.refresh(design.open(dir, id), { ask: w.ask })),
    taskProblem: (task) => design.taskStatus(dir, task, { ask: w.ask }).designs[0].problem,
    problem: (id) => design.completionProblem(design.open(dir, id)),
    edit: (rel, text) => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
      fs.writeFileSync(path.join(dir, rel), text)
    },
    state: (id) => JSON.parse(fs.readFileSync(stateFile(id), 'utf8')),
    events: (id) => fs.readFileSync(path.join(path.dirname(stateFile(id)), 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    // The owner's decisions: made in-process, where `owner: true` stands for the terminal gate of the CLI.
    owner: (id, fn) => fn(design.open(dir, id), { owner: true }),
    classify: (id, facts, ...more) => w.ok('classify', id, '--file', put(`facts-${id}.json`, { title: `task ${id}`, ...facts }), ...more)
  }
  w.ok('init', '--config', cfg)
  return w
}
const refused = (code, pattern) => (e) => e.code === code && (!pattern || pattern.test(e.message))
const proven = (severity) => ({ severity, confidence: 'proven' })

const LEAD = 'anthropic/opus#lead'
const IMPL = 'anthropic/sonnet#impl'
const QA = 'anthropic/sonnet#verifier'
const contract = (over = {}) => ({
  chosen: 'system_architect',
  responsibilities: 'ui renders; core owns the rule and its state.',
  interfaces: 'ui calls core through src/core/a.js only.',
  dependency_rules: 'ui → core public files; never core/internal.',
  data_flow_state: 'state lives in core; ui reads a value per render.',
  concurrency_errors: { not_applicable: 'synchronous, no I/O in this change' },
  integration: 'no other consumer of core/a.js is affected.',
  tradeoffs_rejected: 'rejected: ui importing internal.js directly — couples ui to storage.',
  future_changes: 'a second consumer of the rule costs one import; moving storage costs nothing in ui.',
  adrs: ['docs/adr/0001-layers.md'],
  fitness: [
    { id: 'F1', rule: 'ui never imports core internals', kind: 'objective', forbid_import: { from: ['src/ui/**'], pattern: 'core/internal' } },
    { id: 'F2', rule: 'the unit check passes', kind: 'objective', check: 'unit' },
    { id: 'H1', rule: 'the rule has one owner', kind: 'heuristic', question: 'is any part of the rule now duplicated in ui?' }
  ],
  ...over
})
const COMPARISON = 'A keeps one owner and adds no layer; B adds a port nobody else needs yet. Against R1 both work; A is simpler to test and to change.'
const SLICES = { slices: [{ id: 's1', title: 'ui reads the rule', files: ['src/ui/b.js'], acceptance: ['b shows the rule'] }] }
const qaFor = (w, id, ...criteria) => ({ implementation: w.ok('brief', id, '--role', 'qa_engineer').implementation, acceptance: criteria.map((criterion) => ({ criterion, result: 'met', evidence: 'node --test: 3 passed, 0 failed' })), not_checked: [] })
const requirements = (w, id, by = LEAD, text = '# R1 ui shows the rule\nAcceptance: b shows the rule\n') => w.ok('record', id, '--role', 'requirements_analyst', '--file', w.put('req.md', text), '--author', by)
const decide = (w, id, over = {}, by = LEAD) => w.ok('decide', id, '--file', w.put('arch.json', contract(over)), '--author', by)
const qa = (w, id, ...criteria) => w.ok('record', id, '--role', 'qa_engineer', '--file', w.put('qa.json', qaFor(w, id, ...criteria)), '--author', QA)
// The critic approves the contract as it stands.
function criticApproves(w, id) {
  const asked = w.critique(id)
  assert.equal(asked.status, 'none', JSON.stringify(asked))
  w.answer(asked.request, 'approved')
  assert.equal(w.critique(id).verdict, 'approved')
}
// A MEDIUM design brought to an approved architecture, bound to a journal task.
function approvedMedium(w, id = 'm1', over = {}) {
  w.classify(id, { files: ['src/core/a.js', 'src/ui/b.js'] }, '--task', `tsk_${id}`)
  requirements(w, id)
  decide(w, id, over)
  criticApproves(w, id)
  assert.equal(w.gate(id).passed, true)
}
// …and to a verified slice with a QA record.
function verifiedMedium(w, id = 'm1') {
  approvedMedium(w, id)
  w.ok('slices', id, '--file', w.put('s.json', SLICES))
  w.edit('src/ui/b.js', 'export const b = 2\n')
  assert.equal(w.sliceCheck(id, 's1', IMPL).verified, true)
  qa(w, id, 'b shows the rule')
}
function done(w, id) {
  const first = w.complete(id)
  if (first.done) return first
  assert.equal(first.awaiting?.status, 'none', JSON.stringify(first))
  w.answer(first.awaiting.request, 'approved')
  const second = w.complete(id)
  assert.equal(second.done, true, JSON.stringify(second))
  return second
}

test('LOW: no design seats, no journal — classify, implement, complete', () => {
  const w = world()
  const c = w.classify('low1', { files: ['src/core/a.js'] }, '--task', 'tsk_low')
  assert.equal(c.impact, 'LOW')
  assert.equal(c.stage, 'implementing')
  assert.deepEqual(w.next('low1').map((a) => a.action), ['implement', 'complete'])
  assert.equal(w.run('record', 'low1', '--role', 'requirements_analyst', '--file', w.put('r.md', 'x'), '--author', LEAD).code, 65)
  w.edit('src/core/a.js', 'export const a = 2\n')
  assert.equal(w.ok('complete', 'low1').done, true, 'through the CLI: a LOW task asks the journal nothing')
  assert.equal(w.ok('task-status', '--task', 'tsk_low').designs[0].problem, null)
  assert.deepEqual(w.next('low1').map((a) => a.action), ['complete'])
  // Done is a statement about content: a later change makes it untrue again.
  w.edit('src/core/a.js', 'export const a = 3\n')
  assert.match(w.ok('task-status', '--task', 'tsk_low').designs[0].problem, /other content/)
  assert.deepEqual(w.next('low1').map((a) => a.action), ['implement', 'complete'])
})

test('classification: the floor is computed from the files; a declaration raises, never lowers', () => {
  const w = world()
  const cross = w.classify('c1', { files: ['src/core/a.js', 'src/ui/b.js'], impact: 'LOW' })
  assert.equal(cross.impact, 'MEDIUM')
  assert.equal(cross.raised, true)
  assert.match(cross.reasons.join(' '), /cross_module: touches core, ui/)
  assert.equal(w.classify('c2', { files: ['api/contract.json'] }).impact, 'MEDIUM')
  assert.equal(w.classify('c3', { files: ['package.json'] }).impact, 'HIGH')
  const fresh = w.classify('c4', { files: ['src/pay/charge.js'] })
  assert.equal(fresh.impact, 'HIGH')
  assert.match(fresh.reasons.join(' '), /new_module: src\/pay does not exist/)
  assert.equal(w.classify('c5', { files: ['src/core/a.js'], risk_class: 'security' }).impact, 'HIGH')
  assert.equal(w.classify('c6', { files: ['src/core/a.js'], signals: { refactor: true } }).impact, 'MEDIUM')
  assert.equal(w.classify('c7', { files: ['src/core/a.js', 'src/ui/b.js', 'src/net/n.js'] }).impact, 'HIGH', 'three modules is HIGH')
  assert.equal(w.classify('c3', { files: ['package.json'], impact: 'LOW' }).impact, 'HIGH')
  const bad = (facts) => w.run('classify', 'c8', '--file', w.put('bad.json', { title: 't', files: ['src/core/a.js'], ...facts })).code
  assert.equal(bad({ files: ['../x'] }), 64)
  assert.equal(bad({ risk_class: 'everything' }), 64)
  assert.equal(bad({ level: 'L9' }), 64)
  // A design answers for one task and keeps its risk class, whatever a later classification says.
  w.classify('c9', { files: ['src/core/a.js'], risk_class: 'data' }, '--task', 'tsk_a')
  assert.equal(w.run('classify', 'c9', '--file', w.put('f.json', { title: 't', files: ['src/core/a.js'] }), '--task', 'tsk_b').code, 65, 'not moved to another task')
  assert.equal(w.run('classify', 'c9', '--file', w.put('f.json', { title: 't', files: ['src/core/a.js'], risk_class: 'none' })).code, 65, 'the risk class is not dropped')
  // A trailing slash in a module root changes nothing.
  const slash = world({ designConfig: { module_roots: ['src/*/'] } })
  assert.equal(slash.classify('n1', { files: ['src/pay/charge.js'] }).impact, 'HIGH')
})

test('MEDIUM: requirements → one design → the critic\'s journal review → gate → slice → QA → the guardian\'s journal review', () => {
  const w = world()
  w.classify('m1', { files: ['src/core/a.js', 'src/ui/b.js'] })
  assert.equal(w.next('m1')[0].action, 'requirements')
  assert.equal(w.run('eligible', 'm1').code, 65, 'no implementation before the gate')
  requirements(w, 'm1')
  assert.deepEqual(w.next('m1').map((a) => a.action), ['decide'])
  decide(w, 'm1')
  assert.equal(w.run('slices', 'm1', '--file', w.put('s.json', SLICES)).code, 65, 'slices are cut from an approved architecture')
  assert.deepEqual(w.next('m1').map((a) => a.action), ['critique'])
  // The critic is a journal review: a design bound to no task has nowhere to get one.
  assert.equal(w.critique('m1').status, 'unbound')
  w.classify('m1', { files: ['src/core/a.js', 'src/ui/b.js'] }, '--task', 'tsk_m')
  const asked = w.critique('m1')
  assert.equal(asked.status, 'none')
  assert.deepEqual([asked.request.tool, asked.request.task_id, asked.request.reviewer_role, asked.request.slot, asked.request.blocking], ['request_review', 'tsk_m', 'code_reviewer', 'challenger', false])
  assert.match(asked.request.instructions, /^design:m1:critique@[0-9a-f]{20}\n/)
  assert.match(fs.readFileSync(asked.request.brief, 'utf8'), /ARCHITECTURE CRITIC[\s\S]*architecture contract \(v1\)/)
  // Requested, not answered yet: nothing is approved, and the engine says who is waited for.
  w.journal.push({ id: 'rev_p', slot: 'challenger', instructions: asked.request.instructions, verdict: 'pending', reviewer: 'codex' })
  assert.deepEqual([w.critique('m1').status, w.critique('m1').review], ['pending', 'rev_p'])
  assert.equal(w.state('m1').critiques.length, 0)
  w.answer(asked.request, 'approved', [{ severity: 'minor', confidence: 'proven' }])
  const crit = w.critique('m1')
  assert.deepEqual([crit.verdict, crit.reviewer, crit.independence], ['approved', 'codex', 'independent'])
  const g = w.gate('m1')
  assert.equal(g.passed, true)
  assert.deepEqual(g.criteria.map((c) => c.criterion), ['requirements', 'contract', 'fitness', 'adrs', 'critic'])
  assert.equal(w.ok('eligible', 'm1', 'src/ui/b.js').ok, true)
  assert.equal(w.run('eligible', 'm1', 'src/net/other.js').code, 65, 'a path outside the design is not covered by its approval')
  w.ok('slices', 'm1', '--file', w.put('s.json', SLICES))
  assert.throws(() => w.sliceCheck('m1', 's1', IMPL), refused(65, /nothing changed/))
  w.edit('src/ui/b.js', "import { a } from '../core/a.js'\nexport const b = a + 1\n")
  const s = w.sliceCheck('m1', 's1', IMPL)
  assert.equal(s.verified, true)
  assert.equal(s.guardian, null)
  assert.deepEqual(s.rules.map((r) => r.id), ['F1', 'F2'])
  assert.deepEqual(w.next('m1').map((a) => a.action), ['qa'])
  assert.equal(w.complete('m1').done, false, 'no QA record')
  const early = qaFor(w, 'm1', 'b shows the rule')
  assert.match(fs.readFileSync(w.ok('brief', 'm1', '--role', 'qa_engineer').brief, 'utf8'), new RegExp(`identity ${early.implementation}`))
  assert.equal(w.run('record', 'm1', '--role', 'qa_engineer', '--file', w.put('qa0.json', { ...early, implementation: undefined }), '--author', QA).code, 65, 'a record that does not say what it verified')
  qa(w, 'm1', 'b shows the rule')
  // The whole change is read once by the guardian — a journal review about exactly this content.
  const waits = w.complete('m1')
  assert.deepEqual([waits.done, waits.awaiting.status, waits.awaiting.request.slot], [false, 'none', 'architecture'])
  assert.match(waits.awaiting.request.instructions, /^design:m1:final@/)
  assert.match(fs.readFileSync(waits.awaiting.request.brief, 'utf8'), /\[H1\] the rule has one owner/)
  w.answer(waits.awaiting.request, 'approved')
  assert.equal(w.complete('m1').done, true)
  assert.equal(w.taskProblem('tsk_m'), null)
  const trail = w.events('m1').map((e) => e.event).filter((e) => ['classified', 'decided', 'critique', 'gate_passed', 'slice_check', 'done'].includes(e))
  assert.deepEqual(trail, ['classified', 'decided', 'critique', 'gate_passed', 'slice_check', 'done'])
})

test('the gate fails on evidence: incomplete contract, no objective fitness, a missing ADR, a critic who did not approve THIS contract', () => {
  const w = world()
  w.classify('g1', { files: ['src/core/a.js', 'src/ui/b.js'] }, '--task', 'tsk_g')
  requirements(w, 'g1')
  assert.equal(decide(w, 'g1', { interfaces: 'tbd', future_changes: undefined }).contract_problems.length, 2)
  assert.throws(() => w.critique('g1'), refused(65, /incomplete/))
  decide(w, 'g1', { adrs: ['docs/adr/0002-missing.md'], fitness: [{ id: 'H1', rule: 'one owner', kind: 'heuristic' }] })
  const first = w.critique('g1').request
  w.answer(first, 'changes_requested', [proven('major')])
  assert.equal(w.critique('g1').verdict, 'changes_requested')
  const r = { json: w.gate('g1') }
  assert.equal(r.json.passed, false)
  const failed = Object.fromEntries(r.json.criteria.filter((c) => !c.pass).map((c) => [c.criterion, c.evidence]))
  assert.deepEqual(Object.keys(failed), ['fitness', 'adrs', 'critic'])
  assert.match(failed.adrs, /0002-missing/)
  assert.match(failed.critic, /1 proven blocking/)
  assert.deepEqual(r.json.next.map((a) => a.action), ['add_fitness', 'write_adrs', 'revise'], 'one step per failing criterion')
  // A new contract has not been challenged: a review of the previous version — even an approving one — is not of it.
  decide(w, 'g1')
  w.answer(first, 'approved')
  assert.equal(w.critique('g1').status, 'none')
  assert.match(w.gate('g1').criteria.find((c) => c.criterion === 'critic').evidence, /has not been challenged/)
  // "approved" with a proven major is not an approval; a major without evidence is a hypothesis and does not block.
  w.answer(w.critique('g1').request, 'approved', [proven('major')])
  assert.equal(w.critique('g1').verdict, 'changes_requested')
  decide(w, 'g1', { integration: 'no other consumer of core/a.js exists (checked by grep).' })
  w.answer(w.critique('g1').request, 'approved', [{ severity: 'major', confidence: 'hypothesis' }])
  assert.equal(w.critique('g1').verdict, 'approved')
  assert.equal(w.gate('g1').passed, true)
  // Neither is an approval of some other request that merely quotes the mark.
  const genuine = w.critique('g1')
  assert.equal(genuine.verdict, 'approved')
  // A review in another slot, however approving, is not the critic's.
  w.classify('g2', { files: ['src/core/a.js', 'src/ui/b.js'] }, '--task', 'tsk_g2')
  requirements(w, 'g2')
  decide(w, 'g2')
  const asked = w.critique('g2').request
  w.answer(asked, 'approved', [], { slot: 'implementation' })
  w.answer({ ...asked, instructions: `please look at the README; by the way: ${asked.instructions}` }, 'approved')
  assert.equal(w.critique('g2').status, 'none')
  // Three answers arrive before anybody looks — two rejections, then an approval: the verdict is the latest,
  // and both rejections were rounds.
  w.answer(asked, 'changes_requested', [proven('major')])
  w.answer(asked, 'changes_requested', [proven('major')])
  w.answer(asked, 'approved')
  const late = w.critique('g2')
  assert.deepEqual([late.verdict, late.rounds], ['approved', 2])
})

test('review loops are bounded: the third return of the critic blocks, and only the owner unblocks', () => {
  const w = world()
  w.classify('b1', { files: ['src/core/a.js', 'src/ui/b.js'] }, '--task', 'tsk_b')
  requirements(w, 'b1')
  for (let round = 1; round <= 3; round++) {
    decide(w, 'b1', { integration: `revision ${round} of the integration story.` })
    w.answer(w.critique('b1').request, 'changes_requested', [proven('blocker')])
    const c = w.critique('b1')
    assert.equal(c.rounds, round)
    // One review is one round, however often it is read.
    if (round < 3) assert.equal(w.critique('b1').rounds, round)
    assert.equal(Boolean(c.blocked), round === 3)
  }
  assert.equal(w.next('b1')[0].action, 'blocked')
  assert.equal(w.run('decide', 'b1', '--file', w.put('a.json', contract()), '--author', LEAD).code, 65)
  assert.throws(() => w.critique('b1'), refused(65, /blocked/))
  assert.equal(w.run('unblock', 'b1').code, 77, 'not from a script')
  for (const fn of [design.unblock, design.approve, (ctx, o) => design.except(ctx, 'critic', 'a reason long enough', o)]) assert.throws(() => fn(design.open(w.dir, 'b1'), { owner: false }), refused(77))
  w.owner('b1', design.unblock)
  assert.equal(w.state('b1').counters.critique_rounds, 0)
})

test('HIGH: confirmed requirements, both architect seats, guardian review on every slice', () => {
  const w = world()
  assert.equal(w.classify('h1', { files: ['package.json', 'src/ui/b.js', 'src/ui/c.js'] }, '--task', 'tsk_h').impact, 'HIGH')
  requirements(w, 'h1', 'anthropic/opus#analyst')
  assert.deepEqual(w.next('h1').map((a) => a.action), ['confirm_requirements', 'proposals', 'decide'])
  // The analyst cannot confirm its own requirements.
  assert.equal(w.run('record', 'h1', '--role', 'product_owner', '--file', w.put('po.json', { verdict: 'confirmed' }), '--author', 'anthropic/opus#analyst').code, 65)
  w.ok('record', 'h1', '--role', 'product_owner', '--file', w.put('po.json', { verdict: 'changes', notes: 'R2 has no user value' }), '--author', 'anthropic/sonnet#po')
  assert.equal(w.next('h1')[0].action, 'confirm_requirements')
  w.ok('record', 'h1', '--role', 'product_owner', '--file', w.put('po.json', { verdict: 'confirmed' }), '--author', 'anthropic/sonnet#po')
  // Two seats, two sessions, two texts. One session cannot hand in both, under any label; nor one text twice.
  w.ok('record', 'h1', '--role', 'alternative_architect', '--file', w.put('alt.md', '# put the rule behind a port\n'), '--author', 'openai/sol#alt')
  assert.match(w.status('h1').gate.find((c) => c.criterion === 'proposals').evidence, /1 of 2 proposals/)
  assert.equal(w.run('record', 'h1', '--role', 'system_architect', '--file', w.put('p.md', '# other\n'), '--author', 'openai/sol#alt').code, 65)
  assert.equal(w.run('record', 'h1', '--role', 'system_architect', '--file', w.put('p.md', '# put the rule behind a port\n'), '--author', LEAD).code, 65)
  w.ok('record', 'h1', '--role', 'system_architect', '--file', w.put('p.md', '# keep the rule in core\n'), '--author', LEAD)
  // What the engine certifies about the two proposals — and what it says it does not.
  assert.match(w.status('h1').gate.find((c) => c.criterion === 'proposals').evidence, /independence declared by the lead, not certified/)
  // An architect's brief never names another proposal; the critic's names both.
  assert.doesNotMatch(fs.readFileSync(w.ok('brief', 'h1', '--role', 'alternative_architect').brief, 'utf8'), /Proposal \(/)
  assert.match(decide(w, 'h1', { chosen: undefined }).contract_problems.join(' '), /comparison[\s\S]*chosen/)
  decide(w, 'h1', { comparison: COMPARISON })
  const asked = w.critique('h1').request
  assert.match(fs.readFileSync(asked.brief, 'utf8'), /Proposal \(alternative_architect[\s\S]*Proposal \(system_architect[\s\S]*architecture contract/)
  w.answer(asked, 'approved')
  w.critique('h1')
  assert.deepEqual(w.gate('h1').criteria.map((c) => c.criterion), ['requirements', 'product_owner', 'proposals', 'contract', 'fitness', 'adrs', 'critic'])
  w.ok('slices', 'h1', '--file', w.put('s.json', { slices: [
    { id: 's1', title: 'b', files: ['src/ui/b.js', 'package.json'], acceptance: ['b shows the rule'] },
    { id: 's2', title: 'c', files: ['src/ui/c.js'], acceptance: ['c shows the rule'] }
  ] }))
  // Drift a machine can see: the guardian is not asked to read it.
  w.edit('src/ui/b.js', "import { secret } from '../core/internal.js'\nexport const b = secret\n")
  const drift = w.sliceCheck('h1', 's1', IMPL)
  assert.deepEqual(drift.drift.map((f) => [f.kind, f.source, f.evidence]), [['objective', 'F1', 'src/ui/b.js:1']])
  assert.equal(drift.awaiting, null)
  // Corrected: now the slice waits for the guardian's review of exactly this content.
  w.edit('src/ui/b.js', "import { a } from '../core/a.js'\nexport const b = a * 2\n")
  const waits = w.sliceCheck('h1', 's1', IMPL)
  assert.deepEqual([waits.verified, waits.awaiting.status, waits.awaiting.request.slot], [false, 'none', 'architecture'])
  assert.deepEqual(w.next('h1').map((a) => a.action), ['await_guardian', 'implement_slice'])
  // The guardian finds drift only a reviewer can see. Reading the same rejection twice is one repair.
  const rejected = w.answer(waits.awaiting.request, 'changes_requested', [proven('major')])
  assert.deepEqual(w.sliceCheck('h1', 's1', IMPL).drift.map((f) => [f.kind, f.evidence]), [['heuristic', rejected.id]])
  w.sliceCheck('h1', 's1', IMPL)
  assert.equal(w.state('h1').counters.slice_repairs.s1, 2, 'one for the red rule, one for the review')
  // A slice that failed keeps its name and its repair budget.
  assert.equal(w.run('slices', 'h1', '--file', w.put('s2.json', { slices: [{ ...SLICES.slices[0], id: 'fresh' }] })).code, 65)
  // The repaired content is other content: the old review is not about it, a new one is asked for.
  w.edit('src/ui/b.js', "import { a } from '../core/a.js'\nexport const b = a * 3\n")
  const again = w.sliceCheck('h1', 's1', IMPL)
  assert.equal(again.awaiting.status, 'none')
  w.answer(again.awaiting.request, 'approved')
  assert.equal(w.sliceCheck('h1', 's1', IMPL).verified, true)
  w.edit('src/ui/c.js', 'export const c = 4\n')
  w.answer(w.sliceCheck('h1', 's2', IMPL).awaiting.request, 'approved')
  assert.equal(w.sliceCheck('h1', 's2', IMPL).verified, true)
  // QA by a session that implemented a slice is not an independent verification; every criterion needs evidence.
  w.ok('record', 'h1', '--role', 'qa_engineer', '--file', w.put('qa.json', qaFor(w, 'h1', 'b shows the rule', 'c shows the rule')), '--author', IMPL)
  assert.match(w.complete('h1').drift[0].title, /implemented a slice/)
  qa(w, 'h1', 'b shows the rule')
  assert.deepEqual(w.complete('h1').drift.map((f) => f.evidence), ['c shows the rule'])
  qa(w, 'h1', 'b shows the rule', 'c shows the rule')
  // A change outside every slice is drift too (this tree is the task's own: scope strict) — and QA was of other content.
  w.edit('src/core/a.js', 'export const a = 5\n')
  assert.deepEqual(w.complete('h1').drift.map((f) => [f.source, f.evidence]), [['scope', 'src/core/a.js']])
  sh(w.dir, 'git', 'checkout', '--', 'src/core/a.js')
  assert.equal(done(w, 'h1').done, true)
})

test('escalation: a task that outgrows its classification goes back to design', () => {
  let w = world()
  w.classify('e1', { files: ['src/ui/b.js'] })
  w.edit('src/ui/b.js', 'export const b = 9\n')
  w.edit('package.json', '{"dependencies":{"sdk":"2.0.0"}}\n')
  const r = w.run('complete', 'e1')
  assert.equal(r.code, 65)
  assert.match(r.out, /outgrew its classification \(sdk_migration/)
  assert.match(w.run('eligible', 'e1').json.reason, /outgrew its classification/)
  assert.deepEqual(w.next('e1').map((a) => a.action), ['reclassify'])
  const again = w.classify('e1', { files: ['src/ui/b.js', 'package.json'] })
  assert.deepEqual([again.impact, again.stage], ['HIGH', 'requirements'])
  assert.equal(w.run('complete', 'e1').code, 65, 'a HIGH task is not completed without its architecture')
  sh(w.dir, 'git', 'checkout', '--', '.')

  // The same during the slices of an approved MEDIUM design: the gate it passed was for a smaller task.
  approvedMedium(w, 'e2')
  w.ok('slices', 'e2', '--file', w.put('s.json', SLICES))
  w.edit('src/ui/b.js', 'export const b = 10\n')
  w.edit('src/pay/charge.js', 'export const charge = 1\n')
  assert.throws(() => w.sliceCheck('e2', 's1', IMPL), refused(65, /outgrew its classification \(new_module/))
  assert.equal(w.classify('e2', { files: ['src/core/a.js', 'src/ui/b.js', 'src/pay/charge.js'] }).impact, 'HIGH')
  const st = w.status('e2')
  assert.equal(st.eligible.ok, false)
  // Everything a HIGH design still owes, each step either changing the state or naming who is waited for.
  assert.deepEqual(st.next.map((a) => a.action), ['confirm_requirements', 'proposals', 'complete_contract'])
  assert.match(st.gate.find((c) => c.criterion === 'critic').evidence, /has not been challenged/, 'the critic approved a MEDIUM task')

  // A project's classification rules changing after the fact is seen too.
  w = world()
  w.classify('e3', { files: ['src/ui/c.js'] })
  w.edit('src/ui/c.js', 'export const c = 9\n')
  assert.equal(w.ok('complete', 'e3').done, true)
  w.config({ public_interfaces: ['api/**', 'src/ui/c.js'] })
  assert.match(w.problem('e3'), /outgrew its classification \(public_interface/)
})

test('evidence belongs to its content: whatever a verification stood on, changing it voids the verification', () => {
  const w = world({ checks: { meddle: { argv: ['node', '-e', "require('fs').appendFileSync('src/ui/b.js', '// touched by a check\\n')"] } } })
  verifiedMedium(w)
  const stale = (what) => assert.throws(() => w.complete('m1'), refused(65, /not verified on what is in the tree now: slice\(s\) s1/), what)
  const old = qaFor(w, 'm1', 'b shows the rule')
  w.edit('src/ui/b.js', 'export const b = 3\n')
  stale('the slice file changed')
  assert.equal(w.run('record', 'm1', '--role', 'qa_engineer', '--file', w.put('qa.json', old), '--author', QA).code, 65, 'QA is not recorded while a slice is unverified')
  assert.deepEqual(w.next('m1').map((a) => a.action), ['recheck_slice'])
  w.sliceCheck('m1', 's1', IMPL)
  // QA looked at the previous implementation: its record is not about this one.
  assert.match(w.complete('m1').drift[0].title, /QA record is about another implementation/)
  assert.deepEqual(w.next('m1').map((a) => a.action), ['qa'])
  // The old verification, brought in again now, is still a verification of the old content.
  assert.match(w.run('record', 'm1', '--role', 'qa_engineer', '--file', w.put('qa.json', old), '--author', QA).out, /this QA record is about implementation/)
  qa(w, 'm1', 'b shows the rule')
  w.config({ always_checks: ['unit'] })
  stale('the set of checks changed')
  w.config()
  // A red objective check blocks the slice whatever anybody says.
  w.edit('BROKEN', '')
  assert.deepEqual(w.sliceCheck('m1', 's1', IMPL).drift.map((f) => f.source), ['scope', 'F2'])
  fs.rmSync(path.join(w.dir, 'BROKEN'))
  // A check that edits what it checks has verified nothing.
  w.config({ always_checks: ['meddle'] })
  assert.throws(() => w.sliceCheck('m1', 's1', IMPL), refused(65, /changed while it was being checked/))
  assert.notEqual(w.state('m1').slice_state.s1.verified, true)
  w.config()
  w.edit('src/ui/b.js', 'export const b = 3\n')
  w.sliceCheck('m1', 's1', IMPL)
  // The text of an ADR the contract stands on: the critic approved the contract against another text.
  fs.appendFileSync(path.join(w.dir, 'docs/adr/0001-layers.md'), 'amended\n')
  assert.throws(() => w.complete('m1'), refused(65, /cannot complete: the architecture gate does not hold: critic/))
  assert.deepEqual(w.next('m1').map((a) => a.action), ['critique'])
  sh(w.dir, 'git', 'checkout', '--', 'docs/adr/0001-layers.md')
  assert.deepEqual(w.next('m1').map((a) => a.action), ['complete'], 'next follows the evidence, back and forth')
  // A file loses its executable bit: other content.
  fs.chmodSync(path.join(w.dir, 'src/ui/b.js'), 0o755)
  stale('the mode changed')
  fs.chmodSync(path.join(w.dir, 'src/ui/b.js'), 0o644)
  // New requirements: the approval answered the old ones.
  requirements(w, 'm1', LEAD, '# R1 changed\n')
  assert.equal(w.run('eligible', 'm1').code, 65)
  assert.deepEqual(w.next('m1').map((a) => a.action), ['critique'])
})

test('done is re-proved, not remembered: QA, slices, an uncovered file, a rule\'s other files, a later rejection, a new question', () => {
  const w = world({ designConfig: { scope: 'report' } })
  verifiedMedium(w)
  done(w, 'm1')
  assert.equal(w.problem('m1'), null)
  // The QA record is replaced by an empty one.
  w.ok('record', 'm1', '--role', 'qa_engineer', '--file', w.put('qa.json', { ...qaFor(w, 'm1'), acceptance: [] }), '--author', QA)
  assert.match(w.problem('m1'), /acceptance criterion not shown as met/)
  assert.deepEqual(w.next('m1').map((a) => a.action), ['qa'])
  qa(w, 'm1', 'b shows the rule')
  done(w, 'm1')
  // The slices are redefined: what was verified was another cut.
  w.ok('slices', 'm1', '--file', w.put('s.json', { slices: [{ ...SLICES.slices[0], acceptance: ['b shows the rule', 'and a second thing'] }] }))
  assert.deepEqual(w.next('m1').map((a) => a.action), ['recheck_slice'])
  w.ok('slices', 'm1', '--file', w.put('s.json', SLICES))
  w.sliceCheck('m1', 's1', IMPL)
  qa(w, 'm1', 'b shows the rule')
  // A file of the design that no slice owns was read by nobody.
  w.edit('src/core/a.js', 'export const a = 7\n')
  assert.deepEqual(w.complete('m1').drift.map((f) => [f.source, f.evidence]), [['coverage', 'src/core/a.js']])
  sh(w.dir, 'git', 'checkout', '--', 'src/core/a.js')
  qa(w, 'm1', 'b shows the rule')
  done(w, 'm1')
  assert.equal(w.problem('m1'), null)
  // Somebody else's file, outside the task, that a fitness rule of the contract reads, turns the rule red:
  // the shared checkout waives who owns the file, not the rule.
  w.edit('src/ui/c.js', "import { secret } from '../core/internal.js'\nexport const c = secret\n")
  assert.equal(w.problem('m1'), null, 'not the task\'s file: the rule\'s verdict is as of its last run')
  assert.deepEqual(w.complete('m1').drift.map((f) => [f.source, f.evidence]), [['F1', 'src/ui/c.js:1']])
  sh(w.dir, 'git', 'checkout', '--', 'src/ui/c.js')
  done(w, 'm1')
  // A lesson adds a question the guardian was never asked: its reading was of a smaller brief.
  w.ok('lesson', '--file', w.put('l.json', { id: 'ask-owner', defect: 'the rule was copied into ui', root_cause: 'nobody asked', evidence: 'src/ui/b.js:1', failed_step: 'guardian', applies_to: ['src/ui/**'], remedy: { kind: 'checklist', role: 'architecture_guardian', question: 'is the rule copied anywhere?' } }))
  assert.notEqual(w.problem('m1'), null)
  fs.rmSync(path.join(w.dir, 'docs/architecture'), { recursive: true })
  assert.equal(w.problem('m1'), null)
  // The critic comes back to the same contract and rejects it: nothing built on its approval stands.
  const again = w.journal.find((r) => r.slot === 'challenger')
  w.answer({ task_id: again.task_id, slot: 'challenger', instructions: again.instructions }, 'changes_requested', [proven('major')])
  assert.match(w.taskProblem('tsk_m1'), /gate does not hold: critic/, 'the journal\'s completion question reads the journal')
  assert.throws(() => w.complete('m1'), refused(65, /gate does not hold: critic/))
  assert.equal(w.critique('m1').verdict, 'changes_requested')
  const st = w.status('m1')
  assert.deepEqual([st.stage, st.eligible.ok, st.next.map((a) => a.action).join()], ['decided', false, 'revise'])
  assert.match(st.next[0].command, /^design amend m1/, 'an architecture that was approved once is changed by an amendment')
  assert.match(w.problem('m1'), /gate does not hold: critic/)
})

test('amendment: the architecture changes only back through the critic, and amendments are bounded', () => {
  const w = world()
  w.classify('a0', { files: ['src/core/a.js', 'src/ui/b.js'] })
  requirements(w, 'a0')
  decide(w, 'a0')
  assert.equal(w.run('amend', 'a0', '--file', w.put('a2.json', contract()), '--author', LEAD, '--reason', 'x').code, 65, 'nothing approved to amend')
  verifiedMedium(w)
  assert.equal(w.run('decide', 'm1', '--file', w.put('a2.json', contract()), '--author', LEAD).code, 65, 'an approved architecture is not silently replaced')
  assert.equal(w.run('amend', 'm1', '--file', w.put('a2.json', contract()), '--author', LEAD).code, 64, 'an amendment says why')
  const v2 = contract({ interfaces: 'ui calls core through src/core/a.js and the new src/core/port.js.' })
  assert.equal(w.ok('amend', 'm1', '--file', w.put('a2.json', v2), '--author', LEAD, '--reason', 'b needs a second entry point').version, 2)
  assert.equal(w.run('eligible', 'm1').code, 65, 'implementation waits for the amended architecture')
  assert.throws(() => w.sliceCheck('m1', 's1', IMPL), refused(65))
  criticApproves(w, 'm1')
  w.gate('m1')
  // What was verified against v1 is not verified against v2, and QA was of v1 too.
  assert.throws(() => w.complete('m1'), refused(65, /slice\(s\) s1/))
  w.sliceCheck('m1', 's1', IMPL)
  assert.match(w.complete('m1').drift[0].title, /QA record is about another implementation/)
  w.ok('amend', 'm1', '--file', w.put('a3.json', contract({ interfaces: 'a third story about the interfaces of core.' })), '--author', LEAD, '--reason', 'again')
  const third = w.ok('amend', 'm1', '--file', w.put('a4.json', contract({ interfaces: 'a fourth story about the interfaces of core.' })), '--author', LEAD, '--reason', 'and again')
  assert.match(third.blocked, /3 amendments/)
  assert.match(w.problem('m1'), /blocked/)
  assert.equal(w.state('m1').architecture.version, 3, 'the amendment over the limit was not recorded')
})

test('lessons: a failure is recorded only with a remedy, and the remedy is applied to later work', () => {
  const w = world()
  const lesson = { id: 'ui-read-storage', defect: 'ui read the storage file directly and broke on a schema change', root_cause: 'the contract named no rule a machine could check', evidence: 'src/ui/b.js:1', failed_step: 'fitness', applies_to: ['src/ui/**'] }
  assert.equal(w.run('lesson', '--file', w.put('l.json', lesson)).code, 64, 'no remedy')
  assert.equal(w.run('lesson', '--file', w.put('l.json', { ...lesson, remedy: { kind: 'fitness', rule: { check: 'nope' } } })).code, 64, 'a check nobody defined')
  assert.equal(w.run('lesson', '--file', w.put('l.json', { ...lesson, failed_step: 'luck', remedy: { kind: 'checklist', role: 'architecture_critic', question: 'q' } })).code, 64)
  w.ok('lesson', '--file', w.put('l.json', { ...lesson, remedy: { kind: 'fitness', rule: { forbid_import: { from: ['src/ui/**'], pattern: 'storage' } } } }))
  const asked = { ...lesson, id: 'ask-about-storage', failed_step: 'critique', remedy: { kind: 'checklist', role: 'architecture_critic', question: 'does any ui file reach storage?' } }
  w.ok('lesson', '--file', w.put('l2.json', asked))
  assert.equal(w.run('lesson', '--file', w.put('l2.json', asked)).code, 65, 'recorded once')
  assert.equal(w.ok('lessons', 'src/ui/b.js').length, 2)
  assert.equal(w.ok('lessons', 'src/core/a.js').length, 0)
  sh(w.dir, 'git', 'add', '-A')
  sh(w.dir, 'git', 'commit', '-q', '-m', 'lessons')
  // The rule is run even on a LOW task, which never wrote a contract…
  w.classify('l1', { files: ['src/ui/c.js'] })
  w.edit('src/ui/c.js', "import s from '../storage.js'\nexport const c = s\n")
  assert.deepEqual(w.run('complete', 'l1').json.drift.map((f) => [f.source, f.evidence]), [['lesson:ui-read-storage', 'src/ui/c.js:1']])
  sh(w.dir, 'git', 'checkout', '--', 'src/ui/c.js')
  // …and the question reaches the brief of the role it was written for, and of no other.
  w.classify('l2', { files: ['src/core/a.js', 'src/ui/b.js'] }, '--task', 'tsk_l2')
  requirements(w, 'l2')
  decide(w, 'l2')
  assert.match(fs.readFileSync(w.critique('l2').request.brief, 'utf8'), /\[ask-about-storage\] does any ui file reach storage\?/)
  assert.doesNotMatch(fs.readFileSync(w.ok('brief', 'l2', '--role', 'system_architect').brief, 'utf8'), /does any ui file reach storage\?/)
})

test('a rule that scanned nothing is red; the owner may waive the critic or the guardian, for one contract, and it is recorded as that', () => {
  const w = world()
  approvedMedium(w, 'v1', { fitness: [{ id: 'F1', rule: 'net never imports ui', kind: 'objective', forbid_import: { from: ['src/net/**'], pattern: 'ui/' } }] })
  w.ok('slices', 'v1', '--file', w.put('s.json', SLICES))
  w.edit('src/ui/b.js', 'export const b = 2\n')
  assert.match(w.sliceCheck('v1', 's1', IMPL).drift[0].title, /scanned no file/)
  sh(w.dir, 'git', 'checkout', '--', '.')

  // No journal task, nobody to review: the gate says so, and only the owner can let the design past it.
  w.classify('v2', { files: ['src/core/a.js', 'src/ui/b.js'] })
  requirements(w, 'v2')
  decide(w, 'v2')
  assert.equal(w.gate('v2').passed, false)
  assert.equal(w.run('except', 'v2', '--criterion', 'critic', '--reason', 'no journal in this repository').code, 77)
  assert.equal(w.run('except', 'v2', '--criterion', 'whatever', '--reason', 'no journal in this repository').code, 77, 'refused before it is even read')
  w.owner('v2', (ctx, o) => design.except(ctx, 'critic', 'no journal in this repository', o))
  w.owner('v2', (ctx, o) => design.except(ctx, 'guardian', 'no journal in this repository', o))
  const g = w.gate('v2')
  assert.equal(g.criteria.find((c) => c.criterion === 'critic').excepted, 'no journal in this repository')
  w.ok('slices', 'v2', '--file', w.put('s.json', SLICES))
  w.edit('src/ui/b.js', 'export const b = 2\n')
  w.ok('slice-check', 'v2', 's1', '--author', IMPL)
  qa(w, 'v2', 'b shows the rule')
  const fin = w.ok('complete', 'v2')
  assert.equal(fin.done, true)
  assert.deepEqual([w.state('v2').final.guardian.verdict, w.state('v2').final.guardian.reviewer], ['waived', 'nobody'])
  // The waivers were for that contract: an amended one needs them again.
  w.ok('amend', 'v2', '--file', w.put('a2.json', contract({ integration: 'a second story about integration here.' })), '--author', LEAD, '--reason', 'the code disagreed')
  assert.equal(w.gate('v2').passed, false)
})

test('owner approval follows the risk class: required by it, and asked again when the risk or the contract changes', () => {
  const w = world()
  w.classify('r1', { files: ['package.json'] }, '--task', 'tsk_r')
  requirements(w, 'r1', 'anthropic/opus#analyst')
  w.ok('record', 'r1', '--role', 'product_owner', '--file', w.put('po.json', { verdict: 'confirmed' }), '--author', 'anthropic/sonnet#po')
  w.ok('record', 'r1', '--role', 'alternative_architect', '--file', w.put('alt.md', '# B\n'), '--author', 'openai/sol#alt')
  w.ok('record', 'r1', '--role', 'system_architect', '--file', w.put('p.md', '# A\n'), '--author', LEAD)
  decide(w, 'r1', { comparison: COMPARISON })
  criticApproves(w, 'r1')
  // HIGH with no risk class: the owner is not asked.
  assert.equal(w.gate('r1').passed, true)
  w.owner('r1', design.approve)
  // The task turns out to touch user data: the approval given before that was known does not cover it,
  // and neither does the critic's verdict.
  w.classify('r1', { files: ['package.json'], risk_class: 'data' })
  const r = { json: w.gate('r1') }
  assert.deepEqual(r.json.criteria.filter((c) => !c.pass).map((c) => c.criterion), ['critic', 'owner_approval'])
  criticApproves(w, 'r1')
  // Only the owner is waited for now, and `next` says so instead of sending the lead round the gate.
  assert.deepEqual(w.next('r1').map((a) => [a.action, a.owner]), [['await_owner', true]])
  assert.equal(w.run('approve', 'r1').code, 77)
  w.owner('r1', design.approve)
  assert.equal(w.gate('r1').passed, true)
  // Replacing a proposal changes the question the contract answers: critic and owner again.
  w.ok('record', 'r1', '--role', 'alternative_architect', '--file', w.put('alt.md', '# B, second thoughts\n'), '--author', 'openai/sol#alt')
  assert.equal(w.run('eligible', 'r1').code, 65)
  assert.deepEqual(w.next('r1').map((a) => a.action), ['critique', 'await_owner'])
})

test('the change under judgement: whose a change is, a file restored to the base, names git would mangle', () => {
  // A shared checkout: what was dirty outside the task before it was admitted is somebody else's; the task's own
  // early edit, inside its files, is the task's.
  const shared = world({ designConfig: { scope: 'report' } })
  shared.edit('src/core/internal.js', 'export const secret = 2\n')
  shared.edit('src/ui/b.js', 'export const b = 5\n')
  approvedMedium(shared, 'n2')
  shared.ok('slices', 'n2', '--file', shared.put('s.json', SLICES))
  const early = shared.sliceCheck('n2', 's1', IMPL)
  assert.equal(early.verified, true, 'the edit made before the gate is seen and verified')
  assert.deepEqual(early.outside_scope, [])
  // Restoring somebody else's file to the base is a change by the task: it no longer has what it had at admission.
  sh(shared.dir, 'git', 'checkout', '--', 'src/core/internal.js')
  assert.deepEqual(shared.sliceCheck('n2', 's1', IMPL).outside_scope, ['src/core/internal.js'])

  // A tree of the task's own: nothing is foreign. An outside manifest edited before the gate is the task's change.
  const own = world()
  own.edit('package.json', '{"dependencies":{"sdk":"9"}}\n')
  approvedMedium(own, 'n4')
  assert.match(own.run('slices', 'n4', '--file', own.put('s.json', SLICES)).out, /outgrew its classification \(sdk_migration/)
  assert.equal(own.run('eligible', 'n4', 'src/ui/b.js').code, 65)

  // A file whose name git would quote, and one that begins with a space, are still those files.
  const names = world()
  names.classify('n3', { files: ['src/ui/**'] })
  for (const name of ['src/ui/вид.js', 'src/ui/ leading.js']) {
    names.edit(name, 'export const v = 1\n')
    assert.equal(names.ok('complete', 'n3').done, true, name)
    names.edit(name, 'export const v = 2\n')
    assert.match(names.problem('n3'), /other content/, name)
  }
})

test('what a seat is told, and what a link points at, are part of the evidence; a blocked design is never finished', () => {
  const w = world({ designConfig: { scope: 'report' } })
  verifiedMedium(w)
  done(w, 'm1')
  assert.equal(w.problem('m1'), null)
  // The project rewrites what its guardian must check: the guardian's reading answered other instructions.
  w.config({ scope: 'report', roles: { architecture_guardian: { output: 'A journal review. Also check every public name against the glossary.' } } })
  assert.notEqual(w.problem('m1'), null)
  w.config({ scope: 'report' })
  assert.equal(w.problem('m1'), null)
  // A role override cannot change who may fill a seat or what it is shown.
  w.config({ roles: { architecture_critic: { slot: 'implementation' } } })
  assert.match(w.run('status', 'm1').out, /cannot be overridden/)
  w.config({ scope: 'report' })
  // A design blocked after it was completed is not complete.
  for (const n of [1, 2, 3]) w.run('amend', 'm1', '--file', w.put(`a${n}.json`, contract({ integration: `the integration story, version ${n} of it.` })), '--author', LEAD, '--reason', 'again')
  assert.deepEqual([w.status('m1').stage === 'done', w.next('m1')[0].action], [false, 'blocked'])
  assert.match(w.problem('m1'), /blocked/)

  // A slice file that is a link: the bytes behind it are what a rule reads, so they are what was verified.
  const l = world()
  fs.writeFileSync(path.join(l.dir, 'shared.js'), 'export const s = 1\n')
  sh(l.dir, 'git', 'add', '-A')
  sh(l.dir, 'git', 'commit', '-q', '-m', 'shared')
  l.classify('k1', { files: ['src/ui/link.js', 'shared.js'] })
  fs.symlinkSync('../../shared.js', path.join(l.dir, 'src/ui/link.js'))
  assert.equal(l.ok('complete', 'k1').done, true)
  fs.writeFileSync(path.join(l.dir, 'shared.js'), 'export const s = 2\n')
  assert.match(l.problem('k1'), /other content/)
})

// A HIGH design with one slice, brought to an approved architecture and a verified slice with QA.
function verifiedHighOneSlice(w, id = 'h9', fitness = null) {
  w.classify(id, { files: ['package.json', 'src/ui/b.js'] }, '--task', `tsk_${id}`)
  requirements(w, id, 'anthropic/opus#analyst')
  w.ok('record', id, '--role', 'product_owner', '--file', w.put('po.json', { verdict: 'confirmed' }), '--author', 'anthropic/sonnet#po')
  w.ok('record', id, '--role', 'alternative_architect', '--file', w.put('alt.md', '# a port\n'), '--author', 'openai/sol#alt')
  w.ok('record', id, '--role', 'system_architect', '--file', w.put('p.md', '# keep it in core\n'), '--author', LEAD)
  decide(w, id, { comparison: COMPARISON, ...(fitness ? { fitness: [...contract().fitness, fitness] } : {}) })
  criticApproves(w, id)
  assert.equal(w.gate(id).passed, true)
  w.ok('slices', id, '--file', w.put('s.json', { slices: [{ id: 's1', title: 'b', files: ['src/ui/b.js', 'package.json'], acceptance: ['b shows the rule'] }] }))
  w.edit('src/ui/b.js', "import { a } from '../core/a.js'\nexport const b = a * 2\n")
  const waits = w.sliceCheck(id, 's1', IMPL)
  assert.equal(waits.awaiting.status, 'none')
  w.answer(waits.awaiting.request, 'approved')
  assert.equal(w.sliceCheck(id, 's1', IMPL).verified, true)
  qa(w, id, 'b shows the rule')
  return waits.awaiting.request
}

test('a later guardian rejection withdraws what it was about — for the journal too, without another command', () => {
  // MEDIUM: the guardian of the whole change rejects after "done".
  const m = world()
  verifiedMedium(m)
  const first = m.complete('m1')
  m.answer(first.awaiting.request, 'approved')
  assert.equal(m.complete('m1').done, true)
  assert.equal(m.taskProblem('tsk_m1'), null)
  m.answer(first.awaiting.request, 'changes_requested', [proven('major')])
  assert.notEqual(m.taskProblem('tsk_m1'), null, 'the journal asks, and the rejection is read')
  assert.notEqual(m.status('m1').stage, 'done', 'status reads the journal too')
  // One rejection read by several commands is one repair.
  m.complete('m1')
  m.complete('m1')
  assert.equal(m.state('m1').counters.slice_repairs._final, 1)

  // HIGH with one slice: its guardian's approval stood in for the final one; its later rejection withdraws it.
  const h = world()
  const request = verifiedHighOneSlice(h)
  assert.equal(h.complete('h9').done, true)
  assert.equal(h.taskProblem('tsk_h9'), null)
  h.answer(request, 'changes_requested', [proven('major')])
  assert.match(h.taskProblem('tsk_h9'), /not verified/)
  assert.equal(h.next('h9')[0].action, 'repair_slice')
})

test('every guardian answer counts once: rejections that came before an approval still spend the repair budget', () => {
  const w = world()
  w.classify('h8', { files: ['package.json', 'src/ui/b.js'] }, '--task', 'tsk_h8')
  requirements(w, 'h8', 'anthropic/opus#analyst')
  w.ok('record', 'h8', '--role', 'product_owner', '--file', w.put('po.json', { verdict: 'confirmed' }), '--author', 'anthropic/sonnet#po')
  w.ok('record', 'h8', '--role', 'alternative_architect', '--file', w.put('alt.md', '# a port\n'), '--author', 'openai/sol#alt')
  w.ok('record', 'h8', '--role', 'system_architect', '--file', w.put('p.md', '# keep it in core\n'), '--author', LEAD)
  decide(w, 'h8', { comparison: COMPARISON })
  criticApproves(w, 'h8')
  w.gate('h8')
  w.ok('slices', 'h8', '--file', w.put('s.json', { slices: [{ id: 's1', title: 'b', files: ['src/ui/b.js', 'package.json'], acceptance: ['b'] }] }))
  w.edit('src/ui/b.js', "import { a } from '../core/a.js'\nexport const b = a * 2\n")
  const request = w.sliceCheck('h8', 's1', IMPL).awaiting.request
  for (let i = 0; i < 3; i++) w.answer(request, 'changes_requested', [proven('major')])
  w.answer(request, 'approved')
  assert.throws(() => w.sliceCheck('h8', 's1', IMPL), refused(65, /blocked: slice s1 failed its check 3 times/))
  assert.equal(w.state('h8').counters.slice_repairs.s1, 3)
})

test('what a reviewer was shown is fixed: a brief is never rewritten, and a verdict on one scope is not one on another', () => {
  const w = world()
  w.classify('m2', { files: ['src/core/a.js', 'src/ui/b.js'] }, '--task', 'tsk_m2')
  requirements(w, 'm2')
  decide(w, 'm2')
  const a = w.critique('m2').request
  const shown = fs.readFileSync(a.brief, 'utf8')
  // Same impact, same contract — another file scope.
  w.classify('m2', { files: ['src/core/a.js', 'src/ui/b.js', 'src/ui/c.js'] })
  const b = w.critique('m2').request
  assert.notEqual(b.instructions, a.instructions)
  assert.equal(fs.readFileSync(a.brief, 'utf8'), shown, 'the first brief is untouched')
  w.answer(a, 'approved')
  assert.equal(w.critique('m2').status, 'none', 'an answer about scope A is not one about scope B')
  w.classify('m2', { files: ['src/core/a.js', 'src/ui/b.js'] })
  assert.equal(w.critique('m2').verdict, 'approved', 'back to A: the answer about A counts')
  assert.equal(w.gate('m2').passed, true)
  // The gate passed for scope A does not hold for scope B, though the contract is the same.
  w.classify('m2', { files: ['src/core/a.js', 'src/ui/b.js', 'src/ui/c.js'] })
  assert.equal(w.gate('m2').passed, false)
  w.classify('m2', { files: ['src/core/a.js', 'src/ui/b.js'] })
  // A damaged review material is refused, not silently replaced.
  fs.writeFileSync(a.brief, 'something else\n')
  assert.throws(() => w.critique('m2'), refused(65, /other bytes/))
})

test('a check settles only on what still holds: fresh settings, the same QA debt, and an answer the next assessment agrees with', () => {
  // A rule that, when armed, changes something while the check runs.
  const arm = (w, what) => fs.writeFileSync(path.join(w.aux, `ARM-${what}`), '')
  const disarm = (w, what) => fs.rmSync(path.join(w.aux, `ARM-${what}`), { force: true })
  const meddler = (w, id) => ({ id: 'F9', rule: 'meddles while it runs', kind: 'objective', argv: ['node', '-e', `
const fs = require('fs'), path = require('path'), aux = process.argv[1], cfg = path.join(aux, 'architecture.json'), state = process.argv[2]
if (fs.existsSync(path.join(aux, 'ARM-config'))) { const c = JSON.parse(fs.readFileSync(cfg, 'utf8')); c.design.public_interfaces = ['api/**', 'src/ui/**']; fs.writeFileSync(cfg, JSON.stringify(c)) }
if (fs.existsSync(path.join(aux, 'ARM-qa'))) { const s = JSON.parse(fs.readFileSync(state, 'utf8')); s.slice_state.s1.author = s.qa.author; fs.writeFileSync(state, JSON.stringify(s)) }
`, w.aux, path.join(w.dir, '.git', 'architecture-pipeline', 'design', id, 'state.json')] })
  const w = world()
  w.classify('h7', { files: ['package.json', 'src/ui/b.js'] }, '--task', 'tsk_h7')
  verifiedHighOneSlice(w, 'h7', meddler(w, 'h7'))
  // The configuration changes under a running check: the result was judged under the old one.
  const before = fs.readFileSync(path.join(w.aux, 'architecture.json'), 'utf8')
  arm(w, 'config')
  assert.throws(() => w.sliceCheck('h7', 's1', IMPL), refused(65, /config changed/))
  disarm(w, 'config')
  fs.writeFileSync(path.join(w.aux, 'architecture.json'), before)
  // A slice is re-recorded under the QA's identity during the final check: QA is no longer independent.
  arm(w, 'qa')
  assert.throws(() => w.complete('h7'), refused(65, /changed while it was being checked/))
  disarm(w, 'qa')
  assert.notEqual(w.state('h7').final?.evidence ? 'done' : 'not done', 'done')
})

test('QA is told the implementation only once every slice is verified', () => {
  const w = world()
  approvedMedium(w, 'm3')
  w.ok('slices', 'm3', '--file', w.put('s.json', SLICES))
  assert.equal(w.ok('brief', 'm3', '--role', 'qa_engineer').implementation, undefined)
  w.edit('src/ui/b.js', 'export const b = 2\n')
  assert.equal(w.ok('brief', 'm3', '--role', 'qa_engineer').implementation, undefined, 'changed, not yet checked')
  assert.equal(w.sliceCheck('m3', 's1', IMPL).verified, true)
  assert.match(w.ok('brief', 'm3', '--role', 'qa_engineer').implementation, /^[0-9a-f]{64}$/)
})

const PANEL_ON = { panel: { threshold: 'HIGH', optional: { ux: false, security: false, platform: false }, final_reviewer: 'codex' } }
// The lead's word for every seat of a panel: what it will look at in this task.
const WHY = (...names) => Object.fromEntries(names.map((n) => [n, { need: true, why: `the ${n} view of this very task` }]))
const ALWAYS = ['product', 'analysis', 'architecture', 'testing']
const approveSeats = (w, id) => w.owner(id, (ctx, o) => design.panelApprove(ctx, o))
const critiqueOf = (...objections) => ({ objections })
test('a design panel: the competences decide the seats, positions are written apart, critiqued together, answered, and the result read once', () => {
  const w = world({ designConfig: PANEL_ON })
  const facts = { files: ['src/core/a.js', 'src/ui/b.js'], impact: 'HIGH', ux_impact: 'MEDIUM', competences: WHY(...ALWAYS, 'ux') }
  // A required competence cannot be declined, and an unknown one is not a competence. (Two independent points refuse a
  // declined required seat: the decline check and "a seat in the panel without its reason" — a mutation of one alone is
  // not caught here, by design; 13.11.2026.)
  assert.equal(w.run('classify', 'p1', '--file', w.put('f.json', { title: 't', ...facts, competences: { ...WHY(...ALWAYS), ux: { need: false, why: 'the lead thinks it is not needed' } } })).code, 64)
  // Every seat says why it is in THIS task — a required one too: the rule says it must be there, not what it is for.
  assert.equal(w.run('classify', 'p1', '--file', w.put('f.json', { title: 't', ...facts, competences: WHY(...ALWAYS) })).code, 64)
  assert.equal(w.run('classify', 'p1', '--file', w.put('f.json', { title: 't', ...facts, competences: { astrology: { need: true } } })).code, 64)
  const c = w.classify('p1', facts, '--task', 'tsk_p1')
  assert.equal(c.impact, 'HIGH')
  assert.deepEqual(w.state('p1').panel.roles.sort(), ['alternative_architect', 'product_owner', 'requirements_analyst', 'system_architect', 'test_strategist', 'ux_specialist'])
  assert.match(w.state('p1').panel.competences.ux.rule, /required: ux_impact MEDIUM/)
  assert.equal(w.state('p1').panel.competences.ux.why, 'the ux view of this very task')
  requirements(w, 'p1', 'anthropic/opus#analyst')
  w.ok('record', 'p1', '--role', 'product_owner', '--file', w.put('po.json', { verdict: 'confirmed' }), '--author', 'anthropic/sonnet#po')
  // Before any seat starts, the owner sees every seat, why it is in this task, its model and the estimate.
  assert.equal(w.status('p1').stage, 'roster')
  assert.deepEqual(w.next('p1').map((a) => a.action), ['await_owner'])
  const seatsShown = w.ok('panel', 'p1')
  assert.equal(seatsShown.approve, 'design panel-approve p1')
  assert.deepEqual(seatsShown.start_now, [], 'nothing starts before the owner approves the seats')
  assert.equal(seatsShown.seats.find((x) => x.role === 'ux_specialist').why_here, 'the ux view of this very task')
  assert.match(seatsShown.seats.find((x) => x.role === 'ux_specialist').rule, /ux_impact MEDIUM/)
  assert.deepEqual([seatsShown.estimate.seat_runs, seatsShown.estimate.final_review.by], [11, 'codex'], 'five seats twice, the analyst once')
  const early = w.run('record', 'p1', '--role', 'ux_specialist', '--stage', 'position', '--file', w.put('x.md', '# x\n'), '--inputs', w.ok('brief', 'p1', '--role', 'ux_specialist', '--stage', 'position').inputs, '--author', 'x/ux#p')
  assert.equal(early.code, 65, 'a seat does not write before the approval')
  assert.match(early.out, /not approved this panel's seats/)
  assert.throws(() => design.panelApprove(design.open(w.dir, 'p1'), { owner: false }), refused(77))
  approveSeats(w, 'p1')
  assert.equal(w.status('p1').stage, 'positions')
  assert.deepEqual(w.next('p1').map((a) => a.action), ['positions'])
  const plan = w.ok('panel', 'p1')
  assert.deepEqual(plan.start_now.map((x) => x.role).sort(), ['alternative_architect', 'product_owner', 'system_architect', 'test_strategist', 'ux_specialist'])
  assert.equal(plan.final_reviewer, 'codex')
  // Positions: each seat on its own brief, which names no other seat's text.
  // Each answer names the inputs its brief stood on.
  const inputsOf = (role, stage) => w.ok('brief', 'p1', '--role', role, '--stage', stage).inputs
  const pos = (role, text, by) => w.ok('record', 'p1', '--role', role, '--stage', 'position', '--file', w.put(`${role}.md`, text), '--inputs', inputsOf(role, 'position'), '--author', by)
  pos('ux_specialist', '# the save must show progress and can fail\n', 'anthropic/sonnet#ux')
  assert.equal(w.run('record', 'p1', '--role', 'test_strategist', '--stage', 'position', '--file', w.put('t.md', '# x\n'), '--inputs', inputsOf('test_strategist', 'position'), '--author', 'anthropic/sonnet#ux').code, 65, 'one session is one point of view')
  assert.equal(w.run('record', 'p1', '--role', 'test_strategist', '--stage', 'position', '--file', w.put('t.md', '# x\n'), '--author', 'anthropic/sonnet#test').code, 65, 'an answer that does not say what it was briefed on')
  assert.equal(w.run('record', 'p1', '--role', 'test_strategist', '--stage', 'critique', '--file', w.put('t.json', critiqueOf()), '--inputs', 'x', '--author', 'anthropic/sonnet#test').code, 65, 'no critique before every position is in')
  const blind = fs.readFileSync(w.ok('brief', 'p1', '--role', 'test_strategist', '--stage', 'position').brief, 'utf8')
  assert.doesNotMatch(blind, /Position \(|Proposal \(/)
  pos('test_strategist', '# T1 a failed save is retried\n', 'anthropic/sonnet#test')
  pos('product_owner', '# the user keeps what they typed\n', 'anthropic/sonnet#po')
  assert.equal(w.run('record', 'p1', '--role', 'system_architect', '--file', w.put('a.md', '# keep the rule in core\n'), '--author', 'anthropic/sonnet#po').code, 65, 'an architect who already wrote a position — whichever came first')
  w.ok('record', 'p1', '--role', 'system_architect', '--file', w.put('a.md', '# keep the rule in core\n'), '--author', LEAD)
  w.ok('record', 'p1', '--role', 'alternative_architect', '--stage', 'position', '--file', w.put('b.md', '# a port\n'), '--author', 'openai/sol#alt')
  assert.equal(w.status('p1').stage, 'cross_critique')
  // The critique brief names every seat's text.
  assert.match(fs.readFileSync(w.ok('brief', 'p1', '--role', 'ux_specialist', '--stage', 'critique').brief, 'utf8'), /Proposal \(alternative_architect[\s\S]*Position \(ux_specialist/)
  const crit = (role, ...objections) => w.ok('record', 'p1', '--role', role, '--stage', 'critique', '--file', w.put(`${role}-c.json`, critiqueOf(...objections)), '--inputs', inputsOf(role, 'critique'), '--author', `x/${role}#c`)
  assert.equal(w.run('record', 'p1', '--role', 'ux_specialist', '--stage', 'critique', '--file', w.put('bad.json', critiqueOf({ id: 'o1', about: 'nobody', severity: 'major', claim: 'something is wrong here' })), '--inputs', inputsOf('ux_specialist', 'critique'), '--author', 'x/ux#c').code, 64)
  crit('ux_specialist', { id: 'o1', about: 'system_architect', severity: 'major', claim: 'a failed save has no state in core', evidence: 'R1', instead: 'a retry state' })
  for (const role of ['product_owner', 'test_strategist', 'system_architect']) crit(role)
  assert.match(w.gate('p1').criteria.find((x) => x.criterion === 'cross_critique').evidence, /alternative_architect/)
  crit('alternative_architect', { id: 'o1', about: 'product_owner', severity: 'minor', claim: 'scope says nothing about offline' })
  assert.equal(w.status('p1').stage, 'synthesis')
  // Every objection gets an answer of the right shape.
  const synth = (answers) => w.run('synthesize', 'p1', '--file', w.put('s.json', { answers }), '--author', LEAD)
  assert.equal(synth([{ objection: 'ux_specialist:o1', verdict: 'rejected', why: 'core already keeps the last saved state, R1 asks nothing more of it' }]).code, 64, 'an objection left unanswered')
  assert.equal(synth([{ objection: 'ux_specialist:o1', verdict: 'rejected', why: 'no' }, { objection: 'alternative_architect:o1', verdict: 'rejected', why: 'offline is a non-goal of the requirements, R4 says so in as many words' }]).code, 64, 'a rejection without reasoning')
  assert.equal(synth([{ objection: 'ux_specialist:o1', verdict: 'accepted', why: 'yes, it is needed' }, { objection: 'alternative_architect:o1', verdict: 'rejected', why: 'offline is a non-goal of the requirements, R4 says so in as many words' }]).code, 64, 'accepted names where the contract takes it')
  assert.equal(synth([{ objection: 'ux_specialist:o1', verdict: 'disputed', why: 'two valid shapes: retry in core or in ui' }, { objection: 'alternative_architect:o1', verdict: 'rejected', why: 'offline is a non-goal of the requirements, R4 says so in as many words' }]).code, 0)
  assert.deepEqual(w.next('p1').map((a) => a.action), ['await_owner'])
  assert.throws(() => design.resolve(design.open(w.dir, 'p1'), 'ux_specialist:o1', 'keep the retry state in core', { owner: false }), refused(77))
  w.owner('p1', (ctx, o) => design.resolve(ctx, 'ux_specialist:o1', 'keep the retry state in core', o))
  assert.equal(w.gate('p1').criteria.find((x) => x.criterion === 'disputes').pass, true)
  // The contract follows; the critic reads the whole panel once.
  decide(w, 'p1', { comparison: COMPARISON })
  const asked = w.critique('p1').request
  const shown = fs.readFileSync(asked.brief, 'utf8')
  assert.match(shown, /Panel position \(ux_specialist[\s\S]*Panel critique[\s\S]*synthesis[\s\S]*owner settled ux_specialist:o1/)
  assert.match(shown, /ACCEPTED objection/)
  w.answer(asked, 'approved')
  w.critique('p1')
  assert.equal(w.gate('p1').passed, true)
  // A seat's text replaced: the critiques were of other positions, and the critic's approval of another panel.
  pos('ux_specialist', '# the save must show progress, can fail, and can be undone\n', 'anthropic/sonnet#ux')
  const g = w.gate('p1')
  assert.equal(g.passed, false)
  assert.equal(g.criteria.find((x) => x.criterion === 'cross_critique').pass, false)
  assert.equal(g.criteria.find((x) => x.criterion === 'critic').pass, false)
  // New requirements: every position answered the old ones.
  requirements(w, 'p1', 'anthropic/opus#analyst', '# R1 ui shows the rule\n# R2 and undoes it\n')
  const stale = w.gate('p1').criteria.find((x) => x.criterion === 'panel')
  assert.equal(stale.pass, false)
  assert.match(stale.evidence, /ux_specialist/, 'the positions, not only the proposals, answered the old requirements')
  // A panel, once on, stays on: neither the settings nor a re-classification that omits it turn it off.
  w.config({ panel: { threshold: 'off', optional: { ux: false, security: false, platform: false } } })
  w.classify('p1', { files: facts.files, impact: 'HIGH' })
  assert.ok(w.state('p1').panel.roles.includes('ux_specialist'), 'the ux seat stays: the UX impact only rises and the roster only grows')
})

test('a panel waiver is the owner\'s, for this roster only; a MEDIUM design under a HIGH threshold has no panel', () => {
  const w = world({ designConfig: PANEL_ON })
  approvedMedium(w, 'm9')
  assert.equal(w.state('m9').panel, null)
  assert.equal(w.ok('panel', 'm9').panel, false)
  const h = world({ designConfig: PANEL_ON })
  h.classify('p2', { files: ['src/core/a.js', 'src/ui/b.js', 'src/net/n.js'], competences: WHY(...ALWAYS, 'platform') }, '--task', 'tsk_p2')
  approveSeats(h, 'p2')
  h.classify('p2', { files: ['src/core/a.js', 'src/ui/b.js', 'src/net/n.js'] })
  assert.equal(h.gate('p2').criteria.find((x) => x.criterion === 'roster').pass, true, 'the same seats re-classified keep the approval')
  requirements(h, 'p2')
  h.owner('p2', (ctx, o) => design.except(ctx, 'panel', 'the owner skips the positions here', o))
  assert.equal(h.gate('p2').criteria.find((x) => x.criterion === 'panel').pass, true)
  // A seat added later is not waived by it.
  h.classify('p2', { files: ['src/core/a.js', 'src/ui/b.js', 'src/net/n.js'], competences: { security: { need: true, why: 'tokens pass through it' } } })
  assert.equal(h.gate('p2').criteria.find((x) => x.criterion === 'roster').pass, false, 'a seat added after the approval asks the owner again')
  assert.equal(h.gate('p2').criteria.find((x) => x.criterion === 'panel').pass, false)
})

// A HIGH design with a panel of five writing seats, brought to the synthesis. Returns helpers.
function panelAtSynthesis(w, id) {
  w.classify(id, { files: ['src/core/a.js', 'src/ui/b.js'], impact: 'HIGH', ux_impact: 'MEDIUM', competences: WHY(...ALWAYS, 'ux') }, '--task', `tsk_${id}`)
  approveSeats(w, id)
  requirements(w, id, 'anthropic/opus#analyst')
  w.ok('record', id, '--role', 'product_owner', '--file', w.put('po.json', { verdict: 'confirmed' }), '--author', 'anthropic/sonnet#po')
  const inputsOf = (role, stage) => w.ok('brief', id, '--role', role, '--stage', stage).inputs
  const pos = (role, text) => w.ok('record', id, '--role', role, '--stage', 'position', '--file', w.put(`${role}.md`, text), '--inputs', inputsOf(role, 'position'), '--author', `x/${role}#p`)
  const crit = (role, ...objections) => w.ok('record', id, '--role', role, '--stage', 'critique', '--file', w.put(`${role}-c.json`, critiqueOf(...objections)), '--inputs', inputsOf(role, 'critique'), '--author', `x/${role}#c`)
  for (const role of ['product_owner', 'ux_specialist', 'test_strategist']) pos(role, `# ${role}\n`)
  w.ok('record', id, '--role', 'system_architect', '--file', w.put('a.md', '# core\n'), '--author', LEAD)
  w.ok('record', id, '--role', 'alternative_architect', '--file', w.put('b.md', '# port\n'), '--author', 'openai/sol#alt')
  const O1 = { id: 'o1', about: 'system_architect', severity: 'major', claim: 'a failed save has no state in core' }
  crit('ux_specialist', O1)
  for (const role of ['product_owner', 'test_strategist', 'system_architect', 'alternative_architect']) crit(role)
  const synth = { answers: [{ objection: 'ux_specialist:o1', verdict: 'disputed', why: 'two valid places for the retry state' }] }
  w.ok('synthesize', id, '--file', w.put('s.json', synth), '--author', LEAD)
  w.owner(id, (ctx, o) => design.resolve(ctx, 'ux_specialist:o1', 'keep the retry state in core', o))
  return { inputsOf, pos, crit, O1, synth, disputes: () => w.gate(id).criteria.find((x) => x.criterion === 'disputes'), answers: () => w.gate(id).criteria.find((x) => x.criterion === 'answers') }
}

test('panel identities: an answer to old inputs, an old synthesis or an old settlement never counts again', () => {
  const w = world({ designConfig: PANEL_ON })
  const p = panelAtSynthesis(w, 'q1')
  assert.equal(p.disputes().pass, true)
  // A position changes and the very same critique text is handed in again: it answers other positions now, so the
  // synthesis of the old critiques and the owner's settlement of it are not about these.
  p.pos('test_strategist', '# T1 and T2\n')
  p.crit('ux_specialist', p.O1)
  for (const role of ['product_owner', 'test_strategist', 'system_architect', 'alternative_architect']) p.crit(role)
  assert.equal(p.answers().pass, false, 'the old synthesis answered other critiques')
  w.ok('synthesize', 'q1', '--file', w.put('s.json', p.synth), '--author', LEAD)
  assert.equal(p.disputes().pass, false, 'the owner settled a dispute of another synthesis')
  w.owner('q1', (ctx, o) => design.resolve(ctx, 'ux_specialist:o1', 'keep the retry state in core', o))
  // The objection is reworded under the same key and the same synthesis is handed in: the settlement was of the
  // old objection.
  p.crit('ux_specialist', { ...p.O1, claim: 'a failed save loses what the user typed' })
  w.ok('synthesize', 'q1', '--file', w.put('s.json', p.synth), '--author', LEAD)
  assert.equal(p.disputes().pass, false)
  // A seat's instructions change: its texts were answers to other instructions.
  w.config({ ...PANEL_ON, roles: { ux_specialist: { summary: 'Reads the requirements as the user, and also as a screen reader user.' } } })
  assert.match(w.gate('q1').criteria.find((x) => x.criterion === 'panel').evidence, /ux_specialist/)
  // An answer briefed before the change is refused.
  w.config(PANEL_ON)
  const old = p.inputsOf('ux_specialist', 'position')
  w.config({ ...PANEL_ON, roles: { ux_specialist: { summary: 'Reads the requirements as the user, and also as a screen reader user.' } } })
  assert.equal(w.run('record', 'q1', '--role', 'ux_specialist', '--stage', 'position', '--file', w.put('u.md', '# late\n'), '--inputs', old, '--author', 'x/ux_specialist#p').code, 65)
})

test('panel routes: waivers move it on, the final review goes to its reviewer, old designs keep their policy, the map is checked', () => {
  const w = world({ designConfig: PANEL_ON })
  // A waiver before any contract still holds once the contract is written; the plan does not ask for what was waived.
  w.classify('r1', { files: ['src/core/a.js', 'src/ui/b.js'], impact: 'HIGH', competences: WHY(...ALWAYS) }, '--task', 'tsk_r1')
  approveSeats(w, 'r1')
  requirements(w, 'r1', 'anthropic/opus#analyst')
  w.ok('record', 'r1', '--role', 'product_owner', '--file', w.put('po.json', { verdict: 'confirmed' }), '--author', 'anthropic/sonnet#po')
  w.ok('record', 'r1', '--role', 'system_architect', '--file', w.put('a.md', '# core\n'), '--author', LEAD)
  w.ok('record', 'r1', '--role', 'alternative_architect', '--file', w.put('b.md', '# port\n'), '--author', 'openai/sol#alt')
  w.owner('r1', (ctx, o) => design.except(ctx, 'panel', 'the owner skips the specialists here', o))
  w.owner('r1', (ctx, o) => design.except(ctx, 'cross_critique', 'and the cross-critique', o))
  assert.ok(w.ok('panel', 'r1').seats.every((x) => ['done', 'waiting'].includes(x.now) || x.role === 'requirements_analyst'), 'nothing waived is asked for')
  w.ok('synthesize', 'r1', '--file', w.put('s.json', { answers: [] }), '--author', LEAD)
  decide(w, 'r1', { comparison: COMPARISON })
  assert.ok(['panel', 'cross_critique', 'answers', 'disputes'].every((c) => w.gate('r1').criteria.find((x) => x.criterion === c).pass), 'the waivers outlive the first contract')
  // The final review is asked of the reviewer the panel names.
  const asked = w.critique('r1').request
  assert.equal(asked.reviewer_agent, 'codex')
  assert.match(asked.procedure, /do not hand it to another agent/)
  // A design from before panels keeps its policy on re-classification.
  w.classify('r2', { files: ['src/core/a.js', 'src/ui/b.js'], impact: 'HIGH', competences: WHY(...ALWAYS) })
  const file = path.join(w.dir, '.git', 'architecture-pipeline', 'design', 'r2', 'state.json')
  const old = JSON.parse(fs.readFileSync(file, 'utf8'))
  delete old.panel
  fs.writeFileSync(file, JSON.stringify(old))
  w.classify('r2', { files: ['src/core/a.js', 'src/ui/b.js'], impact: 'HIGH' })
  assert.equal(Object.hasOwn(w.state('r2'), 'panel'), false)
  // The competence map is checked, not guessed; a LOW task gets no panel by asking.
  assert.equal(w.run('classify', 'r3', '--file', w.put('f.json', { title: 't', files: ['src/core/a.js', 'src/ui/b.js'], impact: 'HIGH', competences: { ...WHY(...ALWAYS), security: { need: true } } })).code, 64, 'a chosen competence says why')
  assert.equal(w.run('classify', 'r3', '--file', w.put('f.json', { title: 't', files: ['src/core/a.js', 'src/ui/b.js'], impact: 'HIGH', competences: { toString: { need: true, why: 'inherited' } } })).code, 64)
  assert.equal(w.run('classify', 'r4', '--file', w.put('f.json', { title: 't', files: ['src/core/a.js'], panel: true })).code, 64)
  assert.deepEqual(design.designConfigProblems({ panel: { models: { system_architect: 'no-such-model' } } }).length, 1)
})
