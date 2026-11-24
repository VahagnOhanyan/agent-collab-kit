// The cross-process write mutex. Everything in this layer that mutates state
// passes through here.
//
// WHY A FILE LOCK AND NOT SOMETHING CLEVERER
// Two or three OS processes on one laptop — a Claude Code session, a Codex
// session, the CLI — write the same directory. They share no memory, so the
// mutex has to be something the kernel arbitrates. open(2) with O_CREAT|O_EXCL
// ("wx") is exactly that: it either creates the file or fails EEXIST, and the
// decision is made in the kernel.
//
// WHY `wx` AND NOT mkdir
// mkdir is equally atomic, but a directory has nowhere to put the owner's pid,
// and breaking a stale one is rmSync(recursive), which is not atomic against a
// second process trying to break it at the same moment. With a file, the owner
// metadata is the content.
//
// BREAKING A STALE LOCK
// "This lock is stale" is a verdict about one particular lock file, and it ages:
// between the verdict and the removal another process may break that file and
// take a fresh lock under the same name. Removing "the lock" then removes the
// fresh one, and two processes are inside at once — six waiters after a crashed
// holder did exactly that in half of the runs (24.11.2026). So a breaker
//   1. takes its turn with a second wx file, `<lock>.breaking` — breakers are
//      serialised, a waiter that cannot take the turn simply waits;
//   2. under that turn reads the lock again and removes it only if it is still
//      the file it judged (inode, mtime and owner token);
//   3. never assumes ownership: after the break it must still win the wx create.
// A file — the lock under the turn, or a turn left by a breaker that died — is
// removed as that one file: moved to a name of its own, looked at there, and put
// back if it is not the one that was judged (removeIfSame).
// What is left is bounded, not solved. POSIX has no "delete this file if it is
// still that file", so each of these needs a third process to create a file of
// the same name inside the two or three system calls of a move-look-return:
//   - a holder that is alive but older than staleMs releases at the instant the
//     breaker has read its lock and not yet moved it — and the same for a breaker
//     that is alive but has held the turn longer than staleMs;
//   - a breaker dies holding the turn (a window of two system calls), and two
//     others clear that dead turn at the same moment.
// A breaker that died holding the turn stops every break until that turn is staleMs old, and a writer that waits
// longer than its timeout meanwhile gets LOCK_TIMEOUT and writes nothing; so does a turn that was put back after
// its owner had finished (the second case above) — it is nobody's and is cleared the same way. The delay is the
// price of not clearing the turn of a breaker that is alive and slow: that one would move a fresh lock aside.
//
// THE METADATA WINDOW
// Between open() and the write of the owner JSON there is an instant where the
// lock file exists and is empty. A reader that treated "unparseable" as "stale"
// would break a lock that was just taken. The rule that closes it is one line:
// an empty or unparseable lock file younger than staleMs is HELD, not stale.
//
// ONE LOCK, NOT ONE PER RECORD
// Critical sections here are sub-millisecond. Per-record locks would buy no
// measurable throughput and would cost a lock-ordering discipline, deadlock
// detection and a stale sweep per file — and would make a multi-record write
// (claim = task + agent + event) something that needs a protocol of its own.
//
// PID REUSE is bounded rather than solved: liveness is combined with an mtime
// ceiling, so a recycled pid can hold a lock falsely for at most staleMs.
// Reading process start times to disambiguate is real machinery for a
// two-agent laptop and is deliberately not here.

import { closeSync, fstatSync, linkSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync, futimesSync } from 'node:fs'
import { hostname } from 'node:os'
import { randomBytes } from 'node:crypto'
import { CODES, CollabError } from './errors.mjs'

export const DEFAULTS = Object.freeze({
  timeoutMs: 10_000,
  staleMs: 30_000,
  retryBaseMs: 5,
  retryMaxMs: 120
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function readOwner(lockPath) {
  try {
    const raw = readFileSync(lockPath, 'utf8')
    if (!raw.trim()) return { empty: true }
    return JSON.parse(raw)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    return { empty: true } // present but unreadable — treat as the write window
  }
}

// process.kill(pid, 0) is a real existence probe on Windows too (libuv routes
// it through OpenProcess), but the EPERM branch below encodes POSIX cross-user
// permission semantics that do not map cleanly onto Windows access-denied
// errors — kept as the conservative default (treat as alive, never steal a
// lock you're unsure about) on every platform. Whether Windows ever actually
// reaches this branch is for CI (windows-latest, lock.test.mjs's "killed
// holder"/"another host" cases) to settle, not something asserted here.
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists but belongs to another user. Alive.
    return error.code === 'EPERM'
  }
}

