// Feature lifecycle (architecture/arch-feature.mjs) — the package, the stage gates, reconciliation, evidence, handoffs.
// Run: node --test tests/test_feature_lifecycle.mjs
//
// Every test builds its own git repository in a temp dir and drives the engine through its CLI (one process per
// command, like a session would), with the library used directly only to tick a use case or to look inside.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as arch from '../architecture/arch-lib.mjs'
import * as spec from '../architecture/arch-spec.mjs'
import * as feature from '../architecture/arch-feature.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const cli = path.join(here, '..', 'architecture', 'arch.mjs')
// The engine's owner gate refuses an agent's shell; none of these commands is owner-only, but keep the env plain.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['COLLAB_AGENT_ID', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID'].includes(k)))

const sh = (cwd, cmd, ...args) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' })
  assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
const run = (cwd, ...args) => {
  const r = spawnSync('node', [cli, ...args, '--json'], { cwd, encoding: 'utf8', env })
  let json = null
  try {
    json = JSON.parse(r.stdout)
  } catch {}
  return { code: r.status, json, out: r.stdout, err: r.stderr }
}
const ok = (cwd, ...args) => {
  const r = run(cwd, ...args)
  assert.equal(r.code, 0, `${args.join(' ')} → ${r.code}: ${r.err}${r.out}`)
  return r.json
}

// Every repository a test makes (and the worktrees beside it) is removed when the run ends.
const MADE = []
process.on('exit', () => MADE.forEach((d) => { fs.rmSync(d, { recursive: true, force: true }); for (const w of ['-wt', '-wt3']) fs.rmSync(`${d}${w}`, { recursive: true, force: true }) }))
function repo({ pipeline = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'feature-lifecycle-test-')))
  MADE.push(dir)
  sh(dir, 'git', 'init', '-q', '-b', 'main')
  sh(dir, 'git', 'config', 'user.email', 't@t')
  sh(dir, 'git', 'config', 'user.name', 't')
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'src', 'stats.js'), 'export const visit = (stop) => stop.kind === "stay"\n')
  fs.writeFileSync(path.join(dir, 'test.sh'), '#!/bin/sh\nexit 0\n')
  fs.chmodSync(path.join(dir, 'test.sh'), 0o755)
  sh(dir, 'git', 'add', '-A')
  sh(dir, 'git', 'commit', '-qm', 'init')
  if (pipeline) {
    ok(dir, 'init')
    const st = arch.readState(path.join(dir, '.git', 'architecture-pipeline'))
    const cfg = JSON.parse(fs.readFileSync(st.config_path, 'utf8'))
    cfg.spec.runners = { sh: { argv: ['sh'] } }
    fs.writeFileSync(st.config_path, JSON.stringify(cfg))
  }
  return dir
}

