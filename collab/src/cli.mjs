#!/usr/bin/env node
// The human's window into the collaboration, and the only place an approval can
// be answered. Installed on PATH as `collab` (bin/collab); every hint says so.
//
// ⛔ APPROVE / REJECT ARE NOT AVAILABLE TO AGENTS, AND THE HONEST VERSION OF WHY:
// there is no MCP tool that grants an approval, so the ordinary path does not
// exist. On top of that this command refuses to run when COLLAB_AGENT_ID is set
// (every agent shell has it) and requires an interactive terminal plus the
// approval id typed back. Both agents run as the same user on this machine, so
// none of that is a security boundary against a determined process — it is a
// barrier against the realistic accident, plus an audit trail that makes a
// forged grant visible rather than invisible. Real enforcement for a dangerous
// action belongs in the harness: see the header of domain/approvals.mjs.

import { createInterface } from 'node:readline/promises'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createApi, describeProject, legacyJournalLookup } from './api.mjs'
import { checkConfig } from './check-config.mjs'
import { DEFAULT_CONFIG_DIR, defaultRegistryDir, initJournal, MACHINE_CONFIG_DIR, PERSISTENT_REGISTRY_DIR, RELEASE_REGISTRY_DIR, realpath, resolveRoots, runGit } from './paths.mjs'
import { disconnectRoot, ensurePersistentRegistry, proposeConnection, writeConnection } from './connect.mjs'
import { planNoteInstall, writeNote } from './notes.mjs'
import { findProject, listProjects } from './projects.mjs'
import { resolveApproval } from './domain/approvals.mjs'
import { restoreRole } from './domain/agents.mjs'
import { resolveDecision } from './domain/decisions.mjs'
import { ownerAcceptTask, ownerCloseTasks, ownerReopenTask } from './domain/owner.mjs'
import { CollabError } from './errors.mjs'
import { cloneIntoCopy } from './worktree-clone.mjs'
import { runWorktreeHooks } from './worktree-hooks.mjs'
import { integrateWorktree } from './worktree-integrate.mjs'

function hookLines(results) {
  return results.map((r) =>
    r.status === 'ok' ? `  hook     ${r.argv.join(' ')}` : dim(`  hook ${r.status} ${r.argv.join(' ')} — ${r.detail}`)
  )
}

// One line per configured worktree_clone path: what the copy got and, when it
// got nothing, why — a silent miss is how a copy ends up unable to run its tests.
function cloneLines(results) {
  return results.map((r) =>
    r.status === 'cloned' ? `  cloned   ${r.path}` : dim(`  ${r.status.padEnd(8)} ${r.path} — ${r.detail}`)
  )
}
import { which } from './adapters/index.mjs'
import { catalogFor, loadBuiltinAgents, loadConfig, loadConfigFrom, planAgentSetup, applyAgentSetup, validateRegistry, writeProjectAgentsFile } from './registry.mjs'
import { agentInstalled, planComposition, writeComposition } from './composition.mjs'
import { independenceReport } from './independence.mjs'
import { factsFor, fitToFacts, machineEnv } from './probe.mjs'
import { unadaptedVendors } from './vendors.mjs'

const KIT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

const C = process.stdout.isTTY
  ? { dim: '\x1b[2m', off: '\x1b[0m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', bold: '\x1b[1m' }
  : { dim: '', off: '', red: '', green: '', yellow: '', bold: '' }

const out = (...lines) => console.log(lines.join('\n'))
const dim = (s) => `${C.dim}${s}${C.off}`

// The CLI acts as the owner unless told otherwise. `--as <agent>` is for
// driving a flow by hand and for tests; it never unlocks approval resolution.
// Flags that are a yes, not a value. They never take the word after them: `collab close --complete T-1 T-2` closes
// both tasks, `collab inbox --unread codex` is codex's inbox, and `collab worktree gc --dry-run <anything>` stays a
// dry run. Written with `=` a switch keeps what stands after the `=`, and an empty value is the switch itself:
// `--dry-run=` and `--dry-run=<anything>` are both a dry run.
// `--no-check` is deliberately NOT here: it turns a safety check off and is read as on only when it stands alone
// (`flags['no-check'] === true`). As a switch, `integrate T --no-check false` would have skipped the checks.
const SWITCHES = new Set(['dry-run', 'json', 'no-open', 'no-journal', 'single-vendor', 'adopt', 'unread', 'pending', 'failed', 'all', 'complete', 'cancel'])

export function parseArgs(argv) {
  const args = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      const name = eq < 0 ? token.slice(2) : token.slice(2, eq)
      if (eq >= 0) flags[name] = token.slice(eq + 1) || (SWITCHES.has(name) ? true : '') // everything after the first `=`: `--reason=a=b` is `a=b`
      else if (!SWITCHES.has(name) && argv[i + 1] && !argv[i + 1].startsWith('--')) flags[name] = argv[++i]
      else flags[name] = true
    } else args.push(token)
  }
  return { args, flags }
}

const STATUS_COLOUR = {
  completed: C.green,
  approved: C.green,
  blocked: C.red,
  changes_requested: C.yellow,
  waiting_for_user: C.yellow,
  waiting_for_agent: C.yellow,
  nothing_ran: C.yellow,
  released: C.yellow
}
const paint = (status) => `${STATUS_COLOUR[status] || ''}${status}${C.off}`

function printError(error) {
  process.stderr.write(`${C.red}${error.code}${C.off} ${error.message}\n`)
  if (Object.keys(error.details || {}).length) process.stderr.write(`${dim(JSON.stringify(error.details, null, 2))}\n`)
}

// Commands that do not need a journal.
// Trusted inputs reach the CLI only as arguments to main() (tests); the
// environment never supplies them.
// `probeHome` and `probeBinaries` describe the machine the facts about agents are read from (probe.mjs): a test
// names a home directory and the programs on its PATH instead of reading the machine it runs on.
const trustedOptions = ({ configDir, registryDir, machineDir, projectRoot, probeHome, probeBinaries } = {}) =>
  Object.fromEntries(Object.entries({ configDir, registryDir, machineDir, projectRoot, probeHome, probeBinaries }).filter(([, value]) => value))

function probeEnvFrom(options) {
  return {
    ...machineEnv(),
    ...(options.probeHome ? { home: options.probeHome } : {}),
    ...(Array.isArray(options.probeBinaries) ? { which: (binary) => (options.probeBinaries.includes(binary) ? `/usr/bin/${binary}` : null) } : {})
  }
}

// Who the CLI reads the ledger as when nobody said: the lead of the person's
// composition (project first, then machine), else the first agent the
// configuration declares — never a vendor named in code.
function defaultIdentity(options) {
  try {
    const roots = resolveRoots({ projectRoot: options.projectRoot })
    const config = loadConfig({
      journalRoot: roots.journalRoot,
      configDir: options.configDir,
      registryDir: options.registryDir,
      ...(options.machineDir ? { machineDir: options.machineDir } : {})
    })
    return config.agents?.lead || config.agents?.agents?.[0]?.id || null
  } catch {
    return null
  }
}

function panelIdentity(options) {
  try {
    let journalRoot = null
    try {
      journalRoot = resolveRoots({ projectRoot: options.projectRoot }).journalRoot
    } catch {
      // The setup wizard must open before a project has a journal.
    }
    const config = loadConfig({
      journalRoot,
      configDir: options.configDir,
      registryDir: options.registryDir,
      ...(options.machineDir ? { machineDir: options.machineDir } : {})
    })
    return config.agents?.lead || config.agents?.agents?.[0]?.id || null
  } catch {
    return null
  }
}

// A registry entry grants agents rights (where to write, what to run), so it is
// written only by a person: not from an agent's shell, and only at an
// interactive terminal. Same barriers as an approval.
function refuseUnlessHuman(options, what) {
  if (options.assumeHuman) return
  if (process.env.COLLAB_AGENT_ID) {
    process.stderr.write(
      `refusing: COLLAB_AGENT_ID is set to "${process.env.COLLAB_AGENT_ID}", so this is an agent's shell.\n` +
        `${what} changes what agents may do — it is the owner's decision, at their own terminal. --dry-run shows the proposal.\n`
    )
    process.exit(3)
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write(`refusing: ${what} needs an interactive terminal — it is the owner's decision, not a script's. --dry-run shows the proposal.\n`)
    process.exit(3)
  }
}

async function confirmTyped(options, prompt, expected) {
  if (options.assumeHuman) return true
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const typed = await rl.question(prompt)
  rl.close()
  return typed.trim() === expected
}

