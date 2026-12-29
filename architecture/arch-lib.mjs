// Architecture rehabilitation pipeline — the engine (skills/architecture/SKILL.md).
//
// One repository has one pipeline. Its state lives in `<git-common-dir>/architecture-pipeline/`, so it is
// never tracked, is shared by every worktree of the repository and survives any session:
//   state.json    sources, findings, roadmap, per-task runtime, run, baseline, assessment (one atomic file)
//   events.jsonl  append-only log of every transition
//   evidence/     raw output of every check and every review this engine ran
//
// The engine holds no model and makes no judgement. What it does own is the part that must not depend on an
// agent's word: it runs the checks and the reviewer itself, binds their result to the commit they saw, and
// refuses a stage change that has no such record. A new commit after a check or a review voids both.
//
// No dependencies beyond node and git: the kit has no package.json.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const SCHEMA_VERSION = 1
const HERE = path.dirname(fileURLToPath(import.meta.url))

export class ArchError extends Error {
  constructor(message, code = 65) {
    super(message)
    this.code = code
  }
}
const fail = (message, code) => {
  throw new ArchError(message, code)
}

// pending → planned → plan_reviewed → in_progress → checked → reviewed → done; a failed check or a review with
// findings sends the task back to in_progress (a repair cycle). blocked keeps the stage it came from.
export const STAGES = Object.freeze(['pending', 'planned', 'plan_reviewed', 'in_progress', 'checked', 'reviewed', 'done', 'blocked', 'deferred', 'rolled_back'])
const ACTIVE = new Set(['planned', 'plan_reviewed', 'in_progress', 'checked', 'reviewed'])
const TERMINAL = new Set(['done', 'deferred', 'rolled_back'])
export const LEVELS = Object.freeze(['L0', 'L1', 'L2', 'L3'])
export const KINDS = Object.freeze([
  'modularity', 'coupling', 'cycle', 'separation', 'ownership', 'consolidation', 'scatter', 'complexity',
  'state', 'concurrency', 'testability', 'dead_code', 'abstraction', 'security', 'reliability', 'maintainability'
])
export const RISK_CLASSES = Object.freeze(['none', 'destructive', 'data', 'security', 'production', 'financial'])
export const FINDING_STATUSES = Object.freeze(['open', 'fixed', 'outdated', 'unverified', 'wontfix'])
const BLOCKING = new Set(['blocker', 'major'])

export const DEFAULT_CONFIG = Object.freeze({
  base: 'main',
  mode: 'supervised',
  concurrency: 1,
  target_score: 9,
  // Globs of what earlier work left behind: audits, remediation plans, roadmaps, decisions.
  sources: ['docs/**/*audit*.md', 'docs/**/*AUDIT*.md', 'docs/decisions/*.md', 'docs/adr/*.md'],
  // Numbers that say where the architecture stands: `argv` prints `name value` lines (or a single number).
  metrics: [],
  // Where the specifications of the product's features are kept (arch-spec.mjs), and where documents judged
  // obsolete are moved to when the owner says so.
  // `runners` are the only commands a use case's test can be: the use case names one and gives it arguments (a
  // test class, a file). The specification is written by an agent; what may be run to tick it is the owner's.
  spec: { dir: 'docs/spec', archive_dir: 'docs-archive', runners: {} },
  checks: {},
  default_checks: [],
  post_integrate_checks: [],
  worktree: { dir: '.worktrees', branch_prefix: 'arch/', remove: true },
  // allow_stand_in: a reviewer binary named by ARCH_REVIEWER_BIN is refused unless the config says the pipeline is a
  // rehearsal. allow_same_vendor: an author and a reviewer of one vendor are refused unless the owner accepts it here.
  review: { vendor_bin: 'codex', models: { roadmap: 'sol', L0: 'terra', L1: 'terra', L2: 'sol', L3: 'sol' }, effort: 'high', significant_levels: ['L2', 'L3'], timeout_s: 1800, allow_stand_in: false, allow_same_vendor: false },
  budgets: { reviews_per_run: 20, weekly_used_percent_max: 85, machine_minutes_per_run: 60 },
  limits: { repair_cycles: 2, check_retries: 2 },
  approval: { all_tasks: false, risk_classes: ['destructive', 'data', 'security', 'production', 'financial'], levels: ['L3'] }
})

// ---------- small helpers ----------

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex')
const nowIso = (now = new Date()) => now.toISOString()
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v)

function merge(base, over) {
  if (!isObject(base) || !isObject(over)) return over === undefined ? base : over
  const out = { ...base }
  for (const [k, v] of Object.entries(over)) out[k] = merge(base[k], v)
  return out
}

export function git(cwd, args, { allowFail = false, input } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', input, maxBuffer: 512 * 1024 * 1024 })
  if (r.error) fail(`git could not start in ${cwd}: ${r.error.message}`, 69)
  if (r.status !== 0 && !allowFail) fail(`git ${args.join(' ')} failed in ${cwd}: ${(r.stderr || r.stdout || '').trim()}`)
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }
}

// Every command the engine runs for minutes (a check, the reviewer) goes through run-child.mjs, which puts it in
// a process group of its own and kills the whole group on a timeout, on a signal, and when this process dies.
// A bare spawnSync would only ever reach the first process: the shell, not what the shell started.
// On Windows Node ends its own children together with itself: run-child would die with the engine before it could stop
// what the command had started. Detached, it stays to do that.
const OUTLIVES_ENGINE = process.platform === 'win32' ? { detached: true, windowsHide: true } : {}
export function runOwned(argv, { cwd, timeoutS }) {
  const ms = timeoutS * 1000
  const r = spawnSync(process.execPath, [path.join(HERE, 'run-child.mjs'), String(ms), String(process.pid), '--', ...argv], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: ms + 15000, maxBuffer: 256 * 1024 * 1024, ...OUTLIVES_ENGINE })
  const timedOut = r.status === 124 || r.error?.code === 'ETIMEDOUT'
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', timedOut, error: r.error ? r.error.message : r.status === 125 && /\[run-child\]/.test(r.stderr || '') ? (r.stderr.match(/\[run-child\] (.*)/) || [])[1] : null }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

// ---------- where things are ----------

export function locate(cwd) {
  const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { allowFail: true })
  if (common.code !== 0) fail(`${cwd} is not inside a git repository`, 66)
  // The first entry of the worktree list is the main checkout, whichever worktree we were called from.
  const root = git(cwd, ['worktree', 'list', '--porcelain']).out.split('\n')[0].replace(/^worktree /, '')
  return { root, stateDir: path.join(common.out, 'architecture-pipeline') }
}

// One lock primitive for both locks of the pipeline (the state, held per write; the base branch, held for a whole
// integration or rollback).
//
// The lock is a file that appears complete or not at all: its content (who holds it, and a token that names this
// one acquisition) is written to a private file first and hard-linked into place, which fails if the lock exists.
// So there is never a lock without a holder written in it.
//
// A lock whose holder is dead is taken over under a second, short mutex, and only after reading the lock again
// inside it: two processes that both saw the same dead holder cannot both remove a lock, and neither can remove
// the lock the other has just acquired — the token would not match. The mutex is held for a few file calls; if a
// process dies inside that window the mutex stays, and the engine then refuses with the path to remove rather
// than guess.
function readHolder(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}
export function acquire(lock, { waitMs, info = {}, busy }) {
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`
  const mine = `${lock}.new-${token}`
  fs.writeFileSync(mine, JSON.stringify({ pid: process.pid, token, since: nowIso(), ...info }))
  const deadline = Date.now() + waitMs
  try {
    for (;;) {
      try {
        fs.linkSync(mine, lock)
        return () => {
          if (readHolder(lock)?.token === token) fs.rmSync(lock, { force: true })
        }
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
      }
      const holder = readHolder(lock)
      if (!holder) {
        if (!fs.existsSync(lock)) continue // released between the two calls
        fail(`${lock} is not a lock this engine wrote — look at it and remove it by hand`, 75)
      }
      if (!alive(holder.pid)) {
        const mutex = `${lock}.takeover`
        try {
          fs.mkdirSync(mutex)
        } catch (e) {
          if (e.code !== 'EEXIST') throw e
          let age = 0
          try {
            age = Date.now() - fs.statSync(mutex).mtimeMs
          } catch {}
          if (age > 30000) fail(`${mutex} was left behind by a process that died while replacing a dead lock — remove that directory by hand`, 75)
          sleep(20)
          continue
        }
        try {
          if (readHolder(lock)?.token === holder.token) fs.rmSync(lock, { force: true })
        } finally {
          fs.rmdirSync(mutex)
        }
        continue
      }
      if (Date.now() >= deadline) busy(holder)
      sleep(40)
    }
  } finally {
    fs.rmSync(mine, { force: true })
  }
}

function withLock(stateDir, fn) {
  const release = acquire(path.join(stateDir, 'state.lock'), { waitMs: 30000, busy: (holder) => fail(`pipeline state is locked by pid ${holder.pid}`, 75) })
  try {
    return fn()
  } finally {
    release()
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}
function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n')
  fs.renameSync(tmp, file) // an interrupted write never leaves half a state behind
}

export function newState({ configPath, now = new Date() }) {
  return {
    schema_version: SCHEMA_VERSION,
    created_at: nowIso(now),
    updated_at: nowIso(now),
    config_path: configPath,
    paused: null,
    run: null,
    sources: {},
    findings: {},
    roadmap: { version: 0, review: null, tasks: [] },
    tasks: {},
    baseline: null,
    metrics: null,
    assessment: null,
    last_audit: null
  }
}

export function readState(stateDir) {
  const file = path.join(stateDir, 'state.json')
  if (!fs.existsSync(file)) fail('no pipeline here yet — run `arch.mjs init` in this repository first', 66)
  const state = readJson(file)
  if (state.schema_version !== SCHEMA_VERSION) fail(`state.json schema_version ${state.schema_version}, expected ${SCHEMA_VERSION}`)
  return state
}

export function loadConfig(state) {
  if (!fs.existsSync(state.config_path)) fail(`config ${state.config_path} is missing`, 66)
  const config = merge(DEFAULT_CONFIG, readJson(state.config_path))
  if (!['supervised', 'autonomous'].includes(config.mode)) fail(`config mode '${config.mode}' must be supervised or autonomous`, 64)
  for (const [name, def] of Object.entries(config.checks)) validateArgv(def.argv, `check '${name}'`)
  for (const m of config.metrics) validateArgv(m.argv, `metric '${m.name}'`)
  for (const name of [...config.default_checks, ...config.post_integrate_checks]) if (!config.checks[name]) fail(`config names check '${name}' which is not defined in checks`, 64)
  // A limit that is not a number limits nothing ("forever" > 2 is false, and so is 3 > "forever").
  const whole = (value, what, min = 0) => {
    if (!Number.isInteger(value) || value < min) fail(`config ${what} must be a whole number of at least ${min}, not ${JSON.stringify(value)}`, 64)
  }
  whole(config.concurrency, 'concurrency', 1)
  whole(config.limits.repair_cycles, 'limits.repair_cycles')
  whole(config.limits.check_retries, 'limits.check_retries')
  whole(config.budgets.reviews_per_run, 'budgets.reviews_per_run')
  whole(config.budgets.machine_minutes_per_run, 'budgets.machine_minutes_per_run')
  whole(config.review.timeout_s, 'review.timeout_s', 1)
  for (const key of ['weekly_used_percent_max']) if (typeof config.budgets[key] !== 'number') fail(`config budgets.${key} must be a number`, 64)
  // A switch is true or false. The string "false" is neither, and would switch on what it was written to forbid.
  for (const [where, key] of [['review', 'allow_stand_in'], ['review', 'allow_same_vendor'], ['approval', 'all_tasks'], ['worktree', 'remove']]) if (typeof config[where][key] !== 'boolean') fail(`config ${where}.${key} must be true or false, not ${JSON.stringify(config[where][key])}`, 64)
  for (const [where, key] of [['review', 'significant_levels'], ['approval', 'risk_classes'], ['approval', 'levels']]) if (!Array.isArray(config[where][key]) || config[where][key].some((v) => typeof v !== 'string')) fail(`config ${where}.${key} must be a list of strings`, 64)
  for (const [name, def] of Object.entries(config.checks)) if (def.timeout_s !== undefined) whole(def.timeout_s, `check '${name}' timeout_s`, 1)
  if (typeof config.target_score !== 'number' || config.target_score < 0 || config.target_score > 10) fail('config target_score is a number from 0 to 10', 64)
  for (const key of ['dir', 'archive_dir']) {
    const p = config.spec[key]
    if (typeof p !== 'string' || !p || p.startsWith('/') || p.split('/').some((part) => part === '..' || part === '.' || part === '')) fail(`config spec.${key} is a folder inside the repository, not ${JSON.stringify(p)}`, 64)
  }
  if (!isObject(config.spec.runners)) fail('config spec.runners is an object: name → { argv, cwd?, timeout_s?, require_output?, forbid_output? }', 64)
  for (const [name, def] of Object.entries(config.spec.runners)) {
    validateArgv(def?.argv, `spec runner '${name}'`)
    for (const key of ['require_output', 'forbid_output']) {
      if (def[key] === undefined) continue
      try {
        new RegExp(def[key], 'm')
      } catch (e) {
        fail(`config spec runner '${name}': ${key} is not a regular expression (${e.message})`, 64)
      }
    }
  }
  if (typeof config.base !== 'string' || !config.base || config.base === 'HEAD') fail('config base must name a branch (not HEAD): it is where verified work is integrated', 64)
  for (const [name, def] of Object.entries(config.checks)) {
    for (const key of ['require_output', 'forbid_output']) {
      if (def[key] === undefined) continue
      try {
        new RegExp(def[key], 'm')
      } catch (e) {
        fail(`config check '${name}': ${key} is not a regular expression (${e.message})`, 64)
      }
    }
  }
  return config
}
function validateArgv(argv, what) {
  if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== 'string')) fail(`${what}: argv must be a non-empty array of strings`, 64)
}

export function open(cwd) {
  const where = locate(cwd)
  const state = readState(where.stateDir)
  const config = loadConfig(state)
  if (git(where.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${config.base}`], { allowFail: true }).code !== 0) fail(`the base branch '${config.base}' does not exist in this repository`, 66)
  return { ...where, state, config }
}