const SPEC = (extra = {}) => ({
  feature: 'stats', title: 'Stats', paths: ['src/**'],
  rules: [
    { id: 'stats-R1', kind: 'required', source: 'owner, 2026-11-15', text: 'A stay is a visit.', confirmed_by: 'code', evidence: ['src/stats.js:1'] },
    { id: 'stats-R2', text: 'A flight over a country is not a visit.', confirmed_by: 'none', note: 'not found in one place' }
  ],
  usecases: [
    { id: 'stats-UC1', title: 'A stay counts', steps: ['Stay in a city'], expected: 'The city is counted', rules: ['stats-R1'], test: { runner: 'sh', args: ['test.sh'] } }
  ],
  ...extra
})
const writeSpec = (dir, data = SPEC()) => {
  fs.mkdirSync(path.join(dir, 'docs', 'spec'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docs', 'spec', 'stats.json'), JSON.stringify(data, null, 2))
}
const cardPath = (dir) => path.join(dir, 'docs', 'features', 'stats', 'feature.json')
const editCard = (dir, fn) => {
  const c = JSON.parse(fs.readFileSync(cardPath(dir), 'utf8'))
  fn(c)
  fs.writeFileSync(cardPath(dir), JSON.stringify(c, null, 2))
}
const commitAll = (dir, msg = 'docs') => {
  sh(dir, 'git', 'add', '-A')
  sh(dir, 'git', 'commit', '-qm', msg)
}
const tick = (dir, id = 'stats-UC1') => spec.verifyUsecase(feature.open(dir), id)

// Takes a light LOW feature with a ticked use case from discovery to done; returns the dir.
function toDone(dir) {
  ok(dir, 'feature', 'stage', 'stats', 'spec')
  for (const st of ['architecture', 'design', 'planning', 'implementation', 'verification', 'sync']) ok(dir, 'feature', 'stage', 'stats', st)
  ok(dir, 'feature', 'synced', 'stats')
  ok(dir, 'feature', 'stage', 'stats', 'done')
  return dir
}
function ready(dir) {
  writeSpec(dir)
  ok(dir, 'feature', 'new', 'stats', '--title', 'Stats')
  commitAll(dir)
  assert.equal(tick(dir).verified, true)
  ok(dir, 'feature', 'evidence', 'stats')
  return dir
}

test('the whole way: discovery → done, with every gate passing on evidence', () => {
  const dir = ready(repo())
  toDone(dir)
  const card = JSON.parse(fs.readFileSync(cardPath(dir), 'utf8'))
  assert.equal(card.stage, 'done')
  const history = fs.readFileSync(path.join(dir, 'docs', 'features', 'stats', 'history.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(history.map((h) => h.event), ['created', 'evidence', 'stage', 'stage', 'stage', 'stage', 'stage', 'stage', 'stage', 'synced', 'stage'])
  assert.ok(fs.readFileSync(path.join(dir, 'docs', 'features', 'stats', 'README.md'), 'utf8').includes('**done**'))
  assert.equal(ok(dir, 'feature', 'sync-check').ok, true)
})

test('a stage whose checks fail is refused, and so is skipping over one', () => {
  const dir = repo()
  writeSpec(dir, SPEC({ usecases: [] }))
  ok(dir, 'feature', 'new', 'stats', '--title', 'Stats')
  const r = run(dir, 'feature', 'stage', 'stats', 'spec')
  assert.equal(r.code, 65)
  assert.match(r.err, /no use case exercises stats-R1/)
  // Jumping ahead runs every earlier stage's checks too.
  assert.equal(run(dir, 'feature', 'stage', 'stats', 'implementation').code, 65)
  const c = run(dir, 'feature', 'check', 'stats', '--for', 'spec')
  assert.equal(c.code, 65)
  assert.equal(c.json.ok, false)
})

test('going back needs a reason, and is always allowed with one', () => {
  const dir = ready(repo())
  ok(dir, 'feature', 'stage', 'stats', 'spec')
  ok(dir, 'feature', 'stage', 'stats', 'architecture')
  assert.equal(run(dir, 'feature', 'stage', 'stats', 'spec').code, 64)
  ok(dir, 'feature', 'stage', 'stats', 'spec', '--reason', 'the owner changed what a visit is')
  const last = fs.readFileSync(path.join(dir, 'docs', 'features', 'stats', 'history.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).pop()
  assert.equal(last.event, 'back')
  assert.equal(last.reason, 'the owner changed what a visit is')
})

test('an open question blocks implementation; an answer without who decided is refused', () => {
  const dir = ready(repo())
  for (const st of ['spec', 'architecture', 'design', 'planning']) ok(dir, 'feature', 'stage', 'stats', st)
  editCard(dir, (c) => c.questions.push({ id: 'stats-Q1', text: 'Does a layover count?', status: 'open' }))
  assert.match(run(dir, 'feature', 'stage', 'stats', 'implementation').err, /stats-Q1/)
  editCard(dir, (c) => Object.assign(c.questions[0], { status: 'answered', answer: 'No' }))
  assert.match(run(dir, 'feature', 'stage', 'stats', 'implementation').err, /decided_by/)
  editCard(dir, (c) => Object.assign(c.questions[0], { decided_by: 'owner, 2026-11-15, chat' }))
  ok(dir, 'feature', 'stage', 'stats', 'implementation')
})

test('a planned rule must be implemented, deprecated or deferred before verification', () => {
  const dir = repo()
  const s = SPEC()
  s.rules.push({ id: 'stats-R3', kind: 'required', source: 'owner', state: 'planned', text: 'A cruise port call is a visit.', confirmed_by: 'none' })
  s.usecases.push({ id: 'stats-UC2', title: 'Port call', steps: ['Call at a port'], expected: 'Counted', rules: ['stats-R3'] })
  writeSpec(dir, s)
  ok(dir, 'feature', 'new', 'stats', '--title', 'Stats')
  for (const st of ['spec', 'architecture', 'design', 'planning', 'implementation']) ok(dir, 'feature', 'stage', 'stats', st)
  assert.match(run(dir, 'feature', 'stage', 'stats', 'verification').err, /stats-R3/)
  s.rules[2].deferred = 'next iteration, owner 2026-11-15'
  writeSpec(dir, s)
  ok(dir, 'feature', 'stage', 'stats', 'verification')
})

test('spec states: planned cannot be confirmed, deprecated keeps history without the file, old specs read as before', () => {
  const dir = repo()
  const ctx = feature.open(dir)
  const base = SPEC()
  assert.doesNotThrow(() => spec.validateSpec(ctx, base, 'stats'))
  const planned = SPEC({ rules: [{ ...base.rules[0], state: 'planned' }] })
  assert.throws(() => spec.validateSpec(ctx, planned, 'stats'), /planned/)
  const gone = { ...base.rules[0], evidence: ['src/removed.js:3'] }
  assert.throws(() => spec.validateSpec(ctx, SPEC({ rules: [gone] }), 'stats'), /does not exist/)
  assert.throws(() => spec.validateSpec(ctx, SPEC({ rules: [{ ...gone, state: 'deprecated' }] }), 'stats'), /note/)
  assert.doesNotThrow(() => spec.validateSpec(ctx, SPEC({ rules: [{ ...gone, state: 'deprecated', note: 'replaced by R4 in 3d6b4fc' }] }), 'stats'))
})

test('rewriting a rule a use case exercises makes its tick "check again"; another rule does not', () => {
  const dir = ready(repo())
  const ctx = () => feature.open(dir)
  const st = () => spec.usecaseStatus(ctx(), JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'spec', 'stats.json'), 'utf8')), SPEC().usecases[0]).status
  assert.equal(st(), 'tested')
  const other = SPEC()
  other.rules[1].text = 'A flight over a country is never a visit.'
  writeSpec(dir, other)
  assert.equal(st(), 'tested')
  const mine = SPEC()
  mine.rules[0].text = 'A stay of a night or more is a visit.'
  writeSpec(dir, mine)
  assert.equal(st(), 'recheck')
})

test('the reconciliation goes stale on any change of the code — committed, staged, untracked, deleted — and survives a rebase', () => {
  const dir = toDone(ready(repo()))
  const stale = () => run(dir, 'feature', 'sync-check')
  assert.equal(stale().code, 0)
  // Untracked new file under the feature's paths.
  fs.writeFileSync(path.join(dir, 'src', 'extra.js'), 'x\n')
  assert.equal(stale().code, 65)
  fs.rmSync(path.join(dir, 'src', 'extra.js'))
  assert.equal(stale().code, 0)
  // Deleted tracked file.
  fs.rmSync(path.join(dir, 'src', 'stats.js'))
  assert.equal(stale().code, 65)
  sh(dir, 'git', 'checkout', '--', 'src/stats.js')
  // Unrelated change does not touch it.
  fs.writeFileSync(path.join(dir, 'README'), 'hi\n')
  assert.equal(stale().code, 0)
  // Same bytes on a rewritten history: still fresh.
  commitAll(dir, 'unrelated')
  sh(dir, 'git', 'commit', '--amend', '-qm', 'unrelated, reworded')
  assert.equal(stale().code, 0)
  // A note or a handoff is not a reconciliation.
  fs.appendFileSync(path.join(dir, 'src', 'stats.js'), '// changed\n')
  ok(dir, 'feature', 'note', 'stats', '--text', 'touched the rule')
  ok(dir, 'feature', 'handoff', 'stats', '--session', 'lead')
  const r = stale()
  assert.equal(r.code, 65)
  assert.equal(r.json.features[0].status, 'stale')
})

test('sync-check in a repository with no packages and no pipeline is ok and writes nothing', () => {
  const dir = repo({ pipeline: false })
  const before = sh(dir, 'git', 'status', '--porcelain', '--ignored')
  const r = run(dir, 'feature', 'sync-check')
  assert.equal(r.code, 0)
  assert.deepEqual(r.json, { ok: true, features: [] })
  assert.equal(sh(dir, 'git', 'status', '--porcelain', '--ignored'), before)
  assert.equal(fs.existsSync(path.join(dir, '.git', 'feature-lifecycle')), false)
})

test('status and check only read', () => {
  const dir = ready(repo())
  commitAll(dir)
  const readme = path.join(dir, 'docs', 'features', 'stats', 'README.md')
  fs.writeFileSync(readme, 'hand-edited\n')
  ok(dir, 'feature', 'status')
  run(dir, 'feature', 'check', 'stats')
  assert.equal(fs.readFileSync(readme, 'utf8'), 'hand-edited\n')
})

test('two sessions on one day get two handoffs; the same one twice is refused', () => {
  const dir = ready(repo())
  const a = ok(dir, 'feature', 'handoff', 'stats', '--session', 'lead')
  const b = ok(dir, 'feature', 'handoff', 'stats', '--session', 'codex-worktree')
  assert.notEqual(a.file, b.file)
  fs.appendFileSync(path.join(dir, a.file), 'written by the session\n')
  const again = run(dir, 'feature', 'handoff', 'stats', '--session', 'lead')
  assert.equal(again.code, 65)
  assert.ok(fs.readFileSync(path.join(dir, a.file), 'utf8').endsWith('written by the session\n'))
  assert.match(fs.readFileSync(path.join(dir, b.file), 'utf8'), /стадия \*\*discovery\*\*/)
})

test('sync needs an evidence export for exactly this code', () => {
  const dir = repo()
  writeSpec(dir)
  ok(dir, 'feature', 'new', 'stats', '--title', 'Stats')
  commitAll(dir)
  tick(dir)
  for (const st of ['spec', 'architecture', 'design', 'planning', 'implementation', 'verification']) ok(dir, 'feature', 'stage', 'stats', st)
  assert.match(run(dir, 'feature', 'stage', 'stats', 'sync').err, /no export yet/)
  ok(dir, 'feature', 'evidence', 'stats')
  fs.appendFileSync(path.join(dir, 'src', 'stats.js'), '// later\n')
  assert.match(run(dir, 'feature', 'stage', 'stats', 'sync').err, /export again|every live use case/)
  sh(dir, 'git', 'checkout', '--', 'src/stats.js')
  ok(dir, 'feature', 'stage', 'stats', 'sync')
  const ev = JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'features', 'stats', 'evidence', fs.readdirSync(path.join(dir, 'docs', 'features', 'stats', 'evidence'))[0]), 'utf8'))
  assert.equal(ev.usecases[0].status, 'tested')
  assert.equal(ev.usecases[0].command, 'sh test.sh')
})