// `collab setup`: the person's composition for this machine — which agents,
// who leads, who holds which role. Answers come from --agents a,b --lead a, or
// are asked at the terminal. Writing is the owner's, like connect.
async function machineSetup(flags, options) {
  if (!flags['dry-run']) refuseUnlessHuman(options, 'collab setup')
  const machineDir = options.machineDir || MACHINE_CONFIG_DIR
  // The roles and capabilities as the registry will read them after the write: the machine's own files when it
  // has them — and the catalog expanded against those, the same answer the configuration in force gives.
  const machineConfig = loadConfigFrom([machineDir], { kind: 'machine', dir: machineDir })
  const roleDefs = machineConfig.roles.roles
  const catalog = catalogFor(machineConfig, machineDir)
  const detected = (catalog.agents || []).filter((a) => agentInstalled(a, probeEnvFrom(options))).map((a) => a.id)
  out(
    `${C.bold}collab setup${C.off} — this machine's composition ${dim(join(machineDir, 'agents.json'))}`,
    `  catalog      ${(catalog.agents || []).map((a) => a.id).join(', ')}`,
    `  installed    ${detected.join(', ') || '— none of them found on PATH'}`
  )

  const ask = async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return (await rl.question(question)).trim()
    } finally {
      rl.close()
    }
  }
  const interactive = !flags['dry-run'] && !options.assumeHuman && process.stdin.isTTY && process.stdout.isTTY

  let include = typeof flags.agents === 'string' ? flags.agents.split(',').map((s) => s.trim()).filter(Boolean) : null
  if (!include) {
    include = []
    for (const id of detected) {
      if (!interactive || !/^n(o)?$/i.test(await ask(`include ${id}? [Y/n] `))) include.push(id)
    }
  }
  let lead = typeof flags.lead === 'string' ? flags.lead : include.length === 1 ? include[0] : null
  if (!lead && interactive && include.length) lead = await ask(`who leads — the agent you work in? (${include.join('/')}) `)

  const plan = planComposition({ catalog, roleDefs, include, lead, singleVendor: Boolean(flags['single-vendor']) })
  if (!plan.ok) {
    out(`refusing: ${plan.reason}${include.length > 1 && !lead ? ' — pass --lead <id>' : ''}`)
    process.exit(1)
  }
  // Fitted to this machine: a role the facts block is not proposed, a role held on an unconfirmed capability is
  // marked (probe.mjs). `probeHome` lets a test describe a machine without touching the owner's own config.
  const machineCaps = Object.keys(loadConfigFrom([machineDir], { kind: 'machine', dir: machineDir }).capabilities.capabilities)
  const facts = factsFor(plan.content.agents, { roleDefs, capabilityIds: machineCaps, env: probeEnvFrom(options) })
  plan.content.agents = fitToFacts(plan.content.agents, facts)
  for (const [id, known] of Object.entries(facts)) {
    // Every role this agent does not get, with the reason — the facts on this machine or its program's ceiling.
    for (const blocked of known.blocked) {
      out(dim(`  not given    ${id} ${blocked.role}: ${blocked.reasons.join('; ')}`))
    }
  }
  out(`  lead         ${plan.content.lead}`)
  out(
    `  review       ${
      plan.content.review_mode === 'single_vendor'
        ? 'single vendor — reviews go to the same agent in a separate session (lower independence, recorded on each review)'
        : 'cross vendor — a review never goes to its author'
    }`
  )
  for (const agent of plan.content.agents) {
    const unverified = new Set(agent.unverified_roles || [])
    out(`  ${agent.id.padEnd(12)} ${agent.roles.map((role) => (unverified.has(role) ? `${role} (not confirmed)` : role)).join(', ')}`)
  }
  const independence = independenceReport({ agents: plan.content.agents, roleDefs })
  for (const note of independence.notes) out(dim(`  note         ${note.message} — one vendor: a different, not weaker model reviews`))
  if (independence.problems.length) {
    for (const problem of independence.problems) out(`${C.red}refusing${C.off}     ${problem.message}`)
    out('Give the reviewing role to another agent, then run collab setup again.')
    process.exit(1)
  }
  out('')
  if (flags['dry-run']) {
    out('dry run — nothing written')
    return
  }
  if (interactive && !/^y(es)?$/i.test(await ask('write this composition? [y/N] '))) {
    out('aborted — nothing changed')
    process.exit(0)
  }
  // A composition the registry rejects is never left behind: the file that was there before comes back (or none).
  const target = join(machineDir, 'agents.json')
  const before = existsSync(target) ? readFileSync(target) : null
  const file = writeComposition(machineDir, plan.content, { catalogDir: DEFAULT_CONFIG_DIR })
  let problems
  try {
    problems = validateRegistry(loadConfigFrom([machineDir], { kind: 'machine', dir: machineDir })).problems
  } catch (error) {
    problems = [error.message]
  }
  if (problems.length) {
    if (before) writeFileSync(target, before)
    else rmSync(target, { force: true })
    for (const p of problems) out(`${C.red}problem${C.off}  ${p}`)
    out(before ? 'not written — the previous composition is back as it was' : 'not written — nothing is left on this machine')
    process.exit(1)
  }
  out(`${C.green}written${C.off}  ${file}`)
  out('Edit it by hand any time, or run collab setup again. Restart open agent sessions to pick it up.')
}

function rootHere(options) {
  const roots = resolveRoots({ projectRoot: options.projectRoot })
  return roots.journalRoot || roots.cwd
}