// Every change of state goes through here: lock, re-read, change, write, log. `fn` returns the events to log.
export function mutate(ctx, command, fn) {
  return withLock(ctx.stateDir, () => {
    const state = readState(ctx.stateDir)
    const events = []
    const result = fn(state, (event) => events.push(event))
    state.updated_at = nowIso()
    writeJsonAtomic(path.join(ctx.stateDir, 'state.json'), state)
    if (events.length) {
      const lines = events.map((e) => JSON.stringify({ at: state.updated_at, command, ...e })).join('\n') + '\n'
      fs.appendFileSync(path.join(ctx.stateDir, 'events.jsonl'), lines)
    }
    ctx.state = state
    return result
  })
}

export function init(cwd, { configPath, base, confirmOwner } = {}) {
  const where = locate(cwd)
  fs.mkdirSync(path.join(where.stateDir, 'evidence'), { recursive: true })
  const file = path.join(where.stateDir, 'state.json')
  const cfg = path.resolve(cwd, configPath || path.join(where.stateDir, 'config.json'))
  if (!fs.existsSync(cfg)) {
    const head = git(where.root, ['rev-parse', '--abbrev-ref', 'HEAD']).out
    if (!base && head === 'HEAD') fail('the main checkout is on a detached HEAD — name the base branch: init --base <branch>', 64)
    fs.mkdirSync(path.dirname(cfg), { recursive: true })
    writeJsonAtomic(cfg, { ...DEFAULT_CONFIG, base: base || head })
  }
  return withLock(where.stateDir, () => {
    if (fs.existsSync(file)) {
      // init on a live pipeline never resets what was done. It can point the pipeline at another config — and
      // since the config is where the checks, the reviewer and the approval rules come from, that is the owner's.
      const state = readJson(file)
      if (state.config_path !== cfg) {
        if (!confirmOwner || !confirmOwner(state.config_path, cfg)) fail(`this pipeline's config is ${state.config_path}; pointing it at another one is the owner's decision — run \`init --config ${cfg}\` yourself at an interactive terminal`, 77)
        state.config_path = cfg
        loadConfig(state)
        writeJsonAtomic(file, state)
        fs.appendFileSync(path.join(where.stateDir, 'events.jsonl'), JSON.stringify({ at: nowIso(), command: 'init', event: 'config', config: cfg }) + '\n')
      }
      return { ...where, created: false, config_path: state.config_path }
    }
    const state = newState({ configPath: cfg })
    loadConfig(state)
    writeJsonAtomic(file, state)
    fs.appendFileSync(path.join(where.stateDir, 'events.jsonl'), JSON.stringify({ at: state.created_at, command: 'init', config: cfg }) + '\n')
    return { ...where, created: true, config_path: cfg }
  })
}

// ---------- discovery: what earlier work left behind ----------

export function globToRegex(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'
        i += glob[i + 2] === '/' ? 2 : 1
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

function staticDir(glob) {
  const i = glob.search(/[*?]/)
  if (i < 0) return glob
  const cut = glob.lastIndexOf('/', i)
  return cut < 0 ? '' : glob.slice(0, cut)
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.build', 'build', 'DerivedData', 'Pods', '.worktrees'])
function walk(root, rel, out) {
  let entries
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !r.includes('/worktrees')) walk(root, r, out)
    } else if (e.isFile()) out.push(r)
  }
}

// Files, not `git ls-files`: a project may keep its documents out of git, and they are sources all the same.
export function listFiles(root, globs) {
  const found = new Set()
  for (const glob of globs) {
    const dir = staticDir(glob)
    const abs = path.join(root, dir)
    if (!fs.existsSync(abs)) continue
    if (fs.statSync(abs).isFile()) {
      found.add(dir)
      continue
    }
    const re = globToRegex(glob)
    const files = []
    walk(root, dir, files)
    for (const f of files) if (re.test(f)) found.add(f)
  }
  return [...found].sort()
}

// A source is "digested" once findings were recorded from the content it has now. An audit lists only what is
// new or changed since — the work already done on an unchanged document is not repeated.
export function scanSources(root, globs, known) {
  const seen = {}
  for (const rel of listFiles(root, globs)) {
    const stat = fs.statSync(path.join(root, rel))
    const hash = sha256(fs.readFileSync(path.join(root, rel)))
    const prev = known[rel]
    const status = !prev ? 'new' : prev.digested_hash === hash ? 'unchanged' : prev.digested_hash ? 'changed' : 'new'
    // What was decided about the document (its verdict, the features it is about) stays with it across audits.
    seen[rel] = { ...(prev || {}), hash, mtime: stat.mtime.toISOString(), bytes: stat.size, digested_hash: prev?.digested_hash || null, digested_at: prev?.digested_at || null, status }
  }
  for (const rel of Object.keys(known)) if (!seen[rel]) seen[rel] = { ...known[rel], status: 'removed' }
  return seen
}

export function parseMetrics(text) {
  const out = {}
  const lone = text.trim()
  if (/^-?\d+(\.\d+)?$/.test(lone)) return { value: Number(lone) }
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][\w.-]*)\s*[:=\s]\s*(-?\d+(?:\.\d+)?)\s*$/)
    if (m) out[m[1]] = Number(m[2])
  }
  return out
}

export function measure(root, metrics) {
  const out = {}
  for (const m of metrics) {
    const r = runOwned(m.argv, { cwd: path.join(root, m.cwd || ''), timeoutS: m.timeout_s || 300 })
    if (r.status !== 0) {
      out[m.name] = { error: r.timedOut ? 'timed out' : r.error || `exit ${r.status}` }
      continue
    }
    const values = parseMetrics(r.stdout)
    // A command that exits 0 and prints no number has measured nothing — which is an error, not a metric of zero.
    out[m.name] = Object.keys(values).length ? { values, higher_is_better: Boolean(m.higher_is_better) } : { error: 'printed no numbers' }
  }
  return out
}

export function audit(ctx) {
  const head = git(ctx.root, ['rev-parse', 'HEAD']).out
  const measured = measure(ctx.root, ctx.config.metrics)
  return mutate(ctx, 'audit', (state, log) => {
    state.sources = scanSources(ctx.root, ctx.config.sources, state.sources)
    const snapshot = { at: nowIso(), head, metrics: measured }
    if (!state.baseline) state.baseline = snapshot
    state.metrics = snapshot
    state.last_audit = { at: snapshot.at, head }
    const by = (s) => Object.entries(state.sources).filter(([, v]) => v.status === s).map(([k]) => k)
    const summary = { new: by('new'), changed: by('changed'), unchanged: by('unchanged').length, removed: by('removed') }
    log({ event: 'audit', head, new: summary.new.length, changed: summary.changed.length, unchanged: summary.unchanged })
    const toRead = [...summary.new, ...summary.changed]
    // The hash goes out with the path and comes back with the findings, so that what is marked digested is the
    // version that was read and not whatever the file has become since.
    return { head, to_read: toRead, source_hashes: Object.fromEntries(toRead.map((rel) => [rel, state.sources[rel].hash])), ...summary, metrics: measured, stale_findings: staleFindings(state, ctx.root) }
  })
}

// A finding names files. If one of them changed since the finding was last checked against the code, the
// finding is no longer known to be true — it has to be looked at again before a task is built on it.
function staleFindings(state, root) {
  const stale = []
  for (const f of Object.values(state.findings)) {
    if (f.status !== 'open' || !f.verified_head) continue
    const files = (f.evidence || []).map((e) => e.replace(/:\d+.*$/, ''))
    if (!files.length) continue
    const r = git(root, ['diff', '--name-only', f.verified_head, 'HEAD', '--', ...files], { allowFail: true })
    if (r.code !== 0 || r.out) stale.push(f.id)
  }
  return stale
}

export function setFindings(ctx, input) {
  const list = Array.isArray(input.findings) ? input.findings : fail('findings file needs a "findings" array', 64)
  const head = git(ctx.root, ['rev-parse', 'HEAD']).out
  for (const f of list) {
    if (!f.id || !/^[A-Za-z0-9][\w.-]*$/.test(f.id)) fail(`finding id '${f.id}' must be letters, digits, dot, dash, underscore`, 64)
    if (!f.title) fail(`finding ${f.id}: title is required`, 64)
    if (!FINDING_STATUSES.includes(f.status)) fail(`finding ${f.id}: status must be one of ${FINDING_STATUSES.join(', ')}`, 64)
    if (f.kind && !KINDS.includes(f.kind)) fail(`finding ${f.id}: kind '${f.kind}' is not one of ${KINDS.join(', ')}`, 64)
    // "open" is a claim about the code as it is now, so it needs a place in the code and a look at it.
    if (f.status === 'open' && !(Array.isArray(f.evidence) && f.evidence.length)) fail(`finding ${f.id}: an open finding needs evidence (file:line); without it the status is 'unverified'`, 64)
    for (const e of f.evidence || []) {
      const file = String(e).replace(/:\d+.*$/, '')
      if (!fs.existsSync(path.join(ctx.root, file))) fail(`finding ${f.id}: evidence '${e}' names a file that does not exist`, 64)
    }
  }
  return mutate(ctx, 'findings', (state, log) => {
    for (const f of list) {
      const prev = state.findings[f.id]
      state.findings[f.id] = {
        id: f.id, title: f.title, kind: f.kind || null, severity: f.severity || 'major', status: f.status,
        source: f.source || prev?.source || null, source_ref: f.source_ref || prev?.source_ref || null,
        evidence: f.evidence || [], note: f.note || null,
        verified_head: f.status === 'unverified' ? prev?.verified_head || null : head, updated_at: nowIso()
      }
    }
    for (const entry of input.digested_sources || []) {
      // The caller says which version it read. The engine does not fill that in for it: the hash on record may
      // already be of a later version than the one the findings came from.
      if (!isObject(entry) || typeof entry.path !== 'string' || typeof entry.hash !== 'string') fail('digested_sources entries are { "path": …, "hash": … } — the hash `audit` gave for that path in source_hashes', 64)
      const rel = entry.path
      const s = state.sources[rel]
      if (!s) fail(`digested source '${rel}' is not a known source — run audit first`, 64)
      const now = fs.existsSync(path.join(ctx.root, rel)) ? sha256(fs.readFileSync(path.join(ctx.root, rel))) : null
      const read = entry.hash
      if (now !== read) fail(`source '${rel}' changed after it was read — run audit and read it again`, 65)
      s.hash = now
      s.digested_hash = s.hash
      s.digested_at = nowIso()
      s.status = 'unchanged'
    }
    log({ event: 'findings', count: list.length, digested: (input.digested_sources || []).length })
    return { recorded: list.length, total: Object.keys(state.findings).length }
  })
}

// ---------- roadmap ----------

export function validateRoadmap(tasks, { config, findings }) {
  const ids = new Set()
  for (const t of tasks) {
    const at = `task ${t.id}`
    if (!t.id || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(t.id)) fail(`task id '${t.id}' must be lower-case letters, digits and dashes`, 64)
    if (ids.has(t.id)) fail(`${at}: duplicate id`, 64)
    ids.add(t.id)
    if (!t.title) fail(`${at}: title is required`, 64)
    if (!KINDS.includes(t.kind)) fail(`${at}: kind '${t.kind}' is not one of ${KINDS.join(', ')}`, 64)
    if (!LEVELS.includes(t.level)) fail(`${at}: level must be one of ${LEVELS.join(', ')}`, 64)
    if (!RISK_CLASSES.includes(t.risk_class || 'none')) fail(`${at}: risk_class must be one of ${RISK_CLASSES.join(', ')}`, 64)
    if (t.feature !== undefined && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(t.feature)) fail(`${at}: feature is the id of a specification (lower-case letters, digits and dashes)`, 64)
    // The files are what keeps two tasks from being changed at once, so a task without them cannot be scheduled.
    if (!Array.isArray(t.files) || !t.files.length) fail(`${at}: files (paths or globs the task may change) are required`, 64)
    // One spelling per path, or `src/a.js` and `./src/a.js` would be two files to the scheduler.
    for (const f of t.files) if (typeof f !== 'string' || !f || f.startsWith('/') || f.startsWith('./') || f.includes('\\') || f.includes('//') || f.split('/').some((part) => part === '..' || part === '.')) fail(`${at}: file '${f}' must be a plain path or glob relative to the repository root (no ./, .., leading / or backslash)`, 64)
    if (!Array.isArray(t.acceptance) || !t.acceptance.length) fail(`${at}: acceptance criteria are required`, 64)
    for (const c of t.checks || []) if (!config.checks[c]) fail(`${at}: check '${c}' is not defined in the config`, 64)
    for (const c of t.extra_checks || []) validateArgv(c.argv, `${at}: extra check '${c.name}'`)
    if (!(t.checks || config.default_checks).length && !(t.extra_checks || []).length) fail(`${at}: no checks — a task nothing can verify is not a task`, 64)
    for (const f of t.findings || []) if (!findings[f]) fail(`${at}: finding '${f}' is not recorded`, 64)
    // Consolidation is finished when there is one owner and the old copies are gone — so both are named up front,
    // and the engine looks for the old names itself when the task is checked.
    if (t.kind === 'consolidation' || t.kind === 'scatter') {
      const c = t.consolidation
      if (!isObject(c) || !c.owner || !Array.isArray(c.removed) || !c.removed.length || c.removed.some((x) => typeof x !== 'string' || x.length < 3)) fail(`${at}: a ${t.kind} task names its "consolidation": { owner: <file that owns the rule>, removed: [<names that must be gone>], consumers: [<files moved to the owner>] }`, 64)
    }
  }
  for (const t of tasks) for (const d of t.depends_on || []) if (!ids.has(d)) fail(`task ${t.id}: depends on unknown task '${d}'`, 64)
  // Depth-first walk; a task met again while still on the path is a cycle.
  const mark = {}
  const byId = Object.fromEntries(tasks.map((t) => [t.id, t]))
  const visit = (id, trail) => {
    if (mark[id] === 2) return
    if (mark[id] === 1) fail(`dependency cycle: ${[...trail.slice(trail.indexOf(id)), id].join(' → ')}`, 64)
    mark[id] = 1
    for (const d of byId[id].depends_on || []) visit(d, [...trail, id])
    mark[id] = 2
  }
  for (const t of tasks) visit(t.id, [])
}

