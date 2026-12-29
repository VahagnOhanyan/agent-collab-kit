// Architecture rehabilitation pipeline — the engine end to end, in a throw-away git repository.
// Run: node --test tests/test_architecture.mjs
//
// Self-contained: every test builds its own repository in a temp dir. No model is called: the reviewer is a
// STAND-IN script (ARCH_REVIEWER_BIN) that answers from a queue, and the engine marks every review it gave as
// `stand_in`. arch.mjs is exercised as a CLI — one process per command, so every step is also a resume from
// what the previous process left on disk.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as arch from '../architecture/arch-lib.mjs'
import * as spec from '../architecture/arch-spec.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const cli = path.join(here, '..', 'architecture', 'arch.mjs')

const sh = (cwd, cmd, ...args) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' })
  assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}

// The stand-in reviewer: takes the next answer from a queue file and writes it where `-o` says.
const STAND_IN = `const fs = require('fs')
const q = process.env.FAKE_QUEUE
const lines = fs.readFileSync(q, 'utf8').split('\\n').filter(Boolean)
const answer = lines.shift() || 'approved'
fs.writeFileSync(q, lines.join('\\n') + (lines.length ? '\\n' : ''))
fs.appendFileSync(q + '.calls', process.argv.slice(2).join(' ').slice(0, 400).replace(/\\n/g, ' ') + '\\n')
const out = process.argv[process.argv.indexOf('-o') + 1]
if (answer === 'fail') process.exit(1)
if (answer === 'crash_after_approving') { fs.writeFileSync(out, JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] })); process.exit(1) }
if (answer === 'garbage') { fs.writeFileSync(out, 'not json'); process.exit(0) }
if (answer === 'off_schema') { fs.writeFileSync(out, JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [{ severity: 'MAJOR', title: 't' }] })); process.exit(0) }
const finding = (severity, evidence) => ({ severity, title: 't', evidence, fix: 'f' })
const body = {
  approved: { verdict: 'approved', summary: 'ok', findings: [finding('minor', 'src/a.js:1')] },
  changes: { verdict: 'changes_requested', summary: 'no', findings: [finding('major', 'src/a.js:1')] },
  hidden_major: { verdict: 'approved', summary: 'says ok', findings: [finding('major', 'src/a.js:1')] },
  hypothesis: { verdict: 'approved', summary: 'ok', findings: [finding('major', '')] }
}[answer]
fs.writeFileSync(out, JSON.stringify(body))
`

function repo({ config = {}, files = {} } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'arch-test-')))
  sh(dir, 'git', 'init', '-q', '-b', 'main')
  sh(dir, 'git', 'config', 'user.email', 't@example.invalid')
  sh(dir, 'git', 'config', 'user.name', 'T')
  sh(dir, 'git', 'config', 'core.autocrlf', 'false') // the tests compare file contents
  const all = {
    'src/a.js': 'export const a = 1\n',
    'src/b.js': 'export const b = 2\n',
    // The check: fails while a file named BROKEN exists.
    'check.js': "process.exit(require('fs').existsSync('BROKEN') ? 1 : 0)\n",
    'docs/audit/AUDIT_1.md': '# audit one\nF1 duplicated rule\n',
    '.gitignore': '.worktrees\n',
    ...files
  }
  for (const [rel, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
  sh(dir, 'git', 'add', '-A')
  sh(dir, 'git', 'commit', '-q', '-m', 'init')
  const aux = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-aux-'))
  const bin = path.join(aux, 'reviewer.cjs')
  fs.writeFileSync(bin, STAND_IN)
  fs.writeFileSync(path.join(aux, 'queue'), '')
  fs.mkdirSync(path.join(aux, 'sessions'))
  const cfg = path.join(aux, 'architecture.json')
  fs.writeFileSync(cfg, JSON.stringify({
    base: 'main', mode: 'autonomous', sources: ['docs/audit/*.md'],
    metrics: [{ name: 'files', argv: ['sh', '-c', 'git ls-files src | wc -l'] }],
    checks: { unit: { argv: ['node', 'check.js'] } }, default_checks: ['unit'],
    // A rehearsal: the stand-in reviewer is allowed here, and only because the config says so.
    review: { allow_stand_in: true },
    spec: { runners: { unit: { argv: ['node', 'check.js'] } } },
    ...config
  }))
  const env = { ...process.env, ARCH_REVIEWER_BIN: bin, FAKE_QUEUE: path.join(aux, 'queue'), ARCH_REVIEWER_SESSIONS: path.join(aux, 'sessions') }
  const run = (...given) => {
    // Every start names its author; the tests that care name one themselves.
    const args = ['start', 'plan'].includes(given[0]) && !given.includes('--author') ? [...given, '--author', 'anthropic/sonnet'] : given
    const r = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd: dir, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })
    let json = null
    try {
      json = JSON.parse(r.stdout)
    } catch {}
    return { code: r.status, json, out: r.stdout + r.stderr }
  }
  const ok = (...args) => {
    const r = run(...args)
    assert.equal(r.code, 0, `arch ${args.join(' ')}: ${r.out}`)
    return r.json
  }
  const queue = (...answers) => fs.writeFileSync(path.join(aux, 'queue'), answers.join('\n') + '\n')
  const put = (name, data) => {
    const f = path.join(aux, name)
    fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data))
    return f
  }
  const r = { dir, aux, env, run, ok, queue, put, state: () => JSON.parse(fs.readFileSync(path.join(dir, '.git', 'architecture-pipeline', 'state.json'), 'utf8')) }
  // What a reader of a source hands back: the path and the hash of the version it read.
  r.digest = (rel) => ({ path: rel, hash: r.state().sources[rel].hash })
  r.ok('init', '--config', cfg)
  return r
}

const task = (id, over = {}) => ({ id, title: `task ${id}`, kind: 'complexity', level: 'L2', files: [`src/${id}.js`], acceptance: ['behaviour preserved'], ...over })
const PLAN = '# Plan\n\nMove the duplicated rule into one owner; the old copy is removed; regression test named; mutation named.\n'

// Brings a repository to an open run with the given tasks (roadmap reviewed by the stand-in).
function running(r, tasks, mode) {
  r.ok('audit')
  r.ok('roadmap', '--file', r.put('roadmap.json', { author: 'anthropic/sonnet', tasks }))
  r.queue('approved')
  assert.equal(r.ok('review-roadmap').verdict, 'approved')
  r.ok('run', ...(mode ? ['--mode', mode] : []))
}
function planned(r, id) {
  r.ok('plan', id, '--file', r.put(`plan-${id}.md`, PLAN))
  r.queue('approved')
  assert.equal(r.ok('review', id, '--kind', 'plan').stage, 'plan_reviewed')
}
function commit(wt, rel, text, msg = 'change') {
  fs.writeFileSync(path.join(wt, rel), text)
  sh(wt, 'git', 'add', '-A')
  sh(wt, 'git', 'commit', '-q', '-m', msg)
}
function started(r, id, text = 'export const a = 10\n') {
  planned(r, id)
  const wt = r.ok('start', id).worktree
  commit(wt, `src/${id}.js`, text)
  return wt
}
const actions = (r) => r.ok('next').map((a) => `${a.action}${a.task ? `:${a.task}` : ''}`)