// Pure, so the decision can be tested without creating files.
export function isStale(owner, mtimeMs, now, staleMs) {
  const age = now - mtimeMs
  if (age > staleMs) return true // a wedged but living holder is still stale
  if (!owner || owner.empty) return false // the metadata window — held
  if (owner.host && owner.host !== hostname()) return false // cannot probe a foreign pid
  return !processAlive(owner.pid)
}

// Which lock file this is: a fresh lock taken under the same name is another file with another token.
const identityOf = (owner, stat) => `${stat.ino}:${stat.mtimeMs}:${owner?.token ?? ''}`

// The identity of the lock file at `lockPath` right now, or null when there is none.
export function lockIdentity(lockPath) {
  const owner = readOwner(lockPath)
  if (owner === null) return null
  try {
    return identityOf(owner, statSync(lockPath))
  } catch {
    return null
  }
}

// Removes the file at `path` only if it is the one `same` recognises. The file is first moved to a name of its
// own — rename(2) hands one particular file to exactly one caller — and looked at there. A file that turns out to
// be somebody's live one goes straight back under its name: link(2) will not replace a file that appeared meanwhile.
//
// Somebody's live file is never destroyed here. If it cannot be returned by a link (a file system without hard
// links), it is returned by name; if its name has been taken meanwhile, there are two files claiming one name
// whatever is done, and the one that was moved aside is dropped.
export function removeIfSame(path, same) {
  const aside = `${path}.${randomBytes(6).toString('hex')}`
  try {
    renameSync(path, aside)
  } catch {
    return false // gone, or not ours to move
  }
  let isIt = false
  try {
    isIt = same(aside)
  } catch {
    // could not look at it: then it is not known to be the one
  }
  if (!isIt) {
    try {
      linkSync(aside, path)
    } catch (error) {
      if (error.code !== 'EEXIST') {
        try {
          renameSync(aside, path)
        } catch {
          // neither way back works: the file stays aside rather than being destroyed
        }
        return false
      }
    }
  }
  try {
    unlinkSync(aside)
  } catch {
    // already gone
  }
  return isIt
}

// Removes the lock, but only if it is still the one that was judged stale (see BREAKING A STALE LOCK above).
// true — removed; false — it is another lock by now, it is gone, or another breaker has the turn.
export function breakStale(lockPath, judged, staleMs = DEFAULTS.staleMs) {
  const turn = `${lockPath}.breaking`
  let fd
  try {
    fd = openSync(turn, 'wx', 0o644)
  } catch {
    // Somebody else is breaking — or died while breaking. A turn is dead by the same measure as the lock itself:
    // older than staleMs. A shorter measure would clear the turn of a breaker that is merely slow, and that breaker
    // would go on to move a fresh lock aside. A dead turn is cleared so that the next attempt can take it, and
    // cleared as that one file: a live turn that replaced it meanwhile is not the file that was looked at.
    try {
      const seen = statSync(turn)
      if (Date.now() - seen.mtimeMs > staleMs) {
        removeIfSame(turn, (aside) => {
          const moved = statSync(aside)
          return moved.ino === seen.ino && moved.mtimeMs === seen.mtimeMs
        })
      }
    } catch {
      // gone already
    }
    return false
  }
  try {
    if (lockIdentity(lockPath) !== judged) return false
    return removeIfSame(lockPath, (aside) => lockIdentity(aside) === judged)
  } catch {
    return false
  } finally {
    try {
      // only our own turn: one cleared as dead while this process was suspended is somebody else's by now
      if (statSync(turn).ino === fstatSync(fd).ino) unlinkSync(turn)
    } catch {
      // cleared as a dead breaker's by somebody else
    }
    closeSync(fd)
  }
}