test('a MEDIUM feature cannot pass architecture without a design, whatever its size', () => {
  const dir = ready(repo())
  editCard(dir, (c) => { c.arch_impact = 'MEDIUM' })
  ok(dir, 'feature', 'stage', 'stats', 'spec')
  assert.match(run(dir, 'feature', 'stage', 'stats', 'architecture').err, /has a design/)
  editCard(dir, (c) => { c.designs = ['nope'] })
  assert.match(run(dir, 'feature', 'stage', 'stats', 'architecture').err, /no design 'nope'/)
})

test('a full package needs its architecture, UX and plan documents (or a reason they do not apply)', () => {
  const dir = ready(repo())
  editCard(dir, (c) => { c.size = 'full'; c.ux_impact = 'MEDIUM' })
  ok(dir, 'feature', 'stage', 'stats', 'spec')
  assert.match(run(dir, 'feature', 'stage', 'stats', 'architecture').err, /architecture document/)
  editCard(dir, (c) => { c.docs.architecture = { not_applicable: 'one function, no boundaries' } })
  ok(dir, 'feature', 'stage', 'stats', 'architecture')
  assert.match(run(dir, 'feature', 'stage', 'stats', 'design').err, /UX document/)
  fs.writeFileSync(path.join(dir, 'docs', 'features', 'stats', 'ux.md'), '# UX\n')
  editCard(dir, (c) => { c.docs.ux = 'docs/features/stats/ux.md' })
  ok(dir, 'feature', 'stage', 'stats', 'design')
  assert.match(run(dir, 'feature', 'stage', 'stats', 'planning').err, /plan document/)
})

