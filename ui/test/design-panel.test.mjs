// The design panel in the owner panel: the "Проектирование" screen reads the design-first protocol and writes
// nothing; the "Панель проектирования" screen writes the machine's panel settings — only the fixed settings, only
// over what the owner was shown, with one step of undo — and never the project's registry.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'

import * as design from '../../architecture/arch-design.mjs'
import { tempDir } from '../../collab/test/helpers.mjs'
import { startPanel } from '../server.mjs'
import { inertApi } from '../test-helpers.mjs'

const TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef'

async function panel(t, options) {
  let started
  try {
    started = await startPanel({ token: TOKEN, apiFactory: inertApi, allowWrite: true, ...options })
  } catch (error) {
    if (error?.code !== 'EPERM') throw error
    t.skip(`sandbox refused 127.0.0.1 listen: ${error.message}`)
    return null
  }
  t.after(() => started.close())
  return started
}
function send(started, method, path, body, over = {}) {
  const { port } = new URL(started.url)
  const payload = method === 'GET' || method === 'HEAD' ? '' : JSON.stringify(body ?? {})
  const headers = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-panel-token': TOKEN, 'content-length': Buffer.byteLength(payload), ...over }
  for (const key of Object.keys(headers)) if (headers[key] === undefined) delete headers[key]
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: Number(port), method, path, headers }, (res) => {
      let text = ''
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(text) } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}
// A repository with one MEDIUM design under a config whose panel is on from MEDIUM; the project gives no panel
// settings of its own unless asked.
function repoWithDesign({ projectPanel = null } = {}) {
  const dir = tempDir('panel-design-')
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: dir, encoding: 'utf8' }).status, 0, args.join(' '))
  mkdirSync(join(dir, 'src', 'core'), { recursive: true })
  mkdirSync(join(dir, 'src', 'ui'), { recursive: true })
  writeFileSync(join(dir, 'src', 'core', 'a.js'), 'export const a = 1\n')
  writeFileSync(join(dir, 'src', 'ui', 'b.js'), 'export const b = 1\n')
  git('init', '-q', '-b', 'main')
  git('-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'add', '-A')
  git('-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-q', '-m', 'init')
  const aux = tempDir('panel-design-aux-')
  const cfg = join(aux, 'architecture.json')
  writeFileSync(cfg, JSON.stringify({ design: { modules: { core: ['src/core/**'], ui: ['src/ui/**'] }, panel: projectPanel || { threshold: 'off', optional: { ux: false, security: false, platform: false } } } }))
  design.init(dir, { configPath: cfg })
  design.classify(design.open(dir, 'd1'), { title: 'a cross-module change', files: ['src/core/a.js', 'src/ui/b.js'], panel: true, competences: { product: { need: true, why: 'what the person keeps' }, analysis: { need: true, why: 'the rules of the change' }, architecture: { need: true, why: 'core and ui boundary' }, testing: { need: true, why: 'how it is proven' }, ux: { need: true, why: 'a new state on screen' } } }, { task: 'tsk_1' })
  return { dir, cfg }
}
const tree = (dir) => {
  const out = {}
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name)
      if (statSync(p).isDirectory()) walk(p)
      else out[p] = readFileSync(p, 'utf8')
    }
  }
  walk(dir)
  return out
}

test('the design screen shows every design with its panel, gate and next step, and writes nothing', async (t) => {
  const { dir } = repoWithDesign()
  const started = await panel(t, { cwd: dir, machineDir: tempDir('panel-machine-') })
  if (!started) return
  const stateDir = join(dir, '.git', 'architecture-pipeline')
  const before = tree(stateDir)
  const r = await send(started, 'GET', '/api/design')
  assert.equal(r.status, 200)
  const d = r.json.designs[0]
  assert.equal(d.id, 'd1')
  assert.equal(d.stage, 'requirements')
  assert.ok(d.panel.plan.seats.some((s) => s.role === 'ux_specialist'))
  assert.equal(d.panel.plan.competences.ux.why, 'a new state on screen')
  assert.equal(d.panel.plan.seats.find((x) => x.role === 'ux_specialist').why_here, 'a new state on screen')
  assert.equal(d.panel.plan.approve, 'design panel-approve d1', 'the screen says the seats wait for the owner')
  assert.ok(d.gate.some((c) => c.criterion === 'panel' && !c.pass))
  assert.equal((await send(started, 'HEAD', '/api/design')).status, 200)
  assert.deepEqual(tree(stateDir), before, 'reading the screen wrote nothing — no state, no event, no brief')
  // No repository: the screen says so instead of failing.
  const bare = await panel(t, { cwd: tempDir('panel-nothing-'), machineDir: tempDir('panel-machine-') })
  const none = await send(bare, 'GET', '/api/design')
  assert.equal(none.status, 200)
  assert.equal(none.json.initialised, false)
})

