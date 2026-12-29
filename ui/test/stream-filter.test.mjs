// The stream filter of the panel (`?stream=`): the five stream tabs — overview, tasks, waiting, architecture, use cases —
// read one line of work, and nothing else does. `none` is "no stream", an unknown stream is empty, and without the
// parameter the answers are the ones they always were.
// Run: node --test ui/test/stream-filter.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as arch from '../../architecture/arch-lib.mjs'
import * as spec from '../../architecture/arch-spec.mjs'
import { createApi } from '../../collab/src/api.mjs'
import { apis, sandbox } from '../../collab/test/helpers.mjs'
import { startPanel } from '../server.mjs'
import { get } from '../test-helpers.mjs'
import { streamsView } from '../views.mjs'

const TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef'
const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public')

const sh = (cwd, ...argv) => {
  const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8' })
  assert.equal(r.status, 0, `${argv.join(' ')}: ${r.stderr}`)
}

// A repository with a pipeline: three features (one in stream `alpha`, one in `only-spec`, one in none) and three
// roadmap items — one per feature, one with no feature.
function pipeline() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'stream-filter-')))
  sh(dir, 'git', 'init', '-q', '-b', 'main')
  sh(dir, 'git', 'config', 'user.email', 't@example.invalid')
  sh(dir, 'git', 'config', 'user.name', 'T')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'a.js'), 'export const a = 1\n')
  sh(dir, 'git', 'add', '-A')
  sh(dir, 'git', 'commit', '-q', '-m', 'init')
  const config = join(mkdtempSync(join(tmpdir(), 'stream-filter-cfg-')), 'architecture.json')
  writeFileSync(config, JSON.stringify({ base: 'main', sources: [], metrics: [], checks: { unit: { argv: ['true'] } }, default_checks: ['unit'], spec: { runners: { unit: { argv: ['true'] } } } }))
  arch.init(dir, { configPath: config })
  arch.audit(arch.open(dir))
  mkdirSync(join(dir, 'docs', 'spec'), { recursive: true })
  const feature = (id, over = {}) => writeFileSync(join(dir, 'docs', 'spec', `${id}.json`), JSON.stringify({
    feature: id, title: `Feature ${id}`, paths: ['src/a.js'], rules: [],
    usecases: [{ id: `${id}-UC1`, title: 'works', steps: ['open it'], expected: 'it opens' }], ...over
  }))
  feature('alpha', { stream: 'alpha' })
  feature('delta', { stream: 'only-spec' })
  feature('gamma')
  const item = (id, over = {}) => ({ id, title: `item ${id}`, kind: 'complexity', level: 'L1', files: [`src/${id}.js`], acceptance: ['same behaviour'], ...over })
  arch.setRoadmap(arch.open(dir), { author: 'anthropic/sonnet', tasks: [item('a', { feature: 'alpha' }), item('b', { feature: 'delta' }), item('c')] })
  return dir
}

// A journal with four tasks: two in stream `alpha`, one in `beta`, one in none; each carries something for the owner.
async function journal() {
  const sbx = sandbox()
  const w = apis(sbx)
  const a1 = await w.claude.createTask({ title: 'Alpha one', action: 'edit a file', stream: 'alpha' })
  const a2 = await w.claude.createTask({ title: 'Alpha two', action: 'edit a file', stream: 'alpha' })
  const b1 = await w.claude.createTask({ title: 'Beta one', action: 'edit a file', stream: 'beta' })
  const n1 = await w.claude.createTask({ title: 'Plain one', action: 'edit a file' })
  await w.claude.claimTask({ task_id: a2.id })
  await w.claude.requestReview({ task_id: a2.id, reviewer_role: 'code_reviewer', instructions: 'look' })
  await w.claude.requestUserApproval({ task_id: a1.id, action: 'buy a subscription', reason: 'alpha needs it' })
  await w.claude.requestUserApproval({ task_id: n1.id, action: 'buy a subscription', reason: 'plain needs it' })
  await w.claude.requestUserApproval({ action: 'buy a subscription', reason: 'asked with no task' })
  await w.claude.createDecision({ title: 'Beta question', options: [{ id: 'a' }, { id: 'b' }], task_id: b1.id })
  return sbx
}

async function world(t) {
  const sbx = await journal()
  t.after(sbx.cleanup)
  const dir = pipeline()
  const factory = () => createApi({ agentId: 'claude', roots: sbx.roots, configDir: sbx.configDir, readOnly: true })
  let started
  try {
    started = await startPanel({ token: TOKEN, apiFactory: factory, cwd: dir })
  } catch (error) {
    if (error?.code !== 'EPERM') throw error
    t.skip(`sandbox refused 127.0.0.1 listen: ${error.message}`)
    return null
  }
  t.after(() => started.close())
  const read = async (path) => {
    const response = await get(started, path, { token: TOKEN })
    assert.equal(response.status, 200, `${path}: ${response.text}`)
    return response.json()
  }
  return { read, started }
}