// The same definition is the same whatever order its keys were written in.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (isObject(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
  return JSON.stringify(value)
}

const freshRuntime = () => ({ stage: 'pending', plan: null, plan_review: null, plan_rework: 0, approval: null, worktree: null, checks: null, check_failures: 0, review: null, repair_cycles: 0, integration: null, blocked: null, busy: null, note: null })

export function setRoadmap(ctx, input) {
  const tasks = Array.isArray(input.tasks) ? input.tasks : fail('roadmap file needs a "tasks" array', 64)
  // Every version names who wrote it — never inherited from the version before, which somebody else may have written.
  if (typeof input.author !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(input.author)) fail('the roadmap needs "author": "<vendor>/<model>" — who wrote this version (it decides who may review it)', 64)
  validateRoadmap(tasks, { config: ctx.config, findings: ctx.state.findings })
  return mutate(ctx, 'roadmap', (state, log) => {
    const next = new Set(tasks.map((t) => t.id))
    // Work that has begun is not dropped by a new roadmap: it is finished, deferred or rolled back first.
    for (const [id, rt] of Object.entries(state.tasks)) {
      // A task that began or finished stays on the roadmap: what was integrated, and what stands on what, is
      // read from it (a rollback asks it). Only a task nobody touched can simply disappear.
      if (!next.has(id) && rt.stage !== 'pending') fail(`task ${id} is at stage ${rt.stage} and is missing from the new roadmap — work that began or finished stays on it`, 64)
      if (!next.has(id)) delete state.tasks[id]
    }
    for (const t of tasks) if (!state.tasks[t.id]) state.tasks[t.id] = freshRuntime()
    const body = tasks.map((t) => ({ depends_on: [], findings: [], risk_class: 'none', value: 3, effort: 3, ...t }))
    // Plans, checks, reviews and approvals were made for a task as it was defined. Past `pending` the definition
    // is fixed: a different task is a different id.
    for (const t of body) {
      const was = state.roadmap.tasks.find((p) => p.id === t.id)
      if (was && state.tasks[t.id].stage !== 'pending' && canonical(was) !== canonical(t)) fail(`task ${t.id} is at stage ${state.tasks[t.id].stage}; its definition is fixed — give the changed work a new id (and defer or finish this one)`, 64)
    }
    const hash = sha256(JSON.stringify(body))
    // The roadmap's review belongs to its content: an edited roadmap is an unreviewed one.
    const review = state.roadmap.review && state.roadmap.review.hash === hash ? state.roadmap.review : null
    state.roadmap = { version: state.roadmap.version + 1, hash, review, author: input.author, tasks: body }
    log({ event: 'roadmap', version: state.roadmap.version, tasks: tasks.length })
    return { version: state.roadmap.version, tasks: tasks.length, reviewed: Boolean(review) }
  })
}

export const taskDef = (state, id) => state.roadmap.tasks.find((t) => t.id === id) || fail(`no task '${id}' in the roadmap`, 64)
export const isSignificant = (config, t) => config.review.significant_levels.includes(t.level) || (t.risk_class || 'none') !== 'none'
export const needsApproval = (config, t) => config.approval.all_tasks || config.approval.risk_classes.includes(t.risk_class || 'none') || config.approval.levels.includes(t.level)

// ---------- scheduling ----------

function holdPath(pattern) {
  const dir = /[*?]/.test(pattern) ? staticDir(pattern) : pattern
  return dir.replace(/\/+$/, '')
}
// Conservative on purpose: two patterns overlap when one's fixed part contains the other's. A false overlap
// costs a little waiting; a missed one costs two agents rewriting the same file.
export function filesOverlap(a, b) {
  for (const pa of a) {
    for (const pb of b) {
      // Lower-cased: on a file system that ignores case `src/A.js` and `src/a.js` are one file, and treating
      // them as one where they are two only costs a little waiting.
      const x = holdPath(pa).toLowerCase()
      const y = holdPath(pb).toLowerCase()
      if (x === '' || y === '' || x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)) return true
    }
  }
  return false
}

const holdsFiles = (rt) => ACTIVE.has(rt.stage) || (rt.stage === 'blocked' && rt.worktree)

export function readyTasks(state, config) {
  const defs = state.roadmap.tasks
  const stage = (id) => state.tasks[id].stage
  const held = defs.filter((t) => holdsFiles(state.tasks[t.id]))
  // A task waiting for the owner keeps its files but not a slot: the pipeline works on while it waits.
  const running = held.filter((t) => stage(t.id) !== 'blocked' && !(stage(t.id) === 'plan_reviewed' && needsApproval(config, t) && !state.tasks[t.id].approval)).length
  let free = Math.max(0, config.concurrency - running)
  const dependents = (id) => defs.filter((t) => (t.depends_on || []).includes(id)).length
  const levelRank = (t) => LEVELS.indexOf(t.level)
  const candidates = defs
    .filter((t) => stage(t.id) === 'pending' && (t.depends_on || []).every((d) => stage(d) === 'done' && !state.tasks[d].integration?.rolling_back))
    // Foundations first, then the most value for the least risk and effort.
    .sort((a, b) => dependents(b.id) - dependents(a.id) || b.value - levelRank(b) - b.effort - (a.value - levelRank(a) - a.effort) || a.id.localeCompare(b.id))
  const picked = []
  for (const t of candidates) {
    if (!free) break
    if (filesOverlap(t.files, [...held, ...picked].flatMap((h) => h.files))) continue
    picked.push(t)
    free--
  }
  return picked
}

// Has the worktree gone past what was checked? (An interrupted integration that already rebased is not "moved".)
function movedSinceChecks(rt) {
  if (!rt.worktree || !fs.existsSync(rt.worktree.path) || !rt.checks) return false
  const head = git(rt.worktree.path, ['rev-parse', 'HEAD'], { allowFail: true }).out
  if (head !== rt.checks.head && head !== rt.integration?.rebased_to && head !== rt.integration?.head) return true
  return Boolean(git(rt.worktree.path, ['status', '--porcelain'], { allowFail: true }).out)
}

export function nextActions(ctx) {
  const { state, config } = ctx
  if (!state.last_audit) return [{ action: 'audit', why: 'no audit has been run yet' }]
  if (!state.roadmap.tasks.length) {
    // A roadmap is built from findings, and findings come from reading the sources — not from the scan alone.
    const unread = Object.entries(state.sources).filter(([, s]) => s.status === 'new' || s.status === 'changed').map(([rel]) => rel)
    if (unread.length) return [{ action: 'digest_sources', sources: unread, why: `${unread.length} sources are new or changed and were not read — record their findings (\`findings\` with digested_sources) before the roadmap` }]
    return [{ action: 'plan_roadmap', why: 'there is no roadmap yet' }]
  }
  if (!state.roadmap.review) return [{ action: 'review_roadmap', why: `roadmap v${state.roadmap.version} has not been reviewed` }]
  if (!state.run) return [{ action: 'start_run', why: 'the roadmap is ready; nothing runs until `run` is given' }]
  if (state.paused) return [{ action: 'paused', why: state.paused.reason || 'paused', since: state.paused.at }]
  if (state.run.hold) return [{ action: 'report_to_owner', task: state.run.hold.task, why: 'supervised mode: report this task and wait for the owner before `continue`' }]
  // A run is a budget the owner gave. When it is spent the run stops — every task stays at its stage — and going on
  // is the owner's word (a new `run`), not the pipeline's.
  if (state.run.reviews >= config.budgets.reviews_per_run) return [{ action: 'budget_exhausted', why: `this run used its ${config.budgets.reviews_per_run} reviews — report to the owner; a new \`run\` starts a new budget` }]
  const minutes = Math.round((state.run.machine_ms || 0) / 60000)
  if (minutes >= config.budgets.machine_minutes_per_run) return [{ action: 'budget_exhausted', why: `this run used ${minutes} min of machine time (limit ${config.budgets.machine_minutes_per_run}) — report to the owner; a new \`run\` starts a new budget` }]
  const actions = []
  for (const t of state.roadmap.tasks) {
    const rt = state.tasks[t.id]
    const a = (action, extra = {}) => actions.push({ action, task: t.id, title: t.title, level: t.level, ...extra })
    if (rt.busy && alive(rt.busy.pid)) a('wait', { why: `${rt.busy.op} is running (pid ${rt.busy.pid})` })
    else if (rt.worktree?.cleanup === 'pending') a('cleanup', { why: 'the finished task\'s worktree or branch is still there — `cleanup`' })
    else if (rt.worktree && !TERMINAL.has(rt.stage) && !fs.existsSync(rt.worktree.path)) a('restore', { why: `the worktree ${rt.worktree.path} is gone — \`restore\` makes it again from the task's branch` })
    else if (rt.stage === 'planned') a('review_plan')
    else if (rt.stage === 'plan_reviewed') needsApproval(config, t) && !rt.approval ? a('await_approval', { why: 'the owner runs `arch.mjs approve` at a terminal' }) : a('start')
    else if (rt.stage === 'in_progress') a(rt.note ? 'repair' : 'implement', { worktree: rt.worktree?.path, why: rt.note || undefined, then: 'check' })
    else if ((rt.stage === 'checked' || rt.stage === 'reviewed') && movedSinceChecks(rt)) a('check', { why: 'the branch has a commit its checks did not see (or uncommitted changes) — commit and check again' })
    else if (rt.stage === 'checked') a(isSignificant(config, t) ? 'review_code' : 'integrate')
    else if (rt.stage === 'reviewed') a('integrate')
  }
  for (const t of readyTasks(state, config)) {
    // What was already written about this feature is read before anything is planned: its specification, and the
    // documents that are about it and were not judged obsolete. Cheaper than finding it all out again.
    const spec = t.feature && fs.existsSync(path.join(ctx.root, config.spec.dir, `${t.feature}.json`)) ? path.posix.join(config.spec.dir, `${t.feature}.json`) : null
    const documents = t.feature ? Object.entries(state.sources).filter(([, s]) => (s.features || []).includes(t.feature) && s.verdict !== 'obsolete' && s.status !== 'removed').map(([rel]) => rel) : []
    actions.push({ action: 'write_plan', task: t.id, title: t.title, level: t.level, significant: isSignificant(config, t), ...(t.feature ? { feature: t.feature, read_first: [...(spec ? [spec] : []), ...documents] } : {}) })
  }
  if (actions.length) return actions
  const stages = state.roadmap.tasks.map((t) => state.tasks[t.id].stage)
  if (!stages.every((s) => TERMINAL.has(s))) {
    const blocked = state.roadmap.tasks.filter((t) => state.tasks[t.id].stage === 'blocked').map((t) => t.id)
    return [{ action: 'stalled', blocked, why: 'nothing is ready: the remaining tasks are blocked or wait on blocked ones — report to the owner' }]
  }
  const head = git(ctx.root, ['rev-parse', 'HEAD']).out
  // The final audit is work, not a formality: the metrics measured again and every finding looked at again, at
  // the commit the roadmap ended on. Only then does an assessment of that same commit close the pipeline.
  if (state.last_audit.head !== head) return [{ action: 'final_audit', why: 'every task is finished: run `audit` at this commit, re-verify the findings that are still open, then `assess`' }]
  const unsettled = [...staleFindings(state, ctx.root), ...Object.values(state.findings).filter((f) => f.status === 'unverified').map((f) => f.id)]
  if (unsettled.length) return [{ action: 'final_audit', findings: unsettled, why: 'these findings are stale or unverified — settle each (`findings`) before the assessment' }]
  const unread = Object.entries(state.sources).filter(([, s]) => s.status === 'new' || s.status === 'changed').map(([rel]) => rel)
  if (unread.length) return [{ action: 'final_audit', sources: unread, why: 'these sources are new or changed and were not digested — read them and record their findings first' }]
  const unmeasured = Object.entries(state.metrics?.metrics || {}).filter(([, m]) => m.error).map(([name]) => name)
  if (unmeasured.length) return [{ action: 'final_audit', metrics: unmeasured, why: 'these metrics could not be measured at the final audit — a result nobody measured is not a result' }]
  if (!state.assessment || state.assessment.head !== head) return [{ action: 'final_audit', why: 'assess the result at this commit (`assess`)' }]
  const critical = Object.values(state.findings).filter((f) => f.status === 'open' && f.severity === 'blocker').map((f) => f.id)
  if (state.assessment.score >= config.target_score && !critical.length) return [{ action: 'complete', score: state.assessment.score }]
  return [{ action: 'replan', score: state.assessment.score, target: config.target_score, critical, why: 'below target or a blocker finding is open — extend the roadmap' }]
}

// ---------- run, pause, approval ----------