test('the whole cycle: audit → roadmap → reviews → worktree → checks → repair → integrate → next task', () => {
  const r = repo({ config: { mode: 'supervised' } })
  assert.deepEqual(actions(r), ['audit'])
  const a1 = r.ok('audit')
  assert.deepEqual(a1.to_read, ['docs/audit/AUDIT_1.md'])
  assert.equal(a1.metrics.files.values.value, 2)
  assert.deepEqual(actions(r), ['digest_sources'], 'a scan is not a reading: no roadmap before the sources are digested')
  assert.deepEqual(r.ok('next')[0].sources, ['docs/audit/AUDIT_1.md'])
  r.ok('findings', '--file', r.put('f.json', { findings: [{ id: 'F1', title: 'rule duplicated', status: 'open', kind: 'consolidation', source: 'docs/audit/AUDIT_1.md', evidence: ['src/a.js:1'] }], digested_sources: [r.digest('docs/audit/AUDIT_1.md')] }))
  assert.deepEqual(actions(r), ['plan_roadmap'])
  r.ok('roadmap', '--file', r.put('roadmap.json', { author: 'anthropic/sonnet', tasks: [task('a', { findings: ['F1'] }), task('b', { depends_on: ['a'] })] }))
  assert.deepEqual(actions(r), ['review_roadmap'])
  assert.equal(r.run('run').code, 65, 'no run on an unreviewed roadmap')
  r.queue('approved')
  r.ok('review-roadmap')
  assert.deepEqual(actions(r), ['start_run'])
  r.ok('run')
  assert.deepEqual(actions(r), ['write_plan:a'], 'b waits for a')
  assert.equal(r.run('plan', 'b', '--file', r.put('p.md', PLAN)).code, 65, 'a task with an unfinished dependency takes no plan')

  r.ok('plan', 'a', '--file', r.put('plan-a.md', PLAN))
  assert.deepEqual(actions(r), ['review_plan:a'])
  assert.equal(r.run('start', 'a').code, 65, 'no worktree before the plan review')
  r.queue('approved')
  r.ok('review', 'a', '--kind', 'plan')
  assert.deepEqual(actions(r), ['start:a'])
  const wt = r.ok('start', 'a').worktree
  assert.ok(fs.existsSync(path.join(wt, 'src/a.js')))
  assert.equal(r.run('check', 'a').code, 65, 'nothing committed yet')
  commit(wt, 'src/a.js', 'export const a = 10\n')
  assert.deepEqual(actions(r), ['implement:a'])
  assert.equal(r.run('review', 'a', '--kind', 'code').code, 65, 'no review before the checks')
  assert.equal(r.ok('check', 'a').stage, 'checked')
  assert.deepEqual(actions(r), ['review_code:a'])

  // The reviewer asks for changes: the task goes back to repair, is fixed, checked and reviewed again.
  r.queue('changes')
  const rev = r.ok('review', 'a', '--kind', 'code')
  assert.equal(rev.verdict, 'changes_requested')
  assert.equal(rev.stand_in, true)
  assert.deepEqual(actions(r), ['repair:a'])
  assert.equal(r.run('integrate', 'a').code, 65)
  commit(wt, 'src/a.js', 'export const a = 11\n', 'repair')
  r.ok('check', 'a')
  r.queue('approved')
  assert.equal(r.ok('review', 'a', '--kind', 'code').stage, 'reviewed')
  const done = r.ok('integrate', 'a')
  assert.equal(done.stage, 'done')
  assert.equal(fs.readFileSync(path.join(r.dir, 'src/a.js'), 'utf8'), 'export const a = 11\n', 'the base branch has the change')
  assert.equal(sh(r.dir, 'git', 'rev-parse', 'main'), done.post)
  assert.equal(r.state().findings.F1.status, 'fixed')
  assert.ok(!fs.existsSync(wt), 'the engine removes the worktree it made')

  // Supervised: the pipeline holds after each task until the owner has seen the report.
  assert.deepEqual(actions(r), ['report_to_owner:a'])
  r.ok('continue')
  assert.deepEqual(actions(r), ['write_plan:b'], 'the dependent task is now ready')
  const report = spawnSync(process.execPath, [cli, 'report'], { cwd: r.dir, encoding: 'utf8', env: r.env }).stdout
  assert.match(report, /\*\*a\*\* — task a/)
  assert.match(report, /STAND-IN REVIEWER/)
  const events = fs.readFileSync(path.join(r.dir, '.git/architecture-pipeline/events.jsonl'), 'utf8')
  assert.match(events, /"event":"integrate","task":"a","result":"done"/)
})

test('evidence belongs to a commit: a new commit voids the checks and the review', () => {
  const r = repo()
  running(r, [task('a')])
  const wt = started(r, 'a')
  r.ok('check', 'a')
  commit(wt, 'src/a.js', 'export const a = 12\n', 'sneaked in after the check')
  const refused = r.run('review', 'a', '--kind', 'code')
  assert.equal(refused.code, 65)
  assert.match(refused.out, /run `check` again/)
  r.ok('check', 'a')
  r.queue('approved')
  r.ok('review', 'a', '--kind', 'code')
  commit(wt, 'src/a.js', 'export const a = 13\n', 'sneaked in after the review')
  const late = r.run('integrate', 'a')
  assert.equal(late.code, 65)
  assert.equal(fs.readFileSync(path.join(r.dir, 'src/a.js'), 'utf8'), 'export const a = 1\n', 'nothing reached the base')
  // There is a way forward from here, and it goes through the checks and the reviewer again — not around them.
  assert.deepEqual(actions(r), ['check:a'])
  assert.equal(r.ok('check', 'a').stage, 'checked', 'the approval was for another commit')
  assert.equal(r.run('integrate', 'a').code, 65)
  assert.deepEqual(actions(r), ['review_code:a'])
  r.queue('approved')
  assert.equal(r.ok('review', 'a', '--kind', 'code').stage, 'reviewed')
  assert.equal(r.ok('check', 'a').stage, 'reviewed', 'checking the reviewed commit again does not lose its review')
  // Checked again, the change is still not the reviewed one.
  fs.writeFileSync(path.join(wt, 'BROKEN'), '')
  assert.equal(r.run('check', 'a').code, 65, 'uncommitted changes are not checked')
  fs.rmSync(path.join(wt, 'BROKEN'))
})

test('a reviewer that failed, wrote garbage, or hid a major finding has not approved', () => {
  const r = repo()
  r.ok('audit')
  r.ok('roadmap', '--file', r.put('roadmap.json', { author: 'anthropic/sonnet', tasks: [task('a')] }))
  r.queue('fail')
  assert.equal(r.ok('review-roadmap').verdict, 'failed')
  assert.deepEqual(actions(r), ['review_roadmap'])
  r.queue('garbage')
  assert.equal(r.ok('review-roadmap').verdict, 'failed')
  // An answer that does not follow the schema it was asked for cannot be weighed, so it approves nothing.
  r.queue('off_schema')
  const off = r.ok('review-roadmap')
  assert.equal(off.verdict, 'failed')
  assert.match(off.error, /does not match the schema/)
  // A process that died is not an answer, whatever it managed to write first.
  r.queue('crash_after_approving')
  assert.equal(r.ok('review-roadmap').verdict, 'failed')
  assert.equal(r.state().roadmap.review, null)
  r.queue('hidden_major')
  assert.equal(r.ok('review-roadmap').verdict, 'changes_requested', 'an "approved" verdict with a proven major finding is not approval')
  assert.equal(r.state().roadmap.review, null)
  // The roadmap's repairs are bounded like a task's: past the limit, another round is the owner's to allow.
  r.queue('changes', 'changes', 'approved')
  r.ok('review-roadmap')
  r.ok('review-roadmap')
  const enough = r.run('review-roadmap')
  assert.equal(enough.code, 75)
  assert.match(enough.out, /sent back 3 times/)
  assert.equal(r.run('unblock', 'roadmap').code, 77)
  arch.unblock(arch.open(r.dir), 'roadmap', { owner: true })
  // A major finding without evidence is a hypothesis: recorded, not blocking.
  r.queue('hypothesis')
  assert.equal(r.ok('review-roadmap').verdict, 'approved')
  r.ok('run')
  r.ok('plan', 'a', '--file', r.put('plan.md', PLAN))
  r.queue('fail')
  const failed = r.ok('review', 'a', '--kind', 'plan')
  assert.equal(failed.verdict, 'failed')
  assert.equal(failed.stage, 'planned')
  assert.equal(r.state().tasks.a.plan_rework, 0, 'a reviewer outage is not a rejected plan')
})

test('an edited roadmap is an unreviewed roadmap; cycles and unknown dependencies are refused', () => {
  const r = repo()
  running(r, [task('a')])
  r.ok('roadmap', '--file', r.put('roadmap.json', { author: 'anthropic/sonnet', tasks: [task('a'), task('b')] }))
  assert.equal(r.state().roadmap.review, null)
  assert.deepEqual(actions(r), ['review_roadmap'])
  const cyc = r.run('roadmap', '--file', r.put('c.json', { author: 'anthropic/sonnet', tasks: [task('a', { depends_on: ['b'] }), task('b', { depends_on: ['a'] })] }))
  assert.equal(cyc.code, 64)
  assert.match(cyc.out, /dependency cycle: a → b → a/)
  assert.equal(r.run('roadmap', '--file', r.put('u.json', { author: 'anthropic/sonnet', tasks: [task('a', { depends_on: ['zz'] })] })).code, 64)
  assert.equal(r.run('roadmap', '--file', r.put('n.json', { author: 'anthropic/sonnet', tasks: [task('a', { files: [] })] })).code, 64, 'a task must name its files')
  assert.equal(r.run('roadmap', '--file', r.put('k.json', { author: 'anthropic/sonnet', tasks: [task('a', { checks: ['nope'] })] })).code, 64)
})