const STREAMS = [['', 'all'], ['?stream=alpha', 'alpha'], ['?stream=beta', 'beta'], ['?stream=none', 'none'], ['?stream=nope', 'unknown']]

test('/api/streams lists the streams of the tasks and of the specifications, sorted, with no repeats', async (t) => {
  const w = await world(t)
  if (!w) return
  assert.deepEqual((await w.read('/api/streams')).streams, ['alpha', 'beta', 'only-spec'])
})

test('a project with neither a journal nor a pipeline has no streams, and says so without failing', async () => {
  assert.deepEqual(await streamsView(null, realpathSync.native(mkdtempSync(join(tmpdir(), 'stream-filter-none-')))), { streams: [] })
})

test('/api/overview counts the tasks, approvals, questions and reviews of one stream; agents are the project\'s', async (t) => {
  const w = await world(t)
  if (!w) return
  const counts = {}
  for (const [query, name] of STREAMS) {
    const { status } = await w.read(`/api/overview${query}`)
    counts[name] = [status.tasks.open, status.approvals_pending, status.decisions_open, status.reviews_pending]
    counts[`${name}.agents`] = status.agents.map((a) => a.id).join()
  }
  assert.deepEqual(counts.all, [4, 3, 1, 1])
  assert.deepEqual(counts.alpha, [2, 1, 0, 1])
  assert.deepEqual(counts.beta, [1, 0, 1, 0])
  assert.deepEqual(counts.none, [1, 1, 0, 0])
  assert.deepEqual(counts.unknown, [0, 0, 0, 0])
  for (const [, name] of STREAMS) assert.equal(counts[`${name}.agents`], counts['all.agents'], 'agents do not follow the stream')
})

test('/api/tasks narrows to the stream; an unknown stream is empty', async (t) => {
  const w = await world(t)
  if (!w) return
  const titles = async (query) => (await w.read(`/api/tasks${query}`)).map((task) => task.title).sort()
  assert.deepEqual(await titles(''), ['Alpha one', 'Alpha two', 'Beta one', 'Plain one'])
  assert.deepEqual(await titles('?stream=alpha'), ['Alpha one', 'Alpha two'])
  assert.deepEqual(await titles('?stream=none'), ['Plain one'])
  assert.deepEqual(await titles('?stream=nope'), [])
})

test('/api/waiting shows what belongs to the stream\'s tasks; what has no task is seen without a filter only', async (t) => {
  const w = await world(t)
  if (!w) return
  const seen = async (query) => {
    const data = await w.read(`/api/waiting${query}`)
    return [data.approvals.map((a) => a.task_title || null).sort(), data.decisions.map((d) => d.task_title), data.reviews.map((r) => r.task_title)]
  }
  assert.deepEqual(await seen(''), [['Alpha one', 'Plain one', null], ['Beta one'], ['Alpha two']])
  assert.deepEqual(await seen('?stream=alpha'), [['Alpha one'], [], ['Alpha two']])
  assert.deepEqual(await seen('?stream=beta'), [[], ['Beta one'], []])
  assert.deepEqual(await seen('?stream=none'), [['Plain one'], [], []])
  assert.deepEqual(await seen('?stream=nope'), [[], [], []])
})

test('/api/architecture/spec keeps the features of the stream and counts over them', async (t) => {
  const w = await world(t)
  if (!w) return
  const features = async (query) => (await w.read(`/api/architecture/spec${query}`)).features.map((f) => f.feature)
  assert.deepEqual(await features(''), ['alpha', 'delta', 'gamma'])
  assert.deepEqual(await features('?stream=alpha'), ['alpha'])
  assert.deepEqual(await features('?stream=only-spec'), ['delta'])
  assert.deepEqual(await features('?stream=none'), ['gamma'])
  assert.deepEqual(await features('?stream=beta'), [], 'a stream of tasks that no specification names has no features')
  const alpha = await w.read('/api/architecture/spec?stream=alpha')
  assert.deepEqual([alpha.totals.features, alpha.totals.usecases, alpha.totals.none], [1, 1, 1])
  assert.deepEqual((await w.read('/api/architecture/spec?stream=nope')).totals.usecases, 0)
  const plain = await w.read('/api/architecture/spec')
  assert.equal(plain.totals.features, 3)
  assert.equal(plain.features.find((f) => f.feature === 'gamma').stream, undefined, 'a feature with no stream carries no such field')
})