test('adopting an existing feature at a later stage goes through the same checks, with a reason', () => {
  const dir = repo()
  writeSpec(dir, SPEC({ usecases: [] }))
  assert.equal(run(dir, 'feature', 'new', 'stats', '--title', 'Stats', '--stage', 'implementation').code, 64)
  const r = run(dir, 'feature', 'new', 'stats', '--title', 'Stats', '--stage', 'implementation', '--reason', 'it exists already')
  assert.equal(r.code, 65)
  assert.equal(fs.existsSync(cardPath(dir)), false)
  writeSpec(dir)
  ok(dir, 'feature', 'new', 'stats', '--title', 'Stats', '--stage', 'implementation', '--reason', 'it exists already')
})

test('a package in a worktree is that worktree\'s, not the main checkout\'s', () => {
  const dir = ready(repo())
  commitAll(dir)
  const wt = path.join(path.dirname(dir), `${path.basename(dir)}-wt`)
  sh(dir, 'git', 'worktree', 'add', '-q', '-b', 'side', wt)
  ok(wt, 'feature', 'stage', 'stats', 'spec')
  assert.equal(JSON.parse(fs.readFileSync(cardPath(wt), 'utf8')).stage, 'spec')
  assert.equal(JSON.parse(fs.readFileSync(cardPath(dir), 'utf8')).stage, 'discovery')
  sh(dir, 'git', 'worktree', 'remove', '--force', wt)
})