// The first run is opened on the owner's word in the conversation. Opening another while one is open is a new
// budget, a lifted hold and possibly another mode in one move — so that one goes through the owner's gate.
export function startRun(ctx, { mode, confirmOwner } = {}) {
  if (mode && !['supervised', 'autonomous'].includes(mode)) fail(`mode '${mode}' must be supervised or autonomous`, 64)
  const refuse = (run) => fail(`run ${run.id} is open (reviews used ${run.reviews}); a new run is a new budget — the owner opens it: \`run\` at an interactive terminal`, 77)
  const seen = ctx.state.run?.id || null
  if (ctx.state.run && !(confirmOwner && confirmOwner(ctx.state.run))) refuse(ctx.state.run)
  return mutate(ctx, 'run', (state, log) => {
    // Decided on the state as it is now, inside the write: a run that another process opened a moment ago is not
    // replaced on the strength of a look taken before it existed, nor is a different run than the one confirmed.
    if ((state.run?.id || null) !== seen) refuse(state.run)
    if (!state.roadmap.review) fail('the roadmap has not been reviewed — `review-roadmap` first', 65)
    state.run = { id: `run-${Date.now().toString(36)}`, mode: mode || ctx.config.mode, started_at: nowIso(), reviews: 0, hold: null }
    state.paused = null
    log({ event: 'run', id: state.run.id, mode: state.run.mode })
    return state.run
  })
}

export function setPaused(ctx, paused, reason) {
  return mutate(ctx, paused ? 'pause' : 'resume', (state, log) => {
    state.paused = paused ? { at: nowIso(), reason: reason || null } : null
    log({ event: paused ? 'pause' : 'resume', reason: reason || null })
    return { paused }
  })
}

export function releaseHold(ctx) {
  return mutate(ctx, 'continue', (state, log) => {
    if (!state.run?.hold) fail('nothing is held', 65)
    log({ event: 'continue', task: state.run.hold.task })
    state.run.hold = null
    return { continued: true }
  })
}

// Approval and unblocking are the owner's. The command line (arch.mjs) lets them through only from a terminal that
// is not an agent's shell and after the task id is typed back; this function records what it was told. Like every
// file-based gate, it does not stop a process that edits the state file itself — the same boundary the journal
// has, stated rather than hidden.
function requireOwner(owner, what) {
  if (!owner) fail(`${what} is the owner's decision: run it yourself at an interactive terminal`, 77)
}
// What an approval is for: this plan of this task as the roadmap defines it. Either changes — the approval is void.
export const approvalKey = (state, id) => sha256(JSON.stringify([state.tasks[id].plan?.sha256, taskDef(state, id)]))
// Nothing changes a task under an operation that is running on it: the operation's result would land on a
// state it never saw.
function requireIdle(rt, id) {
  if (rt.busy && alive(rt.busy.pid)) fail(`task ${id}: ${rt.busy.op} is running (pid ${rt.busy.pid}) — wait for it`, 75)
}

// `shown` is the key of what the owner was shown; if the plan changed while they were reading, it is not approved.
export function approve(ctx, id, { owner, shown, deny = false, reason = null }) {
  requireOwner(owner, 'approval')
  taskDef(ctx.state, id)
  return mutate(ctx, 'approve', (state, log) => {
    const rt = state.tasks[id]
    requireIdle(rt, id)
    if (shown !== undefined && shown !== approvalKey(state, id)) fail(`task ${id}: its plan changed while you were reading it — nothing was recorded; run the command again`, 65)
    if (deny) {
      Object.assign(rt, { blocked: { from: rt.stage, reason: `owner denied: ${reason || 'no reason given'}`, at: nowIso() }, stage: 'blocked' })
    } else {
      if (!rt.plan) fail(`task ${id} has no plan to approve yet`, 65)
      rt.approval = { at: nowIso(), key: approvalKey(state, id), plan_sha256: rt.plan.sha256, user: os.userInfo().username }
    }
    log({ event: deny ? 'denied' : 'approved', task: id })
    return { task: id, approved: !deny }
  })
}

export function setBlocked(ctx, id, { reason, defer = false }) {
  if (!reason) fail('a reason is required', 64)
  taskDef(ctx.state, id)
  return mutate(ctx, defer ? 'defer' : 'block', (state, log) => {
    const rt = state.tasks[id]
    requireIdle(rt, id)
    if (TERMINAL.has(rt.stage)) fail(`task ${id} is already ${rt.stage}`, 65)
    // A task with a worktree holds its files, so it cannot simply be set aside — except the one that is given up:
    // blocked, and its worktree already removed by hand. Deferring that one releases its files to a replacement;
    // the record of the worktree and its branch stays, marked abandoned.
    const abandoning = defer && rt.worktree && rt.stage === 'blocked' && !fs.existsSync(rt.worktree.path)
    if (defer && rt.worktree && !abandoning) fail(`task ${id} has a worktree — block it instead, or finish it (a blocked task whose worktree has been removed can be deferred)`, 65)
    if (abandoning) rt.worktree.abandoned = nowIso()
    rt.blocked = { from: rt.stage === 'blocked' ? rt.blocked.from : rt.stage, reason, at: nowIso() }
    rt.stage = defer ? 'deferred' : 'blocked'
    log({ event: rt.stage, task: id, reason, ...(abandoning ? { abandoned: { worktree: rt.worktree.path, branch: rt.worktree.branch } } : {}) })
    return { task: id, stage: rt.stage }
  })
}

export function unblock(ctx, id, { owner }) {
  requireOwner(owner,'unblocking a task (it resets the retry limits)')
  return mutate(ctx, 'unblock', (state, log) => {
    if (id === 'roadmap') {
      state.roadmap_rejections = 0
      log({ event: 'unblocked', task: 'roadmap' })
      return { task: 'roadmap', reviews_allowed_again: true }
    }
    const rt = state.tasks[id] || fail(`no task '${id}'`, 64)
    if (rt.stage !== 'blocked' && rt.stage !== 'deferred') fail(`task ${id} is ${rt.stage}, not blocked`, 65)
    Object.assign(rt, { stage: rt.blocked.from, blocked: null, repair_cycles: 0, check_failures: 0, plan_rework: 0 })
    log({ event: 'unblocked', task: id, stage: rt.stage })
    return { task: id, stage: rt.stage }
  })
}

// ---------- the long operations ----------

function evidenceFile(ctx, id, name) {
  const dir = path.join(ctx.stateDir, 'evidence', id)
  fs.mkdirSync(dir, { recursive: true })
  return path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${name}`)
}

// Checks and reviews run for minutes, so they run outside the lock. `busy` keeps a second caller from starting
// the same thing; a holder that died is ignored.
function begin(ctx, id, op, guard) {
  mutate(ctx, op, (state) => {
    const rt = state.tasks[id] || fail(`no task '${id}'`, 64)
    if (rt.busy && alive(rt.busy.pid) && rt.busy.pid !== process.pid) fail(`task ${id}: ${rt.busy.op} is already running (pid ${rt.busy.pid})`, 75)
    requireRoadmap(state)
    if (op !== 'rollback') requireNoHold(state)
    if (op !== 'rollback' && op !== 'start') requireMachineTime(state, ctx.config)
    guard(state, rt)
    rt.busy = { op, pid: process.pid, since: nowIso(), stage: rt.stage, plan: rt.plan?.sha256 || null }
  })
}
function finish(ctx, id, op, apply) {
  return mutate(ctx, op, (state, log) => {
    const rt = state.tasks[id]
    // A result that arrives after its attempt was replaced (the holder was presumed dead) changes nothing.
    if (!rt.busy || rt.busy.pid !== process.pid) fail(`task ${id}: this ${op} was superseded by another process; its result is discarded`, 75)
    // Nor does one whose task is no longer where the attempt found it.
    if (rt.stage !== rt.busy.stage || (rt.plan?.sha256 || null) !== rt.busy.plan) {
      rt.busy = null
      log({ event: 'discarded', task: id, op })
      return { task: id, stage: rt.stage, discarded: true, why: `the task changed while ${op} was running; its result was not applied` }
    }
    rt.busy = null
    return apply(state, rt, log)
  })
}
function abandon(ctx, id) {
  try {
    mutate(ctx, 'abandon', (state) => {
      if (state.tasks[id]?.busy?.pid === process.pid) state.tasks[id].busy = null
    })
  } catch {}
}
// Machine time of a run: what its checks and reviews took. Counted, so that a run can be stopped by it.
function spend(state, results) {
  if (state.run) state.run.machine_ms = (state.run.machine_ms || 0) + results.reduce((s, r) => s + (r.ms || 0), 0)
}
// The machine-time budget is enforced where time is spent, not only where the next step is suggested. What is
// running right now counts by the time it has already taken: two long operations started together do not both
// see a budget that only one of them fits in.
function requireMachineTime(state, config) {
  if (!state.run) return
  const running = Object.values(state.tasks).reduce((ms, rt) => ms + (rt.busy && rt.busy.pid !== process.pid && alive(rt.busy.pid) ? Date.now() - Date.parse(rt.busy.since) : 0), 0)
  const minutes = Math.round(((state.run.machine_ms || 0) + running) / 60000)
  if (minutes >= config.budgets.machine_minutes_per_run) fail(`this run used ${minutes} min of machine time (limit ${config.budgets.machine_minutes_per_run}) — report to the owner`, 75)
}
// Supervised mode holds after each integrated task. The hold is kept by the commands that do work, not only by
// the one that suggests it.
function requireNoHold(state) {
  if (state.run?.hold) fail(`the run is held after task ${state.run.hold.task} (supervised mode): report it to the owner; \`continue\` when they say so`, 65)
}
// Work on a task rests on the roadmap that was reviewed. An edited roadmap stops the work until it is reviewed again.
function requireRoadmap(state) {
  if (!state.roadmap.review) fail('the roadmap changed or was never reviewed — `review-roadmap` first', 65)
}

function block(rt, reason, log, id) {
  rt.blocked = { from: rt.stage, reason, at: nowIso() }
  rt.stage = 'blocked'
  log({ event: 'blocked', task: id, reason })
}

export function recordPlan(ctx, id, file, { author } = {}) {
  taskDef(ctx.state, id)
  if (!fs.existsSync(file)) fail(`plan file ${file} does not exist`, 66)
  const text = fs.readFileSync(file, 'utf8')
  if (text.trim().length < 80) fail('the plan is too short to be a plan', 64)
  if (!author || !/^[\w.-]+\/[\w.-]+$/.test(author)) fail('--author <vendor>/<model> is required: who wrote this plan (it decides who may review it)', 64)
  return mutate(ctx, 'plan', (state, log) => {
    const t = taskDef(state, id)
    const rt = state.tasks[id]
    requireIdle(rt, id)
    if (!['pending', 'planned', 'plan_reviewed'].includes(rt.stage)) fail(`task ${id} is at ${rt.stage}; its plan is fixed`, 65)
    // A task is built only on what was looked at and found true: not on a finding nobody verified, and not on
    // one that is already closed.
    const notOpen = (t.findings || []).filter((f) => state.findings[f]?.status !== 'open')
    if (notOpen.length) fail(`task ${id} rests on findings that are not open (${notOpen.map((f) => `${f}: ${state.findings[f]?.status || 'missing'}`).join(', ')}) — verify them, or take them off the task`, 65)
    if (rt.stage === 'pending' && !readyTasks(state, ctx.config).some((r) => r.id === id)) fail(`task ${id} is not ready: a dependency is unfinished, its files are held by an active task, or every slot is taken`, 65)
    if (!state.run || state.paused) fail(state.paused ? 'the pipeline is paused' : 'no run is active — `run` first', 65)
    requireRoadmap(state)
    requireNoHold(state)
    const stale = staleFindings(state, ctx.root).filter((f) => (t.findings || []).includes(f))
    if (stale.length) fail(`task ${id} rests on findings whose code changed since they were verified (${stale.join(', ')}) — verify them again (\`findings\`) before planning`, 65)
    const copy = evidenceFile(ctx, id, 'plan.md')
    fs.writeFileSync(copy, text)
    rt.plan = { path: path.resolve(file), copy, sha256: sha256(text), at: nowIso(), author }
    rt.approval = null // an approval is for a plan's content, not for a task's name
    rt.plan_review = null
    rt.stage = isSignificant(ctx.config, t) ? 'planned' : 'plan_reviewed'
    log({ event: 'plan', task: id, stage: rt.stage, significant: isSignificant(ctx.config, t) })
    return { task: id, stage: rt.stage }
  })
}

