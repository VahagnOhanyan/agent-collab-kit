// One contender for a lock left by a process that died.
//
// It waits for the common start signal — the race needs several processes to look at the dead lock in the same
// instant, and processes started one after another do not — then takes the lock once and reports whether somebody
// else was inside the critical section at the same time: the section creates a marker file with wx, and a marker
// that is already there means another process is inside right now.
//
// argv: <lockPath> <dir> <id>     exit: 0 — alone inside, 3 — not alone

import { closeSync, existsSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withLock } from '../../src/lock.mjs'

const [lockPath, dir, id] = process.argv.slice(2)
const go = join(dir, 'go')
const marker = join(dir, 'inside')

writeFileSync(join(dir, `ready-${id}`), '')
while (!existsSync(go)) await new Promise((resolve) => setImmediate(resolve))

let alone = true
await withLock(
  lockPath,
  async () => {
    try {
      closeSync(openSync(marker, 'wx'))
    } catch {
      alone = false
    }
    await new Promise((resolve) => setTimeout(resolve, 15))
    if (alone) unlinkSync(marker)
  },
  { timeoutMs: 30_000, agentId: `racer-${id}` }
)
process.exit(alone ? 0 : 3)