test('the approval gate: only the owner at a terminal opens it, and only for the plan they saw', () => {
  const r = repo()
  running(r, [task('a', { risk_class: 'security', value: 5 }), task('b', { level: 'L1', value: 1 })])
  planned(r, 'a')
  assert.ok(actions(r).includes('await_approval:a'))
  assert.ok(actions(r).includes('write_plan:b'), 'a task waiting for the owner does not take a slot')
  assert.equal(r.run('start', 'a').code, 77)
  const noTerminal = r.run('approve', 'a')
  assert.equal(noTerminal.code, 77, 'an agent cannot approve')
  assert.match(noTerminal.out, /agent's shell|interactive terminal/)
  // Even a shell that hides what it is still has no terminal to answer from.
  const hidden = spawnSync(process.execPath, [cli, 'approve', 'a'], { cwd: r.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: Object.fromEntries(Object.entries(r.env).filter(([k]) => !/^(COLLAB_AGENT_ID|CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CODEX_)/.test(k))) })
  assert.equal(hidden.status, 77)
  assert.match(hidden.stderr, /interactive terminal/)
  assert.equal(r.state().tasks.a.approval, null)
  const ctx = arch.open(r.dir)
  assert.throws(() => arch.approve(ctx, 'a', { owner: false }), /owner's decision/)
  arch.approve(ctx, 'a', { owner: true })
  // A new plan is a new thing to approve.
  r.ok('plan', 'a', '--file', r.put('plan2.md', PLAN + 'and one more step\n'))
  r.queue('approved')
  r.ok('review', 'a', '--kind', 'plan')
  assert.equal(r.run('start', 'a').code, 77)
  arch.approve(arch.open(r.dir), 'a', { owner: true })
  assert.equal(r.ok('start', 'a').stage, 'in_progress')
})

test('bounded repair: past the limit the task is blocked and the pipeline moves on', () => {
  const r = repo({ config: { limits: { repair_cycles: 1, check_retries: 1 }, concurrency: 1 } })
  running(r, [task('a', { value: 5 }), task('b', { value: 1 })])
  const wt = started(r, 'a')
  for (let i = 0; i < 2; i++) {
    r.ok('check', 'a')
    r.queue('changes')
    r.ok('review', 'a', '--kind', 'code')
    if (i === 0) commit(wt, 'src/a.js', `export const a = ${20 + i}\n`, 'repair')
  }
  assert.equal(r.state().tasks.a.stage, 'blocked')
  assert.match(r.state().tasks.a.blocked.reason, /repair cycles/)
  assert.equal(r.run('check', 'a').code, 65)
  assert.deepEqual(actions(r), ['write_plan:b'], 'a blocked task frees its slot')
  assert.equal(r.run('unblock', 'a').code, 77, 'only the owner resets the limits')

  // Failing checks are bounded the same way.
  const wtB = started(r, 'b', 'export const b = 5\n')
  commit(wtB, 'BROKEN', '', 'break')
  assert.equal(r.ok('check', 'b').passed, false)
  assert.deepEqual(actions(r).filter((a) => a.endsWith(':b')), ['repair:b'])
  assert.equal(r.ok('check', 'b').stage, 'blocked')
  assert.deepEqual(actions(r), ['stalled'], 'nothing is left that the pipeline may do on its own')
  arch.unblock(arch.open(r.dir), 'a', { owner: true })
  assert.equal(r.state().tasks.a.stage, 'in_progress')
  assert.equal(r.state().tasks.a.repair_cycles, 0)
})

test('scheduling: file overlap and concurrency keep parallel work apart', () => {
  const r = repo({ config: { concurrency: 3 } })
  running(r, [
    task('a', { files: ['src/a.js'] }),
    task('b', { files: ['src/**'], value: 5 }),
    task('c', { files: ['lib/c.js'] }),
    task('d', { files: ['lib/d.js'], depends_on: ['c'] }),
    task('e', { files: ['lib/*.js'], value: 1 })
  ])
  // c is a foundation (d depends on it) and goes first; b overlaps nothing picked before it but holds src/**, so a waits.
  assert.deepEqual(actions(r), ['write_plan:c', 'write_plan:b'])
  assert.equal(arch.filesOverlap(['src/a.js'], ['src/ab.js']), false)
  assert.equal(arch.filesOverlap(['src/a*.js'], ['src/ab.js']), true)
  assert.equal(arch.filesOverlap(['src'], ['src/x/y.js']), true)
  assert.equal(arch.filesOverlap(['Modules/A/**'], ['Modules/AB/x.swift']), false)
  planned(r, 'c')
  planned(r, 'b')
  assert.equal(r.run('plan', 'a', '--file', r.put('p.md', PLAN)).code, 65, 'a overlaps the active b')
  assert.equal(r.run('plan', 'e', '--file', r.put('p.md', PLAN)).code, 65, 'e overlaps the active c')
})

test('budgets: the reviewer is not called past the weekly allowance or the per-run count', () => {
  const r = repo({ config: { budgets: { reviews_per_run: 2, weekly_used_percent_max: 85 } } })
  running(r, [task('a')])
  r.ok('plan', 'a', '--file', r.put('plan.md', PLAN))
  fs.writeFileSync(path.join(r.aux, 'sessions', 's.jsonl'), '{"rate_limits":{"primary":{"used_percent":91.0}}}\n')
  const over = r.run('review', 'a', '--kind', 'plan')
  assert.equal(over.code, 75)
  assert.match(over.out, /91% spent/)
  assert.equal(r.state().tasks.a.busy, null, 'a refused call leaves nothing running')
  fs.rmSync(path.join(r.aux, 'sessions', 's.jsonl'))
  r.queue('approved')
  r.ok('review', 'a', '--kind', 'plan')
  const wt = r.ok('start', 'a').worktree
  commit(wt, 'src/a.js', 'export const a = 3\n')
  r.ok('check', 'a')
  r.queue('changes')
  r.ok('review', 'a', '--kind', 'code') // the second review of this run
  assert.deepEqual(actions(r), ['budget_exhausted'])
  commit(wt, 'src/a.js', 'export const a = 4\n')
  r.ok('check', 'a')
  assert.equal(r.run('review', 'a', '--kind', 'code').code, 75)
  // A new run is a new budget — which is why opening one over an open run is the owner's, not the agent's.
  assert.equal(r.run('run').code, 77)
  arch.startRun(arch.open(r.dir), { confirmOwner: () => true })
  assert.deepEqual(actions(r), ['review_code:a'])
})

test('pause and resume: nothing new starts while paused, and the stage is where it was left', () => {
  const r = repo()
  running(r, [task('a')])
  planned(r, 'a')
  r.ok('pause', '--reason', 'owner is away')
  assert.deepEqual(actions(r), ['paused'])
  assert.equal(r.run('start', 'a').code, 65)
  const resumed = r.ok('resume')
  assert.deepEqual(resumed.next.map((a) => a.action), ['start'])
  assert.equal(r.state().tasks.a.stage, 'plan_reviewed')
})

test('the base moved: the branch is rebased, checked again, and integrated only if the change is the reviewed one', () => {
  const r = repo()
  running(r, [task('a')])
  const wt = started(r, 'a')
  r.ok('check', 'a')
  r.queue('approved')
  r.ok('review', 'a', '--kind', 'code')
  commit(r.dir, 'src/b.js', 'export const b = 99\n', 'someone else on main')
  const done = r.ok('integrate', 'a')
  assert.equal(done.stage, 'done')
  const st = r.state().tasks.a
  assert.equal(st.checks.after_rebase, true, 'the rebased commit was checked, not assumed')
  assert.notEqual(st.checks.head, st.review.head)
  assert.equal(fs.readFileSync(path.join(r.dir, 'src/b.js'), 'utf8'), 'export const b = 99\n')
  assert.equal(fs.readFileSync(path.join(r.dir, 'src/a.js'), 'utf8'), 'export const a = 10\n')
  assert.ok(fs.existsSync(wt) === false)

  // A conflicting move of the base sends the task back to repair instead of integrating.
  const r2 = repo()
  running(r2, [task('a')])
  started(r2, 'a')
  r2.ok('check', 'a')
  r2.queue('approved')
  r2.ok('review', 'a', '--kind', 'code')
  commit(r2.dir, 'src/a.js', 'export const a = 77\n', 'conflicting change on main')
  const res = r2.ok('integrate', 'a')
  assert.equal(res.integrated, false)
  assert.equal(res.stage, 'in_progress')
  assert.equal(fs.readFileSync(path.join(r2.dir, 'src/a.js'), 'utf8'), 'export const a = 77\n')
})

test('interrupted integration is finished by running it again', () => {
  const r = repo()
  running(r, [task('a')])
  const wt = started(r, 'a')
  r.ok('check', 'a')
  r.queue('approved')
  r.ok('review', 'a', '--kind', 'code')
  // The process died after the base moved and before the result was written: the intent is on disk, the stage is not.
  const file = path.join(r.dir, '.git', 'architecture-pipeline', 'state.json')
  const state = r.state()
  const pre = sh(r.dir, 'git', 'rev-parse', 'main')
  const head = sh(wt, 'git', 'rev-parse', 'HEAD')
  state.tasks.a.integration = { pre, head }
  fs.writeFileSync(file, JSON.stringify(state))
  sh(r.dir, 'git', 'merge', '-q', '--ff-only', 'arch/a')
  assert.equal(r.state().tasks.a.stage, 'reviewed')
  const done = r.ok('integrate', 'a')
  assert.equal(done.stage, 'done')
  assert.equal(done.pre, pre)
  assert.equal(sh(r.dir, 'git', 'rev-list', '--count', `${pre}..main`), '1', 'the base moved once, not twice')
  assert.ok(!fs.existsSync(wt))

  // A branch somebody merged by hand is not something the pipeline will call verified.
  const r2 = repo()
  running(r2, [task('a')])
  started(r2, 'a')
  r2.ok('check', 'a')
  r2.queue('approved')
  r2.ok('review', 'a', '--kind', 'code')
  sh(r2.dir, 'git', 'merge', '-q', '--ff-only', 'arch/a')
  const refused = r2.run('integrate', 'a')
  assert.equal(refused.code, 65)
  assert.match(refused.out, /not through this pipeline/)
})

test('rollback is a new commit; post-integration checks that fail take the change back out', () => {
  const r = repo()
  running(r, [task('a')])
  started(r, 'a')
  r.ok('check', 'a')
  r.queue('approved')
  r.ok('review', 'a', '--kind', 'code')
  const done = r.ok('integrate', 'a')
  const back = r.ok('rollback', 'a', '--reason', 'owner changed their mind')
  assert.equal(back.stage, 'rolled_back')
  assert.equal(fs.readFileSync(path.join(r.dir, 'src/a.js'), 'utf8'), 'export const a = 1\n')
  assert.equal(sh(r.dir, 'git', 'merge-base', '--is-ancestor', done.post, 'main'), '', 'history is kept')

  const r2 = repo({ config: { checks: { unit: { argv: ['node', 'check.js'] }, post: { argv: ['sh', '-c', '! grep -q 10 src/a.js'] } }, post_integrate_checks: ['post'] } })
  running(r2, [task('a')])
  started(r2, 'a')
  r2.ok('check', 'a')
  r2.queue('approved')
  r2.ok('review', 'a', '--kind', 'code')
  const res = r2.ok('integrate', 'a')
  assert.equal(res.integrated, false)
  assert.equal(res.rolled_back, true)
  assert.equal(fs.readFileSync(path.join(r2.dir, 'src/a.js'), 'utf8'), 'export const a = 1\n')
  assert.equal(r2.state().tasks.a.stage, 'rolled_back')

  // What other work stands on is not pulled out from under it.
  const r3 = repo({ config: { concurrency: 2 } })
  running(r3, [task('a', { level: 'L1' }), task('b', { level: 'L1', depends_on: ['a'] })])
  for (const id of ['a', 'b']) {
    r3.ok('plan', id, '--file', r3.put(`p-${id}.md`, PLAN))
    commit(r3.ok('start', id).worktree, `src/${id}.js`, `export const ${id} = 50\n`)
    r3.ok('check', id)
    r3.ok('integrate', id)
  }
  const held = r3.run('rollback', 'a', '--reason', 'x')
  assert.equal(held.code, 65)
  assert.match(held.out, /work built on it \(b\)/)
  r3.ok('rollback', 'b', '--reason', 'first the dependent')
  r3.ok('rollback', 'a', '--reason', 'then the foundation')
  assert.equal(fs.readFileSync(path.join(r3.dir, 'src/a.js'), 'utf8'), 'export const a = 1\n')
})

test('the reviewer must be someone else, and a stand-in reviews only where the config calls it a rehearsal', () => {
  const r = repo({ config: { review: { allow_stand_in: false } } })
  r.ok('audit')
  r.ok('roadmap', '--file', r.put('roadmap.json', { author: 'anthropic/sonnet', tasks: [task('a')] }))
  const refused = r.run('review-roadmap')
  assert.equal(refused.code, 77)
  assert.match(refused.out, /stand-in reviewer/)
  assert.equal(r.state().roadmap.review, null)

  const r2 = repo()
  running(r2, [task('a')])
  planned(r2, 'a')
  assert.equal(r2.run('start', 'a', '--author', 'nobody').code, 64, 'the author is vendor/model')
  const wt = r2.ok('start', 'a', '--author', 'openai/terra').worktree
  commit(wt, 'src/a.js', 'export const a = 10\n')
  r2.ok('check', 'a')
  const same = r2.run('review', 'a', '--kind', 'code')
  assert.equal(same.code, 65)
  assert.match(same.out, /one vendor — not an independent review/)
  assert.equal(r2.state().run.reviews, 1, 'a refused review is not counted (the plan review of this run was)')
})

test('a check can be green over nothing: its output contract, a redefined check and an edited roadmap all void it', () => {
  const r = repo({ config: { checks: { unit: { argv: ['sh', '-c', 'echo "# pass 0"'], require_output: '^# pass [1-9]', forbid_output: '^# skipped [1-9]' } } } })
  running(r, [task('a', { level: 'L1' })])
  r.ok('plan', 'a', '--file', r.put('p.md', PLAN))
  const wt = r.ok('start', 'a').worktree
  commit(wt, 'src/a.js', 'export const a = 10\n')
  const res = r.ok('check', 'a')
  assert.equal(res.passed, false, 'exit 0 with zero tests run is not a pass')
  assert.match(res.results.find((c) => c.name === 'unit').why, /does not match/)
  // The contract is held against what the process printed — not against the command line in the log.
  const echo = repo({ config: { checks: { unit: { argv: ['node', '-e', '// HEALTH_OK'], require_output: 'HEALTH_OK' } } } })
  running(echo, [task('a', { level: 'L1' })])
  echo.ok('plan', 'a', '--file', echo.put('p.md', PLAN))
  commit(echo.ok('start', 'a').worktree, 'src/a.js', 'export const a = 10\n')
  assert.equal(echo.ok('check', 'a').passed, false)

  const r2 = repo()
  running(r2, [task('a', { level: 'L1' })])
  r2.ok('plan', 'a', '--file', r2.put('p.md', PLAN))
  commit(r2.ok('start', 'a').worktree, 'src/a.js', 'export const a = 10\n')
  r2.ok('check', 'a')
  // The roadmap is edited under a task in flight — only its wording, the checks are the same: nothing moves until
  // the roadmap is reviewed again.
  // A task in flight is not redefined under its own checks and reviews: changed work is a new id.
  const redefine = r2.run('roadmap', '--file', r2.put('roadmap.json', { author: 'anthropic/sonnet', tasks: [task('a', { level: 'L1', risk_class: 'security' })] }))
  assert.equal(redefine.code, 64)
  assert.match(redefine.out, /definition is fixed/)
  const dropped = r2.run('roadmap', '--file', r2.put('roadmap.json', { author: 'anthropic/sonnet', tasks: [task('b', { level: 'L1' })] }))
  assert.equal(dropped.code, 64)
  assert.match(dropped.out, /stays on it/)
  // The roadmap grows under a task in flight: nothing moves until the roadmap is reviewed again.
  r2.ok('roadmap', '--file', r2.put('roadmap.json', { author: 'anthropic/sonnet', tasks: [task('a', { level: 'L1' }), task('b', { level: 'L1' })] }))
  const unreviewed = r2.run('integrate', 'a')
  assert.equal(unreviewed.code, 65)
  assert.match(unreviewed.out, /roadmap changed or was never reviewed/)
  assert.equal(fs.readFileSync(path.join(r2.dir, 'src/a.js'), 'utf8'), 'export const a = 1\n')
  r2.queue('approved')
  r2.ok('review-roadmap')
  // And when the checks themselves are redefined (the config is the owner's to change), the old green is not theirs.
  const cfgFile = r2.state().config_path
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
  cfg.checks.unit.argv = ['node', 'check.js', '--strict']
  fs.writeFileSync(cfgFile, JSON.stringify(cfg))
  const redefined = r2.run('integrate', 'a')
  assert.equal(redefined.code, 65)
  assert.match(redefined.out, /checks were redefined/)
  r2.ok('check', 'a')
  assert.equal(r2.ok('integrate', 'a').stage, 'done')
})

test('consolidation: one owner, and the engine itself looks for the copies that were to go', () => {
  const dup = (name) => `export function ${name}(steps) {\n  return steps.filter((s) => s.kind !== 'draft').length\n}\n`
  // The audit document names the old copy too — that is history, and must not keep the task from passing.
  const r = repo({ files: { 'src/a.js': dup('countStepsA'), 'src/b.js': dup('countStepsB'), 'src/use.js': "import { countStepsB } from './b.js'\nexport const n = countStepsB([])\n", 'docs/audit/AUDIT_1.md': '# audit\ncountStepsB duplicates countStepsA\n' } })
  r.ok('audit')
  const bare = r.run('roadmap', '--file', r.put('bad.json', { author: 'anthropic/sonnet', tasks: [task('a', { kind: 'consolidation', files: ['src/**'] })] }))
  assert.equal(bare.code, 64)
  assert.match(bare.out, /names its "consolidation"/)
  r.ok('roadmap', '--file', r.put('roadmap.json', { author: 'anthropic/sonnet', tasks: [task('a', { kind: 'consolidation', level: 'L1', files: ['src/**'], consolidation: { owner: 'src/a.js', removed: ['countStepsB'], consumers: ['src/use.js'] } })] }))
  r.queue('approved')
  r.ok('review-roadmap')
  r.ok('run')
  r.ok('plan', 'a', '--file', r.put('p.md', PLAN))
  const wt = r.ok('start', 'a').worktree
  // Half a consolidation: the consumer moved to the owner, the old copy left in place.
  commit(wt, 'src/use.js', "import { countStepsA } from './a.js'\nexport const n = countStepsA([])\n")
  const half = r.ok('check', 'a')
  assert.equal(half.passed, false)
  assert.deepEqual(half.results.filter((c) => !c.ok).map((c) => c.name), ['consolidation'])
  assert.match(fs.readFileSync(half.results.find((c) => c.name === 'consolidation').log, 'utf8'), /src\/b\.js:1:/)
  sh(wt, 'git', 'rm', '-q', 'src/b.js')
  sh(wt, 'git', 'commit', '-q', '-m', 'the old copy is removed')
  assert.equal(r.ok('check', 'a').passed, true)
  assert.equal(r.ok('integrate', 'a').stage, 'done')
})

test('a task is not planned on a finding whose code has changed since it was verified', () => {
  const r = repo()
  r.ok('audit')
  r.ok('findings', '--file', r.put('f.json', { findings: [{ id: 'F1', title: 't', status: 'open', evidence: ['src/a.js:1'] }] }))
  r.ok('roadmap', '--file', r.put('roadmap.json', { author: 'anthropic/sonnet', tasks: [task('a', { findings: ['F1'] })] }))
  r.queue('approved')
  r.ok('review-roadmap')
  r.ok('run')
  commit(r.dir, 'src/a.js', 'export const a = 5\n', 'the code moved on')
  const stale = r.run('plan', 'a', '--file', r.put('p.md', PLAN))
  assert.equal(stale.code, 65)
  assert.match(stale.out, /verify them again/)
  r.ok('findings', '--file', r.put('f.json', { findings: [{ id: 'F1', title: 't', status: 'open', evidence: ['src/a.js:1'] }] }))
  assert.equal(r.ok('plan', 'a', '--file', r.put('p.md', PLAN)).stage, 'planned')
})

test('a task changes only what it said it would, on findings that are open, with one worktree of its own', () => {
  const r = repo({ config: { concurrency: 2 } })
  r.ok('audit')
  r.ok('findings', '--file', r.put('f.json', { findings: [{ id: 'F1', title: 'not looked at yet', status: 'unverified' }] }))
  assert.equal(r.run('roadmap', '--file', r.put('bad.json', { author: 'anthropic/sonnet', tasks: [task('a', { files: ['./src/a.js'] })] })).code, 64, 'one spelling per path')
  r.ok('roadmap', '--file', r.put('roadmap.json', { author: 'anthropic/sonnet', tasks: [task('a', { level: 'L1', findings: ['F1'] }), task('b', { level: 'L1' })] }))
  r.queue('approved')
  r.ok('review-roadmap')
  r.ok('run')
  const unverified = r.run('plan', 'a', '--file', r.put('p.md', PLAN))
  assert.equal(unverified.code, 65)
  assert.match(unverified.out, /not open \(F1: unverified\)/)
  r.ok('findings', '--file', r.put('f.json', { findings: [{ id: 'F1', title: 'seen in the code', status: 'open', evidence: ['src/a.js:1'] }] }))
  assert.equal(r.run('plan', 'a', '--file', r.put('p.md', PLAN), '--author', 'nobody').code, 64)
  r.ok('plan', 'a', '--file', r.put('p.md', PLAN))
  r.ok('plan', 'b', '--file', r.put('p.md', PLAN))
  const wt = r.ok('start', 'a').worktree
  // Task a reaches into task b's file: the tests pass, the scope does not.
  fs.writeFileSync(path.join(wt, 'src/b.js'), 'export const b = 3\n')
  commit(wt, 'src/a.js', 'export const a = 10\n')
  const out = r.ok('check', 'a')
  assert.equal(out.passed, false)
  assert.deepEqual(out.results.filter((c) => !c.ok).map((c) => c.name), ['scope'])
  assert.match(out.results.find((c) => c.name === 'scope').why, /src\/b\.js/)
  // Another task cannot take the same worktree, nor one the pipeline did not make.
  const shared = r.run('start', 'b', '--adopt', wt)
  assert.equal(shared.code, 65)
  assert.match(shared.out, /is the worktree of task a/)
  fs.mkdirSync(path.join(r.dir, '.worktrees', 'arch-b'), { recursive: true })
  const foreign = r.run('start', 'b')
  assert.equal(foreign.code, 65)
  assert.match(foreign.out, /this pipeline did not create it/)
  assert.equal(arch.inScope('src/a.js', ['src/a.js']), true)
  assert.equal(arch.inScope('src/ab.js', ['src/a']), false)
  assert.equal(arch.inScope('src/x/y.js', ['src/**']), true)
})

test('a slot is taken where work begins: a task that waited for the owner does not start past the limit', () => {
  const r = repo()
  running(r, [task('a', { risk_class: 'security', value: 5 }), task('b', { level: 'L1', value: 1 })])
  planned(r, 'a')
  r.ok('plan', 'b', '--file', r.put('p.md', PLAN))
  r.ok('start', 'b')
  arch.approve(arch.open(r.dir), 'a', { owner: true })
  const full = r.run('start', 'a')
  assert.equal(full.code, 75)
  assert.match(full.out, /every slot is taken/)
})

const dead = (pid) => {
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return fn()
}

// A command with a child of its own: the child is what a bare kill of the command would leave running. Node, not a
// shell: Git Bash on Windows numbers processes its own way. Detached there, because Node on Windows takes its other
// children down with itself and a bare kill would look sufficient.
function treeCommand(aux, pidFile) {
  const script = path.join(aux, 'tree.cjs')
  fs.writeFileSync(script, `const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit', detached: process.platform === 'win32', windowsHide: true })
require('fs').writeFileSync(process.argv[2], String(c.pid))
setTimeout(() => {}, 60000)
`)
  return [process.execPath, script, pidFile]
}

test('a check that times out takes its whole process tree with it', () => {
  const aux = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-tree-'))
  const pidFile = path.join(aux, 'grandchild.pid')
  const r = repo({ config: { checks: { unit: { argv: treeCommand(aux, pidFile), timeout_s: 1 } } } })
  running(r, [task('a', { level: 'L1' })])
  r.ok('plan', 'a', '--file', r.put('p.md', PLAN))
  commit(r.ok('start', 'a').worktree, 'src/a.js', 'export const a = 10\n')
  const res = r.ok('check', 'a')
  assert.equal(res.passed, false)
  assert.match(res.results.find((c) => c.name === 'unit').why, /timed out after 1 s/)
  const pid = Number(fs.readFileSync(pidFile, 'utf8'))
  assert.ok(pid > 1)
  assert.ok(dead(pid), 'the grandchild did not outlive the timeout')
})

test('a command does not outlive the engine that started it', async () => {
  const aux = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-orphan-'))
  const pidFile = path.join(aux, 'grandchild.pid')
  const runner = path.join(here, '..', 'architecture', 'run-child.mjs')
  // A stand-in for the engine: it starts the command through run-child and is then killed outright.
  const engine = spawnSync(process.execPath, ['-e', `
    const { spawn } = require('child_process')
    const c = spawn(process.execPath, [${JSON.stringify(runner)}, '60000', String(process.pid), '--', ...${JSON.stringify(treeCommand(aux, pidFile))}], { stdio: 'ignore', detached: process.platform === 'win32', windowsHide: true })
    const fs = require('fs')
    c.on('exit', () => process.exit(3)) // the command must still be running when the engine is killed
    const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(pidFile)}) && fs.readFileSync(${JSON.stringify(pidFile)}, 'utf8').trim()) { clearInterval(t); process.kill(process.pid, 'SIGKILL') } }, 50)
  `], { encoding: 'utf8', timeout: 20000 })
  // Windows reports a killed process by its exit code, not by a signal.
  if (process.platform === 'win32') assert.equal(engine.status, 1, engine.stderr)
  else assert.equal(engine.signal, 'SIGKILL')
  // An engine that was already gone when the command was to start: nothing is run at all.
  const late = spawnSync(process.execPath, [runner, '60000', '1', '--', 'sh', '-c', `echo ran > ${path.join(aux, 'ran')}`], { encoding: 'utf8' })
  assert.equal(late.status, 125)
  assert.ok(!fs.existsSync(path.join(aux, 'ran')))
  const pid = Number(fs.readFileSync(pidFile, 'utf8'))
  assert.ok(pid > 1)
  assert.ok(await until(() => dead(pid)), 'the grandchild was killed once its engine was gone')
})

test('a blocked task given up — its worktree removed — is deferred, and its replacement over the same files becomes ready', () => {
  const r = repo()
  running(r, [task('a', { level: 'L1' }), task('b', { level: 'L1', files: ['src/a.js'] })])
  r.ok('plan', 'a', '--file', r.put('p.md', PLAN))
  const wt = r.ok('start', 'a').worktree
  commit(wt, 'src/a.js', 'export const a = 10\n')
  r.ok('block', 'a', '--reason', 'the shape is wrong')
  assert.ok(!actions(r).includes('write_plan:b'), 'a blocked task with a worktree holds its files')
  assert.equal(r.run('defer', 'a', '--reason', 'split').code, 65, 'not while the worktree is there')
  sh(r.dir, 'git', 'worktree', 'remove', '--force', wt)
  assert.equal(r.ok('defer', 'a', '--reason', 'split into b').stage, 'deferred')
  const rt = r.state().tasks.a
  assert.ok(rt.worktree.abandoned, 'the record of the worktree stays, marked abandoned')
  assert.equal(rt.blocked.from, 'in_progress')
  assert.deepEqual(actions(r), ['write_plan:b'], 'the files are released; nothing asks to restore the abandoned worktree')
})

test('a task in work whose worktree is gone is not deferred: it is restored or blocked first', () => {
  const r = repo()
  running(r, [task('a', { level: 'L1' })])
  r.ok('plan', 'a', '--file', r.put('p.md', PLAN))
  const wt = r.ok('start', 'a').worktree
  fs.rmSync(wt, { recursive: true, force: true })
  assert.equal(r.run('defer', 'a', '--reason', 'no').code, 65)
  assert.equal(r.state().tasks.a.stage, 'in_progress')
})

test('a worktree somebody removed is made again from the branch, with what was checked still standing', () => {
  const r = repo()
  running(r, [task('a', { level: 'L1' })])
  r.ok('plan', 'a', '--file', r.put('p.md', PLAN))
  const wt = r.ok('start', 'a').worktree
  commit(wt, 'src/a.js', 'export const a = 10\n')
  const head = r.ok('check', 'a').head
  fs.rmSync(wt, { recursive: true, force: true })
  assert.deepEqual(actions(r), ['restore:a'])
  assert.equal(r.run('integrate', 'a').code, 66)
  const back = r.ok('restore', 'a')
  assert.equal(back.head, head)
  assert.equal(back.stage, 'checked')
  assert.equal(r.run('restore', 'a').code, 65, 'nothing to restore twice')
  assert.equal(r.ok('integrate', 'a').stage, 'done')
  assert.equal(fs.readFileSync(path.join(r.dir, 'src/a.js'), 'utf8'), 'export const a = 10\n')
})

test('one change of the base at a time; a holder that died does not hold it', () => {
  const r = repo({ config: { concurrency: 2 } })
  running(r, [task('a', { level: 'L1' }), task('b', { level: 'L1' })])
  for (const id of ['a', 'b']) {
    r.ok('plan', id, '--file', r.put(`p-${id}.md`, PLAN))
    commit(r.ok('start', id).worktree, `src/${id}.js`, `export const ${id} = 50\n`)
    r.ok('check', id)
  }
  r.ok('integrate', 'a')
  const lock = path.join(r.dir, '.git', 'architecture-pipeline', 'base.lock')
  // Another process (this test, which is alive) is in the middle of an integration.
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'theirs', task: 'x', op: 'integrate' }))
  const busy = r.run('integrate', 'b')
  assert.equal(busy.code, 75)
  assert.match(busy.out, /the base branch is busy: integrate of task x/)
  assert.equal(r.run('rollback', 'a', '--reason', 'x').code, 75)
  assert.equal(r.state().tasks.b.stage, 'checked')
  assert.equal(r.state().tasks.b.busy, null, 'a refused operation reserved nothing')
  // The holder died without letting go.
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 - 3, token: 'dead', task: 'x', op: 'integrate' }))
  assert.equal(r.ok('integrate', 'b').stage, 'done')
  assert.ok(!fs.existsSync(lock))
  // Something in the lock's place that the engine did not write is not removed on a guess.
  fs.writeFileSync(lock, 'not a lock')
  const odd = r.run('rollback', 'b', '--reason', 'x')
  assert.equal(odd.code, 75)
  assert.match(odd.out, /remove it by hand/)
  fs.rmSync(lock)
  assert.deepEqual(fs.readdirSync(path.join(r.dir, '.git', 'architecture-pipeline')).filter((n) => /lock/.test(n)), [], 'no lock files are left behind')
})