test('the panel settings are written only as settings, only over what was shown, only with the token, and undone one step', async (t) => {
  const { dir, cfg } = repoWithDesign({ projectPanel: { final_reviewer: 'codex' } })
  const machineDir = tempDir('panel-machine-')
  const started = await panel(t, { cwd: dir, machineDir })
  if (!started) return
  const file = join(machineDir, 'design-panel.json')
  const projectBefore = readFileSync(cfg, 'utf8')
  const shown = (await send(started, 'GET', '/api/design-panel')).json
  assert.equal(shown.expect, 'absent')
  assert.equal(shown.effective.sources.final_reviewer, 'project', 'the project\'s own value is shown as the project\'s')
  const settings = { threshold: 'MEDIUM', optional: { ux: true }, models: { system_architect: 'opus' }, final_reviewer: 'codex' }
  // The guards of every write.
  assert.equal((await send(started, 'POST', '/api/design-panel/apply', { settings, expect: shown.expect }, { 'x-panel-token': 'wrong' })).status, 403)
  assert.equal((await send(started, 'POST', '/api/design-panel/apply', { settings, expect: shown.expect }, { 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await send(started, 'POST', '/api/design-panel/apply', { settings, expect: shown.expect, path: '/etc/x' })).status, 400, 'nothing but the settings and the fingerprint')
  // Only the settings, each one checked by the engine's own validator; an always-on competence is not optional.
  assert.equal((await send(started, 'POST', '/api/design-panel/apply', { settings: { ...settings, argv: ['rm'] }, expect: shown.expect })).status, 409)
  assert.equal((await send(started, 'POST', '/api/design-panel/apply', { settings: { optional: { architecture: false } }, expect: shown.expect })).status, 409)
  assert.equal((await send(started, 'POST', '/api/design-panel/apply', { settings: { models: { system_architect: '$(rm -rf ~)' } }, expect: shown.expect })).status, 409)
  assert.equal(existsSync(file), false, 'nothing refused was written')
  // Written over what was shown.
  const saved = await send(started, 'POST', '/api/design-panel/apply', { settings, expect: shown.expect })
  assert.equal(saved.status, 200, JSON.stringify(saved.json))
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), settings)
  assert.equal(readFileSync(cfg, 'utf8'), projectBefore, 'the project\'s registry file is not touched')
  // A write over a stale view is refused.
  assert.equal((await send(started, 'POST', '/api/design-panel/apply', { settings: { threshold: 'HIGH' }, expect: shown.expect })).status, 409)
  // The engine reads what the panel wrote — the effective settings say so.
  const now = (await send(started, 'GET', '/api/design-panel')).json
  assert.equal(now.effective.threshold, 'MEDIUM')
  assert.equal(now.effective.sources.threshold, 'machine')
  assert.equal(now.can_revert, true)
  // One step back: there was no file, and there is none again.
  assert.equal((await send(started, 'POST', '/api/design-panel/revert', { expect: now.expect })).status, 200)
  assert.equal(existsSync(file), false)
  assert.equal((await send(started, 'POST', '/api/design-panel/revert', { expect: 'absent' })).status, 409, 'nothing more to undo')
  // A link is not written through.
  const target = join(tempDir('panel-elsewhere-'), 'x.json')
  writeFileSync(target, '{}')
  symlinkSync(target, file)
  const linkShown = (await send(started, 'GET', '/api/design-panel')).json
  assert.equal((await send(started, 'POST', '/api/design-panel/apply', { settings, expect: linkShown.expect })).status, 409)
  assert.equal(readFileSync(target, 'utf8'), '{}')
  // A panel started without the right to write refuses.
  const ro = await panel(t, { cwd: dir, machineDir: tempDir('panel-machine-'), allowWrite: false })
  assert.equal((await send(ro, 'POST', '/api/design-panel/apply', { settings, expect: 'absent' })).status, 403)
})