test('a write waits for the feature\'s lock and refuses when it is held', () => {
  const dir = ready(repo())
  const ctx = feature.open(dir)
  fs.mkdirSync(ctx.lockDir, { recursive: true })
  // A live holder (this test process) keeps the lock: the CLI gives up with "busy" instead of writing over it.
  const release = arch.acquire(path.join(ctx.lockDir, 'stats.lock'), { waitMs: 0, busy: () => { throw new Error('unexpected') } })
  try {
    const r = spawnSync('node', [cli, 'feature', 'note', 'stats', '--text', 'x'], { cwd: dir, encoding: 'utf8', env, timeout: 30000 })
    assert.equal(r.status, 75)
  } finally {
    release()
  }
  ok(dir, 'feature', 'note', 'stats', '--text', 'x')
})

test('a package git ignores fails discovery, with the exception to add', () => {
  const dir = repo()
  fs.writeFileSync(path.join(dir, '.gitignore'), 'docs/*\n!docs/spec/\n')
  writeSpec(dir)
  ok(dir, 'feature', 'new', 'stats', '--title', 'Stats')
  const r = run(dir, 'feature', 'stage', 'stats', 'spec')
  assert.equal(r.code, 65)
  assert.match(r.err, /git ignores docs\/features\/stats\/feature.json/)
  fs.appendFileSync(path.join(dir, '.gitignore'), '!docs/features/\n')
  ok(dir, 'feature', 'stage', 'stats', 'spec')
})