test('a finished task whose worktree could not be removed is still done, and the removal is not forgotten', () => {
  const r = repo()
  running(r, [task('a', { level: 'L1' })])
  r.ok('plan', 'a', '--file', r.put('p.md', PLAN))
  const wt = r.ok('start', 'a').worktree
  commit(wt, 'src/a.js', 'export const a = 10\n')
  r.ok('check', 'a')
  sh(r.dir, 'git', 'worktree', 'lock', wt)
  const done = r.ok('integrate', 'a')
  assert.equal(done.stage, 'done')
  assert.equal(done.cleanup_pending.length, 2)
  assert.ok(fs.existsSync(wt))
  assert.ok(actions(r).includes('cleanup:a'))
  assert.equal(r.ok('cleanup', 'a').cleaned, false)
  sh(r.dir, 'git', 'worktree', 'unlock', wt)
  assert.equal(r.ok('cleanup', 'a').cleaned, true)
  assert.ok(!fs.existsSync(wt))
  assert.ok(!actions(r).includes('cleanup:a'))
  assert.equal(r.run('cleanup', 'a').code, 65)
})

test('a rollback that was interrupted is finished as a rollback — never called done, never made twice', () => {
  // Red post-integration checks were recorded, the process died during the revert, and by the next run the
  // checks would pass (the change may already be out of the base). The task must still end rolled back.
  const r = repo({ config: { checks: { unit: { argv: ['node', 'check.js'] }, post: { argv: ['true'] } }, post_integrate_checks: ['post'] } })
  running(r, [task('a')])
  const wt = started(r, 'a')
  r.ok('check', 'a')
  r.queue('approved')
  r.ok('review', 'a', '--kind', 'code')
  const file = path.join(r.dir, '.git', 'architecture-pipeline', 'state.json')
  const pre = sh(r.dir, 'git', 'rev-parse', 'main')
  const head = sh(wt, 'git', 'rev-parse', 'HEAD')
  const state = r.state()
  state.tasks.a.integration = { pre, head, post: head, post_failed: { reason: 'post-integration checks failed: post', checks: [], at: 'then' }, rolling_back: { pre, post: head, at: 'then' } }
  fs.writeFileSync(file, JSON.stringify(state))
  sh(r.dir, 'git', 'merge', '-q', '--ff-only', 'arch/a')
  const res = r.ok('integrate', 'a')
  assert.equal(res.stage, 'rolled_back')
  assert.equal(res.integrated, false)
  assert.equal(fs.readFileSync(path.join(r.dir, 'src/a.js'), 'utf8'), 'export const a = 1\n')
  assert.notEqual(r.state().tasks.a.stage, 'done')

  // A manual rollback whose commit was made and whose record was not: somebody commits on top, the rollback is
  // run again — it finds its own mark in the history and does not revert a second time.
  const r2 = repo()
  running(r2, [task('a', { level: 'L1' })])
  r2.ok('plan', 'a', '--file', r2.put('p.md', PLAN))
  commit(r2.ok('start', 'a').worktree, 'src/a.js', 'export const a = 10\n')
  r2.ok('check', 'a')
  r2.ok('integrate', 'a')
  const first = r2.ok('rollback', 'a', '--reason', 'first attempt')
  const file2 = path.join(r2.dir, '.git', 'architecture-pipeline', 'state.json')
  const lost = r2.state()
  lost.tasks.a.stage = 'done'
  delete lost.tasks.a.integration.rolled_back
  fs.writeFileSync(file2, JSON.stringify(lost))
  commit(r2.dir, 'src/b.js', 'export const b = 7\n', 'somebody else, on top')
  const again = r2.ok('rollback', 'a', '--reason', 'the record was lost')
  assert.equal(again.commit, first.commit)
  assert.equal(sh(r2.dir, 'git', 'log', '--oneline', '--grep=Architecture-Rollback: a').split('\n').length, 1, 'one rollback commit, not two')
  assert.equal(fs.readFileSync(path.join(r2.dir, 'src/a.js'), 'utf8'), 'export const a = 1\n')
})