const STANDALONE = {
  async ui({ args, flags }, options) {
    const refuse = (message) => {
      printError(new CollabError('INVALID_INPUT', message))
      process.exit(1)
    }
    const allowed = new Set(['port', 'project', 'no-open'])
    const unknown = Object.keys(flags).filter((flag) => !allowed.has(flag))
    if (args.length || unknown.length) {
      return refuse('usage: collab ui [--port N] [--project <id>] [--no-open]')
    }
    if (flags['no-open'] !== undefined && flags['no-open'] !== true) {
      return refuse('--no-open does not take a value')
    }
    const rawPort = flags.port === undefined ? '0' : String(flags.port)
    if (!/^\d+$/.test(rawPort) || Number(rawPort) > 65535) {
      return refuse('--port must be an integer from 0 to 65535')
    }

    const registryDir = options.registryDir || defaultRegistryDir()
    let cwd = options.projectRoot || process.cwd()
    let projectRoot = options.projectRoot
    if (flags.project !== undefined) {
      if (typeof flags.project !== 'string') return refuse('--project needs a project id')
      const entry = listProjects(registryDir).find((project) => project.id === flags.project && project.problems.length === 0)
      if (!entry) return refuse(`no usable registry project "${flags.project}"`)
      const index = entry.realRoots.findIndex((root) => existsSync(root))
      if (index === -1) return refuse(`registry project "${flags.project}" has no root on this machine`)
      cwd = entry.realRoots[index]
      projectRoot = entry.roots[index]
    }

    const apiOptions = {
      ...options,
      registryDir,
      cwd,
      ...(projectRoot ? { projectRoot } : {}),
      readOnly: true
    }
    // The panel's project switcher passes the project it resolved from the registry ({ cwd, projectRoot }); without one,
    // the project the panel was started in. The panel never passes a path of its own making.
    const optionsFor = (where) => (where ? { ...apiOptions, cwd: where.cwd, projectRoot: where.projectRoot } : apiOptions)
    const apiFactory = (where) => createApi({ agentId: panelIdentity(optionsFor(where)), ...optionsFor(where) })
    let panel
    try {
      // Loaded here, not at the top: every other command must keep working
      // whatever state the panel's files are in.
      const { startPanel } = await import('../../ui/server.mjs')
      panel = await startPanel({
        port: Number(rawPort),
        token: randomBytes(24).toString('hex'),
        apiFactory,
        // The one journal write the panel makes (a backlog cleanup task, ADR-0027): as the composition's lead, used
        // only when allowWrite holds.
        writeApiFactory: (where) => createApi({ agentId: panelIdentity(optionsFor(where)), ...optionsFor(where), readOnly: false }),
        kitRoot: KIT_ROOT,
        registryDir,
        machineDir: options.machineDir || MACHINE_CONFIG_DIR,
        cwd,
        // Same barrier as `collab setup`: a panel started from an agent's shell, or with no terminal, only reads.
        allowWrite: !process.env.COLLAB_AGENT_ID && Boolean(process.stdin.isTTY && process.stdout.isTTY)
      })
    } catch (error) {
      if (error instanceof CollabError) {
        printError(error)
        process.exit(1)
      }
      throw error
    }
    out(panel.url)
    if (!flags['no-open'] && process.platform === 'darwin') {
      const child = spawn('/usr/bin/open', [panel.url], { stdio: 'ignore', detached: true, shell: false })
      child.on('error', (error) => process.stderr.write(`could not open the browser: ${error.message}\n`))
      child.unref()
    }

    await new Promise((resolveStop, rejectStop) => {
      let stopping = false
      const stop = () => {
        if (stopping) return
        stopping = true
        panel.close().then(resolveStop, rejectStop)
      }
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
    })
  },

  async connect({ flags }, options) {
    const registryDir = options.registryDir || PERSISTENT_REGISTRY_DIR
    let proposal
    try {
      proposal = proposeConnection({ journalRoot: rootHere(options), registryDir, id: typeof flags.id === 'string' ? flags.id : null })
    } catch (error) {
      if (error instanceof CollabError) {
        printError(error)
        process.exit(1)
      }
      throw error
    }
    if (!proposal.ok) {
      out(`${proposal.existing ? 'nothing to do' : 'refusing'}: ${proposal.root} — ${proposal.reason}`)
      process.exit(proposal.existing ? 0 : 1)
    }
    out(
      '',
      `${C.bold}connect${C.off} ${proposal.root} as project "${proposal.id}"`,
      `  registry     ${join(registryDir, proposal.id)}`,
      `  implementer  may write to: ${
        proposal.allow.join(' ') ||
        (proposal.git ? '— nothing (no tracked top-level entries)' : '— nothing: not a git repository, name the folders in scopes.json yourself')
      }`,
      `               (.git, .claude, .collab and .mcp.json are refused whatever this says)`,
      `  verifier     platform commands: ${proposal.apple ? 'apple (xcodebuild, xcrun simctl list, swift, …)' : 'none'}`,
      `  gate         ${proposal.gate || '— none found (scripts/preflight.sh); add "gate" to project.json later'}`,
      flags['no-journal']
        ? `  journal      not created (--no-journal): the ordinary mode needs only the entry; \`collab init\` adds it later`
        : `  journal      ${proposal.root}/.collab (created if missing)`,
      ''
    )
    if (flags['dry-run']) {
      out('dry run — nothing written')
      return
    }
    refuseUnlessHuman(options, 'collab connect')
    if (!(await confirmTyped(options, `Type the project id "${proposal.id}" to connect it, anything else to abort: `, proposal.id))) {
      out('aborted — nothing changed')
      process.exit(0)
    }
    let dir
    try {
      if (!options.registryDir) {
        const moved = ensurePersistentRegistry({ persistent: registryDir, release: RELEASE_REGISTRY_DIR })
        if (moved.created) out(`registry     created ${registryDir}${moved.copied.length ? ` (brought over: ${moved.copied.join(', ')})` : ''}`)
        if (moved.skipped.length) out(`${C.yellow}registry     not brought over (invalid): ${moved.skipped.join(', ')} — collab check-config shows why${C.off}`)
      }
      dir = writeConnection(proposal, { registryDir })
    } catch (error) {
      if (error instanceof CollabError) {
        printError(error)
        process.exit(1)
      }
      throw error
    }
    out(`${C.green}connected${C.off}  ${proposal.root} -> ${dir}`)
    // The ordinary mode (one session per project) needs the entry — plan-gate and scope-guard read it — and no
    // journal; the parallel mode adds one with `collab init` when it is wanted.
    if (flags['no-journal']) out('journal      not created (--no-journal) — `collab init` when the parallel mode is wanted')
    else {
      const journal = initJournal({ projectRoot: proposal.root })
      out(journal.created ? `${C.green}initialized${C.off}  ${journal.stateDir}` : `journal      already initialized  ${journal.stateDir}`)
    }
    out('Restart open Claude/Codex sessions of this project so they pick up the new configuration.')
  },

  // `collab notes install <skill> <draft>`: the one way a project's notes for a skill get into the registry. An agent
  // drafts the file wherever it can write; the owner, at their own terminal, sees what would change and types the
  // skill's name. Notes are instructions agents obey, so nothing but a person at a terminal may put them there.
  async notes({ args, flags }, options) {
    const fail = (error) => {
      printError(error instanceof CollabError ? error : new CollabError('INVALID_INPUT', String(error?.message || error)))
      process.exit(1)
    }
    const [verb, skill, file] = args
    if (verb !== 'install') return fail(new CollabError('INVALID_INPUT', 'usage: collab notes install <skill | ui-review.json | architecture.json> <draft-file> [--project <id>] [--dry-run]'))
    const registryDir = options.registryDir || PERSISTENT_REGISTRY_DIR
    let entry
    try {
      if (flags.project !== undefined) {
        if (typeof flags.project !== 'string') return fail(new CollabError('INVALID_INPUT', '--project needs a project id'))
        entry = listProjects(registryDir).find((project) => project.id === flags.project && project.problems.length === 0)
      } else {
        entry = findProject(rootHere(options), { registry: registryDir })
      }
    } catch (error) {
      return fail(error)
    }
    if (!entry) return fail(new CollabError('INVALID_INPUT', 'this folder is not a connected project — run `collab connect` here first, or name one with --project <id>'))
    let plan
    try {
      plan = planNoteInstall({ projectDir: join(registryDir, entry.id), skill, file: file && resolve(file) })
    } catch (error) {
      return fail(error)
    }
    out(
      '',
      `${C.bold}notes${C.off} ${skill} for project "${entry.id}"`,
      `  draft        ${resolve(file)}  (${plan.bytes} bytes)`,
      `  target       ${plan.target}`,
      `  ${plan.existing === null ? 'new file — nothing there yet' : plan.same ? 'identical to what is installed' : `replaces the installed note: +${plan.changes.added.length} / -${plan.changes.removed.length} lines`}`
    )
    if (plan.changes && !plan.same) {
      for (const line of plan.changes.removed.slice(0, 40)) out(`${C.red}  - ${line}${C.off}`)
      for (const line of plan.changes.added.slice(0, 40)) out(`${C.green}  + ${line}${C.off}`)
      if (plan.changes.added.length > 40 || plan.changes.removed.length > 40) out(dim('  … only the first 40 lines of each are shown'))
    } else if (plan.existing === null) {
      out(dim('  ---'), ...plan.text.split('\n').slice(0, 25).map((line) => dim(`  ${line}`)))
      if (plan.text.split('\n').length > 25) out(dim('  … the rest is in the draft'))
    }
    out('', skill === 'ui-review.json'
      ? 'The kit\'s scripts build their build and simulator commands from these values. Read them before you agree.'
      : skill === 'architecture.json'
        ? 'The architecture pipeline runs the commands in "checks" and "metrics" on every task, with your rights. Read them before you agree.'
        : 'An agent will run the commands in this note as the project\'s own procedure. Read it before you agree.', '')
    // The design engine was retired on 16.11.2026: its section is still accepted, so an installed file installs again.
    if (skill === 'architecture.json' && /"design"\s*:/.test(plan.text)) out('note: the "design" section configured the design engine, retired on 16.11.2026 — it does nothing now; you may remove it.', '')
    if (plan.same) {
      out('nothing to do')
      return
    }
    if (flags['dry-run']) {
      out('dry run — nothing written')
      return
    }
    refuseUnlessHuman(options, 'collab notes install')
    if (!(await confirmTyped(options, `Type "${skill}" to install this ${skill.endsWith('.json') ? 'file' : 'note'}, anything else to abort: `, skill))) {
      out('aborted — nothing changed')
      process.exit(0)
    }
    try {
      writeNote(plan)
    } catch (error) {
      return fail(error)
    }
    out(`${C.green}installed${C.off}  ${plan.target}`, 'The next session that uses this skill reads it; no restart is needed.')
  },

  async disconnect({ flags }, options) {
    const registryDir = options.registryDir || PERSISTENT_REGISTRY_DIR
    const root = rootHere(options)
    const entry = findProject(root, { registry: registryDir })
    if (!entry) {
      out(`nothing to do: ${root} is not connected`)
      return
    }
    if (flags['dry-run']) {
      out(`dry run — would disconnect ${root} from project "${entry.id}"; the journal ${root}/.collab is left as it is`)
      return
    }
    refuseUnlessHuman(options, 'collab disconnect')
    if (!(await confirmTyped(options, `Type the path "${root}" to disconnect it, anything else to abort: `, root))) {
      out('aborted — nothing changed')
      process.exit(0)
    }
    const result = disconnectRoot({ journalRoot: root, registryDir })
    if (!result.ok) {
      out(`nothing to do: ${root} — ${result.reason}`)
      return
    }
    out(
      result.removed === 'project'
        ? `${C.green}disconnected${C.off}  project "${result.id}" removed from the registry`
        : `${C.green}disconnected${C.off}  ${root} removed from project "${result.id}" (its other roots stay)`,
      `journal      ${root}/.collab left as it is`
    )
  },

  async init({ flags }, options) {
    const legacyJournalFor = legacyJournalLookup({ registryDir: options.registryDir })
    // Re-binding a journal to this root is the owner's call, with the same
    // barriers as an approval: not from an agent shell, only at an interactive
    // terminal, and only after typing the journal root back.
    if (flags.adopt) {
      if (process.env.COLLAB_AGENT_ID) {
        process.stderr.write(
          `refusing: COLLAB_AGENT_ID is set to "${process.env.COLLAB_AGENT_ID}", so this is an agent's shell.\n` +
            'Adopting a journal is the owner\'s decision, at their own terminal.\n'
        )
        process.exit(3)
      }
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        process.stderr.write("refusing: collab init --adopt needs an interactive terminal — it is the owner's decision, not a script's.\n")
        process.exit(3)
      }
      let target
      try {
        target = resolveRoots({ projectRoot: options.projectRoot, legacyJournalFor })
      } catch (error) {
        if (error instanceof CollabError) {
          printError(error)
          process.exit(1)
        }
        throw error
      }
      const root = target.journalRoot || target.cwd
      out('', `${C.bold}adopt${C.off} ${root}/.collab as this project's journal`)
      if (target.journal?.reason) out(`  ${target.journal.reason}`)
      out("  Only do this for a journal you know is this project's own.", '')
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      const typed = await rl.question('Type the journal root path to adopt it, anything else to abort: ')
      rl.close()
      if (typed.trim() !== root) {
        out('aborted — nothing changed')
        process.exit(0)
      }
    }
    let result
    try {
      result = initJournal({ projectRoot: options.projectRoot, adopt: Boolean(flags.adopt), legacyJournalFor })
    } catch (error) {
      if (error instanceof CollabError) {
        printError(error)
        process.exit(1)
      }
      throw error
    }
    const headline = result.adopted
      ? `${C.green}adopted${C.off}  ${result.stateDir} — now bound to ${result.journalRoot}`
      : result.created
        ? `${C.green}initialized${C.off}  ${result.stateDir}`
        : `already initialized (${result.kind})  ${result.stateDir}`
    out(headline)
    const ignore = {
      excluded: `added ".collab/" to ${result.ignore_file} — local to this clone, every worktree, no tracked file changed`,
      'already-ignored': '.collab/ is already ignored by git',
      'not-a-git-repository': 'not a git repository — nothing to ignore',
      'check-failed': `${C.yellow}could not ask git whether .collab/ is ignored — check it by hand${C.off}`
    }[result.ignore]
    out(`ignore       ${ignore}`)
  },

  project({ flags }, options) {
    const answer = describeProject(options)
    if (flags.json) {
      out(JSON.stringify(answer, null, 2))
    } else {
      out(
        `journal      ${answer.journalRoot || '—'}`,
        `worktree     ${answer.codeRoot || '—'}`,
        `state        ${answer.stateDir || '—'}`,
        `initialized  ${answer.initialized ? 'yes' : 'no — run `collab init` in the journal root'}`,
        `project      ${answer.projectId || '— (built-in defaults)'}`,
        `config       ${answer.configSource}`,
        `registry     ${answer.registryDir}`
      )
      if (answer.ignoredEnv.length) out(`ignored env  ${answer.ignoredEnv.join(', ')}`)
      if (answer.error) out(`${C.red}${answer.error.code}${C.off} ${answer.error.message}`)
    }
    if (answer.error) process.exit(1)
  },

  'check-config'({ flags }, options) {
    const result = checkConfig({
      projectId: typeof flags.project === 'string' ? flags.project : null,
      registryDir: options.registryDir,
      machineDir: options.machineDir
    })
    out(dim(`registry ${result.registry}`), '')
    for (const report of result.reports) {
      const mark = report.problems.length ? `${C.red}${report.problems.length} problem(s)${C.off}` : `${C.green}ok${C.off}`
      out(`${report.label}  ${mark}${report.overridden.length ? dim(`  replaces: ${report.overridden.join(', ')}`) : ''}`)
      for (const problem of report.problems) out(`  ✘ ${problem}`)
      if (report.lowering?.length) {
        out(`  ${C.yellow}lowering rules${C.off} ${dim('(lowers_default: text they match skips the built-in default)')}`)
        for (const rule of report.lowering) {
          out(`    ${rule.id.padEnd(20)} ${rule.class.padEnd(12)} /${rule.pattern}/`, `      justification: ${rule.justification}`)
        }
      }
      for (const warning of report.warnings) out(dim(`  · ${warning}`))
    }
    out('')
    for (const problem of result.surface) out(`  ✘ ${problem}`)
    if (!result.surface.length) out(`MCP surface ok — ${result.tools} tools, no path for an agent to authorise itself`)
    if (!result.ok) process.exit(1)
  },

  // Which agent VENDORS take part in this project's orchestration — not which
  // model handles which subtask (that stays per-task, in orchestration.md).
  // Same barriers as approve/init --adopt: an owner decision, at their own
  // terminal, never from an agent's shell.
  async setup({ flags }, options) {
    if (!flags.project) return machineSetup(flags, options)
    if (process.env.COLLAB_AGENT_ID) {
      process.stderr.write(
        `refusing: COLLAB_AGENT_ID is set to "${process.env.COLLAB_AGENT_ID}", so this is an agent's shell.\n` +
          "Choosing which vendors take part in orchestration is the owner's decision, at their own terminal.\n"
      )
      process.exit(3)
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      process.stderr.write("refusing: collab setup needs an interactive terminal — it is the owner's decision, not a script's.\n")
      process.exit(3)
    }

    const project = describeProject(options)
    if (!project.projectId) {
      process.stderr.write(
        `refusing: ${project.cwd} is not a registered project (no projects/<id>/project.json in ${project.registryDir}) — ` +
          'register it first (see README "Подключить проект"), then run collab setup again.\n'
      )
      process.exit(1)
    }

    // The catalog as THIS project's configuration sees it, fitted to the facts on this machine: an agent added here
    // gets every role it may hold and nothing the facts rule out — never the catalog expanded blind.
    const projectConfigDir = join(project.registryDir, project.projectId, 'collab')
    const projectConfig = loadConfigFrom([projectConfigDir], { kind: 'project', id: project.projectId, dir: join(project.registryDir, project.projectId) })
    const expanded = catalogFor(projectConfig)
    const projectFacts = factsFor(expanded.agents, {
      roleDefs: projectConfig.roles.roles,
      capabilityIds: Object.keys(projectConfig.capabilities.capabilities),
      env: probeEnvFrom(options)
    })
    const builtinAgents = { ...expanded, agents: fitToFacts(expanded.agents, projectFacts) }
    const projectAgentsPath = join(project.registryDir, project.projectId, 'collab', 'agents.json')
    const projectAgents = existsSync(projectAgentsPath) ? JSON.parse(readFileSync(projectAgentsPath, 'utf8')) : null

    const reachableIds = new Set()
    for (const agent of builtinAgents.agents || []) {
      const adapter = agent.adapter || { kind: 'manual' }
      const reachable = adapter.kind === 'cli' ? Boolean(which(adapter.binary)) : true
      if (reachable) reachableIds.add(agent.id)
    }

    const offers = planAgentSetup(builtinAgents, projectAgents, reachableIds)
    if (!offers.length) {
      out(dim('нечего предложить — состав вендоров в проекте уже соответствует тому, что обнаружено на машине'))
      return
    }

    out(`${C.bold}collab setup${C.off} — проект ${project.projectId}`, dim(projectAgentsPath), '')
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const accepted = []
    try {
      for (const offer of offers) {
        if (offer.action === 'add') {
          const proposed = builtinAgents.agents.find((a) => a.id === offer.id)
          out(dim(`  ${offer.id} получит роли: ${(proposed?.roles || []).join(', ') || 'никаких'}`))
          for (const blocked of projectFacts[offer.id]?.blocked || []) out(dim(`  ${offer.id} не получит ${blocked.role}: ${blocked.reasons.join('; ')}`))
        }
        const question =
          offer.action === 'add'
            ? `${offer.name} (${offer.id}) обнаружен на машине, в проекте не участвует — добавить с этими ролями? [y/N] `
            : `${offer.name} (${offer.id}) участвует в проекте, но не обнаружен на машине — убрать? [y/N] `
        const answer = await rl.question(question)
        if (/^y(es)?$/i.test(answer.trim())) accepted.push(offer)
      }
    } finally {
      rl.close()
    }

    if (!accepted.length) {
      out('', dim('ничего не изменено'))
      return
    }

    const updated = applyAgentSetup(builtinAgents, projectAgents, accepted)
    // The project's composition replaces the machine's: it must leave every kind of work a reviewer, like any other.
    const projectIndependence = independenceReport({ agents: updated.agents, roleDefs: projectConfig.roles.roles })
    if (projectIndependence.problems.length) {
      for (const problem of projectIndependence.problems) out(`${C.red}отказ${C.off}  ${problem.message}`)
      out(dim('ничего не записано — дай проверяющую роль другому агенту в agents.json проекта и повтори'))
      process.exit(1)
    }
    writeProjectAgentsFile(projectAgentsPath, updated)
    out('', `${C.green}записано${C.off} ${projectAgentsPath}`)
    for (const offer of accepted) out(dim(`  ${offer.action === 'add' ? '+ добавлен' : '- убран'} ${offer.id}`))
    if (accepted.some((o) => o.action === 'add')) {
      out(
        '',
        dim(
          'добавленные агенты получили все роли, которые им позволяют способности и факты этой машины, и briefing из ' +
            'встроенного шаблона — сними лишние роли в agents.json проекта, это не сделано за тебя.'
        )
      )
    }
  }
}