export function acquireSync(lockPath, { agentId = 'unknown', staleMs = DEFAULTS.staleMs } = {}) {
  const token = randomBytes(6).toString('hex')
  try {
    // 0o644 is a no-op on Windows (no POSIX permission bits); the lock's
    // atomicity comes from 'wx' (O_CREAT|O_EXCL), which NTFS honours too.
    const fd = openSync(lockPath, 'wx', 0o644)
    writeSync(
      fd,
      JSON.stringify({ pid: process.pid, host: hostname(), agent: agentId, token, acquired_at: new Date().toISOString() })
    )
    return { fd, path: lockPath, token, acquired: true }
  } catch (error) {
    // Windows: while the holder is deleting the lock file on release, the file is "delete pending" and a create
    // of the same name fails with EPERM (sometimes EACCES), not EEXIST. That is contention, not a permission
    // problem: wait and try again like any held lock. A real permission problem still ends in LOCK_TIMEOUT.
    // Six workers on one lock hit this on the first Windows runs, 01.10.2026.
    if (process.platform === 'win32' && (error.code === 'EPERM' || error.code === 'EACCES')) return { acquired: false, retry: true }
    if (error.code !== 'EEXIST') throw error
  }

  const owner = readOwner(lockPath)
  if (owner === null) return { acquired: false, retry: true } // vanished between calls
  let stat
  try {
    stat = statSync(lockPath)
  } catch {
    return { acquired: false, retry: true }
  }

  if (!isStale(owner, stat.mtimeMs, Date.now(), staleMs)) {
    return { acquired: false, retry: true, holder: owner }
  }

  // Break exactly the file this verdict is about; whoever breaks does NOT assume ownership and must still win the
  // wx create. Not broken (another breaker's turn, or the lock changed meanwhile) — wait and look again.
  const broke = breakStale(lockPath, identityOf(owner, stat), staleMs)
  return broke ? { acquired: false, retry: true, brokeStale: owner } : { acquired: false, retry: true, holder: owner }
}

export function releaseSync(handle) {
  if (!handle || !handle.acquired) return
  try {
    closeSync(handle.fd)
  } catch {
    // already closed
  }
  try {
    // Only remove the lock if it is still ours: a stale-break may have replaced it.
    const owner = readOwner(handle.path)
    if (owner && owner.token === handle.token) unlinkSync(handle.path)
  } catch {
    // nothing left to remove
  }
}

export function touchSync(handle) {
  if (!handle || !handle.acquired) return
  try {
    const now = new Date()
    futimesSync(handle.fd, now, now)
  } catch {
    // best effort — a failed touch only risks being judged stale
  }
}

// IN-PROCESS SERIALISATION.
// One MCP server process handles tool calls concurrently, and its own second
// caller would hit EEXIST against its own lock file and spin until timeout.
// A promise chain in front of the file lock makes same-process callers queue
// instead of race. Keyed by path so separate state roots (tests) do not share it.
const queues = new Map()

// Read-only, for the test that proves the map above does not keep an entry per
// state root for the life of the process. It hands out the paths, never the map,
// and nothing in the layer calls it.
export function trackedLockPaths() {
  return [...queues.keys()]
}

export async function withLock(lockPath, fn, options = {}) {
  const previous = queues.get(lockPath) || Promise.resolve()
  let release
  const mine = new Promise((resolve) => {
    release = resolve
  })
  // The promise stored under the path must be the one the finally block compares
  // against, or nothing is ever deleted. Storing `previous.then(() => mine)` — a
  // different promise — made `queues.get(lockPath) === mine` false on every run,
  // so the entry survived the last waiter and the map grew by one settled promise
  // and its closure per state root the process ever touched.
  const queued = previous.then(() => mine)
  queues.set(lockPath, queued)
  await previous.catch(() => {})

  try {
    return await withFileLock(lockPath, fn, options)
  } finally {
    release()
    // Only the last waiter may clear the key: if someone queued behind us, the map
    // already holds *their* promise and deleting it would hand the next caller an
    // empty queue, running two sections at once.
    if (queues.get(lockPath) === queued) queues.delete(lockPath)
  }
}

async function withFileLock(lockPath, fn, options = {}) {
  const { timeoutMs = DEFAULTS.timeoutMs, staleMs = DEFAULTS.staleMs, agentId = 'unknown' } = options
  const started = Date.now()
  let attempt = 0
  let lastHolder = null

  for (;;) {
    const handle = acquireSync(lockPath, { agentId, staleMs })
    if (handle.acquired) {
      try {
        return await fn()
      } finally {
        releaseSync(handle)
      }
    }
    if (handle.holder) lastHolder = handle.holder

    if (Date.now() - started > timeoutMs) {
      throw new CollabError(
        CODES.LOCK_TIMEOUT,
        `collab: could not take the state lock within ${timeoutMs}ms` +
          (lastHolder ? ` — held by ${lastHolder.agent} (pid ${lastHolder.pid})` : ''),
        { lock_path: lockPath, holder: lastHolder, timeout_ms: timeoutMs }
      )
    }

    const backoff = Math.min(DEFAULTS.retryMaxMs, DEFAULTS.retryBaseMs * 2 ** attempt)
    attempt += 1
    await sleep(backoff * (0.5 + Math.random() * 0.5))
  }
}
