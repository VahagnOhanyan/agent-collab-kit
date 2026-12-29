// A run owns its whole process tree (runs.mjs, rule 6).
//
// 08.11.2026 a `node --test --test-concurrency=8` outlived the session that
// started it by a day at full CPU: killing only the direct child leaves its
// workers running. These tests start a parent that starts a grandchild and
// check the grandchild is gone once the run is recorded — on a timeout, after a
// normal exit while it still holds the output pipes, and after a normal exit
// with the pipes closed. POSIX only: Windows kills the tree with taskkill /T.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { apis, sandbox, writeFixtureConfig } from './helpers.mjs'

const posixOnly = { skip: process.platform === 'win32' && 'platform: process groups are POSIX; Windows uses taskkill /T', timeout: 60_000 }

const TREE = `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const [mode, pidFile] = process.argv.slice(2)
const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: mode === 'holds-pipes' ? 'inherit' : 'ignore' })
writeFileSync(pidFile, String(kid.pid))
console.log('parent started a grandchild')
if (mode === 'hangs') setInterval(() => {}, 1000)
else process.exit(0)
`

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function goneWithin(pid, ms) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (!alive(pid)) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return !alive(pid)
}

async function runTree(mode, { timeout_seconds }) {
  const sbx = sandbox()
  writeFileSync(join(sbx.root, 'scripts', 'tree.mjs'), TREE)
  const pidFile = join(sbx.base, `grandchild-${mode}.pid`)
  const runner = { summary: `tree ${mode}`, cwd: '.', command: [process.execPath, 'scripts/tree.mjs', mode, pidFile], timeout_seconds, parse: 'exit_code' }
  const configDir = writeFixtureConfig(join(sbx.base, `cfg-${mode}`), { runners: { runners: { tree: runner } } })
  const { claude } = apis(sbx, { configDir })
  const run = await claude.startRun({ runner: 'tree', wait_seconds: 30 })
  const pid = Number(readFileSync(pidFile, 'utf8'))
  return { sbx, run, pid }
}

function cleanup({ sbx, pid }) {
  // Never leave the grandchild behind, whatever the assertion said.
  try {
    process.kill(pid, 'SIGKILL')
  } catch {}
  sbx.cleanup()
}

// Mutating the timeout back to child.kill alone does not turn this red on POSIX, and
// that is by design: the direct child's `exit` handler kills the rest of the group,
// so the timeout's own target is a second point of the same rule. The test guards
// the outcome (no grandchild after a timeout), whichever of the two delivers it.
test('a timed-out run kills the grandchild too, not only its direct child', posixOnly, async () => {
  const ctx = await runTree('hangs', { timeout_seconds: 2 })
  try {
    assert.equal(ctx.run.status, 'timeout')
    assert.ok(await goneWithin(ctx.pid, 3000), `grandchild ${ctx.pid} outlived the timed-out run`)
  } finally {
    cleanup(ctx)
  }
})

test('a run whose child exits while a grandchild holds the pipes ends, and the grandchild with it', posixOnly, async () => {
  const ctx = await runTree('holds-pipes', { timeout_seconds: 20 })
  try {
    assert.equal(ctx.run.status, 'passed', 'the run is recorded when its direct child exits, not at the timeout')
    assert.match(ctx.run.log_tail, /parent started a grandchild/, 'the output is kept')
    assert.ok(await goneWithin(ctx.pid, 3000), `grandchild ${ctx.pid} outlived the run`)
  } finally {
    cleanup(ctx)
  }
})

test('a grandchild that closed its pipes does not outlive the run either', posixOnly, async () => {
  const ctx = await runTree('detached-pipes', { timeout_seconds: 20 })
  try {
    assert.equal(ctx.run.status, 'passed')
    assert.ok(await goneWithin(ctx.pid, 3000), `grandchild ${ctx.pid} outlived the run`)
  } finally {
    cleanup(ctx)
  }
})

test('a runner never inherits the machine lock: APPLE_LOCK_* is not passed on', { timeout: 60_000 }, async () => {
  const sbx = sandbox()
  const saved = { held: process.env.APPLE_LOCK_HELD, file: process.env.APPLE_LOCK_FILE }
  process.env.APPLE_LOCK_HELD = '1'
  process.env.APPLE_LOCK_FILE = '/tmp/another.lock'
  try {
    writeFileSync(join(sbx.root, 'scripts', 'env.mjs'), "console.log('HELD=' + (process.env.APPLE_LOCK_HELD ?? '-') + ' FILE=' + (process.env.APPLE_LOCK_FILE ?? '-'))")
    const runner = { summary: 'env', cwd: '.', command: [process.execPath, 'scripts/env.mjs'], timeout_seconds: 20, parse: 'exit_code' }
    const configDir = writeFixtureConfig(join(sbx.base, 'cfg-env'), { runners: { runners: { env: runner } } })
    const { claude } = apis(sbx, { configDir })
    const run = await claude.startRun({ runner: 'env', wait_seconds: 30 })
    assert.equal(run.status, 'passed')
    assert.match(run.log_tail, /HELD=- FILE=-/)
  } finally {
    for (const [key, value] of [['APPLE_LOCK_HELD', saved.held], ['APPLE_LOCK_FILE', saved.file]]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    sbx.cleanup()
  }
})