const COMMANDS = {
  async status(api) {
    const s = await api.status()
    out(dim(`journal  ${s.journal_root || api.store.paths.root}`), '')
    out(`${C.bold}agents${C.off}`)
    for (const a of s.agents) {
      const task = a.current_task_id ? ` on ${a.current_task_id}` : ''
      out(`  ${a.id.padEnd(8)} ${paint(a.status).padEnd(20)} ${dim(a.roles.join(', '))}${task}`)
      out(`  ${' '.repeat(8)} ${dim(a.adapter.how)}`)
    }
    out('', `${C.bold}tasks${C.off}`)
    const entries = Object.entries(s.tasks.by_status)
    if (!entries.length) out(dim('  none yet'))
    for (const [status, count] of entries) out(`  ${paint(status).padEnd(20)} ${count}`)
    if (s.tasks.stale) out(`  ${C.yellow}${s.tasks.stale} with a lapsed lease${C.off} ${dim('(claimable again)')}`)

    out(
      '',
      `${C.bold}waiting${C.off}`,
      `  reviews pending    ${s.reviews_pending}`,
      `  approvals pending  ${s.approvals_pending}${s.approvals_pending ? `  ${C.yellow}<- waiting on you${C.off}` : ''}`,
      `  decisions open     ${s.decisions_open}`,
      `  runs failed        ${s.runs_failed}`
    )
    if (s.reviews_stale) {
      // Not folded into "reviews pending": nobody is waiting on these, and a
      // number that includes them is a number that asks for work that is gone.
      out(dim(`  ${s.reviews_stale} stale review(s) — their task is closed; see collab reviews --pending`))
    }

    if (s.delegations?.length) {
      // What the lead handed to a subagent. A record of intent, not proof: the
      // layer never started these and cannot check which model actually ran.
      out('', `${C.bold}delegations${C.off} ${dim('(declared by the lead, not verified)')}`)
      for (const d of s.delegations) {
        const rung = d.level ? ` ${dim(d.level)}` : ''
        const unknown = d.model_known === false ? ` ${C.yellow}model unknown to the registry${C.off}` : ''
        out(
          `  ${d.by} -> ${d.to} ${dim(`(${d.model})`)}${rung}${unknown}  ${d.task_id}`,
          dim(`  ${' '.repeat(6)} ${d.purpose || d.task_title}`)
        )
      }
    }

    out('', `${C.bold}working tree${C.off} ${dim(s.git.worktree || '(none)')}`)
    if (!s.git.is_git) {
      out(dim('  not a git working tree — nothing to compare claims against'))
      return
    }
    out(`  ${s.git.branch} @ ${s.git.head}, ${s.git.dirty_files} dirty`)
    for (const c of s.git.claimed_dirty.slice(0, 10)) out(`  ${dim('claimed')} ${c.file} ${dim(`(${c.task_id}, ${c.owner})`)}`)
    if (s.git.unclaimed_dirty.length) {
      // Naming these is the point. git cannot say WHO changed a file, so this
      // does not claim to: it says no task owns them, which is the question you
      // need answered before you fold one into your own commit.
      out(
        `  ${C.yellow}${s.git.unclaimed_dirty.length} dirty file(s) no task claims${C.off}`,
        dim('    could be yours, could be another session — check before committing or editing')
      )
      for (const f of s.git.unclaimed_dirty.slice(0, 8)) out(`    ${f}`)
      if (s.git.unclaimed_dirty.length > 8) out(dim(`    … and ${s.git.unclaimed_dirty.length - 8} more`))
    }
  },

  async tasks(api, { flags }) {
    const list = await api.listTasks({ open: flags.all ? null : true, status: flags.status, owner: flags.owner, stream: typeof flags.stream === 'string' ? flags.stream : null })
    if (!list.length) return out(dim('no tasks'))
    for (const t of list) {
      out(
        `${t.id}  ${paint(t.status).padEnd(20)} ${t.title}`,
        dim(`   owner=${t.owner || '—'} role=${t.role || '—'} class=${t.action_class}${t.stream ? ` stream=${t.stream}` : ''}${t.lease_expired ? ' LEASE EXPIRED' : ''}`)
      )
    }
  },

  async task(api, { args, flags }) {
    // `collab task accept <id> --reason "…"` — the owner taking work a review did not approve (domain/owner.mjs).
    // Same barriers as an approval: not from an agent's shell, not without a terminal, and the id typed back.
    if (args[0] === 'accept') return acceptTaskInteractively(api, { args: args.slice(1), flags })
    const task = api.getTask({ task_id: args[0] })
    out(
      `${C.bold}${task.title}${C.off}`,
      `${task.id}  ${paint(task.status)}  ${dim(`v${task.version}`)}`,
      '',
      task.description || dim('(no description)'),
      '',
      `owner        ${task.owner || '—'}`,
      `role         ${task.role || '—'}`,
      `action class ${task.action_class}${task.requires_approval ? `  ${C.yellow}needs the owner${C.off}` : ''}`,
      `files        ${(task.files || []).join(', ') || '—'}`,
      `may go to    ${task.allowed_next.join(', ') || '—'}`
    )
    if (task.stream) out(`stream       ${task.stream}`)
    if (task.blocked_reason) out(`${C.red}blocked${C.off}      ${task.blocked_reason}`)
    if (task.waiting_on) out(`${C.yellow}waiting on${C.off}   ${task.waiting_on.kind} ${task.waiting_on.ref}`)

    const spec = task.spec
    if (spec) {
      const levels = [
        spec.complexity ? `complexity ${spec.complexity}` : null,
        spec.implementation_risk ? `implementation ${spec.implementation_risk}` : null,
        task.review_risk ? `review ${task.review_risk}${task.review_risk_raised_by_floor ? ` ${C.yellow}(floored by ${task.action_class})${C.off}` : ''}` : null
      ].filter(Boolean)
      out('', `${C.bold}levels${C.off} ${dim('(declared by the lead, not verified)')}`)
      out(`  ${levels.join('  ')}` || dim('  none declared'))
      if (spec.classification_reason) out(dim(`  ${spec.classification_reason}`))
      for (const [field, title] of [
        ['acceptance_criteria', 'done when'],
        ['non_goals', 'not this'],
        ['constraints', 'constraints'],
        ['assumptions', 'assumed']
      ]) {
        if (!spec[field]?.length) continue
        out('', `${C.bold}${title}${C.off}`)
        for (const item of spec[field]) out(`  · ${item}`)
      }
    } else if (task.review_risk) {
      out(`review risk  ${task.review_risk} ${dim(`(floor from ${task.action_class}; none declared)`)}`)
    }

    if ((task.runs || []).length) {
      out('', `${C.bold}checks${C.off} ${dim('(runs recorded against this task)')}`)
      for (const r of task.runs) out(`  ${r.runner.padEnd(20)} ${paint(r.status)}  ${dim(r.headline || '')}`)
    }

    const bundle = task.evidence
    if (bundle) {
      out('', `${C.bold}evidence${C.off}`)
      for (const c of bundle.criteria_status || []) out(`  ${paint(c.status).padEnd(18)} ${c.criterion}`)
      for (const [field, title] of [
        ['unverified', 'NOT checked'],
        ['limitations', 'does not handle'],
        ['risks', 'could still break']
      ]) {
        for (const item of bundle[field] || []) out(`  ${C.yellow}${title}${C.off}  ${item}`)
      }
    }

    if ((task.delegations || []).length) {
      out('', `${C.bold}delegations${C.off}`)
      for (const d of task.delegations) {
        const state = d.finished_at ? d.outcome || 'finished' : `${C.yellow}running${C.off}`
        const model = d.model_known === false ? `${d.model} ${C.yellow}unknown to the registry${C.off}` : d.model
        const extra = [
          d.level ? `level ${d.level}` : null,
          d.effort ? `effort ${d.effort}` : null,
          d.fallback_from ? `${C.yellow}fallback from ${d.fallback_from}${C.off}` : null,
          d.rework_required === true ? `${C.red}rework was needed${C.off}` : null
        ].filter(Boolean)
        out(`  ${d.id}  ${d.to} ${dim(`(${model})`)}  ${state}${extra.length ? `  ${extra.join(' · ')}` : ''}`)
        out(dim(`      ${d.purpose || '(no purpose given)'}`))
        if (d.reasons) out(dim(`      why: ${d.reasons}`))
      }
    }

    const reviews = api.listReviews({ task_id: task.id })
    if (reviews.length) {
      out('', `${C.bold}reviews${C.off}`)
      for (const r of reviews) {
        const slot = r.slot ? ` ${dim(`slot ${r.slot}`)}` : ''
        const gate = r.blocking === false ? ` ${dim('(not blocking)')}` : ''
        out(`  round ${r.round}  ${r.reviewer}${slot}${gate}  ${paint(r.verdict)}  ${dim(r.summary || '')}`)
        for (const f of r.findings || []) {
          // A finding with no evidence reads as what it is: unproven. Severity is
          // left as filed, so nothing is hidden by the normalisation. A finding
          // written before confidence existed shows none — printing a default
          // would put a claim in a reviewer's mouth that they never made.
          const conf = f.confidence
            ? `/${f.confidence === 'hypothesis' ? `${C.yellow}hypothesis${C.off}` : dim(f.confidence)}`
            : ''
          out(`    [${f.severity}${conf}] ${f.file || '—'}${f.line ? `:${f.line}` : ''} ${f.note}`)
          if (f.evidence) out(dim(`        shown by: ${f.evidence}`))
          if (f.criterion) out(dim(`        criterion: ${f.criterion}`))
          if (f.recommendation) out(dim(`        do: ${f.recommendation}`))
        }
      }
    }
    const messages = await api.getMessages({ task_id: task.id, agent_id: task.owner || api.agentId })
    if (messages.length) {
      out('', `${C.bold}messages${C.off}`)
      for (const m of messages) out(`  ${m.from_agent} -> ${describeTo(m.to)}  ${dim(m.message_type)}  ${m.subject || m.body.slice(0, 60)}`)
    }
  },

  async inbox(api, { args, flags }) {
    const who = args[0] || api.agentId
    const list = await api.getMessages({ agent_id: who, unread_only: Boolean(flags.unread) })
    if (!list.length) return out(dim(`nothing addressed to ${who}`))
    for (const m of list) {
      const read = m.read_by && m.read_by[who] ? dim('read') : `${C.yellow}unread${C.off}`
      out(
        `${m.id}  ${dim(m.created_at)}  ${read}`,
        `  ${m.from_agent} -> ${describeTo(m.to)}  ${C.bold}${m.message_type}${C.off}${m.task_id ? dim(`  task ${m.task_id}`) : ''}`,
        `  ${m.subject || ''}`,
        m.body
          .split('\n')
          .map((l) => `    ${l}`)
          .join('\n'),
        ''
      )
    }
  },

  async thread(api, { args }) {
    for (const m of api.getThread({ thread_id: args[0] })) {
      out(`${dim(m.created_at)} ${C.bold}${m.from_agent}${C.off} -> ${describeTo(m.to)} (${m.message_type})`, m.body, '')
    }
  },

  // Read-only. `--json` is the interface for skills (e.g. /codex-review runs
  // `collab reviews --reviewer codex --pending --json`) so they never read
  // .collab/ files directly. The filter is domain/reviews.mjs listReviews; each
  // row carries its task's title and status, and `status: "stale"` marks a
  // pending review whose task is finished or gone.
  async reviews(api, { flags }) {
    const list = api.listReviews({
      pending_only: Boolean(flags.pending),
      reviewer: typeof flags.reviewer === 'string' ? flags.reviewer : null,
      task_id: typeof flags.task === 'string' ? flags.task : null
    })
    const rows = list.map((r) => {
      const task = api.store.get('tasks', r.task_id)
      const finished = !task || ['completed', 'cancelled'].includes(task.status)
      return {
        id: r.id,
        task_id: r.task_id,
        round: r.round,
        verdict: r.verdict,
        status: r.verdict === 'released' ? 'released' : r.verdict !== 'pending' ? 'answered' : finished ? 'stale' : 'pending',
        author: r.author,
        reviewer: r.reviewer,
        requested_by: r.requested_by,
        created_at: r.created_at,
        submitted_at: r.submitted_at || null,
        summary: r.summary || r.release_reason || null,
        task_title: task ? task.title : null,
        task_status: task ? task.status : null,
        // Which question the review answered and how strong each finding was — severity and
        // proven/hypothesis, not the text — so a script can count real rounds without parsing prose.
        slot: r.slot || null,
        blocking: r.blocking === undefined ? null : r.blocking,
        // What was asked and how independent the answer is.
        instructions: r.instructions || '',
        independence: r.independence || null,
        findings: (r.findings || []).map((f) => ({ severity: f.severity || null, confidence: f.confidence || null }))
      }
    })
    if (flags.json) return out(JSON.stringify(rows, null, 2))
    if (!rows.length) return out(dim('no reviews'))
    for (const r of rows) {
      const stale = r.status === 'stale' ? `  ${C.yellow}stale — task ${r.task_status || 'gone'}${C.off}` : ''
      out(`${r.id}  task ${r.task_id}  round ${r.round}  ${r.author} -> ${r.reviewer}  ${paint(r.verdict)}${stale}`)
      out(dim(`   ${r.task_title || '(task no longer exists)'}`))
      if (r.summary) out(dim(`   ${r.summary}`))
    }
  },

  // A stuck review the owner sees in `collab reviews --pending` and wants
  // cleared by hand, rather than through the agent that requested or was routed
  // it. `collab task <id>` names the review id this takes.
  async 'release-review'(api, { args, flags }) {
    const result = await api.releaseReview({ review_id: args[0], reason: flags.reason || flags.why || '' })
    out(`${C.yellow}released${C.off} ${result.review.id}${result.task_status ? dim(`  task now ${result.task_status}`) : ''}`)
  },

  async decisions(api, { flags }) {
    const list = api.listDecisions({ status: flags.status })
    if (!list.length) return out(dim('no decisions recorded'))
    for (const d of list) {
      out(`${d.id}  ${paint(d.status)}  ${C.bold}${d.title}${C.off}`)
      for (const p of d.positions || []) out(dim(`   ${p.agent} favours "${p.option}": ${p.rationale}`))
      if (d.outcome) out(`   -> ${d.outcome}${d.adr_ref ? dim(`  (${d.adr_ref})`) : ''}`)
      if (d.status === 'decided' && !d.adr_ref) {
        out(dim("   no ADR yet — if this binds everyone, write it into the project's decision records and set adr_ref"))
      }
    }
  },

  async approvals(api) {
    const list = api.listApprovals({ pending_only: true })
    if (!list.length) return out(dim('nothing is waiting on you'))
    for (const a of list) {
      out(
        `${C.yellow}${a.id}${C.off}  ${C.bold}${a.action_class}${C.off}  requested by ${a.requested_by}`,
        `  action  ${a.action.summary || a.action.command}`,
        `  reason  ${a.reason}`,
        a.details ? `  detail  ${a.details}` : '',
        a.cost_estimate ? `  ${C.yellow}cost${C.off}    ${a.cost_estimate}` : '',
        a.task_id ? `  blocks  task ${a.task_id}` : '',
        a.expired ? `  ${C.red}expired${C.off}` : dim(`  expires ${a.expires_at}`),
        ''
      )
    }
    out(dim('answer with: collab approve <id>   (or: collab reject <id> --note "...")'))
  },

  // `collab role restore <agent> <role>`: give back a role an agent suspended itself. The owner's decision, with the
  // same two barriers as an approval (not an agent's shell, an interactive terminal); `collab role` alone lists them.
  async role(api, { args }) {
    const [verb, agentId, role] = args
    if (!verb || verb === 'list') {
      const waiting = api.doctor().suspended_roles || []
      if (!waiting.length) return out(dim('no suspended roles'))
      for (const s of waiting) out(`${s.agent.padEnd(10)} ${s.role.padEnd(20)} ${s.at}  ${s.reason}`, dim(`           give back: ${s.restore}   take away for good: untick it in the panel`))
      return
    }
    if (verb !== 'restore' || !agentId || !role) throw new CollabError('INVALID_INPUT', 'usage: collab role [list] | collab role restore <agent> <role>')
    if (process.env.COLLAB_AGENT_ID) {
      process.stderr.write(`refusing: COLLAB_AGENT_ID is set to "${process.env.COLLAB_AGENT_ID}", so this is an agent's shell.\nRoles are given back by the owner, at their own terminal.\n`)
      process.exit(3)
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      process.stderr.write("refusing: collab role restore needs an interactive terminal — it is the owner's decision, not a script's.\n")
      process.exit(3)
    }
    // The domain function directly, as approvals are answered: the agents' API has no restore on purpose.
    const result = await restoreRole(api.ctx, { agent_id: agentId, role })
    out(`${C.green}restored${C.off}  ${result.restored.agent_id} holds ${result.restored.role} again`)
  },

  approve: (api, parsed) => resolveApprovalInteractively(api, parsed, 'granted'),
  reject: (api, parsed) => resolveApprovalInteractively(api, parsed, 'denied'),

  async decide(api, { args, flags }) {
    // The owner settling a disagreement the agents could not. It is recorded as the owner's, so it is made the way
    // an approval is: not from an agent's shell, and only at an interactive terminal.
    // Every marker an agent's shell carries (the same list as the architecture engine's owner gate).
    const agent = ['COLLAB_AGENT_ID', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID'].find((k) => process.env[k])
    if (agent) {
      process.stderr.write(`refusing: ${agent} is set, so this is an agent's shell.\nA decision recorded as the owner's is made by the owner, at their own terminal.\n`)
      process.exit(3)
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      process.stderr.write("refusing: collab decide needs an interactive terminal — it is the owner's decision, not a script's.\n")
      process.exit(3)
    }
    const shown = api.listDecisions().find((d) => d.id === args[0])
    if (!shown) {
      process.stderr.write(`no decision ${args[0]}\n`)
      process.exit(1)
    }
    out('', `${C.bold}${shown.title}${C.off} (${shown.status})`, ...(shown.positions || []).map((p) => `  ${p.agent}: ${p.option || ''} — ${p.rationale || ''}`), `  outcome  ${args.slice(1).join(' ') || flags.outcome}`, '')
    // Barrier 3, as for approvals: the id typed back after reading what is being decided.
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const typed = await rl.question('Type the decision id to record this as your decision, anything else to abort: ')
    rl.close()
    if (typed.trim() !== shown.id) {
      out('aborted — nothing changed')
      process.exit(0)
    }
    const decision = resolveDecision(api.ctx, {
      decision_id: args[0],
      outcome: args.slice(1).join(' ') || flags.outcome,
      rationale: flags.why || 'owner decision',
      adr_ref: flags.adr || null,
      decided_by_kind: 'user'
    })
    const settled = await decision
    out(`${C.green}decided${C.off} ${settled.id}: ${settled.outcome}`)
    if (!settled.adr_ref) out(dim("if this binds everyone, write it into the project's decision records and re-run with --adr <path>"))
  },

  // The owner closing tasks around the review gate, or reopening a closed one (domain/owner.mjs). The domain functions
  // directly, as approvals are answered: the agents' API has neither on purpose. Same barriers as an approval.
  async close(api, { args, flags }) {
    const outcome = flags.cancel ? 'cancelled' : flags.complete ? 'completed' : null
    if (!args.length || !outcome || flags.cancel === flags.complete || typeof flags.reason !== 'string') {
      throw new CollabError('INVALID_INPUT', 'usage: collab close <task-id>… (--complete | --cancel) --reason "why"')
    }
    refuseUnlessOwnerAtTerminal('collab close')
    const result = await ownerCloseTasks(api.ctx, { task_ids: args, outcome, reason: flags.reason })
    for (const r of result.closed) {
      out(`${paint(r.status)}  ${r.id}  (was ${r.from_status})` +
        dim(`${r.released_reviews.length ? `  reviews released: ${r.released_reviews.length}` : ''}${r.closed_delegations ? `  delegations closed: ${r.closed_delegations}` : ''}${r.denied_approval ? `  approval denied: ${r.denied_approval}` : ''}`))
    }
  },

  async reopen(api, { args, flags }) {
    if (args.length !== 1 || typeof flags.reason !== 'string') throw new CollabError('INVALID_INPUT', 'usage: collab reopen <task-id> --reason "why"')
    refuseUnlessOwnerAtTerminal('collab reopen')
    const result = await ownerReopenTask(api.ctx, { task_id: args[0], reason: flags.reason })
    out(`${paint(result.status)}  ${result.id}  (was ${result.from_status}); nobody holds it, any agent with its role may take it`)
  },

  async runs(api, { flags }) {
    const list = api.listRuns({ failed_only: Boolean(flags.failed) })
    if (!list.length) return out(dim('no runs'))
    for (const r of list) {
      out(`${r.id}  ${paint(r.status)}  ${r.runner}${r.args.length ? ` ${r.args.join(' ')}` : ''}  ${dim(r.result?.headline || '')}`)
    }
  },

  async run(api, { args }) {
    const run = api.getRun({ run_id: args[0] })
    out(`${run.runner}  ${paint(run.status)}  ${run.result?.headline || ''}`, dim(run.command), '', run.log_tail || '')
  },

  // The ladder, for a human or a script that needs a model name and should not
  // carry one in its own source. `doctor` says whether the ids are still true.
  async models(api, { flags }) {
    const answer = api.listModels()
    if (flags.json) return out(JSON.stringify(answer, null, 2))
    for (const level of answer.levels) {
      out(`${C.bold}${level.id}${C.off} ${dim(level.summary)}`)
      for (const ref of level.models) {
        const model = answer.models.find((m) => m.ref === ref)
        const caveat = model.verified === 'unverified' ? ` ${C.yellow}unverified${C.off}` : ''
        const effort = model.effort ? ` ${dim(`effort ${model.effort}`)}` : ''
        // What to do when it fails, where the reader looks for a model: its substitute, or "stop" (no substitute).
        const onFail = model.fallback_policy === 'stop' ? ` ${C.yellow}no fallback: stop${C.off}` : model.fallback ? ` ${dim(`fallback ${model.fallback}`)}` : ''
        out(`  ${ref.padEnd(18)} ${model.id.padEnd(28)} ${dim(`${model.vendor} · ${model.agent}${model.cost_class ? ` · ${model.cost_class}` : ''}`)}${effort}${caveat}${onFail}`)
      }
      out('')
    }
    const spare = answer.models.filter((m) => !m.level)
    if (spare.length) out(dim(`no rung of their own (fallback only): ${spare.map((m) => m.ref).join(', ')}`), '')
    for (const vendor of answer.vendors) {
      if (!vendor.checkable) out(dim(`${vendor.name}: no catalog here — ids are ${vendor.verified || 'unconfirmed'}, see collab doctor`))
    }
  },

  async log(api, { flags }) {
    for (const e of api.events({ limit: Number(flags.tail || 40) })) {
      out(`${dim(e.ts)}  ${e.actor.padEnd(8)} ${C.bold}${e.type.padEnd(22)}${C.off} ${e.subject?.id || ''} ${dim(JSON.stringify(e.data))}`)
    }
  },

  async brief(api, { args }) {
    const agent = api.getAgent({ agent_id: args[0] || api.agentId })
    out(`${C.bold}${agent.name}${C.off} (${agent.id}) — ${agent.provider}`, '')
    out(`roles         ${agent.roles.join(', ')}`)
    out(`capabilities  ${agent.capabilities.join(', ')}`, '')
    out(agent.runtime ? dim(`status ${agent.runtime.effective_status}, last seen ${agent.runtime.last_seen_at || 'never'}`) : '')
    out('', api.registry.agent(agent.id).briefing)
    const declared = api.registry.agent(agent.id)
    if (declared.briefing_file) {
      const path = api.registry.briefingPath(agent.id)
      try {
        out('', readFileSync(path, 'utf8'))
      } catch {
        out('', dim(`(${declared.briefing_file} is not readable from ${path || 'its config directory'})`))
      }
    }
    const project = api.registry.projectBriefing(agent.id)
    if (project?.text) out('', `${C.bold}Project rules${C.off}`, '', project.text)
  },

  async doctor(api) {
    const report = api.doctor()
    out(
      `journal      ${report.journal_root || '—'} ${dim(`(${report.root_source})`)}`,
      `state        ${report.state_dir}`,
      `worktree     ${report.worktree || '—'}`,
      `config       ${report.config}`,
      `registry     ${report.registry}`,
      `install      ${report.install_root}`,
      ''
    )
    if (report.ignored_env.length) {
      out(
        `${C.yellow}ignored env${C.off}  ${report.ignored_env.join(', ')} — not runtime inputs; config comes only from the registry`,
        ''
      )
    }
    if (report.journal_kind === 'legacy') {
      out(
        `${C.yellow}note${C.off}         this journal predates the bound marker, so a copy of it would not be recognised.`,
        '             After checking it is this project\'s own, run: collab init --adopt',
        ''
      )
    }
    out(`${C.bold}agents${C.off}`)
    for (const a of report.agents) {
      const mark = a.reachable ? `${C.green}ok${C.off}` : `${C.red}unavailable${C.off}`
      out(`  ${a.id.padEnd(8)} ${mark}  ${dim(a.how)}  ${dim(`runtime ${a.runtime_status}`)}`)
      if (a.note) out(`  ${' '.repeat(8)} ${dim(a.note)}`)
      if (a.fix) out(`  ${' '.repeat(8)} ${C.yellow}fix:${C.off} ${a.fix}`)
    }
    // Known vendor CLIs on this machine that the catalog has no adapter for (skill vendor-probe): only a PATH lookup.
    const unknown = await unadaptedVendors()
    if (unknown.length) {
      out('', `${C.bold}found without an adapter${C.off} ${dim('(collab cannot work with these yet)')}`)
      for (const v of unknown) {
        out(`  ${v.binary.padEnd(8)} ${C.yellow}no adapter${C.off}  ${dim(`${v.vendor} · ${v.path}`)}`)
        if (v.advice) out(`  ${' '.repeat(8)} ${C.yellow}note:${C.off} ${v.advice}`)
        else out(`  ${' '.repeat(8)} ${C.yellow}tell it:${C.off} ${v.phrase}`)
      }
    }
    out('', `${C.bold}runners${C.off}`)
    if (!report.runners.length) out(dim('  none — declare them in the project registry entry'))
    for (const r of report.runners) out(`  ${r.id.padEnd(22)} ${dim(r.summary)}`)
    out('', `${C.bold}models${C.off} ${dim('(the level ladder; ids are checked against the vendor where that is possible)')}`)
    for (const v of report.models || []) {
      const mark =
        v.status === 'ok'
          ? `${C.green}ok${C.off}`
          : v.status === 'drift'
            ? `${C.red}drift${C.off}`
            : v.status === 'unreadable'
              ? `${C.yellow}unreadable${C.off}`
              : `${C.yellow}unverifiable${C.off}`
      out(`  ${v.vendor.padEnd(12)} ${mark}  ${dim(`${v.declared} model${v.declared === 1 ? '' : 's'} for ${v.agent}`)}`)
      if (v.status === 'drift') {
        out(`  ${' '.repeat(12)} ${C.red}gone from the catalog:${C.off} ${v.missing.join(', ')}`)
      }
      if (v.appeared?.length) out(`  ${' '.repeat(12)} ${dim(`the catalog also has: ${v.appeared.join(', ')}`)}`)
      if (v.detail) out(`  ${' '.repeat(12)} ${dim(v.detail)}`)
      if (v.status === 'unverifiable' && ['owner', 'catalog'].includes(v.verified)) {
        out(`  ${' '.repeat(12)} ${dim(`verified by ${v.verified}${v.verified_at ? ` on ${v.verified_at}` : ''} — not re-checked here`)}`)
      }
    }
    if (report.unheld_roles.length) {
      out('', dim(`roles nobody holds: ${report.unheld_roles.join(', ')} — register an agent for them when you need one`))
    }
    for (const s of report.suspended_roles || []) {
      out('', `${C.yellow}suspended${C.off}   ${s.agent} ${s.role}: ${s.reason} — give back: ${s.restore}`)
    }
    for (const conflict of report.fact_conflicts || []) {
      out('', `${C.red}cannot${C.off}      ${conflict.agent} holds ${conflict.role}, but on this machine: ${conflict.reasons.join('; ')}`)
    }
    for (const problem of report.independence?.problems || []) {
      out('', `${C.red}unreviewed${C.off}  ${problem.message} — give ${problem.reviewer_role} to another agent`)
    }
    for (const note of report.independence?.notes || []) {
      out('', dim(`one vendor  ${note.message} — a different, not weaker model reviews`))
    }
    for (const task of report.orphaned_tasks || []) {
      out('', `${C.red}orphaned${C.off}  ${task.id} (${task.status}) asks for role ${task.role}, which nobody holds — it can never be claimed: "${task.title}"`)
    }
  },

  async sweep(api) {
    const result = await api.sweep()
    out(`released ${result.released.length}, marked offline ${result.marked_offline.length}`)
    for (const id of result.released) out(dim(`  released ${id}`))
    for (const id of result.marked_offline) out(dim(`  offline  ${id}`))
  },

  // A working copy per writing task: `git worktree` + a branch, recorded on the
  // task and in <state>/worktrees.json so the claim-guard hook can hold the
  // task's claim inside it. Git runs here, in the caller's code root; the
  // journal only records (domain/worktrees.mjs).
  async worktree(api, { args, flags }) {
    const [sub, ...rest] = args
    const codeRoot = api.roots?.codeRoot
    if (!codeRoot) throw new CollabError('INVALID_INPUT', 'collab worktree needs a git working tree with a journal')
    const settings = api.projectSettings()
    const copiesDir = join(codeRoot, ...settings.worktrees_dir.split('/'))
    const git = (cwd, gitArgs) => runGit(cwd, gitArgs).trim()
    const slugOf = (value) =>
      String(value || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40)

    if (sub === 'add') {
      const taskId = rest[0]
      if (!taskId) throw new CollabError('INVALID_INPUT', 'usage: collab worktree add <task-id> [--slug <name>] [--base <ref>]')
      const task = api.getTask({ task_id: taskId })
      const slug = slugOf(flags.slug) || slugOf(task.title) || 'work'
      const name = `${task.id}-${slug}`
      const dir = join(copiesDir, name)
      const branch = `agent/${name}`
      const base = git(codeRoot, ['rev-parse', '--verify', `${flags.base || 'HEAD'}^{commit}`])
      if (existsSync(dir)) throw new CollabError('PATH_CONFLICT', `${dir} already exists`)
      git(codeRoot, ['worktree', 'add', dir, '-b', branch, base])
      const record = await api.registerWorktree({ task_id: task.id, path: realpath(dir), branch, git_base: base })
      out(
        `${C.bold}${record.path}${C.off}`,
        `  branch   ${branch}`,
        `  base     ${base.slice(0, 12)}`,
        `  task     ${task.id}  ${task.title}`,
        ...cloneLines(cloneIntoCopy({ codeRoot, copyDir: dir, paths: settings.worktree_clone })),
        ...hookLines(runWorktreeHooks({ commands: settings.worktree_hooks.add, task: task.id, copy: record.path, cwd: codeRoot })),
        dim('  edits inside it are held to this task\'s claim_files by the claim-guard hook; build there with its own DerivedData/test DB name')
      )
      return
    }
    if (sub === 'snapshot') {
      const ref = rest[0] || 'HEAD'
      const sha = git(codeRoot, ['rev-parse', '--verify', `${ref}^{commit}`])
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
      const dir = join(copiesDir, `${slugOf(flags.name) || 'audit'}-${stamp}-${sha.slice(0, 7)}`)
      if (existsSync(dir)) throw new CollabError('PATH_CONFLICT', `${dir} already exists`)
      git(codeRoot, ['worktree', 'add', '--detach', dir, sha])
      const record = await api.registerWorktree({ path: realpath(dir), git_base: sha, kind: 'snapshot' })
      out(
        `${C.bold}${record.path}${C.off}`,
        `  detached at ${sha.slice(0, 12)} — read-only snapshot for audits (claim-guard blocks edits in it)`,
        ...cloneLines(cloneIntoCopy({ codeRoot, copyDir: dir, paths: settings.worktree_clone }))
      )
      return
    }
    if (sub === 'list' || sub === undefined) {
      const copies = api.listWorktrees()
      if (!copies.length) {
        out(dim('no working copies on record — collab worktree add <task-id>'))
        return
      }
      for (const c of copies) {
        const state = c.kind === 'snapshot' ? dim('snapshot') : `${c.task_id} ${paint(c.task_status)}${c.task_owner ? dim(` ${c.task_owner}`) : ''}`
        out(`${c.path}`, `  ${state}${c.branch ? dim(`  ${c.branch}`) : ''}${c.removable ? `  ${C.yellow}removable${C.off}` : ''}`)
      }
      return
    }
    if (sub === 'gc') {
      const dry = Boolean(flags['dry-run'])
      const copies = api.listWorktrees().filter((c) => c.removable)
      if (!copies.length) {
        out(dim('nothing to remove: every recorded copy belongs to an open task or is a snapshot'))
        return
      }
      for (const c of copies) {
        if (dry) {
          out(`would remove ${c.path} ${dim(`(${c.task_id} ${c.task_status})`)}`)
          continue
        }
        if (existsSync(c.path)) {
          // Never --force: a copy with uncommitted changes is somebody's work until they say otherwise.
          const dirty = git(c.path, ['--no-optional-locks', 'status', '--porcelain'])
          if (dirty) {
            out(`${C.yellow}kept${C.off}    ${c.path} ${dim('has uncommitted changes — commit or discard them, then gc again')}`)
            continue
          }
          git(codeRoot, ['worktree', 'remove', c.path])
        } else {
          git(codeRoot, ['worktree', 'prune'])
        }
        await api.unregisterWorktree({ path: c.path })
        out(`removed ${c.path} ${dim(`(${c.task_id} ${c.task_status}; branch ${c.branch || '—'} left for the owner to delete)`)}`)
        if (c.task_id) {
          for (const line of hookLines(runWorktreeHooks({ commands: settings.worktree_hooks.remove, task: c.task_id, copy: c.path, cwd: codeRoot }))) out(line)
        }
      }
      return
    }
    if (sub === 'integrate') {
      const taskId = rest[0]
      if (!taskId) throw new CollabError('INVALID_INPUT', 'usage: collab worktree integrate <task-id> [--base <branch>] [--no-check]')
      const mainTree = api.roots?.journalRoot
      if (!mainTree) throw new CollabError('INVALID_INPUT', 'collab worktree integrate needs the journal root (the main working tree)')
      const record = api.listWorktrees().find((c) => c.kind === 'task' && c.task_id === taskId)
      if (!record) throw new CollabError('NOT_FOUND', `task ${taskId} has no working copy on record (collab worktree list)`, { id: taskId })
      if (!existsSync(record.path)) throw new CollabError('NOT_FOUND', `the copy of ${taskId} is recorded at ${record.path} but is not there`, { path: record.path })
      const result = integrateWorktree({
        mainTree,
        copy: record.path,
        branch: record.branch,
        base: typeof flags.base === 'string' ? flags.base : null,
        task: taskId,
        commands: settings.integrate_check,
        skipCheck: flags['no-check'] === true,
        ...(settings.integrate_check_timeout_minutes ? { timeoutMs: settings.integrate_check_timeout_minutes * 60 * 1000 } : {})
      })
      out(
        `${C.green}integrated${C.off} ${result.branch} -> ${result.base}`,
        `  ${result.moved ? `${result.before.slice(0, 12)} -> ${result.after.slice(0, 12)}` : `${result.after.slice(0, 12)} (already contained; nothing to move)`}`,
        ...(result.skipped_check
          ? [`  ${C.yellow}checks skipped${C.off} (--no-check)${result.ran_without_project_check ? dim(' — the project defines no integrate_check') : ''}`]
          : result.checks.map((c) => `  ${C.green}ok${C.off} ${c.argv.join(' ')} ${dim(`${c.seconds}s`)}`)),
        dim(`  the copy and its branch are left as they are — collab worktree gc after the task closes`)
      )
      return
    }
    throw new CollabError('INVALID_INPUT', 'usage: collab worktree add <task-id> [--slug s] [--base ref] | snapshot [ref] [--name n] | list | gc [--dry-run] | integrate <task-id> [--base branch] [--no-check]')
  },

  help() {
    out(
      `${C.bold}collab${C.off} — shared state for the agents working on this project`,
      '',
      '  connect [--id <id>] [--no-journal] [--dry-run]  put this project under the kit: registry entry (write scope, gate, platform) + journal (none with --no-journal); owner only',
      '  disconnect [--dry-run]  take this project off the registry; its journal stays; owner only',
      '  notes install <skill> <draft-file> [--project <id>] [--dry-run]  put a drafted project note for a skill (verify, ui-shot, device-run, db-migration, api-change, analytics-plan, architecture, ui-review) or a settings file (ui-review.json, architecture.json) into the registry; shows what changes; owner only',
      '  init                   create the journal (.collab/) for this project; nothing else creates it',
      '  check-config [--project <id>]  validate the built-in defaults and the project registry',
      '  setup [--agents a,b] [--lead a] [--single-vendor] [--dry-run]  this machine\'s composition: which agents you have, who leads, who holds which role, review mode; owner only',
      '  setup --project        narrow the composition for this project (which agents take part here)',
      '  project [--json]       journal root, worktree, registry project and config source for this directory',
      '  ui [--port N] [--project <id>] [--no-open]  open the local read-only panel',
      '  status                 who is doing what, what is waiting, what the tree looks like',
      '  tasks [--all] [--stream <name|none>]  list tasks; --stream narrows to one line of work, "none" to tasks outside any',
      '  task <id>              one task with its reviews and messages',
      '  task accept <id> --reason "…"  complete a task whose review gate is stuck (changes_requested, sent back to work, parked) on the owner\'s word; recorded as owner_decision; owner only',
      '  task accept <id>="…" <id>="…"…  the same for several tasks, each with its own reason (--reason for an id without one); confirmed by typing how many',
      '  inbox [agent]          messages addressed to an agent',
      '  thread <id>            one conversation',
      '  reviews [--reviewer <agent>] [--pending] [--task <id>] [--json]  reviews, verdicts and their tasks (read-only)',
      '  release-review <id> [--reason "..."]  void a stuck pending review; gating it moves the task to blocked',
      '  decisions [--status]   decisions and open disagreements',
      '  approvals              what is waiting on you',
      `  approve <id>           ${C.yellow}authorise a request. Interactive terminal only${C.off}`,
      `  reject <id> --note     ${C.yellow}decline a request${C.off}`,
      '  decide <id> <outcome>  settle a disagreement the agents could not',
      '  close <id>… (--complete|--cancel) --reason "…"  close tasks around the review gate, marked as closed by the owner; owner only',
      '  reopen <id> --reason "…"  put a completed or cancelled task back in the pool (created, nobody holds it); owner only',
      '  role [list]            roles agents suspended themselves ("cannot do it here")',
      `  role restore <agent> <role>  ${C.yellow}give a suspended role back. Interactive terminal only${C.off}`,
      '  runs [--failed]        check results',
      '  run <id>               one check result with its log tail',
      '  models [--json]        what each level (L0..L3) means per vendor — ask here instead of naming a model from memory',
      '  log [--tail N]         the audit log',
      '  brief [agent]          what an agent is told about itself — paste this into a new session',
      '  doctor                 roots, config source, agents, adapters, what is unavailable and how to fix it',
      '  sweep                  release work abandoned by an agent that went away',
      '  worktree add <task-id> [--slug s] [--base ref]   a working copy + branch agent/<task>-<slug> for one task (claims held inside it)',
      '  worktree snapshot [ref] [--name n]               a detached read-only copy for audits',
      '  worktree list | gc [--dry-run]                   recorded copies; remove the copies of closed tasks',
      '  worktree integrate <task-id> [--base b] [--no-check]  rebase the task branch onto the base, run the project\'s integrate_check in the copy, and only if green fast-forward the base (main tree must stand on it)',
      '',
      dim('  --as <agent>         act as an agent (never unlocks approve/reject)')
    )
  }
}

function describeTo(to) {
  if (!to) return '?'
  if (to.agent) return to.agent
  if (to.role) return `role:${to.role}`
  if (to.capability) return `capability:${to.capability}`
  return '?'
}

function refuseUnlessOwnerAtTerminal(what) {
  if (process.env.COLLAB_AGENT_ID) {
    process.stderr.write(`refusing: COLLAB_AGENT_ID is set to "${process.env.COLLAB_AGENT_ID}", so this is an agent's shell.\n${what} is the owner's, at their own terminal.\n`)
    process.exit(3)
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write(`refusing: ${what} needs an interactive terminal — it is the owner's decision, not a script's.\n`)
    process.exit(3)
  }
}

const ACCEPT_USAGE = 'usage: collab task accept <task-id> --reason "the owner\'s words" | collab task accept <task-id>="reason" <task-id>="reason"…'

// `<id>="reason"` per task; an id without one takes --reason. Every task needs a reason, and none is named twice.
export function parseAcceptTargets(args, flags = {}) {
  const fallback = typeof flags.reason === 'string' ? flags.reason.trim() : ''
  const targets = args.map((arg) => {
    const at = arg.indexOf('=')
    return at < 0 ? { id: arg, reason: fallback } : { id: arg.slice(0, at), reason: arg.slice(at + 1).trim() }
  })
  if (!targets.length || targets.some((t) => !t.id || !t.reason)) throw new CollabError('INVALID_INPUT', ACCEPT_USAGE)
  const twice = targets.map((t) => t.id).filter((id, i, ids) => ids.indexOf(id) !== i)
  if (twice.length) throw new CollabError('INVALID_INPUT', `named twice: ${[...new Set(twice)].join(', ')}`)
  return targets
}

async function acceptTaskInteractively(api, { args, flags }) {
  const targets = parseAcceptTargets(args, flags)
  // Barriers 1 and 2 are the approval's: an agent shell carries COLLAB_AGENT_ID, and a human sits at a terminal.
  refuseUnlessOwnerAtTerminal('collab task accept')

  for (const { id, reason } of targets) {
    const task = api.getTask({ task_id: id })
    const last = api.listReviews({ task_id: id }).filter((r) => r.blocking !== false && r.submitted_at).sort((a, b) => String(a.submitted_at).localeCompare(String(b.submitted_at))).at(-1)
    out(
      '',
      `${C.bold}${task.title}${C.off}  ${task.id}  ${paint(task.status)}`,
      `  last review  ${last ? `${paint(last.verdict)} by ${last.reviewer} — ${(last.findings || []).length} finding(s)` : dim('none submitted')}`,
      `  reason       ${reason}`
    )
  }
  out('', dim(`  accepting completes ${targets.length === 1 ? 'the task' : 'each task'} over this verdict; it is recorded as the owner's decision`), '')
  // Barrier 3: type something only the list above answers — y/n is too easy to answer without reading.
  // One task: its id. Several: how many there are.
  const expected = targets.length === 1 ? targets[0].id : String(targets.length)
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const typed = await rl.question(targets.length === 1
    ? 'Type the task id to ACCEPT the work, anything else to abort: '
    : `Type how many tasks are listed above to ACCEPT them all, anything else to abort: `)
  rl.close()
  if (typed.trim() !== expected) {
    out('aborted — nothing changed')
    process.exit(0)
  }
  let failed = 0
  for (const { id, reason } of targets) {
    try {
      const result = await ownerAcceptTask(api.ctx, { task_id: id, reason })
      out(`${C.green}accepted${C.off} ${result.id}  (was ${result.from_status}; last review ${result.last_review_verdict || 'none'})${result.released_reviews.length ? dim(`  reviews released: ${result.released_reviews.length}`) : ''}`)
    } catch (error) {
      if (!(error instanceof CollabError)) throw error
      failed += 1
      process.stderr.write(`${C.red}not accepted${C.off} ${id}: ${error.code} ${error.message}\n`)
    }
  }
  if (failed) process.exit(1)
}

async function resolveApprovalInteractively(api, { args, flags }, decision) {
  const id = args[0]
  if (!id) throw new CollabError('INVALID_INPUT', `usage: collab ${decision === 'granted' ? 'approve' : 'reject'} <approval-id>`)

  // Barrier 1: an agent shell always carries this variable. Clearing it to get
  // past this line is a deliberate act that shows up in shell history, not an
  // accident an agent can pattern-match its way into.
  if (process.env.COLLAB_AGENT_ID) {
    process.stderr.write(
      `refusing: COLLAB_AGENT_ID is set to "${process.env.COLLAB_AGENT_ID}", so this is an agent's shell.\n` +
        'Approvals are answered by the owner, at their own terminal.\n'
    )
    process.exit(3)
  }
  // Barrier 2: a human is at a terminal.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write('refusing: approve/reject needs an interactive terminal — it is the owner\'s decision, not a script\'s.\n')
    process.exit(3)
  }

  const pending = api.listApprovals({ pending_only: true }).find((a) => a.id === id)
  if (!pending) {
    process.stderr.write(`no pending approval ${id}\n`)
    process.exit(1)
  }

  out(
    '',
    `${C.bold}${pending.action_class}${C.off} requested by ${pending.requested_by}`,
    `  action  ${pending.action.summary || pending.action.command}`,
    `  reason  ${pending.reason}`,
    pending.details ? `  detail  ${pending.details}` : '',
    pending.cost_estimate ? `  ${C.yellow}cost    ${pending.cost_estimate}${C.off}` : '',
    pending.task_id ? `  blocks  task ${pending.task_id}` : '',
    ''
  )

  // Barrier 3: type the id back. y/n is too easy to answer without reading.
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const typed = await rl.question(`Type the approval id to ${decision === 'granted' ? 'GRANT' : 'DENY'} it, anything else to abort: `)
  rl.close()
  if (typed.trim() !== id) {
    out('aborted — nothing changed')
    process.exit(0)
  }

  const resolved = await resolveApproval(api.ctx, {
    approval_id: id,
    decision,
    note: flags.note || '',
    channel: 'cli-tty',
    // Recorded so a forged grant is visible in the audit log rather than
    // indistinguishable from a real one.
    evidence: { pid: process.pid, ppid: process.ppid, tty: Boolean(process.stdin.isTTY), term: process.env.TERM || null }
  })
  out(`${decision === 'granted' ? C.green : C.yellow}${decision}${C.off} ${resolved.id}`)
  if (resolved.task_id) out(dim(`task ${resolved.task_id} is unblocked`))
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const trusted = trustedOptions(options)
  const [command = 'help', ...rest] = argv
  const parsed = parseArgs(rest)
  if (command === 'help' || command === '--help') return COMMANDS.help()
  // assumeHuman lets the tests stand in for the person at the terminal. It is a
  // parameter of main(), which bin/collab calls with none — never an env var.
  if (STANDALONE[command]) return STANDALONE[command](parsed, { ...trusted, ...(options.assumeHuman === true ? { assumeHuman: true } : {}) })

  const handler = COMMANDS[command]
  if (!handler) {
    process.stderr.write(`unknown command "${command}"\n`)
    COMMANDS.help()
    process.exit(1)
  }

  try {
    // The CLI acts as the owner's stand-in; the default identity is used only
    // for reads, and approve/reject refuse to use it at all.
    const api = createApi({ agentId: parsed.flags.as || process.env.COLLAB_AGENT_ID || defaultIdentity(trusted), ...trusted, probeEnv: probeEnvFrom(trusted) })
    await handler(api, parsed)
  } catch (error) {
    if (error instanceof CollabError) {
      printError(error)
      process.exit(1)
    }
    throw error
  }
}

const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return false
  }
})()
if (invokedDirectly) main()