test('an exported evidence names no machine path', () => {
  const dir = ready(repo())
  const evDir = path.join(dir, 'docs', 'features', 'stats', 'evidence')
  const ev = fs.readFileSync(path.join(evDir, fs.readdirSync(evDir)[0]), 'utf8')
  assert.ok(!ev.includes(dir), 'no absolute path of the checkout')
  assert.match(JSON.parse(ev).usecases[0].log, /^evidence\/_usecases\//)
})

// ---------- after the code review (15.11.2026): one test per finding the review proved ----------

const designFacts = (dir, name, facts) => {
  const f = path.join(dir, `${name}.facts.json`)
  fs.writeFileSync(f, JSON.stringify(facts))
  const r = run(dir, 'design', 'classify', name, '--file', f)
  fs.rmSync(f)
  return r
}

test('review 1: a design of a lower impact, or about other code, does not carry the feature', () => {
  const dir = ready(repo())
  editCard(dir, (c) => { c.arch_impact = 'MEDIUM'; c.designs = ['low-one'] })
  assert.equal(designFacts(dir, 'low-one', { title: 'low', files: ['src/stats.js'], impact: 'LOW' }).code, 0)
  ok(dir, 'feature', 'stage', 'stats', 'spec')
  assert.match(run(dir, 'feature', 'stage', 'stats', 'architecture').err, /a design is at least MEDIUM/)
  assert.equal(designFacts(dir, 'elsewhere', { title: 'other', files: ['lib/other.js'], impact: 'MEDIUM' }).code, 0)
  editCard(dir, (c) => { c.designs = ['elsewhere'] })
  assert.match(run(dir, 'feature', 'stage', 'stats', 'architecture').err, /none of its files is under the specification's paths/)
  assert.equal(designFacts(dir, 'mine', { title: 'mine', files: ['src/stats.js'], impact: 'MEDIUM' }).code, 0)
  editCard(dir, (c) => { c.designs = ['mine'] })
  ok(dir, 'feature', 'stage', 'stats', 'architecture')
})

test('review 4+5: an export made before a tick does not carry sync; a second export of the same code is a second file', () => {
  const dir = repo()
  writeSpec(dir)
  ok(dir, 'feature', 'new', 'stats', '--title', 'Stats')
  commitAll(dir)
  ok(dir, 'feature', 'evidence', 'stats')
  tick(dir)
  for (const st of ['spec', 'architecture', 'design', 'planning', 'implementation', 'verification']) ok(dir, 'feature', 'stage', 'stats', st)
  assert.match(run(dir, 'feature', 'stage', 'stats', 'sync').err, /other ticks|unverified/)
  ok(dir, 'feature', 'evidence', 'stats')
  assert.equal(fs.readdirSync(path.join(dir, 'docs', 'features', 'stats', 'evidence')).length, 2)
  ok(dir, 'feature', 'stage', 'stats', 'sync')
})

test('review 6: a tick made with another runner is "check again", and the export names the command that ran', () => {
  const dir = ready(repo())
  const ev = () => JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'features', 'stats', 'evidence', fs.readdirSync(path.join(dir, 'docs', 'features', 'stats', 'evidence')).sort()[0]), 'utf8'))
  assert.equal(ev().usecases[0].command, 'sh test.sh')
  const st = arch.readState(path.join(dir, '.git', 'architecture-pipeline'))
  const cfg = JSON.parse(fs.readFileSync(st.config_path, 'utf8'))
  cfg.spec.runners.sh = { argv: ['bash'] }
  fs.writeFileSync(st.config_path, JSON.stringify(cfg))
  const ctx = feature.open(dir)
  const s = JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'spec', 'stats.json'), 'utf8'))
  assert.equal(spec.usecaseStatus(ctx, s, s.usecases[0]).status, 'recheck')
})

test('review 7: sync-check holds a done feature to everything done requires — an open question turns it red', () => {
  const dir = toDone(ready(repo()))
  assert.equal(run(dir, 'feature', 'sync-check').code, 0)
  editCard(dir, (c) => c.questions.push({ id: 'stats-Q1', text: 'Does a layover count?', status: 'open' }))
  const r = run(dir, 'feature', 'sync-check')
  assert.equal(r.code, 65)
  assert.match(r.json.features[0].detail, /stats-Q1/)
})

test('review 10: the fingerprint sees an executable bit, a name with a leading space, and is the same before and after git rm', () => {
  const dir = repo()
  writeSpec(dir)
  const ctx = feature.open(dir)
  const fp = () => feature.codeFingerprint(ctx, ['src/**']).hash
  const a = fp()
  fs.chmodSync(path.join(dir, 'src', 'stats.js'), 0o755)
  assert.notEqual(fp(), a)
  fs.chmodSync(path.join(dir, 'src', 'stats.js'), 0o644)
  assert.equal(fp(), a)
  // A new, untracked file is part of the code (directly here: the stale test above is also red through the use case's
  // own dirty check, a second independent point, so it alone would not catch losing untracked files).
  fs.writeFileSync(path.join(dir, 'src', ' lead.js'), 'x\n')
  assert.notEqual(fp(), a)
  const b = fp()
  fs.writeFileSync(path.join(dir, 'src', ' lead.js'), 'y\n')
  assert.notEqual(fp(), b)
  fs.rmSync(path.join(dir, 'src', ' lead.js'))
  fs.rmSync(path.join(dir, 'src', 'stats.js'))
  const gone = fp()
  sh(dir, 'git', 'rm', '-q', '--cached', 'src/stats.js')
  assert.equal(fp(), gone)
})