// `author` is who will write the change — "<vendor>/<model>", e.g. "anthropic/sonnet". It is recorded so that the
// reviewer can be shown to be someone else.
export function start(ctx, id, { adopt, author } = {}) {
  const t = taskDef(ctx.state, id)
  const base = ctx.config.base
  if (!author || !/^[\w.-]+\/[\w.-]+$/.test(author)) fail('--author <vendor>/<model> is required: who writes this change (it decides who may review it)', 64)
  const guard = (state, rt) => {
    if (rt.stage !== 'plan_reviewed') fail(`task ${id} is at ${rt.stage}; it starts from plan_reviewed`, 65)
    if (needsApproval(ctx.config, t) && !(rt.approval && rt.approval.key === approvalKey(state, id))) fail(`task ${id} needs the owner's approval of its current plan (\`approve ${id}\` at a terminal)`, 77)
    if (state.paused) fail('the pipeline is paused', 65)
    // A slot is taken here, where work begins — a task that waited for the owner did not hold one.
    // (A start that another process is in the middle of counts: its task is not `in_progress` yet, and will be.)
    const working = state.roadmap.tasks.filter((d) => d.id !== id && (['in_progress', 'checked', 'reviewed'].includes(state.tasks[d.id].stage) || (state.tasks[d.id].busy?.op === 'start' && alive(state.tasks[d.id].busy.pid)))).length
    if (working >= ctx.config.concurrency) fail(`every slot is taken (${working} of ${ctx.config.concurrency} tasks are being worked on) — start ${id} when one finishes`, 75)
  }
  const wt = ctx.config.worktree
  const branch = `${wt.branch_prefix}${id}`
  const dir = adopt ? path.resolve(adopt) : path.join(ctx.root, wt.dir, `arch-${id}`)
  if (!adopt) {
    // A directory or a branch of that name which this pipeline did not begin is somebody's: it is adopted by
    // name or not at all. One that an interrupted start of this task left behind is its own — that intent
    // (`making_worktree`) is written before anything is made.
    const resumed = Boolean(ctx.state.tasks[id]?.making_worktree)
    const branchExists = git(ctx.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true }).code === 0
    if (!resumed && (fs.existsSync(dir) || branchExists)) fail(`${fs.existsSync(dir) ? dir : `branch ${branch}`} already exists and this pipeline did not create it — remove it, or adopt the worktree with --adopt`, 65)
  }
  begin(ctx, id, 'start', (state, rt) => {
    guard(state, rt)
    if (!adopt) rt.making_worktree = true
  })
  try {
    if (!adopt && !fs.existsSync(dir)) {
      const exists = git(ctx.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true }).code === 0
      git(ctx.root, exists ? ['worktree', 'add', dir, branch] : ['worktree', 'add', '-b', branch, dir, base])
    }
    // Whoever made it, the result must be a worktree of this repository, on its own branch.
    const listed = git(ctx.root, ['worktree', 'list', '--porcelain']).out.split('\n\n').map((b) => Object.fromEntries(b.split('\n').map((l) => l.split(/ (.*)/s).slice(0, 2))))
    const real = fs.existsSync(dir) ? fs.realpathSync(dir) : dir
    const entry = listed.find((w) => w.worktree && fs.existsSync(w.worktree) && fs.realpathSync(w.worktree) === real)
    if (!entry) fail(`${dir} is not a worktree of this repository`, 65)
    if (real === fs.realpathSync(ctx.root)) fail('a task is never worked on in the main checkout', 65)
    const actual = (entry.branch || '').replace('refs/heads/', '')
    if (!actual || actual === base) fail(`worktree ${dir} must be on its own branch, not '${actual || 'detached HEAD'}'`, 65)
    const baseSha = git(real, ['merge-base', 'HEAD', base]).out
    return finish(ctx, id, 'start', (state, rt, log) => {
      // One worktree, one branch, one task.
      // (A finished task still owns its worktree until that is cleaned up: `cleanup` would remove it from under us.)
      const taken = Object.entries(state.tasks).find(([other, o]) => other !== id && o.worktree && (!TERMINAL.has(o.stage) || o.worktree.cleanup === 'pending') && (o.worktree.path === real || o.worktree.branch === actual))
      if (taken) fail(`${real} (branch ${actual}) is the worktree of task ${taken[0]}`, 65)
      rt.worktree = { path: real, branch: actual, base_sha: baseSha, created_by: adopt ? 'adopted' : 'engine' }
      rt.author = author
      rt.stage = 'in_progress'
      log({ event: 'start', task: id, worktree: real, branch: actual, author })
      return { task: id, stage: rt.stage, worktree: real, branch: actual, author }
    })
  } catch (e) {
    abandon(ctx, id)
    throw e
  }
}

function worktreeHead(rt) {
  const dir = rt.worktree.path
  if (!fs.existsSync(dir)) fail(`worktree ${dir} is gone`, 66)
  const dirty = git(dir, ['status', '--porcelain']).out
  if (dirty) fail(`worktree ${dir} has uncommitted changes — a check sees a commit, so commit first:\n${dirty.split('\n').slice(0, 10).join('\n')}`, 65)
  return git(dir, ['rev-parse', 'HEAD']).out
}

function checksFor(config, t) {
  const named = (t.checks || config.default_checks).map((name) => ({ name, ...config.checks[name] }))
  return [...named, ...(t.extra_checks || [])]
}

function runChecks(ctx, id, defs, cwd) {
  const results = []
  for (const def of defs) {
    const log = evidenceFile(ctx, id, `check-${def.name.replace(/[^\w.-]/g, '_')}.log`)
    const started = Date.now()
    const r = runOwned(def.argv, { cwd: path.join(cwd, def.cwd || ''), timeoutS: def.timeout_s || 1800 })
    const printed = `${r.stdout}${r.stderr}`
    const out = `$ ${def.argv.join(' ')}\n${printed}${r.error ? `\n[engine] ${r.error}\n` : ''}`
    fs.writeFileSync(log, out)
    // An exit code alone can be green over nothing: a runner that found no tests, or skipped them all. A check may
    // say what its output must contain (`require_output`) and must not (`forbid_output`) — what the process
    // printed, not the command line the log begins with.
    const missing = def.require_output && !new RegExp(def.require_output, 'm').test(printed) ? `output does not match ${def.require_output}` : null
    const forbidden = def.forbid_output && new RegExp(def.forbid_output, 'm').test(printed) ? `output matches ${def.forbid_output}` : null
    results.push({ name: def.name, argv: def.argv, code: r.status, ok: r.status === 0 && !missing && !forbidden, why: r.timedOut ? `timed out after ${def.timeout_s || 1800} s` : missing || forbidden || (r.status === 0 ? null : `exit ${r.status}`), timed_out: r.timedOut, ms: Date.now() - started, log, sha256: sha256(out) })
  }
  return results
}
const allPassed = (results) => results.length > 0 && results.every((r) => r.ok)
const failedNames = (results) => results.filter((r) => !r.ok).map((r) => r.name)
const defsHash = (config, t) => sha256(JSON.stringify([checksFor(config, t), t.consolidation || null]))

const consolidationScope = (t) => (Array.isArray(t.consolidation.scope) && t.consolidation.scope.length ? t.consolidation.scope : [...CODE_EXT].map((ext) => `*${ext}`))

// The mechanical half of a consolidation: the owner exists and the names that were to go are gone from the code.
function consolidationCheck(ctx, id, t, dir) {
  if (!t.consolidation) return []
  const started = Date.now()
  const lines = []
  let ok = true
  if (!fs.existsSync(path.join(dir, t.consolidation.owner))) {
    ok = false
    lines.push(`owner ${t.consolidation.owner} does not exist`)
  }
  // Code only, unless the task says where: an audit or a decision record that names the old function is history,
  // not a copy of it.
  const scope = consolidationScope(t)
  for (const name of t.consolidation.removed) {
    const hits = git(dir, ['grep', '-n', '-w', '-F', '-e', name, '--', ...scope], { allowFail: true })
    if (hits.code === 0) {
      ok = false
      lines.push(`'${name}' was to be removed and is still here:`, hits.out.split('\n').slice(0, 20).join('\n'))
    } else if (hits.code === 1) lines.push(`'${name}': gone`)
    else {
      // git grep exits 1 for "no match"; anything else is a search that did not happen, which proves nothing.
      ok = false
      lines.push(`the search for '${name}' failed (git grep exit ${hits.code}): ${hits.err}`)
    }
  }
  const log = evidenceFile(ctx, id, 'check-consolidation.log')
  const out = lines.join('\n') + '\n'
  fs.writeFileSync(log, out)
  return [{ name: 'consolidation', argv: ['(engine) the owner exists and the removed names are gone'], code: ok ? 0 : 1, ok, why: ok ? null : 'an old copy is still in the tree or the owner is missing', timed_out: false, ms: Date.now() - started, log, sha256: sha256(out) }]
}

// A task changes what it said it would change. Its `files` are what the scheduler kept other tasks away from, so
// a commit that reaches outside them is a collision nobody was protected against.
export function inScope(file, patterns) {
  return patterns.some((p) => (/[*?]/.test(p) ? globToRegex(p).test(file) : file === p || file.startsWith(`${p.replace(/\/+$/, '')}/`)))
}
function scopeCheck(ctx, id, t, dir) {
  const started = Date.now()
  const from = git(dir, ['merge-base', 'HEAD', ctx.config.base]).out
  // Machine form: NUL-separated real paths (no quoting of non-ASCII names), and no rename detection — a file
  // moved in from outside the task's files is a deletion out there, and is listed as one.
  const changed = spawnSync('git', ['diff', '--no-renames', '--name-only', '-z', `${from}..HEAD`], { cwd: dir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).stdout.split('\0').filter(Boolean)
  const outside = changed.filter((f) => !inScope(f, t.files))
  const out = `changed: ${changed.length} file(s)\n${outside.length ? `outside the task's files (${t.files.join(', ')}):\n${outside.join('\n')}` : 'all inside the task\'s files'}\n`
  const log = evidenceFile(ctx, id, 'check-scope.log')
  fs.writeFileSync(log, out)
  return [{ name: 'scope', argv: ['(engine) every changed file is inside the task\'s files'], code: outside.length ? 1 : 0, ok: !outside.length, why: outside.length ? `changes outside the task's files: ${outside.slice(0, 5).join(', ')}` : null, timed_out: false, ms: Date.now() - started, log, sha256: sha256(out) }]
}
const runTaskChecks = (ctx, id, t, dir) => [...scopeCheck(ctx, id, t, dir), ...runChecks(ctx, id, checksFor(ctx.config, t), dir), ...consolidationCheck(ctx, id, t, dir)]

// Checks and reviews read the worktree for minutes. What they are recorded for is one commit — so the worktree
// must still be exactly that commit, and clean, when they end.
function sameCommit(rt, head, what) {
  const now = worktreeHead(rt)
  if (now !== head) fail(`the worktree moved from ${head.slice(0, 10)} to ${now.slice(0, 10)} while ${what} was running — its result is not recorded; run it again`, 65)
}

export function check(ctx, id) {
  const t = taskDef(ctx.state, id)
  let head
  begin(ctx, id, 'check', (state, rt) => {
    // Also from `reviewed`: a commit made after the review needs its checks, and takes the task back to `checked`.
    if (!['in_progress', 'checked', 'reviewed'].includes(rt.stage)) fail(`task ${id} is at ${rt.stage}; checks run on a task that has a worktree and is not finished`, 65)
    head = worktreeHead(rt)
    if (head === rt.worktree.base_sha) fail(`task ${id}: the branch has no commit of its own yet`, 65)
  })
  try {
    const results = runTaskChecks(ctx, id, t, ctx.state.tasks[id].worktree.path)
    sameCommit(ctx.state.tasks[id], head, 'the checks')
    return finish(ctx, id, 'check', (state, rt, log) => {
      const passed = allPassed(results)
      rt.checks = { head, at: nowIso(), passed, results, defs: defsHash(ctx.config, t) }
      spend(state, results)
      if (passed) {
        // The review stands only for the commit it read; on any other commit the task is checked, not reviewed.
        rt.stage = rt.review?.verdict === 'approved' && rt.review.head === head ? 'reviewed' : 'checked'
        rt.note = null
      } else {
        rt.stage = 'in_progress'
        rt.check_failures++
        rt.note = `checks failed: ${failedNames(results).join(', ')}`
        if (rt.check_failures > ctx.config.limits.check_retries) block(rt, `checks failed ${rt.check_failures} times (limit ${ctx.config.limits.check_retries} retries)`, log, id)
      }
      log({ event: 'check', task: id, head, passed, failed: failedNames(results) })
      return { task: id, stage: rt.stage, head, passed, results: results.map((r) => ({ name: r.name, ok: r.ok, why: r.why, ms: r.ms, log: r.log })) }
    })
  } catch (e) {
    abandon(ctx, id)
    throw e
  }
}

// ---------- the independent reviewer ----------

export function modelEntry(ref) {
  const file = process.env.KIT_MODELS_JSON || path.join(HERE, '..', 'collab', 'config', 'models.json')
  if (!fs.existsSync(file)) fail(`model registry ${file} is missing — cannot resolve '${ref}'`, 66)
  const model = (readJson(file).models || []).find((m) => m.ref === ref)
  if (!model) fail(`model ref '${ref}' is not in the registry (${file}); name a ref from \`collab models\``, 64)
  return model
}

// How much of the reviewer's weekly allowance is spent, from its own session logs. Unknown is reported as unknown.
export function reviewerUsedPercent() {
  const base = process.env.ARCH_REVIEWER_SESSIONS || path.join(os.homedir(), '.codex', 'sessions')
  const files = []
  walk(base, '', files)
  const newest = files.filter((f) => f.endsWith('.jsonl')).map((f) => ({ f, m: fs.statSync(path.join(base, f)).mtimeMs })).sort((a, b) => b.m - a.m).slice(0, 5)
  for (const { f } of newest) {
    const hits = [...fs.readFileSync(path.join(base, f), 'utf8').matchAll(/"used_percent"\s*:\s*([\d.]+)/g)]
    if (hits.length) return Math.max(...hits.slice(-2).map((h) => Number(h[1])))
  }
  return null
}

function patchId(dir, from, to) {
  const diff = git(dir, ['diff', `${from}..${to}`]).out
  if (!diff) return null
  return git(dir, ['patch-id', '--stable'], { input: diff + '\n' }).out.split(' ')[0] || null
}

function reviewPrompt(kind, vars) {
  let text = fs.readFileSync(path.join(HERE, `review-${kind}.prompt.md`), 'utf8')
  for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`{{${k}}}`, v)
  return text
}