test('/api/architecture keeps the roadmap items of the stream; an item with no feature belongs to none', async (t) => {
  const w = await world(t)
  if (!w) return
  const items = async (query) => (await w.read(`/api/architecture${query}`)).tasks.map((task) => task.id)
  assert.deepEqual(await items(''), ['a', 'b', 'c'])
  assert.deepEqual(await items('?stream=alpha'), ['a'])
  assert.deepEqual(await items('?stream=only-spec'), ['b'])
  assert.deepEqual(await items('?stream=none'), ['c'])
  assert.deepEqual(await items('?stream=beta'), [])
  const alpha = await w.read('/api/architecture?stream=alpha')
  assert.deepEqual([alpha.stream, alpha.progress, alpha.roadmap.tasks, alpha.stages], ['alpha', { done: 0, total: 1 }, 1, { pending: 1 }])
  const plain = await w.read('/api/architecture')
  assert.equal('stream' in plain, false, 'without the parameter the answer is what it was')
  assert.deepEqual([plain.progress, plain.roadmap.tasks], [{ done: 0, total: 3 }, 3])
})

test('a malformed or repeated stream is refused on the five tabs; the other screens ignore it', async (t) => {
  const w = await world(t)
  if (!w) return
  for (const path of ['/api/overview', '/api/tasks', '/api/waiting', '/api/architecture', '/api/architecture/spec']) {
    for (const query of ['?stream=Bad_Name', '?stream=a&stream=b', `?stream=${'x'.repeat(33)}`]) {
      const response = await get(w.started, `${path}${query}`, { token: TOKEN })
      assert.equal(response.status, 400, `${path}${query}`)
    }
  }
  assert.equal((await get(w.started, '/api/roster?stream=Bad_Name', { token: TOKEN })).status, 200)
})

test('a specification may name a stream, in the same format as a task; anything else is refused', () => {
  const dir = pipeline()
  const ctx = arch.open(dir)
  const read = () => spec.readSpecs(ctx).find((s) => s.feature === 'gamma')
  const rewrite = (stream) => writeFileSync(join(dir, 'docs', 'spec', 'gamma.json'), JSON.stringify({ feature: 'gamma', title: 'G', paths: ['src/a.js'], rules: [], usecases: [], ...(stream === undefined ? {} : { stream }) }))
  rewrite('new-app')
  assert.equal(read().data.stream, 'new-app')
  rewrite()
  assert.equal(read().data.stream, undefined, 'the field is optional')
  for (const bad of ['none', 'Upper', 'under_score', '', 7, 'x'.repeat(33)]) {
    rewrite(bad)
    assert.match(read().error, /"stream" is a short label/, `stream ${JSON.stringify(bad)}`)
  }
})

test('the page has the stream filter under the project filter, and the tabs send the stream and only they', () => {
  const html = readFileSync(join(PUBLIC, 'index.html'), 'utf8')
  const script = readFileSync(join(PUBLIC, 'app.js'), 'utf8')
  assert.ok(html.indexOf('id="project-switch"') > 0 && html.indexOf('id="stream-switch"') > html.indexOf('id="project-switch"'), '#stream-switch sits under #project-switch')
  assert.match(script, /drawStreamSwitch\(\)\s*\n/, 'the filter is drawn on load')
  assert.match(script, /api\('\/api\/streams'\)/, 'its list comes from /api/streams')
  const paths = /const STREAM_PATHS = new Set\(\[([^\]]*)\]\)/.exec(script)[1].match(/'[^']+'/g).map((p) => p.slice(1, -1)).sort()
  assert.deepEqual(paths, ['/api/architecture', '/api/architecture/spec', '/api/overview', '/api/tasks', '/api/waiting'])
  assert.match(script, /url\.search = ''[\s\S]{0,200}searchParams\.set\('project'/, 'choosing a project drops the stream: the address is rebuilt from nothing')
  assert.match(script, /searchParams\.set\('stream', event\.target\.value\)[\s\S]{0,200}location\.assign\(url\.pathname \+ url\.search \+ location\.hash\)/, 'choosing a stream keeps the project, the token and the tab')
  assert.doesNotMatch(script, /Фильтр задач по потоку/, 'the chip row of streams on the Tasks tab is gone: the header filter replaces it')
  const tabs = /const STREAM_TABS = new Set\(\[([^\]]*)\]\)/.exec(script)[1].match(/'[^']+'/g).map((p) => p.slice(1, -1)).sort()
  assert.deepEqual(tabs, ['Архитектура', 'Задачи', 'Обзор', 'Сценарии', 'Ждёт вас'].sort())
})