test('second-round fixes: the hold binds the commands that work, inputs are named and typed, scope sees through a rename', () => {
  const r = repo({ config: { mode: 'supervised', concurrency: 2, metrics: [{ name: 'silent', argv: ['true'] }] } })
  assert.equal(r.ok('audit').metrics.silent.error, 'printed no numbers')
  assert.equal(r.run('roadmap', '--file', r.put('anon.json', { tasks: [task('a')] })).code, 64, 'every roadmap version names its author')
  assert.equal(r.run('findings', '--file', r.put('s.json', { findings: [], digested_sources: ['docs/audit/AUDIT_1.md'] })).code, 64, 'a reader says which version it read')
  assert.equal(r.run('findings', '--file', r.put('s.json', { findings: [], digested_sources: [{ path: 'docs/audit/AUDIT_1.md', hash: 'of-an-older-version' }] })).code, 65)
  r.ok('roadmap', '--file', r.put('roadmap.json', { author: 'anthropic/sonnet', tasks: [task('a', { level: 'L1', files: ['src/a*.js', 'src/данные.js'] }), task('b', { level: 'L1' })] }))
  r.queue('approved')
  r.ok('review-roadmap')
  r.ok('run')
  assert.equal(r.run('check', 'a', 'b').code, 64, 'one task per command')
  assert.equal(r.run('run', 'autonomous').code, 64)
  r.ok('plan', 'a', '--file', r.put('p.md', PLAN))
  const wt = r.ok('start', 'a').worktree
  // A file from outside the task's files is moved into them: the tests pass, and it is still a change out there.
  sh(wt, 'git', 'mv', 'src/b.js', 'src/a2.js')
  sh(wt, 'git', 'commit', '-q', '-m', 'moved in')
  const moved = r.ok('check', 'a')
  assert.match(moved.results.find((c) => c.name === 'scope').why, /src\/b\.js/)
  sh(wt, 'git', 'revert', '--no-edit', 'HEAD')
  // A path that git would print quoted is compared as the path it is.
  commit(wt, 'src/данные.js', 'export const d = 1\n')
  assert.equal(r.ok('check', 'a').passed, true)
  r.ok('integrate', 'a')
  // Supervised: the run is held, and the hold is not something `next` alone knows about.
  const held = r.run('plan', 'b', '--file', r.put('p.md', PLAN))
  assert.equal(held.code, 65)
  assert.match(held.out, /held after task a/)
  r.ok('continue')
  r.ok('plan', 'b', '--file', r.put('p.md', PLAN))

  const strict = r.put('strict.json', { base: 'main', checks: { unit: { argv: ['true'] } }, default_checks: ['unit'], review: { allow_same_vendor: 'false' } })
  assert.throws(() => arch.loadConfig({ config_path: strict }), /review\.allow_same_vendor must be true or false/)
  assert.equal(arch.filesOverlap(['src/A.js'], ['src/a.js']), true, 'one file on a file system that ignores case')
})