test('undo holds only for the panel\'s own last write; a failed write keeps everything; the engine reads what was written', async (t) => {
  const { dir } = repoWithDesign({ projectPanel: { final_reviewer: 'codex' } })
  const machineDir = tempDir('panel-machine-')
  const started = await panel(t, { cwd: dir, machineDir })
  if (!started) return
  const file = join(machineDir, 'design-panel.json')
  const shown = (await send(started, 'GET', '/api/design-panel')).json
  const settings = { threshold: 'MEDIUM', optional: {}, models: {}, final_reviewer: 'codex' }
  assert.equal((await send(started, 'POST', '/api/design-panel/apply', { settings, expect: shown.expect })).status, 200)
  // The engine, opened over the same machine settings, reads what the panel wrote: a MEDIUM design gets a panel.
  const ctx = design.open(dir, 'm2', { machineDir })
  assert.equal(ctx.config.panel.threshold, 'MEDIUM')
  // A copy doctored into other valid settings is not an undo.
  writeFileSync(`${file}.prev`, JSON.stringify({ threshold: 'off' }))
  const doctored = (await send(started, 'GET', '/api/design-panel')).json
  assert.equal(doctored.can_revert, false)
  assert.equal((await send(started, 'POST', '/api/design-panel/revert', { expect: doctored.expect })).status, 409)
  // An edit by hand after the panel's write, then a fresh page: undo would overwrite it, so there is none.
  const again = (await send(started, 'POST', '/api/design-panel/apply', { settings: { ...settings, threshold: 'HIGH' }, expect: doctored.expect })).json
  writeFileSync(file, JSON.stringify({ threshold: 'off' }))
  const fresh = (await send(started, 'GET', '/api/design-panel')).json
  assert.notEqual(fresh.expect, again.expect)
  assert.equal(fresh.can_revert, false)
  assert.equal((await send(started, 'POST', '/api/design-panel/revert', { expect: fresh.expect })).status, 409)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { threshold: 'off' }, 'the hand edit stands')
  // A write that cannot complete changes nothing — neither the settings nor what undo would restore.
  const before = { file: readFileSync(file, 'utf8'), prev: readFileSync(`${file}.prev`, 'utf8') }
  chmodSync(machineDir, 0o500)
  t.after(() => chmodSync(machineDir, 0o700))
  const failed = await send(started, 'POST', '/api/design-panel/apply', { settings, expect: fresh.expect })
  chmodSync(machineDir, 0o700)
  assert.equal(failed.status, 409)
  assert.deepEqual({ file: readFileSync(file, 'utf8'), prev: readFileSync(`${file}.prev`, 'utf8') }, before)
  assert.deepEqual(readdirSync(machineDir).filter((n) => n.endsWith('.tmp')), [], 'no staging file is left behind')
  // A file that is not an object of settings: the screen still opens, says so, and offers an empty form.
  writeFileSync(file, 'null')
  const broken = (await send(started, 'GET', '/api/design-panel')).json
  assert.match(broken.machine_problem, /not an object/)
  assert.deepEqual(broken.machine, {})
})

test('a design bound to a task says when its journal cannot be read', async (t) => {
  const { dir } = repoWithDesign()
  const broken = () => { throw new Error('the journal is bound to another path') }
  const started = await panel(t, { cwd: dir, machineDir: tempDir('panel-machine-'), apiFactory: broken })
  if (!started) return
  const d = (await send(started, 'GET', '/api/design')).json.designs[0]
  assert.match(d.journal_problem, /another path/)
})