// One call of the reviewer. The verdict is read from what the process wrote, and from nowhere else: a process
// that failed, timed out or wrote something unreadable has not approved anything.
// Everything that can refuse a review, before anything is spent or reserved.
function reviewerFor(ctx, level, author) {
  const cfg = ctx.config.review
  const ref = cfg.models[level] || fail(`config review.models has no model for '${level}'`, 64)
  const entry = modelEntry(ref)
  if (process.env.ARCH_REVIEWER_BIN && !cfg.allow_stand_in) fail('ARCH_REVIEWER_BIN names a stand-in reviewer, and this pipeline is not a rehearsal (config review.allow_stand_in is false)', 77)
  // A review is independent when another model family reads the work. One vendor reviewing itself is the owner's
  // exception to grant in the config, not the pipeline's to assume.
  if (author && author.split('/')[0] === entry.vendor && !cfg.allow_same_vendor) fail(`the author (${author}) and the reviewer (${entry.vendor}/${ref}) are one vendor — not an independent review (config review.allow_same_vendor)`, 65)
  const used = reviewerUsedPercent()
  // The reviewer's own logs are the only meter there is; `null` means it could not be read, and is recorded as such.
  if (used !== null && used >= ctx.config.budgets.weekly_used_percent_max) fail(`the reviewer's weekly allowance is ${used}% spent (limit ${ctx.config.budgets.weekly_used_percent_max}%) — report to the owner`, 75)
  return { ref, model: entry.id, vendor: entry.vendor, used }
}
// What the reviewer is shown of a task: its definition plus the checks the engine will really run for it — the
// config's defaults included, since a reviewer who cannot see them will rightly say nothing verifies the task.
const forReviewer = (config, t) => ({
  ...t,
  checks_the_engine_runs: [
    ...checksFor(config, t).map((c) => ({ name: c.name, argv: c.argv, cwd: c.cwd || '.', require_output: c.require_output || null, forbid_output: c.forbid_output || null })),
    ...(t.consolidation ? [{ name: 'consolidation', does: `fails unless ${t.consolidation.owner} exists and git grep finds none of [${t.consolidation.removed.join(', ')}] as a whole word in: ${consolidationScope(t).join(' ')}` }] : [])
  ],
  needs_independent_code_review: isSignificant(config, t),
  needs_owner_approval: needsApproval(config, t)
})

// A review is counted when it is started, not when it answers: an interrupted call was still paid for.
function reserveReview(state, budgets) {
  if (!state.run) return
  if (state.run.reviews >= budgets.reviews_per_run) fail(`this run already used its ${budgets.reviews_per_run} reviews`, 75)
  state.run.reviews++
}

function callReviewer(ctx, id, kind, who, cwd, vars) {
  const cfg = ctx.config.review
  const { ref, model, used } = who
  const bin = process.env.ARCH_REVIEWER_BIN || cfg.vendor_bin
  const out = evidenceFile(ctx, id, `review-${kind}.json`)
  const logFile = out.replace(/\.json$/, '.log')
  const args = ['exec', '--skip-git-repo-check', '-s', 'read-only', '-C', cwd, '-m', model, '-c', `model_reasoning_effort="${cfg.effort}"`, '-c', 'mcp_servers.collab.enabled=false', '--output-schema', path.join(HERE, 'review.schema.json'), '-o', out, reviewPrompt(kind, vars)]
  const started = Date.now()
  // A stand-in is a Node script; Windows starts no script by its first line.
  const r = runOwned([...(/\.c?js$/.test(bin) ? [process.execPath] : []), bin, ...args], { cwd, timeoutS: cfg.timeout_s })
  fs.writeFileSync(logFile, `${r.stdout}${r.stderr}${r.error ? `\n[engine] ${r.error}\n` : ''}`)
  const record = { kind, model, model_ref: ref, reviewer: bin, stand_in: Boolean(process.env.ARCH_REVIEWER_BIN), exit: r.status, ms: Date.now() - started, at: nowIso(), output: out, log: logFile, used_percent_before: used, verdict: 'failed', findings: [], summary: null }
  if (r.status !== 0 || !fs.existsSync(out)) return { ...record, error: r.timedOut ? `reviewer timed out after ${cfg.timeout_s} s` : r.error || `reviewer exited ${r.status}` }
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(out, 'utf8'))
  } catch {
    return { ...record, error: 'reviewer output is not JSON' }
  }
  if (!isObject(parsed) || !['approved', 'changes_requested'].includes(parsed.verdict) || !Array.isArray(parsed.findings)) return { ...record, error: 'reviewer output has no verdict or findings' }
  const only = (object, keys) => Object.keys(object).every((k) => keys.includes(k))
  if (!only(parsed, ['verdict', 'summary', 'findings']) || parsed.findings.some((f) => isObject(f) && !only(f, ['severity', 'title', 'evidence', 'fix']))) return { ...record, error: 'reviewer output does not match the schema (unknown fields)' }
  // The whole answer is held to the schema it was asked for: a finding with an unknown severity or a missing
  // field is not a finding the engine can weigh, so the answer as a whole is not one.
  const text = (v) => typeof v === 'string'
  const malformed = parsed.findings.findIndex((f) => !isObject(f) || !['blocker', 'major', 'minor', 'nit'].includes(f.severity) || !text(f.title) || !text(f.evidence) || !text(f.fix))
  if (malformed >= 0 || !text(parsed.summary)) return { ...record, error: malformed >= 0 ? `reviewer output does not match the schema (finding ${malformed + 1})` : 'reviewer output has no summary' }
  // A finding without evidence is a hypothesis: it is kept and shown, and it does not block.
  const blocking = parsed.findings.filter((f) => BLOCKING.has(f.severity) && String(f.evidence || '').trim())
  return { ...record, sha256: sha256(fs.readFileSync(out)), findings: parsed.findings, summary: parsed.summary || null, verdict: parsed.verdict === 'approved' && !blocking.length ? 'approved' : 'changes_requested', blocking: blocking.length }
}

export function reviewRoadmap(ctx) {
  if (!ctx.state.roadmap.tasks.length) fail('there is no roadmap to review', 65)
  // Bounded like every other repair: a roadmap sent back again and again is a question about its shape, for the
  // owner — not a reason for one more round.
  const sentBack = ctx.state.roadmap_rejections || 0
  if (sentBack > ctx.config.limits.repair_cycles) fail(`the roadmap was sent back ${sentBack} times (limit ${ctx.config.limits.repair_cycles} repairs) — show the owner the findings; \`unblock roadmap\` is theirs`, 75)
  const hash = ctx.state.roadmap.hash
  if (!ctx.state.roadmap.author) fail('the roadmap names no author — record it with "author": "<vendor>/<model>" (it decides who may review it)', 64)
  const who = reviewerFor(ctx, 'roadmap', ctx.state.roadmap.author)
  mutate(ctx, 'review-roadmap', (state) => {
    requireMachineTime(state, ctx.config)
    reserveReview(state, ctx.config.budgets)
  })
  const file = evidenceFile(ctx, '_roadmap', `roadmap-v${ctx.state.roadmap.version}.json`)
  fs.writeFileSync(file, JSON.stringify({ roadmap: ctx.state.roadmap.tasks.map((t) => ({ ...forReviewer(ctx.config, t), stage_now: ctx.state.tasks[t.id].stage, integrated: ctx.state.tasks[t.id].integration?.post || null })), findings: Object.values(ctx.state.findings), baseline: ctx.state.baseline }, null, 2))
  const record = callReviewer(ctx, '_roadmap', 'roadmap', who, ctx.root, { ROADMAP_FILE: file, ROOT: ctx.root })
  return mutate(ctx, 'review-roadmap', (state, log) => {
    spend(state, [record])
    if (state.roadmap.hash !== hash) fail('the roadmap changed while it was being reviewed — review it again', 65)
    state.roadmap.last_review = record
    state.roadmap.review = record.verdict === 'approved' ? { ...record, hash } : null
    if (record.verdict === 'approved') state.roadmap_rejections = 0
    else if (record.verdict === 'changes_requested') state.roadmap_rejections = (state.roadmap_rejections || 0) + 1
    log({ event: 'review', kind: 'roadmap', verdict: record.verdict, model: record.model, findings: record.findings.length, stand_in: record.stand_in })
    return record
  })
}

export function review(ctx, id, kind) {
  const t = taskDef(ctx.state, id)
  if (!['plan', 'code'].includes(kind)) fail(`review kind '${kind}' must be plan or code`, 64)
  let head = null
  let pid = null
  let who = null
  begin(ctx, id, `review-${kind}`, (state, rt) => {
    if (kind === 'plan' && rt.stage !== 'planned') fail(`task ${id} is at ${rt.stage}; a plan review needs a recorded plan (stage planned)`, 65)
    if (kind === 'code') {
      if (rt.stage !== 'checked') fail(`task ${id} is at ${rt.stage}; code is reviewed after its checks passed`, 65)
      head = worktreeHead(rt)
      if (!rt.checks?.passed || rt.checks.head !== head) fail(`task ${id}: the checks passed on ${rt.checks?.head?.slice(0, 10)}, the branch is now at ${head.slice(0, 10)} — run \`check\` again`, 65)
      if (rt.checks.defs !== defsHash(ctx.config, t)) fail(`task ${id}: its checks were redefined after they ran — run \`check\` again`, 65)
      pid = patchId(rt.worktree.path, git(rt.worktree.path, ['merge-base', 'HEAD', ctx.config.base]).out, head)
    }
    who = reviewerFor(ctx, t.level, kind === 'code' ? rt.author : rt.plan.author)
    reserveReview(state, ctx.config.budgets)
  })
  try {
    const rt0 = ctx.state.tasks[id]
    const taskFile = evidenceFile(ctx, id, 'task.json')
    fs.writeFileSync(taskFile, JSON.stringify({ task: forReviewer(ctx.config, t), findings: (t.findings || []).map((f) => ctx.state.findings[f]) }, null, 2))
    let record
    if (kind === 'plan') record = callReviewer(ctx, id, 'plan', who, ctx.root, { TASK_FILE: taskFile, PLAN_FILE: rt0.plan.copy, ROOT: ctx.root })
    else {
      const from = git(rt0.worktree.path, ['merge-base', 'HEAD', ctx.config.base]).out
      const diffFile = evidenceFile(ctx, id, 'review.diff')
      fs.writeFileSync(diffFile, git(rt0.worktree.path, ['diff', `${from}..${head}`]).out + '\n')
      record = callReviewer(ctx, id, 'code', who, rt0.worktree.path, { TASK_FILE: taskFile, PLAN_FILE: rt0.plan.copy, DIFF_FILE: diffFile, BASE: from, HEAD: head, ROOT: rt0.worktree.path })
      sameCommit(rt0, head, 'the review')
    }
    return finish(ctx, id, `review-${kind}`, (state, rt, log) => {
      spend(state, [record])
      const approved = record.verdict === 'approved'
      if (kind === 'plan') {
        rt.plan_review = { ...record, plan_sha256: rt.plan.sha256 }
        if (approved) rt.stage = 'plan_reviewed'
        else if (record.verdict === 'changes_requested') {
          rt.plan_rework++
          if (rt.plan_rework > ctx.config.limits.repair_cycles) block(rt, `the plan was sent back ${rt.plan_rework} times (limit ${ctx.config.limits.repair_cycles})`, log, id)
        }
      } else {
        rt.review = { ...record, head, patch_id: pid }
        if (approved) {
          rt.stage = 'reviewed'
          rt.note = null
        } else if (record.verdict === 'changes_requested') {
          rt.stage = 'in_progress'
          rt.repair_cycles++
          rt.note = `review found ${record.blocking} blocking finding(s): ${record.output}`
          if (rt.repair_cycles > ctx.config.limits.repair_cycles) block(rt, `${rt.repair_cycles} repair cycles (limit ${ctx.config.limits.repair_cycles}) — the shape of the change needs the owner or a stronger look, not another patch`, log, id)
        }
      }
      log({ event: 'review', kind, task: id, verdict: record.verdict, model: record.model, findings: record.findings.length, head, stand_in: record.stand_in, error: record.error })
      return { task: id, stage: rt.stage, verdict: record.verdict, error: record.error, model: record.model, stand_in: record.stand_in, findings: record.findings, summary: record.summary, output: record.output }
    })
  } catch (e) {
    abandon(ctx, id)
    throw e
  }
}

// ---------- integration and rollback ----------

// One change of the base branch at a time, whichever tasks they belong to: an integration reads the base, rebases
// onto it and moves it; a rollback adds commits to it. Two of them interleaved would each be working from a base
// the other is changing. The state lock is too short for this (it is held per write), so the base has its own,
// held for the whole operation; a holder that died is replaced.
function withBaseLock(ctx, id, op, fn) {
  const release = acquire(path.join(ctx.stateDir, 'base.lock'), {
    waitMs: 0,
    info: { task: id, op },
    busy: (holder) => fail(`the base branch is busy: ${holder.op} of task ${holder.task} is running (pid ${holder.pid}) — one change of the base at a time; try again when it ends`, 75)
  })
  try {
    return fn()
  } finally {
    release()
  }
}

export const integrate = (ctx, id) => withBaseLock(ctx, id, 'integrate', () => integrateLocked(ctx, id))
export const rollback = (ctx, id, options) => withBaseLock(ctx, id, 'rollback', () => rollbackLocked(ctx, id, options))

// Removing a finished task's worktree and branch is not part of what makes it `done`, so it must not be able to
// undo that — but it must not be forgotten either. It is recorded as pending and can be repeated until it holds.
function removeWorktree(ctx, id) {
  const wt = ctx.state.tasks[id].worktree
  if (fs.existsSync(wt.path)) git(ctx.root, ['worktree', 'remove', wt.path], { allowFail: true })
  git(ctx.root, ['worktree', 'prune'], { allowFail: true })
  const gone = !fs.existsSync(wt.path)
  const branch = git(ctx.root, ['branch', '-d', wt.branch], { allowFail: true })
  const branchGone = git(ctx.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${wt.branch}`], { allowFail: true }).code !== 0
  const left = [gone ? null : `the worktree ${wt.path} (it may have files git does not know — look, then remove it)`, branchGone ? null : `the branch ${wt.branch} (${branch.err || 'not removed'})`].filter(Boolean)
  mutate(ctx, 'cleanup', (state, log) => {
    state.tasks[id].worktree.cleanup = left.length ? 'pending' : 'done'
    log({ event: 'cleanup', task: id, left })
  })
  return left
}
export function cleanup(ctx, id) {
  const rt = ctx.state.tasks[id] || fail(`no task '${id}'`, 64)
  if (rt.worktree?.cleanup !== 'pending') fail(`task ${id} has nothing left to clean up`, 65)
  const left = removeWorktree(ctx, id)
  return { task: id, cleaned: !left.length, left }
}

// A worktree of an unfinished task that somebody removed is made again from the task's branch: the commits are
// in the branch, so nothing of the work is lost, and what was checked and reviewed still names those commits.
export function restore(ctx, id) {
  const rt = ctx.state.tasks[id] || fail(`no task '${id}'`, 64)
  if (!rt.worktree || TERMINAL.has(rt.stage)) fail(`task ${id} is ${rt.stage}; there is no worktree to restore`, 65)
  if (fs.existsSync(rt.worktree.path)) fail(`${rt.worktree.path} is there — nothing to restore`, 65)
  if (git(ctx.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${rt.worktree.branch}`], { allowFail: true }).code !== 0) fail(`the branch ${rt.worktree.branch} is gone too — the task's commits are lost; block the task and plan it again under a new id`, 66)
  git(ctx.root, ['worktree', 'prune'])
  git(ctx.root, ['worktree', 'add', rt.worktree.path, rt.worktree.branch])
  const head = git(rt.worktree.path, ['rev-parse', 'HEAD']).out
  return mutate(ctx, 'restore', (state, log) => {
    log({ event: 'restore', task: id, worktree: rt.worktree.path, head })
    return { task: id, stage: state.tasks[id].stage, worktree: rt.worktree.path, head }
  })
}

