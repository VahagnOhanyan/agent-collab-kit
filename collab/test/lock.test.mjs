// The load-bearing test of this layer.
//
// If the mutex does not hold across processes, every claim, every version bump
// and every audit line above it is unsound, so this is the first thing that has
// to be green and the first thing to look at when something is mysterious.
//
// The negative control is built in: the same workers without a lock lose
// updates on this machine every time. A concurrency test that would pass with
// the protection removed is not testing the protection.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { acquireSync, breakStale, isStale, lockIdentity, readOwner, releaseSync, removeIfSame, trackedLockPaths, withLock } from '../src/lock.mjs'
import { CODES } from '../src/errors.mjs'
import { removeTree } from './helpers.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKER = join(HERE, 'fixtures', 'lock-worker.mjs')

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'collab-lock-'))
  return { dir, lock: join(dir, 'store.lock'), counter: join(dir, 'counter') }
}

const runWorkers = (count, args) =>
  Promise.all(
    Array.from({ length: count }, () => {
      const child = spawn(process.execPath, [WORKER, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', (d) => {
        stderr += d
      })
      return new Promise((resolve, reject) => {
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}: ${stderr}`))))
      })
    })
  )

test('six real processes serialise: no update is lost', async () => {
  const { dir, lock, counter } = scratch()
  writeFileSync(counter, '0')
  try {
    await runWorkers(6, [lock, counter, '40'])
    assert.equal(readFileSync(counter, 'utf8').trim(), '240', 'every one of 6x40 increments must survive')
    assert.equal(existsSync(lock), false, 'the lock file is removed on release')
  } finally {
    removeTree(dir)
  }
})

test('negative control: the same workload without the lock does lose updates', async () => {
  // Proves the assertion above can fail. If this test ever goes green with
  // '240', the first test has stopped testing anything.
  const { dir, counter } = scratch()
  writeFileSync(counter, '0')
  const unlocked = join(dir, 'unlocked-worker.mjs')
  writeFileSync(
    unlocked,
    [
      "import { readFileSync, writeFileSync } from 'node:fs'",
      'const [file, n] = process.argv.slice(2)',
      'const sleep = (ms) => new Promise((r) => setTimeout(r, ms))',
      'for (let i = 0; i < Number(n); i += 1) {',
      "  const c = Number(readFileSync(file, 'utf8').trim())",
      '  await sleep(1)',
      '  writeFileSync(file, String(c + 1))',
      '}'
    ].join('\n')
  )
  try {
    await Promise.all(
      Array.from({ length: 6 }, () =>
        new Promise((resolve) => {
          spawn(process.execPath, [unlocked, counter, '40'], { stdio: 'ignore' }).on('exit', resolve)
        })
      )
    )
    const got = Number(readFileSync(counter, 'utf8').trim())
    assert.ok(got < 240, `expected lost updates without a lock, got the perfect ${got}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a killed holder leaves a stale lock that the next process breaks', async () => {
  const { dir, lock, counter } = scratch()
  writeFileSync(counter, '0')
  try {
    // Forge a lock owned by a pid that is certainly gone.
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
    const deadPid = dead.pid
    writeFileSync(
      lock,
      JSON.stringify({ pid: deadPid, host: (await import('node:os')).hostname(), agent: 'ghost', token: 'abc', acquired_at: new Date().toISOString() })
    )
    assert.equal(existsSync(lock), true)

    // staleMs is generous here: the break must come from pid liveness, not from age.
    await withLock(lock, async () => writeFileSync(counter, '1'), { staleMs: 60_000, timeoutMs: 5_000 })
    assert.equal(readFileSync(counter, 'utf8').trim(), '1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A lock of a process that died: pid above the default ceiling, this host.
function plantDead(lock, token = 'dead00') {
  writeFileSync(lock, JSON.stringify({ pid: 4194303, host: hostname(), agent: 'ghost', token, acquired_at: new Date().toISOString() }))
}

test('a breaker removes only the lock it judged stale, never the fresh one that replaced it', () => {
  // The interleaving that put two processes inside at once: P2 judges the dead lock stale and is preempted; P1
  // breaks it and takes a fresh lock; P2 wakes up and breaks "the stale lock" — which is P1's by now.
  const { dir, lock } = scratch()
  try {
    plantDead(lock)
    const judgedByP2 = lockIdentity(lock)
    assert.equal(typeof judgedByP2, 'string')

    assert.equal(acquireSync(lock, { agentId: 'p1' }).brokeStale?.agent, 'ghost', 'P1 breaks the dead lock')
    const p1 = acquireSync(lock, { agentId: 'p1' })
    assert.equal(p1.acquired, true, 'and takes a fresh one')

    assert.equal(breakStale(lock, judgedByP2, 30_000), false, 'P2 must see that the lock is no longer the one it judged')
    assert.equal(readOwner(lock)?.token, p1.token, "P1's lock is still in place")
    const p3 = acquireSync(lock, { agentId: 'p3' })
    assert.equal(p3.acquired, false, 'so nobody else gets in while P1 is inside')
    assert.equal(p3.holder?.agent, 'p1')
    releaseSync(p1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('positive control: the lock that was judged stale is the one that gets broken', () => {
  const { dir, lock } = scratch()
  try {
    plantDead(lock)
    assert.equal(breakStale(lock, lockIdentity(lock), 30_000), true)
    assert.equal(existsSync(lock), false)
    assert.equal(existsSync(`${lock}.breaking`), false, 'the breaker leaves nothing behind')
    assert.equal(lockIdentity(lock), null, 'no lock, no identity')
    assert.equal(breakStale(lock, 'anything', 30_000), false, 'and nothing to break')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('breakers take turns: while one is at work the other backs off, and a breaker that died is cleared', () => {
  const { dir, lock } = scratch()
  try {
    plantDead(lock)
    // another process is breaking right now
    writeFileSync(`${lock}.breaking`, '')
    const waiting = acquireSync(lock, { agentId: 'p2' })
    assert.equal(waiting.acquired, false)
    assert.equal(readOwner(lock)?.agent, 'ghost', 'the stale lock is left to the breaker at work')
    assert.equal(existsSync(`${lock}.breaking`), true, "a fresh breaker file is somebody's turn, not garbage")

    // A turn a few seconds old is still somebody's: a breaker that is alive and slow must not lose it, or it would
    // go on to move a fresh lock aside. The measure is the lock's own — staleMs.
    const recent = new Date(Date.now() - 5_000)
    utimesSync(`${lock}.breaking`, recent, recent)
    acquireSync(lock, { agentId: 'p2' })
    assert.equal(existsSync(`${lock}.breaking`), true, 'five seconds is not dead')
    assert.equal(readOwner(lock)?.agent, 'ghost')

    // that breaker died: its turn is older than staleMs
    const long = new Date(Date.now() - 120_000)
    utimesSync(`${lock}.breaking`, long, long)
    acquireSync(lock, { agentId: 'p2' }) // clears the dead breaker
    assert.equal(existsSync(`${lock}.breaking`), false)
    acquireSync(lock, { agentId: 'p2' }) // breaks the stale lock
    const mine = acquireSync(lock, { agentId: 'p2' })
    assert.equal(mine.acquired, true)
    releaseSync(mine)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a file that is not the one judged is put back, never destroyed — also where hard links do not work', () => {
  const { dir, lock } = scratch()
  const leftovers = () => readdirSync(dir).filter((name) => name !== 'store.lock')
  try {
    // the one that was judged: removed, nothing left beside it
    writeFileSync(lock, 'stale')
    assert.equal(removeIfSame(lock, () => true), true)
    assert.equal(existsSync(lock), false)
    assert.deepEqual(leftovers(), [])

    // somebody's live file: back under its name, same content
    writeFileSync(lock, 'live')
    assert.equal(removeIfSame(lock, () => false), false)
    assert.equal(readFileSync(lock, 'utf8'), 'live')
    assert.deepEqual(leftovers(), [])

    // a look that fails is not a verdict
    assert.equal(removeIfSame(lock, () => { throw new Error('unreadable') }), false)
    assert.equal(readFileSync(lock, 'utf8'), 'live')

    // a file system without hard links: the live file used to be destroyed here
    const realLink = fs.linkSync
    fs.linkSync = () => { throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' }) }
    syncBuiltinESMExports()
    try {
      assert.equal(removeIfSame(lock, () => false), false)
    } finally {
      fs.linkSync = realLink
      syncBuiltinESMExports()
    }
    assert.equal(readFileSync(lock, 'utf8'), 'live', 'put back by name')
    assert.deepEqual(leftovers(), [])

    // its name was taken while it was aside: the newcomer's file is not touched
    assert.equal(removeIfSame(lock, () => { writeFileSync(lock, 'newcomer'); return false }), false)
    assert.equal(readFileSync(lock, 'utf8'), 'newcomer')
    assert.deepEqual(leftovers(), [])

    // nothing there: nothing to do
    rmSync(lock)
    assert.equal(removeIfSame(lock, () => true), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The claim itself, on real processes: after a holder died, several waiters look at its lock in the same instant.
// Before the break became "remove that one file, in turn", two of them were inside together in half of such rounds.
const RACER = join(HERE, 'fixtures', 'lock-race-worker.mjs')

async function raceForDeadLock(dir, contenders, { deadTurn = false } = {}) {
  const lock = join(dir, 'store.lock')
  plantDead(lock)
  if (deadTurn) {
    // a breaker died while holding the turn
    writeFileSync(`${lock}.breaking`, '')
    const long = new Date(Date.now() - 120_000)
    utimesSync(`${lock}.breaking`, long, long)
  }
  const exits = Array.from({ length: contenders }, (_, id) => {
    const child = spawn(process.execPath, [RACER, lock, dir, String(id)], { stdio: 'ignore' })
    return new Promise((resolve) => child.on('exit', (code) => resolve(code)))
  })
  while (!Array.from({ length: contenders }, (_, id) => existsSync(join(dir, `ready-${id}`))).every(Boolean)) await new Promise((r) => setTimeout(r, 5))
  writeFileSync(join(dir, 'go'), '')
  return Promise.all(exits)
}

test('six real processes meeting a dead holder\'s lock at one instant: never two inside', { timeout: 120_000 }, async () => {
  for (let round = 0; round < 12; round += 1) {
    const dir = mkdtempSync(join(tmpdir(), 'collab-lock-race-'))
    try {
      const codes = await raceForDeadLock(dir, 6, { deadTurn: round % 2 === 1 })
      assert.deepEqual(codes, [0, 0, 0, 0, 0, 0], `round ${round}: exit 3 is a process that found another one inside`)
      assert.equal(existsSync(join(dir, 'store.lock')), false, 'the lock is released')
      // After a breaker that died holding the turn, a turn may stay behind for a moment: one waiter looked at the
      // dead turn, another cleared it, a third took a fresh one, and the first — acting on what it saw — moved the
      // fresh turn aside and put it back after its owner had finished. It is nobody's and is cleared once it is
      // staleMs old; what matters above — never two inside — holds on this path too.
      if (round % 2 === 0) assert.equal(existsSync(join(dir, 'store.lock.breaking')), false, `round ${round}: no turn is left behind`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('a live holder is waited for, not broken', async () => {
  const { dir, lock } = scratch()
  try {
    const handle = acquireSync(lock, { agentId: 'holder' })
    assert.equal(handle.acquired, true)
    const owner = readOwner(lock)
    assert.equal(owner.pid, process.pid)
    assert.equal(owner.agent, 'holder')

    // A second acquire in the same process must NOT take it and must NOT break it.
    const second = acquireSync(lock, { agentId: 'other' })
    assert.equal(second.acquired, false)
    assert.equal(second.retry, true)
    assert.equal(second.brokeStale, undefined, 'a lock held by a live pid is never broken')
    releaseSync(handle)
    assert.equal(existsSync(lock), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the metadata window is treated as held, not as stale', () => {
  // An empty lock file younger than staleMs is a lock mid-creation. Judging it
  // stale would break a lock that was taken microseconds ago.
  const now = 1_000_000
  assert.equal(isStale({ empty: true }, now - 100, now, 30_000), false)
  assert.equal(isStale(null, now - 100, now, 30_000), false)
  // Old enough, and it is stale whatever its content says.
  assert.equal(isStale({ empty: true }, now - 60_000, now, 30_000), true)
  // Even a lock whose owner pid is this very process — certainly alive — is
  // stale once it is older than staleMs. That is the wedged-holder case.
  assert.equal(isStale({ pid: process.pid }, now - 60_000, now, 30_000), true)
  assert.equal(isStale({ pid: process.pid }, now - 100, now, 30_000), false)
})

test('a lock held by a live process on another host is not broken by pid probing', () => {
  // We cannot ask another machine whether its pid 1 is alive, so only age may
  // break such a lock. process.pid here is certainly alive locally, which is
  // what makes this a real check rather than a tautology.
  const now = 1_000_000
  const foreign = { pid: 999_999, host: 'some-other-machine' }
  assert.equal(isStale(foreign, now - 100, now, 30_000), false)
  assert.equal(isStale(foreign, now - 60_000, now, 30_000), true)
})

test('a timeout against a genuinely held lock throws LOCK_TIMEOUT with the holder', async () => {
  const { dir, lock, counter } = scratch()
  writeFileSync(counter, '0')
  try {
    // Hold the lock from a CHILD process so the in-process queue cannot help.
    const holder = spawn(process.execPath, [WORKER, lock, counter, '1', '1500'], { stdio: 'ignore' })
    // Wait until the child really holds the lock: a fixed pause was not enough on a loaded machine, and then
    // this process took the lock itself and no timeout happened.
    for (let waited = 0; readOwner(lock)?.pid !== holder.pid && waited < 20_000; waited += 20) await new Promise((r) => setTimeout(r, 20))
    assert.equal(readOwner(lock)?.pid, holder.pid, 'the child holds the lock')

    let error = null
    try {
      await withLock(lock, async () => {}, { timeoutMs: 200, staleMs: 60_000 })
    } catch (e) {
      error = e
    }
    assert.ok(error, 'expected a timeout while a child holds the lock')
    assert.equal(error.code, CODES.LOCK_TIMEOUT)
    assert.match(error.message, /held by worker-\d+/)

    await new Promise((r) => holder.on('exit', r))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('two callers inside one process queue instead of racing', async () => {
  const { dir, lock } = scratch()
  const order = []
  try {
    await Promise.all([
      withLock(lock, async () => {
        order.push('a-in')
        await new Promise((r) => setTimeout(r, 30))
        order.push('a-out')
      }),
      withLock(lock, async () => {
        order.push('b-in')
        order.push('b-out')
      })
    ])
    // Whoever goes first, the sections must not interleave.
    assert.deepEqual(order.slice(0, 2), order[0] === 'a-in' ? ['a-in', 'a-out'] : ['b-in', 'b-out'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The queue is a promise chain in a Map, and the key has to be deleted by whoever
// queued last — otherwise every state root this process ever writes leaves behind
// a settled promise and a closure for good. The bug it guards: the map held
// `previous.then(() => mine)` while the cleanup compared `mine`, so the two were
// never the same object and the delete never ran.

test('the in-process queue forgets a path once its last waiter is done', async () => {
  const { dir, lock } = scratch()
  try {
    let insideQueue = false
    await withLock(lock, async () => {
      insideQueue = trackedLockPaths().includes(lock)
    })
    assert.equal(insideQueue, true, 'the path is tracked while a section runs, so the check below is not vacuous')
    assert.equal(trackedLockPaths().includes(lock), false, 'a finished waiter must not leave its key behind')
    // A second round over the same path, then over fresh ones: the map must not
    // grow an entry per use either.
    for (let i = 0; i < 3; i += 1) await withLock(lock, async () => i)
    for (let i = 0; i < 5; i += 1) await withLock(join(dir, `other-${i}.lock`), async () => i)
    assert.deepEqual(trackedLockPaths(), [], 'nothing stays tracked once every section has returned')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a section that throws releases the key and does not poison the queue', async () => {
  const { dir, lock } = scratch()
  try {
    await assert.rejects(withLock(lock, async () => {
      throw new Error('the write failed')
    }), /the write failed/)
    assert.equal(trackedLockPaths().includes(lock), false, 'a rejected section still leaves the queue')

    // The next caller must not queue behind a promise nobody will ever resolve —
    // and must not be refused as if the lock were still held.
    assert.equal(await withLock(lock, async () => 'after the failure'), 'after the failure')
    assert.equal(trackedLockPaths().includes(lock), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an early waiter does not drop the waiters queued behind it', async () => {
  // The cleanup compares the stored promise with its own, so a waiter that is not
  // last must leave the key alone. If it deleted instead, the caller after it would
  // start from an empty queue and two sections would overlap.
  const { dir, lock } = scratch()
  const order = []
  const section = (name, holdMs) =>
    withLock(lock, async () => {
      order.push(`${name}-in`)
      await new Promise((r) => setTimeout(r, holdMs))
      order.push(`${name}-out`)
    })
  try {
    await Promise.all([section('a', 40), section('b', 20), section('c', 0)])
    assert.deepEqual(order, ['a-in', 'a-out', 'b-in', 'b-out', 'c-in', 'c-out'], 'three sections, no overlap, in order')
    assert.deepEqual(trackedLockPaths(), [], 'the last waiter is the one that clears the key')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