const SPEC = (over = {}) => ({
  feature: 'alpha', title: 'Alpha feature', paths: ['src/a.js'],
  rules: [{ id: 'alpha-R1', text: 'a is exported as a number', confirmed_by: 'code', evidence: ['src/a.js:1'] }, { id: 'alpha-R2', text: 'a is never negative', confirmed_by: 'none' }],
  usecases: [
    { id: 'alpha-UC1', title: 'reads a', steps: ['import a'], expected: 'a number', rules: ['alpha-R1'], test: { runner: 'unit', args: ['alpha'] } },
    { id: 'alpha-UC2', title: 'sees a on the screen', steps: ['open the screen'], expected: 'the number is shown', rules: ['alpha-R1'] }
  ],
  ...over
})

test('a use case is ticked on evidence, and the tick goes stale with the code and with the use case', () => {
  const r = repo()
  const specFile = path.join(r.dir, 'docs/spec/alpha.json')
  const write = (data) => {
    fs.mkdirSync(path.dirname(specFile), { recursive: true })
    fs.writeFileSync(specFile, JSON.stringify(data, null, 2))
  }
  const status = (id) => spec.specStatus(arch.open(r.dir)).features[0].usecases.find((u) => u.id === id)
  write(SPEC({ usecases: [{ ...SPEC().usecases[0], rules: ['alpha-R9'] }] }))
  assert.match(r.run('spec', 'check').out, /refers to rule 'alpha-R9'/)
  write(SPEC({ rules: [{ id: 'alpha-R1', text: 't', confirmed_by: 'code', evidence: ['src/nope.js:1'] }], usecases: [] }))
  assert.match(r.run('spec', 'check').out, /names a file that does not exist/)
  write(SPEC({ rules: [SPEC().rules[0], SPEC().rules[0]] }))
  assert.equal(r.run('spec', 'check').code, 64, 'a rule id is there once')
  // A use case does not bring its own command: only a runner the owner configured, with plain arguments.
  write(SPEC({ usecases: [{ ...SPEC().usecases[0], test: { argv: ['sh', '-c', 'echo ok'] } }] }))
  assert.match(r.run('spec', 'check').out, /test\.runner must be one of the configured runners \(unit\)/)
  write(SPEC({ usecases: [{ ...SPEC().usecases[0], test: { runner: 'unit', args: ['--anything; rm'] } }] }))
  assert.match(r.run('spec', 'check').out, /plain names/)
  // A requirement is not an observation: it says who decided it.
  write(SPEC({ rules: [{ ...SPEC().rules[0], kind: 'required' }], usecases: [] }))
  assert.match(r.run('spec', 'check').out, /is a requirement — name its source/)
  write(SPEC())
  assert.deepEqual(r.ok('spec', 'check'), [{ feature: 'alpha', rules: 2, usecases: 2, md: 'docs/spec/alpha.md' }])
  const md = () => fs.readFileSync(path.join(r.dir, 'docs/spec/alpha.md'), 'utf8')
  assert.match(md(), /\*\*alpha-R2\*\* — a is never negative\n {2}- не подтверждено/)
  assert.match(md(), /\*\*Тест:\*\* `node check\.js alpha`/)
  assert.match(md(), /\*\*Тест:\*\* нет — проверяется вручную/)

  // The test passes on committed code: ticked. With the feature's code uncommitted: not a commit, not a tick.
  assert.equal(status('alpha-UC1').status, 'none')
  assert.equal(r.ok('usecase', 'verify', 'alpha-UC1').verified, true)
  assert.equal(status('alpha-UC1').status, 'tested')
  const rendered = md()
  r.ok('spec', 'check')
  assert.equal(md(), rendered, 'the document under git does not change because a tick did')
  fs.writeFileSync(path.join(r.dir, 'src/a.js'), 'export const a = 2\n')
  assert.equal(status('alpha-UC1').status, 'recheck', 'not committed yet is changed all the same')
  const dirty = r.run('usecase', 'verify', 'alpha-UC1')
  assert.equal(dirty.code, 65)
  assert.match(dirty.out, /uncommitted changes/)
  // The feature's code moves on: the tick says "check again" until the test is run on the new commit.
  commit(r.dir, 'src/a.js', 'export const a = 2\n', 'alpha changes')
  assert.equal(status('alpha-UC1').status, 'recheck')
  assert.match(status('alpha-UC1').why, /code changed since: src\/a\.js/)
  commit(r.dir, 'src/b.js', 'export const b = 9\n', 'another feature changes')
  r.ok('usecase', 'verify', 'alpha-UC1')
  assert.equal(status('alpha-UC1').status, 'tested')
  commit(r.dir, 'src/b.js', 'export const b = 10\n', 'another feature changes again')
  assert.equal(status('alpha-UC1').status, 'tested', 'code outside the feature does not untick it')
  // The use case itself is rewritten: what was verified was the old one.
  write(SPEC({ usecases: [{ ...SPEC().usecases[0], expected: 'a positive number' }, SPEC().usecases[1]] }))
  assert.equal(status('alpha-UC1').status, 'recheck')
  r.ok('usecase', 'verify', 'alpha-UC1')
  // A red test takes the tick away.
  fs.writeFileSync(path.join(r.dir, 'BROKEN'), '')
  const red = r.ok('usecase', 'verify', 'alpha-UC1')
  assert.equal(red.verified, false)
  assert.equal(status('alpha-UC1').status, 'none')
  assert.equal(status('alpha-UC1').last_failure.why, 'exit 1')
  fs.rmSync(path.join(r.dir, 'BROKEN'))

  // No test: only the owner can tick it, by hand, and it shows as such.
  assert.equal(r.run('usecase', 'verify', 'alpha-UC2').code, 65)
  assert.equal(r.run('usecase', 'verify', 'alpha-UC2', '--manual', '--note', 'looked').code, 77)
  assert.throws(() => spec.verifyUsecase(arch.open(r.dir), 'alpha-UC2', { manual: true, note: 'x' }), /only by the owner/)
  spec.verifyUsecase(arch.open(r.dir), 'alpha-UC2', { manual: true, note: 'iPhone, build 412', owner: true })
  assert.equal(status('alpha-UC2').status, 'manual')
  const totals = spec.specStatus(arch.open(r.dir)).totals
  assert.deepEqual([totals.usecases, totals.tested, totals.manual, totals.none], [2, 0, 1, 1])
})