// What integration promises: the base receives exactly a commit whose checks passed, carrying exactly the change
// that was reviewed. Its steps are written so that running it again after an interruption finishes it and never
// repeats the one irreversible step (the fast-forward of the base).
function integrateLocked(ctx, id) {
  const t = taskDef(ctx.state, id)
  const base = ctx.config.base
  const significant = isSignificant(ctx.config, t)
  begin(ctx, id, 'integrate', (state, rt) => {
    // A reviewed task integrates; a checked one does only where no review is required of it.
    if (!(rt.stage === 'reviewed' || (rt.stage === 'checked' && !significant))) fail(`task ${id} is at ${rt.stage}; it integrates from ${significant ? 'reviewed' : 'checked or reviewed'}`, 65)
    if (state.paused) fail('the pipeline is paused', 65)
  })
  try {
    const rt0 = ctx.state.tasks[id]
    const dir = rt0.worktree.path
    let head = worktreeHead(rt0)
    const sendBack = (stage, why, event, change = () => {}) =>
      finish(ctx, id, 'integrate', (state, rt, log) => {
        rt.stage = stage
        rt.note = stage === 'in_progress' ? why : null
        change(rt, log, state)
        log({ event: 'integrate', task: id, result: event, head })
        return { task: id, stage: rt.stage, integrated: false, why }
      })
    if (significant && rt0.review?.verdict !== 'approved') fail(`task ${id} has no approved review`, 65)
    if (rt0.checks.defs !== defsHash(ctx.config, t)) fail(`task ${id}: its checks were redefined after they ran — run \`check\` again`, 65)
    if (git(ctx.root, ['rev-parse', '--abbrev-ref', 'HEAD']).out !== base) fail(`the main checkout is not on the base branch '${base}'`, 65)
    const merged = git(ctx.root, ['merge-base', '--is-ancestor', head, base], { allowFail: true }).code === 0
    // The base already has this commit. Either this is our own interrupted integration — finish it — or somebody
    // merged the branch by hand, and then the pipeline has nothing to vouch for.
    if (merged && rt0.integration?.head !== head) fail(`${base} already contains ${head.slice(0, 10)}, and not through this pipeline — it cannot record that as verified`, 65)
    let checks = rt0.checks
    if (!merged) {
      if (checks.head !== head && rt0.integration?.rebased_to !== head) fail(`task ${id}: the branch moved to ${head.slice(0, 10)} after its checks (${checks.head.slice(0, 10)}) — run \`check\` again`, 65)
      if (git(dir, ['merge-base', '--is-ancestor', base, 'HEAD'], { allowFail: true }).code !== 0) {
        // The base moved on. The branch catches up — never the other way round — and what it becomes is checked again.
        if (git(dir, ['rebase', base], { allowFail: true }).code !== 0) {
          git(dir, ['rebase', '--abort'], { allowFail: true })
          return sendBack('in_progress', `rebase onto ${base} conflicts — resolve in the worktree, then check again`, 'conflict', (rt, log) => {
            rt.repair_cycles++
            if (rt.repair_cycles > ctx.config.limits.repair_cycles) block(rt, 'rebase conflicts after the repair limit', log, id)
          })
        }
        const rebased = git(dir, ['rev-parse', 'HEAD']).out
        mutate(ctx, 'integrate', (state) => {
          state.tasks[id].integration = { rebased_from: head, rebased_to: rebased }
        })
        head = rebased
      }
      if (checks.head !== head) {
        const results = runTaskChecks(ctx, id, t, dir)
        checks = { head, at: nowIso(), passed: allPassed(results), results, defs: defsHash(ctx.config, t), after_rebase: true }
        sameCommit(rt0, head, 'the checks')
        // Red checks and the stage they send the task to are one write: there is no moment in which a failed
        // result is on record and the task still looks ready to integrate.
        if (!checks.passed) {
          return sendBack('in_progress', `checks failed after the rebase onto ${base}: ${failedNames(results).join(', ')}`, 'checks_failed_after_rebase', (rt, log, state) => {
            rt.checks = checks
            spend(state, results)
            rt.check_failures++
            if (rt.check_failures > ctx.config.limits.check_retries) block(rt, 'checks keep failing after the rebase', log, id)
          })
        }
        mutate(ctx, 'integrate', (state) => {
          state.tasks[id].checks = checks
          spend(state, results)
        })
      }
      // Whatever path led here, nothing moves the base without green checks on exactly this commit.
      if (!checks.passed || checks.head !== head) fail(`task ${id}: there are no passed checks for ${head.slice(0, 10)} — run \`check\` again`, 65)
      // The review approved a change, not a commit name: after a rebase the commits are new, the change must not be.
      if (significant && patchId(dir, git(dir, ['merge-base', 'HEAD', base]).out, head) !== rt0.review.patch_id) return sendBack('checked', 'the change is no longer the one that was reviewed — review it again', 'change_differs_from_reviewed')
      // The intent is written before the base moves; the re-run above recognises it.
      const pre = git(ctx.root, ['rev-parse', base]).out
      mutate(ctx, 'integrate', (state) => {
        const rt = state.tasks[id]
        rt.integration = { ...(rt.integration || {}), pre, head }
      })
      // Fast-forward only, and only to the commit that was verified: if the base moved in these few moments, git
      // refuses, and the next run of integrate starts from the rebase again.
      const ff = git(ctx.root, ['merge', '--ff-only', head], { allowFail: true })
      if (ff.code !== 0) fail(`fast-forward of ${base} to ${head.slice(0, 10)} was refused (the base moved, or the main checkout has local changes in the same files) — run integrate again: ${ff.err || ff.out}`, 65)
    }
    // The base has the commit. The task is `done` only when the checks of the base say so too: until then its
    // stage does not change, so an interruption here is finished by running integrate again, and nothing that
    // depends on this task can start on a base that may yet be reverted.
    const post = git(ctx.root, ['rev-parse', base]).out
    // A red result is written down before anything acts on it. If the process dies during the revert, the next
    // run must not check the base again — by then the change may be out of it, the checks green, and the task
    // would be called done for a change that is no longer there. It finishes the revert instead.
    let failed = ctx.state.tasks[id].integration?.post_failed || null
    let postChecks = failed ? failed.checks : []
    if (!failed && ctx.config.post_integrate_checks.length) {
      postChecks = runChecks(ctx, id, ctx.config.post_integrate_checks.map((name) => ({ name, ...ctx.config.checks[name] })), ctx.root)
      if (!allPassed(postChecks)) {
        failed = { reason: `post-integration checks failed: ${failedNames(postChecks).join(', ')}`, checks: postChecks, at: nowIso() }
        mutate(ctx, 'integrate', (state) => {
          state.tasks[id].integration = { ...state.tasks[id].integration, post: head, base_after: post, post_failed: failed }
          spend(state, postChecks)
        })
      }
    }
    if (failed) {
      // The base must not stay broken: the change is taken back out, and the owner hears why.
      const commit = revertRange(ctx, id, ctx.state.tasks[id].integration.pre, head)
      return finish(ctx, id, 'integrate', (state, rt, log) => {
        rt.integration = { ...rt.integration, post: head, base_after: post, at: nowIso(), post_checks: postChecks, rolling_back: null, rolled_back: { at: nowIso(), commit, reason: failed.reason } }
        rt.stage = 'rolled_back'
        rt.note = failed.reason
        log({ event: 'rollback', task: id, commit, reason: failed.reason })
        return { task: id, stage: rt.stage, integrated: false, rolled_back: true, commit, why: failed.reason }
      })
    }
    const removes = ctx.config.worktree.remove && rt0.worktree.created_by === 'engine'
    const result = finish(ctx, id, 'integrate', (state, rt, log) => {
      rt.integration = { ...rt.integration, post: head, base_after: post, at: nowIso(), post_checks: postChecks }
      rt.stage = 'done'
      rt.note = null
      // Recorded as owed in the same write that says `done`: an interruption before the removal leaves a task
      // that is finished and a removal that `next` still asks for.
      if (removes) rt.worktree.cleanup = 'pending'
      spend(state, postChecks)
      for (const f of t.findings || []) if (state.findings[f]) Object.assign(state.findings[f], { status: 'fixed', fixed_by: id, updated_at: nowIso() })
      if (state.run?.mode === 'supervised') state.run.hold = { task: id, at: nowIso() }
      log({ event: 'integrate', task: id, result: 'done', pre: rt.integration.pre, post: head })
      return { task: id, stage: 'done', integrated: true, pre: rt.integration.pre, post: head }
    })
    if (removes && !result.discarded) {
      const left = removeWorktree(ctx, id)
      if (left.length) result.cleanup_pending = left
    }
    return result
  } catch (e) {
    abandon(ctx, id)
    throw e
  }
}

// Takes pre..post back out of the base as ONE new commit that names the task and the commit it undoes. That
// line is how a later call knows the rollback was made: not "the last commit looks like a revert" (somebody
// else's revert would look the same, and a commit made on top would hide ours), but this rollback's own mark
// anywhere in the history since. The intent is written before git is touched; a revert that was interrupted
// half-way is aborted and made again from the start, so it is all of the range or none of it.
const rollbackMark = (id, post) => `Architecture-Rollback: ${id} ${post}`
function findRollback(ctx, id, post) {
  return git(ctx.root, ['log', '--format=%H', '--fixed-strings', `--grep=${rollbackMark(id, post)}`, `${post}..HEAD`], { allowFail: true }).out.split('\n').filter(Boolean)[0] || null
}
function revertRange(ctx, id, pre, post) {
  const base = ctx.config.base
  if (git(ctx.root, ['rev-parse', '--abbrev-ref', 'HEAD']).out !== base) fail(`the main checkout is not on '${base}'`, 65)
  const made = findRollback(ctx, id, post)
  if (made) return made
  const inProgress = git(ctx.root, ['rev-parse', '--verify', '--quiet', 'REVERT_HEAD'], { allowFail: true }).code === 0
  if (inProgress) {
    // Ours, left by an interrupted attempt — or somebody's, which is not ours to abort.
    if (!ctx.state.tasks[id].integration?.rolling_back) fail('a revert is in progress in the main checkout that this pipeline did not start — finish or abort it first', 65)
    git(ctx.root, ['revert', '--abort'], { allowFail: true })
    git(ctx.root, ['reset', '--merge'], { allowFail: true })
  }
  mutate(ctx, 'rollback', (state) => {
    state.tasks[id].integration = { ...state.tasks[id].integration, rolling_back: { pre, post, at: nowIso() } }
  })
  const undo = (why) => {
    git(ctx.root, ['revert', '--abort'], { allowFail: true })
    git(ctx.root, ['reset', '--merge'], { allowFail: true })
    mutate(ctx, 'rollback', (state) => {
      state.tasks[id].integration.rolling_back = null
    })
    fail(`the rollback of ${pre.slice(0, 10)}..${post.slice(0, 10)} could not be made (${why}) — nothing was changed; undo the task by hand`, 65)
  }
  const revert = git(ctx.root, ['revert', '--no-commit', `${pre}..${post}`], { allowFail: true })
  if (revert.code !== 0) undo(`later work touches the same lines, or the main checkout has changes in the way: ${revert.err}`)
  const commit = git(ctx.root, ['commit', '-q', '-m', `Revert task ${id} (${pre.slice(0, 10)}..${post.slice(0, 10)})\n\n${rollbackMark(id, post)}`], { allowFail: true })
  if (commit.code !== 0) undo(`the commit was refused: ${commit.err || commit.out}`)
  return git(ctx.root, ['rev-parse', 'HEAD']).out
}

// A rollback is a new commit that undoes the change; history is never rewritten. The task ends as `rolled_back`:
// doing it again is a new task with a new plan, because its branch is already part of the base's history.
function rollbackLocked(ctx, id, { reason } = {}) {
  if (!reason) fail('a reason is required', 64)
  // Reserved like any long operation, and the check of what stands on this task is made in the same write: from
  // that moment no dependent can be planned (the scheduler does not build on a task that is being rolled back).
  begin(ctx, id, 'rollback', (state, rt) => {
    if (rt.stage !== 'done' || !rt.integration?.post) fail(`task ${id} is ${rt.stage}; only an integrated task is rolled back`, 65)
    const onTop = state.roadmap.tasks.filter((d) => (d.depends_on || []).includes(id) && !['pending', 'deferred', 'rolled_back'].includes(state.tasks[d.id].stage)).map((d) => d.id)
    if (onTop.length) fail(`task ${id} has work built on it (${onTop.join(', ')}) — roll that back or finish and roll it back first`, 65)
    rt.integration.rolling_back = rt.integration.rolling_back || { pre: rt.integration.pre, post: rt.integration.post, at: nowIso() }
  })
  try {
    const { pre, post } = ctx.state.tasks[id].integration
    const commit = revertRange(ctx, id, pre, post)
    return finish(ctx, id, 'rollback', (state, rt, log) => {
      rt.integration.rolled_back = { at: nowIso(), commit, reason }
      rt.integration.rolling_back = null
      rt.stage = 'rolled_back'
      rt.note = reason
      for (const f of taskDef(state, id).findings || []) if (state.findings[f]?.fixed_by === id) Object.assign(state.findings[f], { status: 'open', fixed_by: null })
      log({ event: 'rollback', task: id, commit, reason })
      return { task: id, stage: rt.stage, rolled_back: true, commit }
    })
  } catch (e) {
    abandon(ctx, id)
    throw e
  }
}


