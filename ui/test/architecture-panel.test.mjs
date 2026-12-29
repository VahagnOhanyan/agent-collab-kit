// The "Архитектура" screen: the architecture pipeline's progress as the owner follows it.
// Run: node --test ui/test/architecture-panel.test.mjs
//
// A real pipeline in a throw-away git repository (architecture/arch-lib.mjs), read through the view and through
// the panel's endpoint. No model is called and nothing of the pipeline is run beyond recording state.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as arch from '../../architecture/arch-lib.mjs'
import { startPanel } from '../server.mjs'
import { get, inertApi } from '../test-helpers.mjs'
import * as spec from '../../architecture/arch-spec.mjs'
import { architectureView, specView } from '../views.mjs'

const TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef'
const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public')

const sh = (cwd, ...argv) => {
  const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8' })
  assert.equal(r.status, 0, `${argv.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}

// A repository with a pipeline that has been audited and has a two-task roadmap.
function pipeline() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'arch-panel-')))
  sh(dir, 'git', 'init', '-q', '-b', 'main')
  sh(dir, 'git', 'config', 'user.email', 't@example.invalid')
  sh(dir, 'git', 'config', 'user.name', 'T')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'a.js'), 'export const a = 1\n')
  writeFileSync(join(dir, 'debt.txt'), 'giant_files 7\ncycles 3\n')
  sh(dir, 'git', 'add', '-A')
  sh(dir, 'git', 'commit', '-q', '-m', 'init')
  const config = join(mkdtempSync(join(tmpdir(), 'arch-panel-cfg-')), 'architecture.json')
  writeFileSync(config, JSON.stringify({ base: 'main', sources: [], metrics: [{ name: 'debt', argv: ['cat', 'debt.txt'] }], checks: { unit: { argv: ['true'] } }, default_checks: ['unit'], spec: { runners: { unit: { argv: ['true'] } } } }))
  arch.init(dir, { configPath: config })
  arch.audit(arch.open(dir))
  arch.setFindings(arch.open(dir), { findings: [{ id: 'F1', title: '<img src=x onerror=alert(1)>', status: 'open', evidence: ['src/a.js:1'] }] })
  const t = (id, over = {}) => ({ id, title: `task ${id}`, kind: 'complexity', level: 'L1', files: [`src/${id}.js`], acceptance: ['same behaviour'], ...over })
  arch.setRoadmap(arch.open(dir), { author: 'anthropic/sonnet', tasks: [t('a', { findings: ['F1'], title: '<b>one owner</b>' }), t('b', { depends_on: ['a'] })] })
  return dir
}
function digest(dir) {
  const hash = createHash('sha256')
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name)
      if (statSync(p).isDirectory()) walk(p)
      else hash.update(p).update(readFileSync(p))
    }
  }
  walk(dir)
  return hash.digest('hex')
}

test('a project without a pipeline says so, and a broken one says why', () => {
  const none = architectureView(realpathSync.native(mkdtempSync(join(tmpdir(), 'arch-panel-none-'))))
  assert.equal(none.initialised, false)
  assert.equal(none.missing, true)
})

test('the view shows where the pipeline stands, moves its stamp with every transition, and writes nothing', () => {
  const dir = pipeline()
  const stateDir = join(dir, '.git', 'architecture-pipeline')
  const before = digest(stateDir)
  const view = architectureView(dir)
  assert.equal(digest(stateDir), before, 'reading the progress changes nothing, and takes no lock')
  assert.equal(view.initialised, true)
  assert.deepEqual(view.progress, { done: 0, total: 2 })
  assert.deepEqual(view.tasks.map((t) => [t.id, t.stage]), [['a', 'pending'], ['b', 'pending']])
  assert.equal(view.tasks[0].title, '<b>one owner</b>', 'text is passed through as text; the page sets it with textContent')
  assert.equal(view.roadmap.reviewed, false)
  assert.equal(view.run, null)
  assert.deepEqual(view.next.map((a) => a.action), ['review_roadmap'])
  assert.deepEqual(view.metrics.map((m) => [m.metric, m.before, m.now, m.delta]), [['debt.giant_files', 7, 7, 0], ['debt.cycles', 3, 3, 0]])
  assert.equal(view.findings.open, 1)
  assert.equal(view.assessment.score, null)
  assert.equal(view.events[0].event, 'roadmap', 'newest first')

  // The debt shrinks and the pipeline measures again: the numbers and the stamp move.
  writeFileSync(join(dir, 'debt.txt'), 'giant_files 5\ncycles 4\n')
  arch.audit(arch.open(dir))
  const later = architectureView(dir)
  assert.notEqual(later.stamp, view.stamp)
  assert.deepEqual(later.metrics.map((m) => [m.metric, m.delta, m.better]), [['debt.giant_files', -2, true], ['debt.cycles', 1, false]])
  assert.equal(architectureView(dir).stamp, later.stamp, 'nothing happened — nothing to redraw')
})

test('the panel serves the progress read-only, behind the same token as everything else', async (t) => {
  const dir = pipeline()
  let panel
  try {
    panel = await startPanel({ token: TOKEN, apiFactory: inertApi, cwd: dir })
  } catch (error) {
    if (error?.code !== 'EPERM') throw error
    return t.skip(`sandbox refused 127.0.0.1 listen: ${error.message}`)
  }
  t.after(() => panel.close())
  const ok = await get(panel, '/api/architecture', { token: TOKEN })
  assert.equal(ok.status, 200, ok.text)
  assert.equal(ok.json().progress.total, 2)
  assert.notEqual((await get(panel, '/api/architecture')).status, 200, 'no token, no data')
  const post = await get(panel, '/api/architecture', { token: TOKEN, method: 'POST' })
  assert.equal(post.status, 405, 'the screen cannot change the pipeline')
})

test('the use-case screen: features, ticks worked out from the record, documents by verdict — read-only', async (t) => {
  const dir = pipeline()
  mkdirSync(join(dir, 'docs', 'spec'), { recursive: true })
  writeFileSync(join(dir, 'docs', 'spec', 'alpha.json'), JSON.stringify({
    feature: 'alpha', title: 'Alpha <script>', paths: ['src/a.js'],
    rules: [{ id: 'alpha-R1', text: 'a is a number', confirmed_by: 'code', evidence: ['src/a.js:1'] }],
    usecases: [
      { id: 'alpha-UC1', title: 'reads a', steps: ['import a'], expected: 'a number', rules: ['alpha-R1'], test: { runner: 'unit', args: ['alpha'] } },
      { id: 'alpha-UC2', title: 'sees a', steps: ['open the screen'], expected: 'shown' }
    ]
  }))
  const before = specView(dir)
  assert.deepEqual([before.totals.features, before.totals.usecases, before.totals.none], [1, 2, 2])
  assert.equal(before.features[0].usecases[0].test, 'true alpha', 'the command shown is the owner\'s runner with the use case\'s arguments')
  spec.verifyUsecase(arch.open(dir), 'alpha-UC1')
  const stateDir = join(dir, '.git', 'architecture-pipeline')
  const digestBefore = digest(stateDir)
  const after = specView(dir)
  assert.equal(digest(stateDir), digestBefore, 'reading the ticks writes nothing')
  assert.notEqual(after.stamp, before.stamp, 'a new tick redraws the screen')
  assert.deepEqual(after.features[0].usecases.map((u) => u.status), ['tested', 'none'])
  assert.deepEqual(after.features[0].counts, { total: 2, tested: 1, manual: 0, recheck: 0, none: 1 })
  // The code of the feature moves on: the same record now reads "check again", with nothing written.
  writeFileSync(join(dir, 'src', 'a.js'), 'export const a = 2\n')
  assert.equal(specView(dir).features[0].usecases[0].status, 'recheck')
  // A specification that does not validate is shown as such, not dropped.
  writeFileSync(join(dir, 'docs', 'spec', 'beta.json'), '{"feature":"beta"}')
  assert.match(specView(dir).features.find((f) => f.feature === 'beta').error, /"title" is required/)

  let panel
  try {
    panel = await startPanel({ token: TOKEN, apiFactory: inertApi, cwd: dir })
  } catch (error) {
    if (error?.code !== 'EPERM') throw error
    return t.skip(`sandbox refused 127.0.0.1 listen: ${error.message}`)
  }
  t.after(() => panel.close())
  const ok = await get(panel, '/api/architecture/spec', { token: TOKEN })
  assert.equal(ok.status, 200, ok.text)
  assert.equal(ok.json().features[0].title, 'Alpha <script>')
  assert.notEqual((await get(panel, '/api/architecture/spec')).status, 200)
  assert.equal((await get(panel, '/api/architecture/spec', { token: TOKEN, method: 'POST' })).status, 405, 'a tick is not set from the browser')
  const html = readFileSync(join(PUBLIC, 'index.html'), 'utf8')
  const script = readFileSync(join(PUBLIC, 'app.js'), 'utf8')
  assert.match(html, /href="#\/usecases" data-route="usecases"/)
  assert.match(script, /const ROUTES = \{[^}]*\busecases\b[^}]*\}/)
})

test('the screen is reachable: a menu entry, a route and a title', () => {
  const html = readFileSync(join(PUBLIC, 'index.html'), 'utf8')
  const script = readFileSync(join(PUBLIC, 'app.js'), 'utf8')
  assert.match(html, /href="#\/architecture" data-route="architecture"/)
  assert.match(script, /const ROUTES = \{[^}]*\barchitecture\b[^}]*\}/)
  assert.match(script, /const TITLES = \{[^}]*architecture: 'Архитектура'/)
  assert.match(script, /api\('\/api\/architecture'\)/)
  // It redraws when the stamp moves, and stops asking once the owner has left the screen.
  assert.match(script, /fresh\.stamp \|\| null\) !== archStamp\) route\(\)/)
  assert.match(script, /if \(!location\.hash\.startsWith\('#\/architecture'\)\) return clearInterval\(archTimer\)/)
})