test('documents get a verdict for the version that was read; obsolete ones are moved by the owner, never deleted', () => {
  const r = repo({ files: { 'docs/audit/AUDIT_2.md': '# second\n', 'docs/audit/AUDIT_3.md': '# third, still true\n' } })
  const hashes = r.ok('audit').source_hashes
  const v = (n, verdict, extra = {}) => ({ path: `docs/audit/AUDIT_${n}.md`, hash: hashes[`docs/audit/AUDIT_${n}.md`], verdict, ...extra })
  assert.equal(r.run('sources', '--file', r.put('v.json', { verdicts: [v(1, 'obsolete')] })).code, 64, 'obsolete needs a reason')
  assert.equal(r.run('sources', '--file', r.put('v.json', { verdicts: [{ ...v(1, 'obsolete', { reason: 'x' }), hash: 'older' }] })).code, 65)
  r.ok('sources', '--file', r.put('v.json', { verdicts: [
    v(1, 'obsolete', { reason: 'the router it describes was removed', features: ['alpha'] }),
    v(2, 'superseded', { reason: 'rewritten', replaced_by: 'docs/audit/AUDIT_3.md' }),
    v(3, 'current', { features: ['alpha'] })
  ] }))
  // One of them is edited after its verdict: that is a document nobody judged, and it stays.
  fs.appendFileSync(path.join(r.dir, 'docs/audit/AUDIT_2.md'), 'a new paragraph\n')
  const plan = r.ok('sources', 'archive', '--list')
  assert.deepEqual(plan.move.map((d) => d.path), ['docs/audit/AUDIT_1.md'])
  assert.deepEqual(plan.keep.map((d) => d.path), ['docs/audit/AUDIT_2.md'])
  assert.equal(r.run('sources', 'archive').code, 77, 'an agent moves nothing')
  assert.throws(() => spec.archiveSources(arch.open(r.dir), {}), /owner's decision/, 'and the function itself moves nothing without the owner')
  assert.throws(() => spec.unarchiveSources(arch.open(r.dir), {}), /owner's decision/)
  assert.ok(fs.existsSync(path.join(r.dir, 'docs/audit/AUDIT_1.md')))
  const done = spec.archiveSources(arch.open(r.dir), { owner: true })
  assert.deepEqual(done.moved.map((d) => d.to), ['docs-archive/docs/audit/AUDIT_1.md'])
  assert.ok(!fs.existsSync(path.join(r.dir, 'docs/audit/AUDIT_1.md')))
  assert.equal(fs.readFileSync(path.join(r.dir, 'docs-archive/docs/audit/AUDIT_1.md'), 'utf8'), '# audit one\nF1 duplicated rule\n', 'moved whole, not deleted')
  assert.ok(fs.readdirSync(path.join(r.dir, 'docs-archive')).some((n) => n.startsWith('MANIFEST-')), 'and the archive says where it came from')
  assert.ok(fs.existsSync(path.join(r.dir, 'docs/audit/AUDIT_2.md')))
  assert.deepEqual(spec.archiveCandidates(arch.open(r.dir)).move, [], 'nothing is moved twice')
  // And there is a way back, also the owner's.
  assert.equal(r.run('sources', 'unarchive').code, 77)
  assert.deepEqual(spec.unarchiveSources(arch.open(r.dir), { owner: true }).restored, ['docs/audit/AUDIT_1.md'])
  assert.ok(fs.existsSync(path.join(r.dir, 'docs/audit/AUDIT_1.md')))
  assert.deepEqual(spec.archiveCandidates(arch.open(r.dir)).move.map((d) => d.path), ['docs/audit/AUDIT_1.md'], 'back, and still judged obsolete')
  // A verdict survives the next audit, and a task of the feature is pointed at what is still worth reading.
  r.ok('audit')
  assert.equal(r.state().sources['docs/audit/AUDIT_3.md'].verdict, 'current')
  fs.mkdirSync(path.join(r.dir, 'docs/spec'), { recursive: true })
  fs.writeFileSync(path.join(r.dir, 'docs/spec/alpha.json'), JSON.stringify(SPEC()))
  r.ok('roadmap', '--file', r.put('roadmap.json', { author: 'anthropic/sonnet', tasks: [task('a', { feature: 'alpha' })] }))
  r.queue('approved')
  r.ok('review-roadmap')
  r.ok('run')
  assert.deepEqual(r.ok('next')[0].read_first, ['docs/spec/alpha.json', 'docs/audit/AUDIT_3.md'])
})

test('machine time is a budget of the run', () => {
  const r = repo({ config: { budgets: { machine_minutes_per_run: 0 } } })
  running(r, [task('a')])
  assert.deepEqual(actions(r), ['budget_exhausted'])
})

test('the config is the owner\'s: a live pipeline is not pointed at another one by an agent', () => {
  const r = repo({ config: { review: { allow_stand_in: false } } })
  const lax = r.put('lax.json', { base: 'main', checks: { unit: { argv: ['true'] } }, default_checks: ['unit'], review: { allow_stand_in: true } })
  const swapped = r.run('init', '--config', lax)
  assert.equal(swapped.code, 77)
  assert.match(swapped.out, /agent's shell|interactive terminal/)
  assert.notEqual(r.state().config_path, lax)
  assert.equal(r.ok('init', '--config', r.state().config_path).created, false, 'the same config is not a change')
})

test('a task below the review threshold needs no reviewer, but still needs its checks', () => {
  const r = repo()
  running(r, [task('a', { level: 'L1' })])
  r.ok('plan', 'a', '--file', r.put('plan.md', PLAN))
  assert.equal(r.state().tasks.a.stage, 'plan_reviewed')
  const wt = r.ok('start', 'a').worktree
  commit(wt, 'src/a.js', 'export const a = 2\n')
  assert.equal(r.run('integrate', 'a').code, 65, 'not without checks')
  r.ok('check', 'a')
  assert.deepEqual(actions(r), ['integrate:a'])
  assert.equal(r.ok('integrate', 'a').stage, 'done')
  assert.equal(r.state().run.reviews, 0)
  // Every task finished: the final audit and an assessment at the current commit close the run.
  assert.deepEqual(actions(r), ['final_audit'])
  r.ok('audit')
  assert.equal(r.run('assess', '--file', r.put('as.json', { assessor: 'x', dimensions: [{ name: 'modularity', score: 9 }] })).code, 64, 'a score without evidence is refused')
  r.ok('assess', '--file', r.put('as.json', { assessor: 'test', dimensions: [{ name: 'modularity', score: 9, evidence: ['src/a.js'] }, { name: 'ownership', score: 8, evidence: ['src/b.js'], weight: 1 }] }))
  // An assessment does not close the pipeline over a source nobody read.
  assert.deepEqual(actions(r), ['final_audit'])
  assert.deepEqual(r.ok('next')[0].sources, ['docs/audit/AUDIT_1.md'])
  r.ok('findings', '--file', r.put('none.json', { findings: [], digested_sources: [r.digest('docs/audit/AUDIT_1.md')] }))
  assert.deepEqual(actions(r), ['replan'], '8.5 is below the target of 9')
  r.ok('assess', '--file', r.put('as.json', { assessor: 'test', dimensions: [{ name: 'modularity', score: 9.2, evidence: ['src/a.js'] }] }))
  assert.deepEqual(actions(r), ['complete'])
})

test('audit is incremental: a digested source is not read again until it changes', () => {
  const r = repo()
  assert.deepEqual(r.ok('audit').to_read, ['docs/audit/AUDIT_1.md'])
  assert.deepEqual(r.ok('audit').to_read, ['docs/audit/AUDIT_1.md'], 'not digested yet — still to read')
  r.ok('findings', '--file', r.put('f.json', { findings: [{ id: 'F1', title: 't', status: 'open', evidence: ['src/a.js:1'] }, { id: 'F2', title: 'old', status: 'outdated' }], digested_sources: [r.digest('docs/audit/AUDIT_1.md')] }))
  const again = r.ok('audit')
  assert.deepEqual(again.to_read, [])
  assert.equal(again.unchanged, 1)
  fs.appendFileSync(path.join(r.dir, 'docs/audit/AUDIT_1.md'), 'F3 new finding\n')
  fs.writeFileSync(path.join(r.dir, 'docs/audit/AUDIT_2.md'), '# second\n')
  const third = r.ok('audit')
  assert.deepEqual(third.changed, ['docs/audit/AUDIT_1.md'])
  assert.deepEqual(third.new, ['docs/audit/AUDIT_2.md'])
  // A finding whose file changed since it was verified has to be looked at again.
  assert.deepEqual(third.stale_findings, [])
  commit(r.dir, 'src/a.js', 'export const a = 5\n')
  assert.deepEqual(r.ok('audit').stale_findings, ['F1'])
  assert.equal(r.run('findings', '--file', r.put('bad.json', { findings: [{ id: 'F9', title: 't', status: 'open' }] })).code, 64, 'open needs evidence')
  assert.equal(r.run('findings', '--file', r.put('bad.json', { findings: [{ id: 'F9', title: 't', status: 'open', evidence: ['src/nope.js:1'] }] })).code, 64)
})

test('consolidation candidates: the same logic under different names is found, different logic is not', () => {
  const body = (x, y, z) => `{
    let ${x} = 0
    for (const ${y} of ${z}) {
      if (${y}.kind === 'flight' && ${y}.end > ${y}.start) { ${x} += ${y}.end - ${y}.start } else if (${y}.kind === 'train') { ${x} += 1 }
    }
    if (${x} > 100) { return 100 }
    return ${x}
  }`
  const r = repo({
    files: {
      'src/one.js': `export function totalDuration(steps) ${body('sum', 's', 'steps')}\n`,
      'src/two.js': `export const tripLength = (legs) => ${body('acc', 'leg', 'legs')}\n`,
      'src/three.swift': `func other(_ v: [Int]) -> Int { var r = 1; for x in v { r = r * x + 2; if r > 5 { r -= 1 } }; while r > 100 { r /= 2 }; switch r { case 1: return 2; default: return r } }\n`
    }
  })
  const res = arch.findDuplicates(r.dir, ['src/**'], { minTokens: 30 })
  assert.equal(res.pairs.length, 1)
  assert.match(res.pairs[0].a + res.pairs[0].b, /totalDuration/)
  assert.match(res.pairs[0].a + res.pairs[0].b, /tripLength/)
  assert.equal(res.pairs[0].same_name, false)
  assert.equal(res.pairs[0].similarity, 1)
})