// ---------- assessment and reports ----------

export function assess(ctx, input) {
  const dims = Array.isArray(input.dimensions) && input.dimensions.length ? input.dimensions : fail('assessment needs "dimensions"', 64)
  for (const d of dims) {
    if (!d.name || typeof d.score !== 'number' || d.score < 0 || d.score > 10) fail(`dimension '${d.name}': score must be a number from 0 to 10`, 64)
    // A score is a judgement; it is accepted only with what it rests on.
    if (!Array.isArray(d.evidence) || !d.evidence.length) fail(`dimension '${d.name}': evidence is required`, 64)
  }
  if (!input.assessor) fail('assessment needs "assessor" (who judged: agent and model)', 64)
  for (const d of dims) if (d.weight !== undefined && !(typeof d.weight === 'number' && Number.isFinite(d.weight) && d.weight > 0)) fail(`dimension '${d.name}': weight must be a positive number`, 64)
  const weight = (d) => (typeof d.weight === 'number' ? d.weight : 1)
  const score = Math.round((dims.reduce((s, d) => s + d.score * weight(d), 0) / dims.reduce((s, d) => s + weight(d), 0)) * 10) / 10
  const head = git(ctx.root, ['rev-parse', 'HEAD']).out
  return mutate(ctx, 'assess', (state, log) => {
    state.assessment = { at: nowIso(), head, score, assessor: input.assessor, dimensions: dims, history: [...(state.assessment?.history || []), ...(state.assessment ? [{ at: state.assessment.at, head: state.assessment.head, score: state.assessment.score }] : [])] }
    log({ event: 'assess', score, head })
    return { score, target: ctx.config.target_score, head }
  })
}

export function metricDeltas(state) {
  const rows = []
  if (!state.baseline || !state.metrics) return rows
  for (const [group, now] of Object.entries(state.metrics.metrics)) {
    const was = state.baseline.metrics[group]
    for (const [name, value] of Object.entries(now.values || {})) {
      const before = was?.values?.[name]
      const delta = typeof before === 'number' ? value - before : null
      const better = delta === null || delta === 0 ? null : now.higher_is_better ? delta > 0 : delta < 0
      rows.push({ metric: Object.keys(now.values).length === 1 && name === 'value' ? group : `${group}.${name}`, before: before ?? null, now: value, delta, better })
    }
  }
  return rows
}

export function summary(ctx) {
  const { state, config } = ctx
  const count = (s) => Object.values(state.tasks).filter((t) => t.stage === s).length
  return {
    root: ctx.root,
    config: state.config_path,
    mode: state.run?.mode || config.mode,
    run: state.run,
    paused: state.paused,
    roadmap: { version: state.roadmap.version, tasks: state.roadmap.tasks.length, reviewed: Boolean(state.roadmap.review) },
    stages: Object.fromEntries(STAGES.map((s) => [s, count(s)]).filter(([, n]) => n)),
    tasks: state.roadmap.tasks.map((t) => {
      const rt = state.tasks[t.id]
      return { id: t.id, title: t.title, kind: t.kind, level: t.level, stage: rt.stage, depends_on: t.depends_on, worktree: rt.worktree?.path || null, busy: rt.busy && alive(rt.busy.pid) ? rt.busy : null, repair_cycles: rt.repair_cycles, note: rt.note, blocked: rt.blocked?.reason || null, awaiting_approval: rt.stage === 'plan_reviewed' && needsApproval(config, t) && !rt.approval }
    }),
    findings: Object.fromEntries(FINDING_STATUSES.map((s) => [s, Object.values(state.findings).filter((f) => f.status === s).length])),
    sources: Object.keys(state.sources).length,
    assessment: state.assessment ? { score: state.assessment.score, target: config.target_score, head: state.assessment.head, at: state.assessment.at } : null,
    last_audit: state.last_audit
  }
}

export function report(ctx) {
  const { state, config } = ctx
  const lines = ['# Architecture rehabilitation — report', '']
  const s = summary(ctx)
  lines.push(`Repository: ${ctx.root}`, `Roadmap v${s.roadmap.version}: ${s.roadmap.tasks} tasks, ${s.roadmap.reviewed ? `reviewed by ${state.roadmap.review.model}${state.roadmap.review.stand_in ? ' (STAND-IN REVIEWER, not a real review)' : ''}` : 'NOT reviewed'}`, `Mode: ${s.mode}${state.paused ? ' — PAUSED' : ''}`, '')
  lines.push('## Verified improvements', '')
  const done = state.roadmap.tasks.filter((t) => state.tasks[t.id].stage === 'done')
  if (!done.length) lines.push('None yet.', '')
  for (const t of done) {
    const rt = state.tasks[t.id]
    const rev = rt.review ? `review ${rt.review.verdict} by ${rt.review.model}${rt.review.stand_in ? ' (STAND-IN REVIEWER)' : ''} on ${rt.review.head.slice(0, 10)}` : `no code review (level ${t.level} is below the review threshold)`
    lines.push(`- **${t.id}** — ${t.title} [${t.kind}, ${t.level}]`, `  - integrated ${rt.integration.pre.slice(0, 10)}..${rt.integration.post.slice(0, 10)}; checks on ${rt.checks.head.slice(0, 10)}: ${rt.checks.results.map((r) => `${r.name}=${r.code}`).join(', ')}`, `  - ${rev}; repair cycles: ${rt.repair_cycles}`)
    if (rt.integration.rolled_back) lines.push(`  - ROLLED BACK: ${rt.integration.rolled_back.reason}`)
  }
  lines.push('', '## Remaining', '')
  const rest = state.roadmap.tasks.filter((t) => state.tasks[t.id].stage !== 'done')
  if (!rest.length) lines.push('Nothing.')
  for (const t of rest) {
    const rt = state.tasks[t.id]
    lines.push(`- **${t.id}** — ${t.title} [${t.kind}, ${t.level}] — ${rt.stage}${rt.blocked ? `: ${rt.blocked.reason}` : ''}${rt.note ? ` (${rt.note})` : ''}${(t.depends_on || []).length ? `; after ${t.depends_on.join(', ')}` : ''}`)
  }
  const open = Object.values(state.findings).filter((f) => f.status === 'open' || f.status === 'unverified')
  lines.push('', `## Findings: ${open.length} open or unverified of ${Object.keys(state.findings).length}`, '')
  for (const f of open) lines.push(`- ${f.id} [${f.severity}, ${f.status}] ${f.title}${f.source ? ` — ${f.source}${f.source_ref ? ` ${f.source_ref}` : ''}` : ''}`)
  const deltas = metricDeltas(state)
  if (deltas.length) {
    lines.push('', `## Metrics (measured): baseline ${state.baseline.head.slice(0, 10)} → ${state.metrics.head.slice(0, 10)}`, '', '| metric | baseline | now | change |', '|---|---|---|---|')
    for (const d of deltas) lines.push(`| ${d.metric} | ${d.before ?? '—'} | ${d.now} | ${d.delta === null ? '—' : d.delta === 0 ? '0' : `${d.delta > 0 ? '+' : ''}${d.delta}${d.better ? ' better' : ' WORSE'}`} |`)
  }
  lines.push('', '## Assessment (a judgement, not a measurement)', '')
  if (!state.assessment) lines.push('Not assessed yet.')
  else {
    lines.push(`${state.assessment.score}/10 against a target of ${config.target_score}, by ${state.assessment.assessor}, at ${state.assessment.head.slice(0, 10)}.`, '')
    for (const d of state.assessment.dimensions) lines.push(`- ${d.name}: ${d.score} — ${d.evidence.join('; ')}`)
  }
  return lines.join('\n') + '\n'
}

// ---------- consolidation candidates ----------

const CODE_EXT = new Set(['.swift', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.kt', '.java', '.go'])
const FUNC_START = /(?:\bfunc\s+([A-Za-z_]\w*)|\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|^\s*(?:public |private |protected |static |async |override |final |internal )*([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*(?::\s*[^={;]+)?(?=\s*\{))/gm
const NOT_FUNCTIONS = new Set(['if', 'for', 'while', 'switch', 'catch', 'guard', 'return', 'else', 'do', 'try', 'init', 'constructor', 'function'])

function stripNoise(src) {
  // Strings first (so `https://…` inside one is not taken for a comment), and every removed piece keeps its line
  // breaks, so that the line numbers reported afterwards are those of the file.
  const lines = (m) => m.replace(/[^\n]/g, '')
  return src
    .replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g, (m) => `S${lines(m)}`)
    .replace(/\/\*[\s\S]*?\*\//g, (m) => ` ${lines(m)}`)
    .replace(/\/\/[^\n]*/g, ' ')
}

export function extractFunctions(src, file) {
  const text = stripNoise(src)
  const out = []
  FUNC_START.lastIndex = 0
  let m
  while ((m = FUNC_START.exec(text))) {
    const name = m[1] || m[2] || m[3] || m[4]
    if (!name || NOT_FUNCTIONS.has(name)) continue
    const open = text.indexOf('{', m.index + m[0].length - 1)
    if (open < 0 || open - (m.index + m[0].length) > 300) continue
    let depth = 0
    let end = -1
    for (let i = open; i < text.length; i++) {
      if (text[i] === '{') depth++
      else if (text[i] === '}' && --depth === 0) {
        end = i
        break
      }
    }
    if (end < 0) continue
    const tokens = text.slice(open + 1, end).match(/[A-Za-z_$][\w$]*|\d[\w.]*|[^\sA-Za-z_$\d]/g) || []
    out.push({ file, name, line: text.slice(0, m.index).split('\n').length, tokens })
  }
  return out
}

// Names are what differs between two copies of one rule, so they are erased: every identifier becomes `I`,
// every number `N`. What is left is the shape of the logic.
const KEEP = new Set(['if', 'else', 'for', 'while', 'switch', 'case', 'default', 'return', 'guard', 'let', 'var', 'const', 'try', 'catch', 'throw', 'await', 'async', 'in', 'of', 'new', 'nil', 'null', 'true', 'false', 'break', 'continue', 'where', 'do', 'defer', 'S'])
const shape = (tokens) => tokens.map((t) => (/^\d/.test(t) ? 'N' : /^[A-Za-z_$]/.test(t) && !KEEP.has(t) ? 'I' : t))

export function findDuplicates(root, globs, { minTokens = 40, threshold = 0.8 } = {}) {
  const files = listFiles(root, globs).filter((f) => CODE_EXT.has(path.extname(f)))
  const funcs = []
  for (const f of files) {
    for (const fn of extractFunctions(fs.readFileSync(path.join(root, f), 'utf8'), f)) {
      if (fn.tokens.length < minTokens) continue
      const sh = shape(fn.tokens)
      const shingles = new Set()
      for (let i = 0; i + 5 <= sh.length; i++) shingles.add(sha256(sh.slice(i, i + 5).join(' ')).slice(0, 12))
      const sketch = [...shingles].sort().slice(0, 16)
      funcs.push({ file: fn.file, name: fn.name, line: fn.line, size: fn.tokens.length, shingles, sketch })
    }
  }
  // Only pairs that share part of a small sketch are compared in full — every pair would be quadratic.
  const index = new Map()
  funcs.forEach((fn, i) =>
    fn.sketch.forEach((h) => {
      const list = index.get(h)
      if (list) list.push(i)
      else index.set(h, [i])
    })
  )
  const shared = new Map()
  // A shape shared by hundreds of functions (generated code, boilerplate) is reported as one group rather than
  // as tens of thousands of pairs — reported, not dropped.
  const crowds = []
  for (const list of index.values()) {
    if (list.length > 200) {
      crowds.push(list)
      continue
    }
    for (let a = 0; a < list.length; a++) for (let b = a + 1; b < list.length; b++) shared.set(`${list[a]}:${list[b]}`, (shared.get(`${list[a]}:${list[b]}`) || 0) + 1)
  }
  const pairs = []
  for (const [key, n] of shared) {
    if (n < 4) continue
    const [a, b] = key.split(':').map((i) => funcs[Number(i)])
    let both = 0
    for (const s of a.shingles) if (b.shingles.has(s)) both++
    const similarity = both / (a.shingles.size + b.shingles.size - both)
    if (similarity >= threshold) pairs.push({ similarity: Math.round(similarity * 100) / 100, a: `${a.file}:${a.line} ${a.name}`, b: `${b.file}:${b.line} ${b.name}`, tokens: Math.min(a.size, b.size), same_name: a.name === b.name })
  }
  pairs.sort((x, y) => y.similarity * y.tokens - x.similarity * x.tokens)
  const seen = new Set()
  const groups = []
  for (const list of crowds.sort((a, b) => b.length - a.length)) {
    const key = list.slice(0, 5).join(',')
    if (seen.has(key)) continue
    seen.add(key)
    groups.push({ functions: list.length, examples: list.slice(0, 5).map((i) => `${funcs[i].file}:${funcs[i].line} ${funcs[i].name}`) })
  }
  return { files: files.length, functions: funcs.length, pairs, large_groups: groups.slice(0, 20) }
}
