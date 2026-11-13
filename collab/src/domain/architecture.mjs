// The architecture gate on completion — the journal's side of the design-first protocol
// (architecture/arch-design.mjs). The journal keeps no copy of an approval: it asks the engine, by the task's
// id, which designs are bound to the task and whether each still stands on what is in the tree.
//
// What the engine recorded outranks what the spec declares: a design classified MEDIUM stays a gate on its task
// after `arch_impact` is edited to LOW, and naming somebody else's finished design proves nothing, because the
// binding (task id → design) is written by `design classify --task`, not read from the spec.

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Mirrors architecture/arch-design.mjs IMPACTS; kept identical by test/architecture-gate.test.mjs.
export const ARCH_IMPACT = Object.freeze(['LOW', 'MEDIUM', 'HIGH'])
const GATED = new Set(['MEDIUM', 'HIGH'])
const ENGINE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'architecture', 'arch.mjs')

const RANK = { LOW: 0, MEDIUM: 1, HIGH: 2 }

// Where the design protocol keeps its state for this checkout, without starting a process: `.git` is the git
// directory itself in a main checkout and a pointer to one in a linked worktree (whose `commondir` names the shared one).
function protocolDir(codeRoot) {
  const dotGit = join(codeRoot, '.git')
  if (!existsSync(dotGit)) return null
  if (statSync(dotGit).isDirectory()) return join(dotGit, 'architecture-pipeline', 'design')
  const gitDir = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim()
  if (!gitDir) return null
  const own = isAbsolute(gitDir) ? gitDir : resolve(codeRoot, gitDir)
  const common = existsSync(join(own, 'commondir')) ? resolve(own, readFileSync(join(own, 'commondir'), 'utf8').trim()) : own
  return join(common, 'architecture-pipeline', 'design')
}

// { designs: [{ id, impact, stage, problem }] }, or { unavailable: "<why>", in_use } when the engine could not be
// asked — `in_use` says whether this repository has ever run the protocol.
export function designsOfTask(codeRoot, taskId) {
  let dir = null
  try {
    dir = typeof codeRoot === 'string' ? protocolDir(codeRoot) : null
  } catch (error) {
    return { unavailable: `the git metadata could not be read (${error.message})`, in_use: true }
  }
  if (!dir) return { unavailable: 'the code root is not a git checkout', in_use: false }
  // A repository that never ran the protocol: nothing to ask, and no process to start.
  if (!existsSync(dir)) return { designs: [] }
  const r = spawnSync(process.execPath, [ENGINE, 'design', 'task-status', '--task', taskId, '--json'], { cwd: codeRoot, encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    const answer = JSON.parse(r.stdout)
    if (r.status === 0 && Array.isArray(answer?.designs)) return { designs: answer.designs }
  } catch {
    // not an answer of the engine — below
  }
  return { unavailable: (r.stderr || r.error?.message || `exit ${r.status}`).trim().slice(0, 200), in_use: true }
}

// Why a task cannot be completed yet for architectural reasons, or null.
export function archGateProblem(task, codeRoot, ask = designsOfTask, tree = codeRoot) {
  const declared = task.spec?.arch_impact
  // The task's own tree is asked — if it is a checkout of this project's repository. Where the project's repository
  // uses the protocol, a worktree field pointing anywhere else would look for the task's designs where there are
  // none; where it does not, there is nothing to find in either place and the project's own root is asked.
  if (tree !== codeRoot && ask === designsOfTask) {
    let home = null
    let there = null
    try {
      home = protocolDir(codeRoot)
      there = protocolDir(tree)
    } catch {}
    if (!home || !existsSync(home)) tree = codeRoot
    else if (there !== home) return `its worktree (${tree}) is not a checkout of this project's repository, so its architecture cannot be checked there`
  }
  const answer = ask(tree, task.id)
  if (answer.unavailable) {
    // "Could not ask" is not "nothing to check": where the protocol is in use a design may be bound to this task
    // whatever the spec says now, and a declared MEDIUM/HIGH needs an answer anywhere.
    return GATED.has(declared) || answer.in_use ? `the design protocol's state could not be read (${answer.unavailable})${GATED.has(declared) ? ` and its arch_impact is ${declared}` : ''}` : null
  }
  const open = answer.designs.find((d) => d.problem)
  if (open) return `its architecture is not finished: ${open.problem}`
  // A finished design answers a declaration only when it is at least that large.
  if (GATED.has(declared) && !answer.designs.some((d) => RANK[d.impact] >= RANK[declared])) {
    return `its arch_impact is ${declared} and no design of that impact is bound to it — \`design classify <id> --file <facts.json> --task ${task.id}\`, then the stages \`design next\` names`
  }
  return null
}