test('review 11: changing a linked decision or an owner\'s answer makes the reconciliation stale', () => {
  const dir = repo()
  fs.mkdirSync(path.join(dir, 'docs', 'decisions'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docs', 'decisions', '0001-visits.md'), '# Visits\n')
  ready(dir)
  editCard(dir, (c) => { c.decisions = ['docs/decisions/0001-visits.md'] })
  toDone(dir)
  assert.equal(run(dir, 'feature', 'sync-check').code, 0)
  fs.appendFileSync(path.join(dir, 'docs', 'decisions', '0001-visits.md'), 'changed\n')
  assert.equal(run(dir, 'feature', 'sync-check').code, 65)
})

test('review 12+13: a handoff writes only its own file; render waits for the lock', () => {
  const dir = ready(repo())
  const pkg = path.join(dir, 'docs', 'features', 'stats')
  const history = fs.readFileSync(path.join(pkg, 'history.jsonl'), 'utf8')
  const readme = fs.readFileSync(path.join(pkg, 'README.md'), 'utf8')
  ok(dir, 'feature', 'handoff', 'stats', '--session', 'worker')
  assert.equal(fs.readFileSync(path.join(pkg, 'history.jsonl'), 'utf8'), history)
  assert.equal(fs.readFileSync(path.join(pkg, 'README.md'), 'utf8'), readme)
  const ctx = feature.open(dir)
  fs.mkdirSync(ctx.lockDir, { recursive: true })
  const release = arch.acquire(path.join(ctx.lockDir, 'stats.lock'), { waitMs: 0, busy: () => { throw new Error('unexpected') } })
  try {
    assert.equal(spawnSync('node', [cli, 'feature', 'render', 'stats'], { cwd: dir, encoding: 'utf8', env, timeout: 30000 }).status, 75)
  } finally {
    release()
  }
})

test('review 14+15: a failed run exports without machine paths; a broken export is a failed check, not a crash', () => {
  const dir = repo()
  writeSpec(dir)
  ok(dir, 'feature', 'new', 'stats', '--title', 'Stats')
  fs.writeFileSync(path.join(dir, 'test.sh'), '#!/bin/sh\nexit 1\n')
  commitAll(dir)
  assert.equal(tick(dir).verified, false)
  const out = ok(dir, 'feature', 'evidence', 'stats')
  const text = fs.readFileSync(path.join(dir, out.file), 'utf8')
  assert.ok(!text.includes(dir), 'no absolute path')
  assert.ok(JSON.parse(text).usecases[0].last_failure.log.startsWith('evidence/'))
  fs.writeFileSync(path.join(dir, 'docs', 'features', 'stats', 'evidence', 'zz-broken.json'), '{ not json')
  const r = run(dir, 'feature', 'check', 'stats', '--for', 'sync')
  assert.equal(r.code, 65)
  assert.ok(r.json.failed.some((c) => /zz-broken.json is not valid JSON/.test(c.detail || '')))
})

test('review 16: a package git tracks passes under an ignore rule', () => {
  const dir = ready(repo())
  fs.writeFileSync(path.join(dir, '.gitignore'), 'docs/*\n!docs/spec/\n')
  sh(dir, 'git', 'add', '-f', 'docs/features/stats/feature.json', 'docs/features/stats/history.jsonl', 'docs/features/stats/evidence')
  ok(dir, 'feature', 'stage', 'stats', 'spec')
})

test('review 17: a light package that names a document which is not there fails, naming none is fine', () => {
  const dir = ready(repo())
  ok(dir, 'feature', 'stage', 'stats', 'spec')
  editCard(dir, (c) => { c.docs.architecture = 'docs/features/stats/architecture.md' })
  assert.match(run(dir, 'feature', 'stage', 'stats', 'architecture').err, /architecture.md does not exist/)
  editCard(dir, (c) => { delete c.docs.architecture })
  ok(dir, 'feature', 'stage', 'stats', 'architecture')
})

test('review 3: spec check and usecase verify work on the worktree they are called from', () => {
  const dir = repo()
  const wt = path.join(path.dirname(dir), `${path.basename(dir)}-wt3`)
  sh(dir, 'git', 'worktree', 'add', '-q', '-b', 'side3', wt)
  writeSpec(wt)
  commitAll(wt, 'spec in the worktree only')
  ok(wt, 'spec', 'check', 'stats')
  assert.ok(fs.existsSync(path.join(wt, 'docs', 'spec', 'stats.md')))
  assert.ok(!fs.existsSync(path.join(dir, 'docs', 'spec', 'stats.md')))
  const v = ok(wt, 'usecase', 'verify', 'stats-UC1')
  assert.equal(v.verified, true)
  assert.equal(v.head, sh(wt, 'git', 'rev-parse', 'HEAD'))
  sh(dir, 'git', 'worktree', 'remove', '--force', wt)
})
