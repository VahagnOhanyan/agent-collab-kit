// Design-first protocol for ONE task — the per-task half of the architecture engine (arch.mjs `design …`).
//
// The roadmap pipeline (arch-lib.mjs) repairs an architecture that already exists; this keeps a new change from
// damaging it: classify the task's architectural impact → requirements → proposals → one contract → an
// independent critic → the architecture gate → slices, each compared with the contract → completion on the
// combined change.
//
// The engine does only what is deterministic: it computes the impact floor, validates the contract, runs the
// objective fitness rules, computes what every approval and verification stands on, and refuses what no longer
// stands. It starts no agent and judges nothing. The two judgements of the protocol — the critic's and the
// guardian's — are reviews in the collab journal (slots `challenger` and `architecture`): the journal already
// decides who may review whom, and the engine accepts a review only when its request carries the mark of exactly
// the content being judged.
//
// One evaluation (`assess`) answers every question about the present — stage, gate, eligibility, what is stale,
// whether the task may be called finished, what to do next — so those answers cannot disagree.
//
// Honest boundary: a process with the owner's rights. It removes the accidental and the convenient false
// "approved"; it does not stop someone who edits its files.

import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ArchError, LEVELS, RISK_CLASSES, acquire, git, globToRegex, listFiles, locate, runOwned } from './arch-lib.mjs'
import * as panelOf from './arch-panel.mjs'
import { MACHINE_CONFIG_DIR } from '../collab/src/paths.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const COLLAB = path.join(HERE, '..', 'bin', 'collab')
const fail = (message, code = 65) => {
  throw new ArchError(message, code)
}
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex')
const nowIso = () => new Date().toISOString()
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v)
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n')
  fs.renameSync(tmp, file)
}

export const IMPACTS = Object.freeze(['LOW', 'MEDIUM', 'HIGH'])
export const UX_IMPACTS = Object.freeze(['NONE', 'LOW', 'MEDIUM', 'HIGH'])
const rank = (impact) => IMPACTS.indexOf(impact)
export const SIGNALS = Object.freeze(['new_module', 'sdk_migration', 'public_interface', 'cross_module', 'refactor', 'risk'])
// What the architecture contract must say (the owner's gate list). Each is text, or { not_applicable: "<why>" }.
export const OBLIGATIONS = Object.freeze(['responsibilities', 'interfaces', 'dependency_rules', 'data_flow_state', 'concurrency_errors', 'integration', 'tradeoffs_rejected', 'future_changes'])
// The steps a lesson can blame: the step that should have caught the defect and did not.
export const STEPS = Object.freeze(['classification', 'requirements', 'proposal', 'comparison', 'critique', 'gate', 'fitness', 'guardian', 'qa'])
export const EXCEPTIONS = Object.freeze(['requirements', 'product_owner', 'proposals', 'panel', 'cross_critique', 'contract', 'fitness', 'adrs', 'critic', 'guardian', 'qa'])
// Gate criteria an exception is bound to the panel's roster for: a seat added later is not waived by it.
const PANEL_CRITERIA = ['panel', 'cross_critique']
const PANEL_STAGE_CRITERIA = ['roster', 'panel', 'cross_critique', 'answers', 'disputes']
const ARCHITECTS = ['system_architect', 'alternative_architect']
// The journal's own vocabulary of what blocks (domain/spec.mjs uxGateProblem): a proven finding of these severities.
const BLOCKING = new Set(['blocker', 'critical', 'major'])
const AUTHOR = /^[a-z0-9-]+\/[^#\s/]+(#[\w.-]+)?$/

export const DEFAULT_DESIGN = Object.freeze({
  // name → globs. Two touched modules is a cross-module change; `floors.modules_high` of them is a HIGH one.
  modules: {},
  // Globs whose last segment stands for a module's own directory (e.g. "Modules/*"): a path under one that does
  // not exist at the base commit is a new module.
  module_roots: [],
  public_interfaces: [],
  sdk_manifests: [],
  floors: { new_module: 'HIGH', sdk_migration: 'HIGH', risk: 'HIGH', public_interface: 'MEDIUM', cross_module: 'MEDIUM', refactor: 'MEDIUM', modules_high: 3 },
  // Checks run on every slice and at completion, whatever the contract says (names from `checks`).
  always_checks: [],
  lessons: 'docs/architecture/lessons.json',
  // strict: a changed file outside the design's files fails the check. report: it is listed. auto: strict in a
  // linked worktree (the tree is the task's own), report in the main checkout (other sessions write there too).
  scope: 'auto',
  limits: { critique_rounds: 2, slice_repairs: 2, amendments: 2 },
  approval: { risk_classes: ['destructive', 'data', 'security', 'production', 'financial'] },
  roles: {},
  // The design panel (arch-panel.mjs): from which impact, which optional competences, which models, who reads the
  // result. The machine's own settings (`design-panel.json`, written from the owner panel) under the project's.
  panel: {}
})

function merge(base, over) {
  if (!isObject(base) || !isObject(over)) return over === undefined ? base : over
  const out = { ...base }
  for (const [k, v] of Object.entries(over)) out[k] = merge(base[k], v)
  return out
}

// ---------- where things are, and the settings ----------

const builtInRoles = () => readJson(path.join(HERE, 'design-roles.json')).roles
export const COMPETENCES = () => readJson(path.join(HERE, 'design-roles.json')).competences
export const machinePanelFile = (machineDir = MACHINE_CONFIG_DIR) => path.join(machineDir, 'design-panel.json')
// The model refs a panel setting may name: the kit's model registry (`collab models`).
export const MODEL_REFS = () => {
  try {
    const data = readJson(path.join(HERE, '..', 'collab', 'config', 'models.json'))
    const refs = []
    const walk = (v) => {
      if (Array.isArray(v)) v.forEach(walk)
      else if (isObject(v)) for (const [k, x] of Object.entries(v)) if (k === 'ref' && typeof x === 'string') refs.push(x); else walk(x)
    }
    walk(data)
    return refs.length ? refs : null
  } catch {
    return null
  }
}

// What a `design` section may say. One validator, used when the settings are loaded and (collab/src/notes.mjs) when
// the owner installs them: a file that installs is a file that loads. Returns the problems, as text.
export function designConfigProblems(design, checks = {}) {
  const out = []
  if (!isObject(design)) return ['"design" is an object (see DEFAULT_DESIGN in architecture/arch-design.mjs)']
  const known = Object.keys(DEFAULT_DESIGN)
  for (const key of Object.keys(design)) if (!known.includes(key)) out.push(`"design.${key}" is not a setting — the settings are ${known.join(', ')}`)
  const globs = (v) => Array.isArray(v) && v.every((g) => typeof g === 'string' && g && !g.startsWith('/') && !g.split('/').includes('..'))
  for (const key of ['module_roots', 'public_interfaces', 'sdk_manifests']) if (design[key] !== undefined && !globs(design[key])) out.push(`"design.${key}" is a list of globs inside the repository`)
  out.push(...panelOf.panelProblems(design.panel, builtInRoles(), COMPETENCES(), MODEL_REFS()).map((p) => p.replace('"panel', '"design.panel')))
  for (const key of ['modules', 'floors', 'limits', 'approval', 'roles']) if (design[key] !== undefined && !isObject(design[key])) out.push(`"design.${key}" is an object`)
  for (const [name, list] of Object.entries(isObject(design.modules) ? design.modules : {})) if (!globs(list)) out.push(`"design.modules.${name}" is a list of globs inside the repository`)
  for (const [key, value] of Object.entries(isObject(design.floors) ? design.floors : {})) {
    if (key === 'modules_high') {
      if (!Number.isInteger(value) || value < 2) out.push('"design.floors.modules_high" is a whole number of at least 2')
    } else if (!SIGNALS.includes(key) || !IMPACTS.includes(value)) out.push(`"design.floors.${key}" must be one of ${IMPACTS.join(', ')} for a known signal (${SIGNALS.join(', ')})`)
  }
  for (const [key, value] of Object.entries(isObject(design.limits) ? design.limits : {})) {
    if (!Object.hasOwn(DEFAULT_DESIGN.limits, key)) out.push(`"design.limits.${key}" is not a limit — the limits are ${Object.keys(DEFAULT_DESIGN.limits).join(', ')}`)
    else if (!Number.isInteger(value) || value < 0) out.push(`"design.limits.${key}" is a whole number, not ${JSON.stringify(value)}`)
  }
  const risks = isObject(design.approval) ? design.approval.risk_classes : undefined
  if (risks !== undefined && !(Array.isArray(risks) && risks.every((r) => RISK_CLASSES.includes(r)))) out.push(`"design.approval.risk_classes" is a list of ${RISK_CLASSES.join(', ')}`)
  if (design.scope !== undefined && !['auto', 'strict', 'report'].includes(design.scope)) out.push('"design.scope" is auto, strict or report')
  if (design.always_checks !== undefined && !(Array.isArray(design.always_checks) && design.always_checks.every((n) => typeof n === 'string'))) out.push('"design.always_checks" is a list of check names')
  for (const name of Array.isArray(design.always_checks) ? design.always_checks : []) if (!Object.hasOwn(checks || {}, name)) out.push(`"design.always_checks" names the check "${name}", which "checks" does not define`)
  if (design.lessons !== undefined && (typeof design.lessons !== 'string' || !design.lessons || design.lessons.startsWith('/') || design.lessons.split('/').includes('..'))) out.push('"design.lessons" is a file inside the repository')
  // A role override changes what a seat is told; it cannot remove a seat or invent one.
  const roles = builtInRoles()
  for (const [name, over] of Object.entries(isObject(design.roles) ? design.roles : {})) {
    if (!roles[name]) out.push(`"design.roles.${name}" is not a role — the roles are ${Object.keys(roles).join(', ')}`)
    else if (!isObject(over)) out.push(`"design.roles.${name}" is an object of the fields it overrides`)
    else for (const [key, value] of Object.entries(over)) {
      if (!['summary', 'output'].includes(key)) out.push(`"design.roles.${name}.${key}" cannot be overridden — a project changes what a seat is told (summary, output), not who may fill it or what it is shown`)
      else if (typeof value !== 'string' || !value.trim()) out.push(`"design.roles.${name}.${key}" is text`)
    }
  }
  return out
}

// The panel settings as the owner panel shows them: the machine's file (which it may write), the project's
// override (which it may not: that is the registry's, installed at the owner's terminal), the result and where each
// value comes from, the competences and when each one is required. Reads only.
export function panelSettings(cwd, { machineDir = MACHINE_CONFIG_DIR } = {}) {
  const mfile = machinePanelFile(machineDir)
  let machine = {}
  let machineProblem = null
  if (fs.existsSync(mfile)) {
    try {
      const raw = readJson(mfile)
      if (!isObject(raw)) machineProblem = `${mfile} holds ${JSON.stringify(raw)?.slice(0, 40)}, not an object of settings`
      else {
        machine = raw
        const bad = panelOf.panelProblems(machine, builtInRoles(), COMPETENCES(), MODEL_REFS())
        if (bad.length) machineProblem = bad.join('; ')
      }
    } catch (e) {
      machineProblem = e.message
    }
    if (machineProblem) machine = {}
  }
  let project = {}
  let projectSource = null
  try {
    const where = locate(cwd)
    const pointer = path.join(where.stateDir, 'design', 'config.json')
    const pipeline = path.join(where.stateDir, 'state.json')
    projectSource = fs.existsSync(pointer) ? readJson(pointer).config_path : fs.existsSync(pipeline) ? readJson(pipeline).config_path : null
    if (projectSource && fs.existsSync(projectSource)) project = readJson(projectSource).design?.panel || {}
  } catch {
    // not a repository, or no design config: no project override
  }
  const roles = builtInRoles()
  return { file: mfile, machine, machine_problem: machineProblem, project, project_source: projectSource, effective: panelOf.effectivePanel(machineProblem ? {} : machine, project), defaults: panelOf.DEFAULT_PANEL, thresholds: panelOf.PANEL_THRESHOLDS, competences: COMPETENCES(), roles: Object.fromEntries(Object.entries(roles).map(([k, r]) => [k, { title: r.title || k }])) }
}

// The settings file has the shape of architecture.json: { checks: {…}, design: {…} }. Which file: the one
// `design init --config` pointed at, else the roadmap pipeline's own config, else the defaults.
function loadConfig(stateDir, machineDir = MACHINE_CONFIG_DIR) {
  const pointer = path.join(stateDir, 'design', 'config.json')
  const pipeline = path.join(stateDir, 'state.json')
  let source = null
  if (fs.existsSync(pointer)) source = readJson(pointer).config_path
  else if (fs.existsSync(pipeline)) source = readJson(pipeline).config_path
  let raw = {}
  if (source) {
    if (!fs.existsSync(source)) fail(`design config ${source} is missing`, 66)
    raw = readJson(source)
  }
  const checks = isObject(raw.checks) ? raw.checks : {}
  const problems = raw.design === undefined ? [] : designConfigProblems(raw.design, checks)
  for (const [name, def] of Object.entries(checks)) if (!Array.isArray(def?.argv) || !def.argv.length || def.argv.some((a) => typeof a !== 'string')) problems.push(`check '${name}': argv must be a non-empty array of strings`)
  if (problems.length) fail(`design config ${source}: ${problems.join('; ')}`, 64)
  const config = { ...merge(DEFAULT_DESIGN, raw.design || {}), checks, source: source || 'defaults' }
  config.module_roots = config.module_roots.map((g) => g.replace(/\/+$/, ''))
  config.roles = merge(builtInRoles(), config.roles)
  // The machine's panel settings: a file the owner writes from the panel; a broken one is a refusal, not defaults.
  let machine = {}
  const mfile = machinePanelFile(machineDir)
  if (fs.existsSync(mfile)) {
    try {
      machine = readJson(mfile)
    } catch (e) {
      fail(`${mfile}: ${e.message}`, 64)
    }
    if (!isObject(machine)) fail(`${mfile}: not an object of settings`, 64)
    const bad = panelOf.panelProblems(machine, config.roles, COMPETENCES(), MODEL_REFS())
    if (bad.length) fail(`${mfile}: ${bad.join('; ')}`, 64)
  }
  config.panel = panelOf.effectivePanel(machine, raw.design?.panel || {})
  return config
}

// `machineDir` — where the machine's settings live: the owner's own by default; a test or the owner panel names
// theirs. A parameter of the library, never an environment variable or a CLI flag.
export function open(cwd, id, { machineDir = MACHINE_CONFIG_DIR } = {}) {
  SNAPSHOTS.clear()
  const where = locate(cwd)
  if (id !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(id))) fail(`design id '${id}' must be letters, digits, dot, dash or underscore`, 64)
  const dir = id ? path.join(where.stateDir, 'design', id) : null
  const file = dir && path.join(dir, 'state.json')
  // The tree the work is in: the worktree this command was called from, which may not be the main checkout.
  const tree = git(cwd, ['rev-parse', '--show-toplevel']).out
  return { root: where.root, tree, stateDir: where.stateDir, dir, id, machineDir, config: loadConfig(where.stateDir, machineDir), state: file && fs.existsSync(file) ? readJson(file) : null }
}

export function init(cwd, { configPath, confirmOwner } = {}) {
  const where = locate(cwd)
  const pointer = path.join(where.stateDir, 'design', 'config.json')
  if (!configPath) fail('--config is required: the architecture.json whose `design` and `checks` this repository uses', 64)
  const abs = path.resolve(configPath)
  if (!fs.existsSync(abs)) fail(`${abs} does not exist`, 66)
  const before = fs.existsSync(pointer) ? readJson(pointer).config_path : null
  // The config decides which commands run: pointing a live protocol elsewhere is the owner's.
  if (before && before !== abs && !(confirmOwner && confirmOwner(before, abs))) fail('pointing the design protocol at another config is the owner\'s decision', 77)
  fs.mkdirSync(path.dirname(pointer), { recursive: true })
  writeJsonAtomic(pointer, { config_path: abs })
  return { config: abs, settings: loadConfig(where.stateDir) }
}

const need = (ctx) => ctx.state || fail(`no design '${ctx.id}' here — start with \`design classify ${ctx.id} --file <facts.json>\``, 66)

// The pipeline's own lock (a holder is always written; a dead holder is replaced under a second mutex).
function withLock(dir, name, fn) {
  fs.mkdirSync(dir, { recursive: true })
  const release = acquire(path.join(dir, name), { waitMs: 15000, busy: (holder) => fail(`${path.join(dir, name)} is held by pid ${holder.pid}`, 75) })
  try {
    return fn()
  } finally {
    release()
  }
}

// Every write: lock, read what is on disk now, change it, write it whole, log the transition. A refusal thrown
// inside leaves the state exactly as it was.
function mutate(ctx, command, fn) {
  return withLock(ctx.dir, 'state.lock', () => {
    const file = path.join(ctx.dir, 'state.json')
    const state = fs.existsSync(file) ? readJson(file) : null
    const events = []
    const result = fn(state, (event) => events.push({ at: nowIso(), command, design: ctx.id, ...event }))
    const next = result?.__state || state
    writeJsonAtomic(file, next)
    if (events.length) fs.appendFileSync(path.join(ctx.dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n')
    ctx.state = next
    return result?.__state ? result.value : result
  })
}

function keep(ctx, name, text) {
  const dir = path.join(ctx.dir, 'artifacts')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(file, text)
  return file
}
// What a reviewer is pointed at is named by its own bytes and never rewritten: a request that names a file names
// exactly that text, whatever is asked later. (Same name with other bytes is a damaged state, not a new version.)
function keepFixed(ctx, prefix, ext, text) {
  const file = path.join(ctx.dir, 'artifacts', `${prefix}-${sha256(text).slice(0, 16)}${ext}`)
  if (fs.existsSync(file)) {
    if (sha256(fs.readFileSync(file)) !== sha256(text)) fail(`${file} holds other bytes than its name says — the design's review materials were edited; restore or remove it`, 65)
    return file
  }
  return keep(ctx, path.basename(file), text)
}
function readInput(file) {
  if (!file || file === true) fail('--file is required', 64)
  if (!fs.existsSync(file)) fail(`${file} does not exist`, 66)
  return fs.readFileSync(file, 'utf8')
}
function author(value) {
  if (typeof value !== 'string' || !AUTHOR.test(value)) fail('--author is <vendor>/<model>[#label] — who produced this (e.g. anthropic/opus#architect)', 64)
  return value
}

// ---------- classification: the impact floor is computed, not declared ----------

const matchAny = (file, globs) => globs.some((g) => globToRegex(g).test(file) || file === g || file.startsWith(g.endsWith('/') ? g : `${g}/`))

// A glob the task names stands for the files it matches now; a path that does not exist yet stands for itself.
function expand(tree, entries) {
  const out = new Set()
  for (const entry of entries) {
    const found = /[*?]/.test(entry) ? listFiles(tree, [entry]) : fs.existsSync(path.join(tree, entry)) && fs.statSync(path.join(tree, entry)).isDirectory() ? listFiles(tree, [`${entry.replace(/\/+$/, '')}/**`]) : []
    if (found.length) for (const f of found) out.add(f)
    else out.add(entry)
  }
  return [...out]
}

export function computeImpact(config, { tree, base, files, declared = {} }) {
  const reasons = []
  const signals = {}
  const flag = (name, why) => {
    signals[name] = true
    reasons.push(`${name}: ${why}`)
  }
  for (const name of ['new_module', 'sdk_migration', 'public_interface', 'cross_module', 'refactor']) if (declared.signals?.[name] === true) flag(name, 'declared')
  const paths = expand(tree, files)
  const touched = Object.entries(config.modules).filter(([, globs]) => paths.some((p) => matchAny(p, globs))).map(([name]) => name)
  if (touched.length >= 2) flag('cross_module', `touches ${touched.join(', ')}`)
  const iface = paths.filter((p) => matchAny(p, config.public_interfaces))
  if (iface.length) flag('public_interface', iface.slice(0, 3).join(', '))
  const sdk = paths.filter((p) => matchAny(p, config.sdk_manifests))
  if (sdk.length) flag('sdk_migration', sdk.slice(0, 3).join(', '))
  for (const rootGlob of config.module_roots) {
    const depth = rootGlob.split('/').length
    for (const p of paths) {
      const parts = p.split('/')
      const dir = parts.slice(0, depth).join('/')
      if (parts.length <= depth || !globToRegex(rootGlob).test(dir)) continue
      if (git(tree, ['cat-file', '-e', `${base}:${dir}`], { allowFail: true }).code !== 0) flag('new_module', `${dir} does not exist at ${base.slice(0, 8)}`)
    }
  }
  const risk = declared.risk_class || 'none'
  if (risk !== 'none' || declared.level === 'L3') flag('risk', risk !== 'none' ? `risk class ${risk}` : 'level L3')
  let floor = 'LOW'
  for (const name of Object.keys(signals)) if (rank(config.floors[name]) > rank(floor)) floor = config.floors[name]
  if (touched.length >= config.floors.modules_high && rank(floor) < rank('HIGH')) {
    floor = 'HIGH'
    reasons.push(`cross_module: ${touched.length} modules is at or over floors.modules_high`)
  }
  return { floor, signals, reasons: [...new Set(reasons)], modules: touched }
}

export function classify(ctx, facts, { task } = {}) {
  if (!isObject(facts) || typeof facts.title !== 'string' || !facts.title.trim()) fail('facts need a "title"', 64)
  if (!Array.isArray(facts.files) || !facts.files.length || facts.files.some((f) => typeof f !== 'string' || !f || f.startsWith('/') || f.split('/').includes('..'))) fail('facts need "files": the paths or globs inside the repository the task expects to change', 64)
  if (facts.impact !== undefined && !IMPACTS.includes(facts.impact)) fail(`facts.impact is one of ${IMPACTS.join(', ')}`, 64)
  if (facts.risk_class !== undefined && !RISK_CLASSES.includes(facts.risk_class)) fail(`facts.risk_class is one of ${RISK_CLASSES.join(', ')}`, 64)
  if (facts.level !== undefined && !LEVELS.includes(facts.level)) fail(`facts.level is one of ${LEVELS.join(', ')}`, 64)
  if (facts.ux_impact !== undefined && !UX_IMPACTS.includes(facts.ux_impact)) fail(`facts.ux_impact is one of ${UX_IMPACTS.join(', ')}`, 64)
  if (facts.panel !== undefined && typeof facts.panel !== 'boolean') fail('facts.panel is true or false: true asks for a design panel whatever the impact', 64)
  if (task !== undefined && !/^[A-Za-z0-9_.-]{1,80}$/.test(String(task))) fail('--task is the journal task id', 64)
  return mutate(ctx, 'classify', (old, log) => {
    // A design answers for the task it was opened for: moving it to another task would release the first one.
    if (old?.task && task && task !== old.task) fail(`design '${ctx.id}' is bound to task ${old.task}; a design is not moved to another task — open a new one`, 65)
    const risk = facts.risk_class || old?.risk_class || 'none'
    // The risk class decides whether the owner must approve: it is added by a re-classification, never dropped.
    if (old && old.risk_class !== 'none' && risk !== old.risk_class) fail(`design '${ctx.id}' was classified with risk class ${old.risk_class}; a re-classification does not remove or replace it`, 65)
    const before = old?.impact || null
    const base = old?.base || git(ctx.tree, ['rev-parse', 'HEAD']).out
    const state = old || { schema: 2, id: ctx.id, created_at: nowIso(), base, requirements: null, product_owner: null, proposals: [], architecture: null, critiques: [], exceptions: [], approval: null, gate: null, approved_once: false, baseline: null, slices: [], slice_state: {}, qa: null, final: null, blocked: null, escalation: null, counters: { critique_rounds: 0, amendments: 0, slice_repairs: {} } }
    // What already changed counts as well as what was promised: a re-classification after an escalation sees the diff.
    const actual = old?.baseline ? judgedChanges(ctx, old).map((c) => c.file) : []
    const computed = computeImpact(ctx.config, { tree: ctx.tree, base, files: [...facts.files, ...actual], declared: { ...facts, risk_class: risk } })
    const declared = facts.impact || 'LOW'
    const impact = IMPACTS[Math.max(rank(declared), rank(computed.floor), rank(before || 'LOW'))]
    // The impact and the risk class are part of what every approval stands on (`critiqueInputs`): raising either
    // voids the gate, the critic's verdict and the owner's approval by itself.
    // The UX impact only rises: what a user will notice is not argued away by a later classification.
    const ux = UX_IMPACTS[Math.max(UX_IMPACTS.indexOf(facts.ux_impact || 'NONE'), UX_IMPACTS.indexOf(old?.ux_impact || 'NONE'))]
    Object.assign(state, { title: facts.title.trim(), task: old?.task || task || null, files: facts.files, risk_class: risk, declared_impact: declared, impact, signals: computed.signals, reasons: computed.reasons, modules: computed.modules, ux_impact: ux, escalation: null })
    // The panel: on from the settings' threshold, or when the facts ask; the policy it was turned on under is kept in
    // the design, so a later change of the settings, or a re-classification that omits it, never turns it off.
    // A design from before panels has none and keeps none unless the facts ask for one.
    const threshold = ctx.config.panel.threshold
    // A state from before panels (no `panel` field at all) keeps the policy it was made under: only the facts can
    // ask for a panel there, never the threshold.
    const legacy = Boolean(old) && !Object.hasOwn(old, 'panel')
    const wanted = Boolean(old?.panel) || facts.panel === true || (!legacy && threshold !== 'off' && rank(impact) >= rank(threshold))
    if (facts.panel === true && impact === 'LOW') fail('a LOW task has no design stages, so no panel — declare "impact": "MEDIUM" (or higher) to give it one', 64)
    if (wanted) {
      const r = panelOf.resolveCompetences(COMPETENCES(), { declared: facts.competences, facts: { ux_impact: ux, risk_class: risk, signals: computed.signals }, settings: ctx.config.panel, before: old?.panel?.competences })
      if (r.problems.length) fail(`the competence map: ${r.problems.join('; ')}`, 64)
      const roles = [...new Set([...(old?.panel?.roles || []), ...r.roles])]
      // The owner's approval is kept; whether it still holds is decided by what it was about (rosterApproved).
      state.panel = { roles, competences: r.competences, final_reviewer: old?.panel?.final_reviewer || ctx.config.panel.final_reviewer, since: old?.panel?.since || nowIso(), ...(old?.panel?.approved ? { approved: old.panel.approved } : {}) }
    } else if (!old?.panel && !legacy) state.panel = null
    for (const key of ['positions', 'panel_critiques', 'resolutions']) state[key] ||= []
    state.synthesis ||= null
    if (state.architecture) state.architecture.problems = validateContract(ctx.config, state.architecture.contract, state)
    // A LOW task has no gate to wait for: the snapshot its later changes are measured against is taken now.
    if (!state.baseline && impact === 'LOW') state.baseline = foreignDirt(ctx, state)
    const a = assess({ ...ctx, state })
    log({ event: old ? 'reclassified' : 'classified', impact, was: before, declared, floor: computed.floor, reasons: computed.reasons, stage: a.stage })
    return { __state: state, value: { id: ctx.id, impact, declared, floor: computed.floor, reasons: computed.reasons, stage: a.stage, raised: rank(impact) > rank(declared), next: a.next } }
  })
}

// ---------- the change being judged ----------

// A file's identity: its bytes, whether it may be executed, and — for a link — where it points.
export function hashFile(tree, file) {
  const abs = path.join(tree, file)
  let st
  try {
    st = fs.lstatSync(abs)
  } catch {
    return 'absent'
  }
  if (st.isSymbolicLink()) {
    // What a rule reads through a link is the referent's bytes: they are part of the link's identity.
    let referent = 'dangling'
    try {
      referent = fs.statSync(abs).isFile() ? sha256(fs.readFileSync(abs)) : 'not a file'
    } catch {}
    return `link:${fs.readlinkSync(abs)}:${referent}`
  }
  if (!st.isFile()) return 'absent'
  return `${st.mode & 0o111 ? 'x' : '-'}:${sha256(fs.readFileSync(abs))}`
}
// File names exactly as they are: NUL-delimited and untrimmed, so a name git would quote, or one that begins with
// a space, is still that name.
export function zNames(tree, args) {
  const r = spawnSync('git', args, { cwd: tree, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 })
  if (r.status !== 0) fail(`git ${args.join(' ')} failed in ${tree}: ${(r.stderr || '').trim()}`)
  return r.stdout.split('\0').filter(Boolean)
}
// Everything that differs from the base commit in this tree — committed since, staged, unstaged and untracked.
// Taken once per command (an evaluation asks for it many times) and again whenever a check has to know whether
// the tree moved under it.
const SNAPSHOTS = new Map()
function snapshot(tree, base) {
  const key = `${tree}\0${base}`
  if (!SNAPSHOTS.has(key)) SNAPSHOTS.set(key, readSnapshot(tree, base))
  return SNAPSHOTS.get(key)
}
function readSnapshot(tree, base) {
  const names = new Set([...zNames(tree, ['diff', '--name-only', '-z', base]), ...zNames(tree, ['ls-files', '--others', '--exclude-standard', '-z'])])
  return Object.fromEntries([...names].sort().map((f) => [f, hashFile(tree, f)]))
}
function scopeMode(ctx) {
  if (ctx.config.scope !== 'auto') return ctx.config.scope
  const own = git(ctx.tree, ['rev-parse', '--path-format=absolute', '--git-dir']).out
  const common = git(ctx.tree, ['rev-parse', '--path-format=absolute', '--git-common-dir']).out
  return own === common ? 'report' : 'strict'
}
// Other people's work in a SHARED checkout: what was already different, outside the task's files, when the task's
// own work was admitted. In a tree that is the task's own (strict scope) nothing is foreign: every change is its.
function foreignDirt(ctx, state) {
  if (scopeMode(ctx) === 'strict') return {}
  return Object.fromEntries(Object.entries(snapshot(ctx.tree, state.base)).filter(([file]) => !matchAny(file, state.files)))
}
// The task's own changes: every path that differs from the base now, or did at admission, whose content is not
// what it was at admission. (A file restored to the base after admission is a change too.)
function taskChanges(tree, state) {
  const before = state.baseline || {}
  const now = snapshot(tree, state.base)
  return [...new Set([...Object.keys(now), ...Object.keys(before)])].sort().map((file) => ({ file, hash: now[file] ?? hashFile(tree, file) })).filter((c) => before[c.file] !== c.hash)
}
const designFiles = (state) => [...state.files, ...state.slices.flatMap((s) => s.files)]
const inDesign = (state, changes) => changes.filter((c) => matchAny(c.file, designFiles(state)))
// What the task is answerable for: in its own tree everything it changed, in a shared one what is in its files.
const judgedChanges = (ctx, state) => (scopeMode(ctx) === 'strict' ? taskChanges(ctx.tree, state) : inDesign(state, taskChanges(ctx.tree, state)))

// ---------- lessons: a failure becomes a check or a question, or it is not recorded ----------

const lessonsFile = (ctx) => path.join(ctx.tree, ctx.config.lessons)
export function readLessons(ctx) {
  const file = lessonsFile(ctx)
  return fs.existsSync(file) ? readJson(file).lessons || [] : []
}
function validateRule(config, rule, where) {
  const kinds = ['forbid_import', 'check', 'argv'].filter((k) => rule[k] !== undefined)
  if (kinds.length !== 1) fail(`${where}: an objective rule has exactly one of forbid_import {from, pattern}, check "<name>", argv […]`, 64)
  if (rule.check !== undefined && !config.checks[rule.check]) fail(`${where}: check '${rule.check}' is not defined in the config's checks`, 64)
  if (rule.argv !== undefined && (!Array.isArray(rule.argv) || !rule.argv.length || rule.argv.some((a) => typeof a !== 'string'))) fail(`${where}: argv is a non-empty array of strings`, 64)
  if (rule.forbid_import !== undefined) {
    const f = rule.forbid_import
    if (!isObject(f) || !Array.isArray(f.from) || !f.from.length || f.from.some((g) => typeof g !== 'string') || typeof f.pattern !== 'string' || !f.pattern) fail(`${where}: forbid_import is { from: [globs], pattern: "<regex>" }`, 64)
    try {
      new RegExp(f.pattern)
    } catch (e) {
      fail(`${where}: forbid_import.pattern is not a regular expression (${e.message})`, 64)
    }
  }
}
export function addLesson(ctx, input) {
  const text = (v) => typeof v === 'string' && v.trim()
  if (!isObject(input) || !/^[a-z0-9][a-z0-9-]{1,60}$/.test(input.id || '')) fail('a lesson needs an "id" (lower-case letters, digits, dashes)', 64)
  for (const key of ['defect', 'root_cause', 'evidence']) if (!text(input[key])) fail(`a lesson needs "${key}" — the concrete defect, why it happened, and where it is visible (file:line or a commit)`, 64)
  if (!STEPS.includes(input.failed_step)) fail(`a lesson names the step that should have caught it: failed_step is one of ${STEPS.join(', ')}`, 64)
  if (!Array.isArray(input.applies_to) || !input.applies_to.length || input.applies_to.some((g) => typeof g !== 'string' || !g)) fail('a lesson needs "applies_to": the globs of the code it is about', 64)
  const r = input.remedy
  // A lesson that changes nothing is a note nobody rereads: it must add a check, or a question for a named role.
  if (!isObject(r) || !['fitness', 'checklist'].includes(r.kind)) fail('a lesson needs a "remedy": { kind: "fitness", rule: {…} } or { kind: "checklist", role, question }', 64)
  if (r.kind === 'fitness') validateRule(ctx.config, isObject(r.rule) ? r.rule : {}, `lesson ${input.id}`)
  else if (!ctx.config.roles[r.role] || !text(r.question)) fail(`lesson ${input.id}: a checklist remedy names a role (${Object.keys(ctx.config.roles).join(', ')}) and the question it must answer`, 64)
  // One file for every design of the repository: additions are serialized, or two of them would lose one.
  return withLock(path.join(ctx.stateDir, 'design'), 'lessons.lock', () => {
    const all = readLessons(ctx)
    if (all.some((l) => l.id === input.id)) fail(`lesson '${input.id}' is already recorded`, 65)
    const lesson = { id: input.id, date: nowIso().slice(0, 10), design: ctx.id || null, defect: input.defect.trim(), root_cause: input.root_cause.trim(), evidence: input.evidence.trim(), failed_step: input.failed_step, applies_to: input.applies_to, remedy: r }
    fs.mkdirSync(path.dirname(lessonsFile(ctx)), { recursive: true })
    writeJsonAtomic(lessonsFile(ctx), { lessons: [...all, lesson] })
    return { recorded: lesson.id, file: lessonsFile(ctx), lessons: all.length + 1 }
  })
}
// The lessons about the code a task touches.
export function lessonsFor(ctx, files) {
  const paths = expand(ctx.tree, files)
  return readLessons(ctx).filter((l) => paths.some((p) => matchAny(p, l.applies_to)) || files.some((f) => l.applies_to.includes(f)))
}

// ---------- what an approval stands on ----------

const adrPaths = (contract) => (Array.isArray(contract?.adrs) ? contract.adrs.filter((p) => typeof p === 'string') : [])
const fitnessOf = (contract) => (Array.isArray(contract?.fitness) ? contract.fitness.filter(isObject) : [])
const currentProposals = (s) => s.proposals.filter((p) => p.requirements_sha === s.requirements?.sha256)
// What a critic's verdict, the gate and the owner's approval are ABOUT: this contract, as an answer to these
// requirements and proposals, relying on these ADR texts, for a task of this impact and risk, read with these
// questions from earlier failures. Change any of it and none of the three still matches — by itself.
const roleSignature = (ctx, role) => [ctx.config.roles[role]?.summary || '', ctx.config.roles[role]?.output || '']
// What every reviewer's brief says about the task besides the artifacts: its title, the files it may change, why
// it has its impact, its base, and the earlier failures shown for context. A verdict given on one scope is not a
// verdict on another. (The checkout's path is left out: the same design is judged the same from any worktree.)
// Where the panel stands, computed in one place for every reader (record, gate, next, panelPlan, view): each seat's
// instructions per stage, the owner's waivers, the current positions, the bundle the critiques must be about, the
// current critiques and the synthesis of exactly them.
const seatSig = (ctx) => (role, stage) => sha256(JSON.stringify([stage, ...roleSignature(ctx, role), stage === 'position' ? ctx.config.roles[role]?.panel_output || '' : CRITIQUE_OUTPUT]))
function panelNow(ctx, s) {
  const sig = seatSig(ctx)
  const proposals = currentProposals(s)
  const waived = new Set(PANEL_CRITERIA.filter((x) => exceptionFor(s, x)))
  const criteria = panelOf.panelCriteria(s, proposals, sig, waived)
  const positions = panelOf.currentPositions(s, sig)
  const bundle = panelOf.positionBundle(s, proposals, sig)
  const critiques = panelOf.currentCritiques(s, bundle, sig)
  const cbundle = panelOf.critiqueBundle(critiques)
  const synthesis = panelOf.currentSynthesis(s, cbundle)
  const named = (n) => criteria.find((c) => c.criterion === n)
  const positionsIn = named('panel').pass || waived.has('panel')
  const critiquesIn = named('cross_critique').pass || (waived.has('cross_critique') && positionsIn)
  const resolutions = (s.resolutions || []).filter((r) => r.synthesis === synthesis?.identity)
  const openDisputes = synthesis ? synthesis.answers.filter((a) => a.verdict === 'disputed' && !resolutions.some((r) => r.objection === a.objection)).map((a) => a.objection) : []
  return { sig, proposals, waived, criteria, positions, bundle, critiques, cbundle, synthesis, positionsIn, critiquesIn, resolutions, openDisputes }
}
// What the panel's seats are told: a project that changes a seat's instructions has another panel.
const panelSeats = (ctx, s) => (s.panel ? s.panel.roles.map((r) => [r, ...roleSignature(ctx, r), ctx.config.roles[r]?.panel_output || '']) : null)
const briefContext = (ctx, s) => [s.title, s.files, s.reasons, s.base, lessonsFor(ctx, designFiles(s)).map((l) => [l.id, l.defect, l.root_cause])]
function critiqueInputs(ctx, s) {
  const adrs = adrPaths(s.architecture?.contract).map((p) => [p, hashFile(ctx.tree, p)])
  const questions = lessonsFor(ctx, s.files).filter((l) => l.remedy.kind === 'checklist' && l.remedy.role === 'architecture_critic').map((l) => [l.id, l.remedy.question])
  return sha256(JSON.stringify([s.architecture?.sha256 || null, s.requirements?.sha256 || null, currentProposals(s).map((p) => [p.role, p.sha256]).sort(), adrs, s.impact, s.risk_class, questions, roleSignature(ctx, 'architecture_critic'), briefContext(ctx, s), ...(s.panel ? [panelOf.panelIdentity(s, currentProposals(s), seatSig(ctx)), panelSeats(ctx, s)] : [])]))
}

// ---------- the journal: where the two judgements are made ----------

// The mark a review request must carry to count: which design, which judgement, of exactly which content.
const mark = (id, what, inputs) => `design:${id}:${what}@${inputs.slice(0, 20)}`
// The reviews of the bound task, as the journal's own read-only command gives them.
function journalReviews(ctx, task) {
  const r = spawnSync(process.execPath, [COLLAB, 'reviews', '--task', task, '--json'], { cwd: ctx.tree, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] })
  let rows
  try {
    rows = JSON.parse(r.stdout)
  } catch {}
  if (r.status !== 0 || !Array.isArray(rows)) fail(`the journal's reviews could not be read (collab reviews --task ${task}): ${(r.stderr || r.error?.message || `exit ${r.status}`).trim().slice(0, 300)}`, 66)
  return rows
}
// The request the lead makes in the journal for a judgement, and where the reviewer's brief is.
function reviewRequest(ctx, state, role, token, extra) {
  const def = roleOf(ctx, role)
  // The reviewer reads copies that cannot change under it: what the brief names is what the mark was computed from.
  const adrs = adrPaths(state.architecture?.contract).filter((p) => fs.existsSync(path.join(ctx.tree, p))).map((p) => {
    const text = fs.readFileSync(path.join(ctx.tree, p))
    return { path: p, copy: keepFixed(ctx, `adr-${path.basename(p).replace(/[^A-Za-z0-9._-]/g, '_')}`, '', text) }
  })
  // The brief is named by its text, and the instructions name the brief: a request answers exactly what it showed.
  const briefFile = keepFixed(ctx, `brief-${role}`, '.md', briefText(ctx, role, { ...extra, adrs }))
  // A panel's final review is read by the reviewer its settings name, not by whoever holds the role first.
  const routed = role === 'architecture_critic' && state.panel?.final_reviewer ? { reviewer_agent: state.panel.final_reviewer, procedure: `run the review with ${state.panel.final_reviewer}'s review skill; if ${state.panel.final_reviewer} cannot take it, tell the owner — do not hand it to another agent silently` } : {}
  return { tool: 'request_review', task_id: state.task, reviewer_role: def.collab_role, slot: def.slot, blocking: false, ...routed, instructions: `${token}\nRead the brief and answer it: ${briefFile}`, brief: briefFile }
}
// One answered review, weighed by the journal's own rule for a blocking finding: proven (it has evidence), and
// blocker / critical / major — whatever the verdict word says.
function weigh(row) {
  const blocking = (row.findings || []).filter((f) => BLOCKING.has(f.severity) && f.confidence !== 'hypothesis').length
  return { status: 'answered', review: row.id, reviewer: row.reviewer, independence: row.independence || null, verdict: row.verdict === 'approved' && !blocking ? 'approved' : 'changes_requested', blocking, summary: String(row.summary || '').slice(0, 600) }
}
// The reviews of the bound task that answer EXACTLY the request the engine makes for this content — the whole
// instruction text, not a mark quoted somewhere in another one — oldest first; or what is missing.
function judgements(ctx, state, role, token, extra, ask) {
  const def = roleOf(ctx, role)
  if (!state.task) return { status: 'unbound', all: [], reason: `this design is bound to no journal task, and its ${role.replace(/_/g, ' ')} is a journal review — \`design classify ${state.id} --file <facts.json> --task <journal id>\`` }
  const request = reviewRequest(ctx, state, role, token, extra)
  const mine = (ask || journalReviews)(ctx, state.task).filter((r) => r.slot === def.slot && String(r.instructions || '').trim() === request.instructions)
  const all = mine.filter((r) => ['approved', 'changes_requested'].includes(r.verdict)).sort((a, b) => String(a.submitted_at).localeCompare(String(b.submitted_at))).map(weigh)
  if (all.length) return { ...all.at(-1), all }
  const pending = mine.find((r) => r.verdict === 'pending')
  return pending ? { status: 'pending', all, review: pending.id, reviewer: pending.reviewer } : { status: 'none', all, request }
}
// The latest of them: a later answer to the same request replaces an earlier one, a rejection included.
const judgement = (...args) => {
  const { all, ...latest } = judgements(...args)
  return latest
}
// The journal read once per command, however many judgements the command needs.
function journalOnce(ask) {
  let rows = null
  return (ctx, task) => (rows ||= (ask || journalReviews)(ctx, task))
}

// ---------- briefs: what a seat is shown, and what it must hand back ----------

function roleOf(ctx, role) {
  return ctx.config.roles[role] || fail(`no role '${role}' — the roles are ${Object.keys(ctx.config.roles).join(', ')}`, 64)
}
function briefText(ctx, role, extra = {}) {
  const state = need(ctx)
  const def = roleOf(ctx, role)
  const sees = new Set(def.sees || [])
  const lessons = sees.has('lessons') ? lessonsFor(ctx, designFiles(state)) : []
  const lines = [
    `You are the ${(def.title || role.replace(/_/g, ' ')).toUpperCase()} of one engineering task. ${def.summary}`,
    def.read_only ? 'You only read: change nothing, create nothing.' : 'You may change only the files named below.',
    '',
    `Repository: ${ctx.tree}`,
    `Task: ${state.title}`,
    `Files the task expects to change: ${state.files.join(', ')}`,
    `Architectural impact: ${state.impact}${state.reasons.length ? ` (${state.reasons.join('; ')})` : ''}`,
    `Base commit: ${state.base}`
  ]
  if (sees.has('requirements') && state.requirements) lines.push(`Requirements: ${state.requirements.file}`)
  // A position is written without the other seats' texts; a critique reads all of them.
  if (sees.has('proposals') || extra.stage === 'critique') for (const p of currentProposals(state)) lines.push(`Proposal (${p.role}, by ${p.author}): ${p.file}`)
  const pn = state.panel ? panelNow(ctx, state) : null
  if (extra.stage === 'critique') for (const p of pn.positions) lines.push(`Position (${p.role}, by ${p.author}): ${p.file}`)
  if (sees.has('panel') && pn) {
    for (const p of pn.positions) lines.push(`Panel position (${p.role}, by ${p.author}): ${p.file}`)
    for (const c of pn.critiques) lines.push(`Panel critique (${c.role}, by ${c.author}): ${c.file}`)
    if (pn.synthesis) lines.push(`The lead's synthesis — an answer to every objection: ${pn.synthesis.file}`)
    for (const r of pn.resolutions) lines.push(`The owner settled ${r.objection}: ${r.outcome}`)
    lines.push('', 'This is the whole result of a design panel, and you read it once. Besides the contract, judge the synthesis: is every ACCEPTED objection really taken by the contract section it names, is every REJECTED one rebutted on the evidence and not waved away, and does the contract follow what the owner settled? A synthesis that only books answers is a finding.')
  }
  if (sees.has('architecture') && state.architecture) lines.push(`The architecture contract (v${state.architecture.version}): ${state.architecture.file}`)
  if (sees.has('slices') && state.slices.length) lines.push(`Slices: ${JSON.stringify(state.slices)}`)
  for (const a of extra.adrs || []) lines.push(`ADR ${a.path}, as the contract stands on it: ${a.copy}`)
  if (extra.implementation) lines.push(`The implementation you verify has the identity ${extra.implementation} — put it in your answer as "implementation": a record without it, or about another one, is not accepted.`)
  if (extra.slice) lines.push(`Your slice: ${JSON.stringify(extra.slice)}`)
  if (extra.diff) lines.push(`The change (diff against the base, new files in full): ${extra.diff}`)
  if (extra.heuristics?.length) lines.push('', 'Fitness questions only a reviewer can answer — answer each one:', ...extra.heuristics.map((h) => `- [${h.id}] ${h.rule}${h.question ? ` — ${h.question}` : ''}`))
  const questions = lessons.filter((l) => l.remedy.kind === 'checklist' && l.remedy.role === role)
  if (questions.length) lines.push('', 'Earlier failures in this code left these questions for your role — answer each:', ...questions.map((l) => `- [${l.id}] ${l.remedy.question} (then: ${l.defect})`))
  else if (lessons.length) lines.push('', 'Earlier failures in this code (for context):', ...lessons.map((l) => `- [${l.id}] ${l.defect} — root cause: ${l.root_cause}`))
  if (extra.stage === 'position') lines.push('', 'Write your POSITION: this seat\'s own view of what the architecture must serve and must not break. You do not see the other seats\' positions, and you do not ask for them: an independent view is the point.')
  if (extra.stage === 'critique') lines.push('', 'Write your CRITIQUE of the other seats\' texts above, from your seat\'s point of view: what is wrong, missing or risky, with evidence (file:line, a requirement, a quoted line). An objection without evidence is a hypothesis: say so.')
  const output = extra.stage === 'critique' ? CRITIQUE_OUTPUT : extra.stage === 'position' ? def.panel_output || def.output : def.output
  lines.push('', 'What you hand back:', output)
  return lines.join('\n') + '\n'
}
const CRITIQUE_OUTPUT = 'JSON: {"objections": [{"id": "o1", "about": "<the seat whose text it answers, or requirements>", "severity": "blocker | major | minor | nit", "claim": "what is wrong", "evidence": "file:line, a requirement or a quoted line", "instead": "what you propose"}]}. An empty list is an answer: nothing to object to.'
export function brief(ctx, role, { stage = null } = {}) {
  const def = roleOf(ctx, role)
  if (stage !== null && !['position', 'critique'].includes(stage)) fail('--stage is position or critique', 64)
  if (stage) {
    const text = briefText(ctx, role, { stage })
    const pn = ctx.state.panel ? panelNow(ctx, ctx.state) : null
    const inputs = !pn || (ARCHITECTS.includes(role) && stage === 'position') ? null : stage === 'position' ? panelOf.positionInputs(ctx.state, role, pn.sig) : panelOf.critiqueInputs(pn.bundle, role, pn.sig)
    return { role, stage, ...(inputs ? { inputs } : {}), brief: keepFixed(ctx, `brief-${role}-${stage}`, '.md', text), sha256: sha256(text), model: ctx.config.panel.models[role] || null, level: def.level?.[ctx.state.impact] || 'L1', record: `design record ${ctx.id} --role ${role}${ARCHITECTS.includes(role) && stage === 'position' ? '' : ` --stage ${stage}`} --file <answer>${inputs ? ` --inputs ${inputs}` : ''} --author <vendor>/<model>#<label>` }
  }
  // QA is told which implementation it is about to verify, and hands that identity back with its record.
  const a = role === 'qa_engineer' ? assess(ctx) : null
  // Only once every slice is verified on what the tree holds: an identity issued earlier would name work not yet checked.
  const implementation = a && need(ctx).slices.length && a.eligible && !a.stale.length ? implementationId(ctx, ctx.state) : null
  const text = briefText(ctx, role, { implementation })
  return { role, brief: keep(ctx, `brief-${role}.md`, text), sha256: sha256(text), ...(implementation ? { implementation } : {}), level: def.level?.[ctx.state.impact] || 'L1', filled_by: def.launch, collab_role: def.collab_role, slot: def.slot }
}

// ---------- recording what the seats hand back ----------

function notBlocked(state) {
  if (state.blocked) fail(`design '${state.id}' is blocked: ${state.blocked.reason} — \`design unblock ${state.id}\` is the owner's`, 65)
}
// Every recorded text is kept under its own hash: a brief that names it names that text for good.
const stored = (ctx, name, text, by, extra = {}) => ({ file: keep(ctx, name.replace(/(\.[a-z]+)$/, `-${sha256(text).slice(0, 12)}$1`), text), sha256: sha256(text), author: by, at: nowIso(), ...extra })
function parseQa(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    fail('the QA record is JSON: {"acceptance": [{"criterion", "result", "evidence"}], "not_checked": […]}', 64)
  }
  if (!isObject(parsed) || !Array.isArray(parsed.acceptance)) fail('the QA record needs "acceptance": one entry per acceptance criterion', 64)
  return { implementation: typeof parsed.implementation === 'string' ? parsed.implementation : null, acceptance: parsed.acceptance.map((a) => ({ criterion: String(a?.criterion || ''), result: a?.result, evidence: String(a?.evidence || '') })) }
}

// Everything a seat hands back is brought by the lead: the engine saw no session. What it can hold a record to
// is recorded with it — who, of what text, answering which requirements, about which implementation.
export function record(ctx, role, file, by, { stage = null, inputs = null } = {}) {
  const state = need(ctx)
  if (stage !== null && !['position', 'critique'].includes(stage)) fail('--stage is position or critique (a panel seat), or none', 64)
  roleOf(ctx, role)
  author(by)
  const text = readInput(file)
  if (!text.trim()) fail(`${file} is empty`, 64)
  if (state.impact === 'LOW') fail('a LOW task has no design artifacts — implement it and run `design complete`', 65)
  return mutate(ctx, 'record', (s, log) => {
    notBlocked(s)
    if (stage && !s.panel) fail(`design '${s.id}' has no panel — positions and critiques are a panel's (\`"panel": true\` in the facts of \`design classify\` asks for one)`, 65)
    if (stage === 'position' && ARCHITECTS.includes(role)) stage = null // an architect's position is its proposal
    const pn = s.panel ? panelNow(ctx, s) : null
    // One session is one point of view: no author holds two seats' texts, whichever was recorded first.
    const seatText = (except) => (pn ? [...pn.positions, ...pn.proposals] : currentProposals(s)).filter((p) => p.role !== except)
    // What the answer was briefed on (`design brief` gave it): an answer to an older brief is about other inputs.
    const proven = (expected) => {
      if (inputs !== expected) fail(`this ${stage} answers ${inputs ? `inputs ${inputs.slice(0, 12)}` : 'no named inputs'}; the seat's brief now stands on ${expected.slice(0, 12)} — brief the seat again (\`design brief ${s.id} --role ${role} --stage ${stage}\`) and pass --inputs from it`, 65)
      return expected
    }
    if (stage && !panelOf.rosterApproved(s)) fail(`the owner has not approved this panel's seats yet — show them \`design panel ${s.id}\` and wait for \`design panel-approve ${s.id}\``, 65)
    if (stage === 'position') {
      if (!panelOf.positionSeats(s.panel).includes(role)) fail(`${role} writes no position in this panel — the seats are ${panelOf.positionSeats(s.panel).join(', ')} (architects hand in proposals)`, 64)
      if (!s.requirements) fail('positions answer the requirements — record those first', 65)
      if (seatText(role).some((p) => p.author === by)) fail(`${by} already wrote another seat's text — one session is one point of view`, 65)
      const at = proven(panelOf.positionInputs(s, role, pn.sig))
      s.positions = [...s.positions.filter((p) => p.role !== role), stored(ctx, `position-${role}.md`, text, by, { role, inputs: at })]
    } else if (stage === 'critique') {
      if (!panelOf.critiqueSeats(s.panel).includes(role)) fail(`${role} does not critique in this panel — the seats are ${panelOf.critiqueSeats(s.panel).join(', ')}`, 64)
      if (!pn.positionsIn) fail(`a critique reads every position, and they are not all in: ${pn.criteria.find((c) => c.criterion === 'panel').evidence}`, 65)
      const parsed = panelOf.parseCritique(text, panelOf.critiqueSeats(s.panel))
      if (parsed.problem) fail(parsed.problem, 64)
      const at = proven(panelOf.critiqueInputs(pn.bundle, role, pn.sig))
      s.panel_critiques = [...s.panel_critiques.filter((c) => c.role !== role), { ...stored(ctx, `critique-${role}.json`, text, by), role, inputs: at, objections: parsed.objections }]
    } else if (role === 'requirements_analyst') {
      // New requirements are a new question: who confirmed them, and what was proposed, answered the old one.
      if (s.requirements?.sha256 !== sha256(text)) s.product_owner = null
      s.requirements = stored(ctx, 'requirements.md', text, by)
    } else if (role === 'product_owner') {
      if (!s.requirements) fail('there are no requirements to confirm yet', 65)
      let parsed = null
      try {
        parsed = JSON.parse(text)
      } catch {}
      if (!isObject(parsed) || !['confirmed', 'changes'].includes(parsed.verdict)) fail('the product owner hands back JSON: {"verdict": "confirmed" | "changes", "notes": "…"}', 64)
      if (by === s.requirements.author) fail(`${by} wrote the requirements — the same session cannot confirm them`, 65)
      s.product_owner = { ...stored(ctx, 'product-owner.json', text, by), verdict: parsed.verdict, notes: String(parsed.notes || ''), requirements_sha: s.requirements.sha256 }
    } else if (ARCHITECTS.includes(role)) {
      if (!s.requirements) fail('proposals answer the requirements — record those first', 65)
      const others = currentProposals(s).filter((p) => p.role !== role)
      if (pn && pn.positions.some((p) => p.author === by)) fail(`${by} already wrote another seat's text — one session is one point of view`, 65)
      if (pn && !panelOf.rosterApproved(s)) fail(`the owner has not approved this panel's seats yet — show them \`design panel ${s.id}\` and wait for \`design panel-approve ${s.id}\``, 65)
      if (others.some((p) => p.author === by)) fail(`${by} already handed in a proposal — a second one from the same session is not a second opinion`, 65)
      if (others.some((p) => p.sha256 === sha256(text))) fail('this text is already recorded as a proposal — the same proposal under another name is not a second one', 65)
      s.proposals = [...others, stored(ctx, `proposal-${role}.md`, text, by, { role, requirements_sha: s.requirements.sha256 })]
    } else if (role === 'qa_engineer') {
      const now = assess({ ...ctx, state: s })
      if (!s.slices.length || !now.eligible || now.stale.length) fail('QA verifies an implementation whose slices are all checked — `design next` says what is still owed before QA', 65)
      // The record says which implementation QA looked at (`design brief --role qa_engineer` gave it the identity):
      // a verification of other content, however recently it is brought in, is not about this one.
      const parsed = parseQa(text)
      const current = implementationId(ctx, s)
      if (parsed.implementation !== current) fail(`this QA record is about implementation ${parsed.implementation || '(not named)'}; the tree now holds ${current} — brief QA again (\`design brief ${s.id} --role qa_engineer\`) and verify what is there`, 65)
      s.qa = { ...stored(ctx, 'qa.json', text, by), acceptance: parsed.acceptance, implementation: current }
    } else fail(`role '${role}' hands back nothing to record here: its judgement is a review in the journal (\`design next ${s.id}\` names the request)`, 64)
    s.final = null
    const a = assess({ ...ctx, state: s })
    log({ event: 'recorded', role, author: by, stage: a.stage })
    return { role, recorded: true, stage: a.stage, next: a.next }
  })
}

// ---------- the panel's synthesis and the owner's word on its disputes ----------

// The lead answers every objection of the current critiques at once: accepted (and where the architecture takes it),
// rejected (and why), or disputed — the owner's to settle. A new critique makes another set of objections.
export function synthesize(ctx, file, by) {
  const state = need(ctx)
  author(by)
  const text = readInput(file)
  if (!state.panel) fail(`design '${state.id}' has no panel: there is nothing to synthesize`, 65)
  return mutate(ctx, 'synthesize', (s, log) => {
    notBlocked(s)
    const pn = panelNow(ctx, s)
    if (!pn.critiquesIn) fail(`the synthesis answers every critique, and they are not all in: ${pn.criteria.find((c) => c.criterion === 'cross_critique').evidence}`, 65)
    const parsed = panelOf.parseSynthesis(text, panelOf.objectionsOf(pn.critiques), OBLIGATIONS)
    if (parsed.problem) fail(parsed.problem, 64)
    s.synthesis = { ...stored(ctx, 'synthesis.json', text, by), critique_bundle: pn.cbundle, identity: panelOf.synthesisIdentity(text, pn.cbundle), answers: parsed.answers }
    s.final = null
    const a = assess({ ...ctx, state: s })
    const disputed = parsed.answers.filter((x) => x.verdict === 'disputed').map((x) => x.objection)
    log({ event: 'synthesized', author: by, answers: parsed.answers.length, disputed })
    return { synthesized: true, answers: parsed.answers.length, disputed, stage: a.stage, next: a.next }
  })
}
// A dispute of the current synthesis, settled by the owner at their terminal. Bound to that synthesis: a new one
// asks again.
export function resolve(ctx, objection, outcome, { owner }) {
  const state = need(ctx)
  requireOwner(owner, 'settling a dispute of the design panel')
  if (!(typeof outcome === 'string' && outcome.trim().length >= 10)) fail('--outcome is required: what the owner decided (10+ characters)', 64)
  const synthesis = state.panel ? panelNow(ctx, state).synthesis : null
  if (!synthesis || !synthesis.answers.some((a) => a.objection === objection && a.verdict === 'disputed')) fail(`'${objection}' is not a dispute of the current synthesis${synthesis ? ` — they are ${synthesis.answers.filter((a) => a.verdict === 'disputed').map((a) => a.objection).join(', ') || 'none'}` : ''}`, 65)
  return mutate(ctx, 'resolve', (s, log) => {
    if (panelNow(ctx, s).synthesis?.identity !== synthesis.identity) fail('the synthesis changed while the owner was deciding — look again', 65)
    s.resolutions = [...s.resolutions.filter((r) => !(r.objection === objection && r.synthesis === synthesis.identity)), { objection, outcome: outcome.trim(), synthesis: synthesis.identity, at: nowIso() }]
    s.final = null
    log({ event: 'dispute_resolved', objection, outcome: outcome.trim() })
    return { resolved: objection, outcome: outcome.trim(), stage: assess({ ...ctx, state: s }).stage }
  })
}

// ---------- the architecture contract ----------

function validateContract(config, contract, state) {
  const problems = []
  const filled = (v) => (typeof v === 'string' && v.trim().length >= 20) || (isObject(v) && typeof v.not_applicable === 'string' && v.not_applicable.trim().length >= 10)
  for (const key of OBLIGATIONS) if (!filled(contract[key])) problems.push(`${key}: text (20+ characters), or { "not_applicable": "<why>" }`)
  if (state.impact === 'HIGH') {
    if (!(typeof contract.comparison === 'string' && contract.comparison.trim().length >= 40)) problems.push('comparison: how the proposals compare against the requirements, the existing architecture, maintainability, complexity, coupling, testability and evolution — and why this one')
    if (![...ARCHITECTS, 'hybrid'].includes(contract.chosen)) problems.push(`chosen: ${ARCHITECTS.join(', ')} or hybrid`)
  }
  if (!(Array.isArray(contract.adrs) || (isObject(contract.adrs) && typeof contract.adrs.not_applicable === 'string'))) problems.push('adrs: a list of paths, or { "not_applicable": "<why>" }')
  if (!Array.isArray(contract.fitness)) problems.push('fitness: a list of { id, rule, kind: "objective" | "heuristic", … }')
  const ids = new Set()
  for (const f of Array.isArray(contract.fitness) ? contract.fitness : []) {
    if (!isObject(f) || typeof f.id !== 'string' || !f.id || typeof f.rule !== 'string' || !f.rule.trim() || !['objective', 'heuristic'].includes(f.kind)) {
      problems.push(`fitness ${isObject(f) ? f.id || '?' : '?'}: needs id, rule and kind (objective | heuristic)`)
      continue
    }
    if (ids.has(f.id)) problems.push(`fitness ${f.id}: the id is used twice`)
    ids.add(f.id)
    if (f.kind === 'objective') {
      try {
        validateRule(config, f, `fitness ${f.id}`)
      } catch (e) {
        problems.push(e.message)
      }
    }
  }
  return problems
}
export function decide(ctx, file, by, { amend = false, reason = null } = {}) {
  const state = need(ctx)
  author(by)
  const text = readInput(file)
  let contract
  try {
    contract = JSON.parse(text)
  } catch (e) {
    fail(`the architecture contract is JSON (${e.message})`, 64)
  }
  if (!isObject(contract)) fail('the architecture contract is one JSON object', 64)
  if (state.impact === 'LOW') fail('a LOW task has no architecture contract', 65)
  if (!state.requirements) fail('the contract answers the requirements — record those first', 65)
  // Once an architecture has been approved, replacing it is an amendment however the approval was lost since.
  if (amend && !state.approved_once) fail('there is no approved architecture to amend — record it with `design decide`', 65)
  if (!amend && state.approved_once) fail('an architecture of this design passed the gate — changing it is an amendment: `design amend … --reason`', 65)
  if (amend && !(typeof reason === 'string' && reason.trim())) fail('--reason is required: what in the code made the approved architecture wrong', 64)
  return mutate(ctx, amend ? 'amend' : 'decide', (s, log) => {
    notBlocked(s)
    if (amend) {
      // An amendment is a review loop like any other: counted, never reset by itself, and past the limit a question
      // about the shape for the owner — not one more revision.
      s.counters.amendments++
      if (s.counters.amendments > ctx.config.limits.amendments) {
        s.blocked = { reason: `${s.counters.amendments} amendments to one architecture (limit ${ctx.config.limits.amendments}) — the shape is the question now, not the next revision`, at: nowIso() }
        s.final = null
        log({ event: 'blocked', reason: s.blocked.reason })
        return { blocked: s.blocked.reason }
      }
    }
    const version = (s.architecture?.version || 0) + 1
    s.architecture = { ...stored(ctx, `architecture-v${version}.json`, text, by), version, contract, problems: validateContract(ctx.config, contract, s), amended: amend ? { reason: reason.trim(), from: s.architecture.sha256 } : null }
    s.final = null
    const a = assess({ ...ctx, state: s })
    log({ event: amend ? 'amended' : 'decided', version, sha256: s.architecture.sha256, author: by, problems: s.architecture.problems.length, reason })
    return { version, sha256: s.architecture.sha256, stage: a.stage, contract_problems: s.architecture.problems, amendments: s.counters.amendments, next: a.next }
  })
}

const rosterSha = (state) => sha256(JSON.stringify(state.panel?.roles || []))
const exceptionFor = (state, criterion) => state.exceptions.find((e) => e.criterion === criterion && (PANEL_CRITERIA.includes(criterion) ? e.roster === rosterSha(state) : e.arch_sha === (state.architecture?.sha256 || null)))

// The critic's verdict is taken from the journal: the review of the bound task, slot `challenger`, whose request
// carries the mark of the contract as it stands. Who may be that reviewer is the journal's rule, not the engine's.
// The engine keeps a copy of what the journal said, and the journal can say more later: every command that
// decides something (gate, slice-check, complete, the journal's own completion question) brings the copy up to
// date first. Every answer is recorded once, in order — so a rejection is a round even when an approval followed
// it before anybody looked — and the latest one is the verdict.
function syncCritic(ctx, ask) {
  const state = need(ctx)
  if (state.impact === 'LOW' || !state.architecture || state.architecture.problems.length) return null
  const inputs = critiqueInputs(ctx, state)
  const j = judgements(ctx, state, 'architecture_critic', mark(state.id, 'critique', inputs), {}, ask)
  const fresh = j.all.filter((a) => !state.critiques.some((c) => c.review === a.review))
  if (!fresh.length) return j
  mutate(ctx, 'critique', (s, log) => {
    if (critiqueInputs(ctx, s) !== inputs) fail('the contract or what it answers changed — run the command again', 65)
    for (const a of fresh.filter((x) => !s.critiques.some((c) => c.review === x.review))) {
      s.critiques.push({ review: a.review, reviewer: a.reviewer, independence: a.independence, version: s.architecture.version, arch_sha: s.architecture.sha256, inputs, verdict: a.verdict, blocking: a.blocking, summary: a.summary, at: nowIso() })
      if (a.verdict !== 'approved') s.counters.critique_rounds++
      log({ event: 'critique', review: a.review, verdict: a.verdict, blocking: a.blocking, reviewer: a.reviewer, independence: a.independence, rounds: s.counters.critique_rounds })
    }
    if (s.counters.critique_rounds > ctx.config.limits.critique_rounds && !s.blocked) {
      s.blocked = { reason: `the critic sent the architecture back ${s.counters.critique_rounds} times (limit ${ctx.config.limits.critique_rounds}) — the question is its shape, for the owner`, at: nowIso() }
      s.final = null
    }
  })
  return j
}
export function critique(ctx, { ask } = {}) {
  const state = need(ctx)
  if (!state.architecture) fail('there is no architecture contract to challenge yet (`design decide`)', 65)
  if (state.architecture.problems.length) fail(`the contract is incomplete — a critic is not spent on that:\n  ${state.architecture.problems.join('\n  ')}`, 65)
  notBlocked(state)
  const { all, ...j } = syncCritic(ctx, ask)
  const s = ctx.state
  const a = assess(ctx)
  if (j.status !== 'answered') return { verdict: null, ...j, next: a.next }
  return { verdict: j.verdict, blocking: j.blocking, review: j.review, reviewer: j.reviewer, independence: j.independence, summary: j.summary, rounds: s.counters.critique_rounds, blocked: s.blocked?.reason || null, stage: a.stage, next: a.next }
}

// ---------- the gate: criteria with evidence, pass or fail ----------

const lastCritique = (ctx, s) => (s.architecture ? [...s.critiques].reverse().find((c) => c.inputs === critiqueInputs(ctx, s)) : undefined)

export function gateReport(ctx) {
  const state = need(ctx)
  const out = []
  const add = (criterion, pass, evidence) => {
    const ex = !pass && exceptionFor(state, criterion)
    out.push({ criterion, pass: Boolean(pass) || Boolean(ex), evidence, ...(ex ? { excepted: ex.reason } : {}) })
  }
  if (state.impact === 'LOW') return [{ criterion: 'impact', pass: true, evidence: 'LOW: no architecture gate' }]
  const req = state.requirements
  add('requirements', Boolean(req), req ? `${req.file} by ${req.author}` : 'not recorded')
  if (state.impact === 'HIGH' || state.panel) {
    const po = state.product_owner
    add('product_owner', po && po.verdict === 'confirmed' && po.requirements_sha === req?.sha256 && po.author !== req?.author, !po ? 'the requirements are not confirmed by a product-owner seat' : po.requirements_sha !== req?.sha256 ? 'the requirements changed after they were confirmed' : `${po.verdict} by ${po.author}${po.notes ? `: ${po.notes}` : ''}`)
    const current = currentProposals(state)
    const both = ARCHITECTS.every((role) => current.some((p) => p.role === role))
    // What the engine can hold proposals to: two seats, two authors, two texts, one question. Whether the
    // authors worked without seeing each other is the lead's procedure — recorded here as declared, not certified.
    add('proposals', both && new Set(current.map((p) => p.author)).size === current.length, !both ? `${current.length} of 2 proposals answer the current requirements (${ARCHITECTS.join(' and ')})` : `${current.map((p) => `${p.role} by ${p.author}`).join('; ')} — independence declared by the lead, not certified`)
  }
  // The panel: every needed competence has its seat's text, every seat critiqued exactly these texts, every
  // objection has an answer, every dispute was settled by the owner.
  if (state.panel) for (const c of panelNow(ctx, state).criteria) add(c.criterion, c.pass, c.evidence)
  const arch = state.architecture
  add('contract', arch && !arch.problems.length, !arch ? 'not recorded' : arch.problems.length ? arch.problems.join('; ') : `v${arch.version} ${arch.sha256.slice(0, 12)} by ${arch.author}`)
  const fitness = fitnessOf(arch?.contract)
  const objective = fitness.filter((f) => f.kind === 'objective')
  add('fitness', objective.length > 0, objective.length ? `${objective.length} objective, ${fitness.length - objective.length} heuristic` : 'no objective fitness function: nothing a machine can hold the code to')
  const missing = adrPaths(arch?.contract).filter((p) => !fs.existsSync(path.join(ctx.tree, p)))
  add('adrs', arch && (isObject(arch.contract.adrs) ? typeof arch.contract.adrs.not_applicable === 'string' : Array.isArray(arch.contract.adrs) && !missing.length), !arch ? 'no contract' : missing.length ? `missing: ${missing.join(', ')}` : isObject(arch.contract.adrs) ? `not applicable: ${arch.contract.adrs.not_applicable}` : `${adrPaths(arch.contract).length} ADR(s) present`)
  const last = lastCritique(ctx, state)
  add('critic', last && last.verdict === 'approved', !last ? 'the contract as it stands — these requirements, proposals, ADR texts, impact and risk — has not been challenged' : last.verdict !== 'approved' ? `review ${last.review}: ${last.blocking} proven blocking finding(s), or not approved` : `approved by ${last.reviewer} (${last.independence || 'journal review'}), review ${last.review}`)
  if (ctx.config.approval.risk_classes.includes(state.risk_class)) add('owner_approval', state.approval?.inputs === critiqueInputs(ctx, state), state.approval?.inputs === critiqueInputs(ctx, state) ? `approved ${state.approval.at}` : `risk class ${state.risk_class}: \`design approve ${state.id}\` is the owner's`)
  return out
}

export function gate(ctx, { ask } = {}) {
  notBlocked(need(ctx))
  syncJournal(ctx, journalOnce(ask))
  const state = ctx.state
  notBlocked(state)
  const a = assess(ctx)
  const failed = a.gate.filter((c) => !c.pass)
  if (failed.length || state.impact === 'LOW') return { passed: !failed.length, stage: a.stage, criteria: a.gate, next: a.next }
  const inputs = critiqueInputs(ctx, state)
  return mutate(ctx, 'gate', (s, log) => {
    notBlocked(s)
    if (critiqueInputs(ctx, s) !== inputs) fail('the design changed while the gate was being evaluated — run it again', 65)
    if (s.gate?.inputs !== inputs) {
      s.gate = { inputs, arch_sha: s.architecture.sha256, at: nowIso(), criteria: a.gate }
      s.approved_once = true
      log({ event: 'gate_passed', arch_sha: s.gate.arch_sha, impact: s.impact, excepted: a.gate.filter((c) => c.excepted).map((c) => c.criterion) })
    }
    // The first approval fixes what "somebody else's change" means; later ones keep it, so the work done so far
    // stays the task's own. (Taken whenever it is missing: a gate without it admits nothing.)
    if (!s.baseline) s.baseline = foreignDirt(ctx, s)
    const now = assess({ ...ctx, state: s })
    return { passed: true, stage: now.stage, criteria: a.gate, next: now.next }
  })
}

// Owner-only decisions. `owner` is true only when the CLI's owner gate passed (a terminal, a word typed back).
function requireOwner(owner, what) {
  if (owner !== true) fail(`${what} is the owner's decision, at their own terminal`, 77)
}
export function approve(ctx, { owner }) {
  const state = need(ctx)
  requireOwner(owner, 'approving an architecture')
  if (!state.architecture) fail('there is no architecture contract to approve', 65)
  return mutate(ctx, 'approve', (s, log) => {
    // What is approved is the contract as an answer to its question, for this impact and risk — a change to any
    // of them needs the owner again.
    s.approval = { by: 'owner', inputs: critiqueInputs(ctx, s), arch_sha: s.architecture.sha256, at: nowIso() }
    log({ event: 'owner_approved', arch_sha: s.approval.arch_sha, risk_class: s.risk_class })
    return { approved: s.approval.arch_sha }
  })
}
// The owner approves the panel's seats — who, why each one is in this task, on which model — before any of them
// starts. Bound to the seats and their reasons: a seat added later, or a reason rewritten, asks again.
export function panelApprove(ctx, { owner }) {
  const state = need(ctx)
  if (!state.panel) fail(`design '${state.id}' has no panel`, 65)
  requireOwner(owner, "approving a design panel's seats")
  return mutate(ctx, 'panel_approve', (s, log) => {
    s.panel.approved = { identity: panelOf.rosterIdentity(s), roles: s.panel.roles, at: nowIso() }
    log({ event: 'panel_approved', roles: s.panel.roles })
    return { approved: s.panel.roles, stage: assess({ ...ctx, state: s }).stage }
  })
}
export function except(ctx, criterion, reason, { owner }) {
  const state = need(ctx)
  requireOwner(owner, 'an exception to the architecture gate')
  if (!EXCEPTIONS.includes(criterion)) fail(`--criterion is one of ${EXCEPTIONS.join(', ')}`, 64)
  if (!(typeof reason === 'string' && reason.trim().length >= 10)) fail('--reason is required: why this criterion does not have to hold here', 64)
  return mutate(ctx, 'except', (s, log) => {
    // An exception belongs to the contract it was granted for: a new version of the architecture needs it again.
    s.exceptions.push({ criterion, reason: reason.trim(), arch_sha: state.architecture?.sha256 || null, ...(PANEL_CRITERIA.includes(criterion) ? { roster: rosterSha(s) } : {}), at: nowIso() })
    log({ event: 'exception', criterion, reason: reason.trim(), arch_sha: state.architecture?.sha256 || null })
    return { excepted: criterion, for_contract: state.architecture?.sha256 || null }
  })
}
export function unblock(ctx, { owner }) {
  const state = need(ctx)
  requireOwner(owner, 'unblocking a design')
  if (!state.blocked) fail('this design is not blocked', 65)
  return mutate(ctx, 'unblock', (s, log) => {
    log({ event: 'unblocked', was: s.blocked.reason })
    s.blocked = null
    s.counters = { critique_rounds: 0, amendments: 0, slice_repairs: {} }
    return { unblocked: true }
  })
}

// ---------- what a verification stands on ----------

function objectiveRules(ctx, state, changes, slice) {
  const contract = fitnessOf(state.architecture?.contract).filter((f) => f.kind === 'objective' && (!slice?.fitness || slice.fitness.includes(f.id)))
  const always = ctx.config.always_checks.map((name) => ({ id: `always:${name}`, rule: `config check ${name}`, check: name }))
  const learned = lessonsFor(ctx, changes.map((c) => c.file)).filter((l) => l.remedy.kind === 'fitness').map((l) => ({ id: `lesson:${l.id}`, rule: l.defect, ...l.remedy.rule }))
  return [...contract, ...always, ...learned]
}
// What a verification stands on — computed here and nowhere else: the approval it was made under, every rule with
// its definition, what the guardian is told and asked, what was being verified (`scope`), and the changed files.
// If any of it changes, the verification is of something else. It does not cover files a rule reads that the
// task did not change: in a shared checkout those are other people's, and a rule's verdict is as of its last run.
function evidenceId(ctx, state, changes, rules, scope) {
  const defs = rules.map((r) => ({ ...r, ...(r.check ? { def: ctx.config.checks[r.check] } : {}) }))
  const questions = lessonsFor(ctx, changes.map((c) => c.file)).filter((l) => l.remedy.kind === 'checklist' && l.remedy.role === 'architecture_guardian').map((l) => [l.id, l.remedy.question])
  return sha256(JSON.stringify([state.impact === 'LOW' ? ['LOW'] : critiqueInputs(ctx, state), defs, questions, state.impact === 'LOW' ? null : roleSignature(ctx, 'architecture_guardian'), briefContext(ctx, state), scope, [...changes].sort((a, b) => a.file.localeCompare(b.file))]))
}
const sliceChanges = (ctx, state, slice) => inDesign(state, taskChanges(ctx.tree, state)).filter((c) => matchAny(c.file, slice.files))
function sliceEvidence(ctx, state, slice) {
  const mine = sliceChanges(ctx, state, slice)
  return evidenceId(ctx, state, mine, objectiveRules(ctx, state, mine, slice), slice)
}
// The implementation as a whole — the task's change under this contract and these slices: what QA verifies and
// what the final check and the final review are about.
function implementationId(ctx, state) {
  const changes = judgedChanges(ctx, state)
  return evidenceId(ctx, state, changes, objectiveRules(ctx, state, inDesign(state, changes), null), { slices: state.slices })
}
const finalId = (ctx, state) => sha256(JSON.stringify([implementationId(ctx, state), state.qa?.sha256 || null]))

function runRule(ctx, rule) {
  if (rule.forbid_import) {
    const files = listFiles(ctx.tree, rule.forbid_import.from)
    // A rule that looked at nothing has not shown anything: a moved directory must not turn a boundary check green.
    if (!files.length) return { id: rule.id, ok: false, findings: [{ evidence: rule.forbid_import.from.join(', '), title: 'the rule scanned no file — its globs match nothing in this tree' }] }
    const re = new RegExp(rule.forbid_import.pattern)
    const hits = []
    for (const file of files) {
      const lines = fs.readFileSync(path.join(ctx.tree, file), 'utf8').split('\n')
      lines.forEach((line, i) => {
        if (re.test(line)) hits.push({ evidence: `${file}:${i + 1}`, title: `forbidden by ${rule.id}: ${line.trim().slice(0, 120)}` })
      })
    }
    return { id: rule.id, ok: !hits.length, scanned: files.length, findings: hits.slice(0, 20) }
  }
  const def = rule.check ? ctx.config.checks[rule.check] : { argv: rule.argv }
  const r = runOwned(def.argv, { cwd: path.join(ctx.tree, def.cwd || '.'), timeoutS: def.timeout_s || 900 })
  const output = `${r.stdout}${r.stderr}`
  let problem = r.status !== 0 ? (r.timedOut ? 'timed out' : r.error || `exited ${r.status}`) : null
  if (!problem && def.require_output && !new RegExp(def.require_output, 'm').test(output)) problem = `passed without the output it must show (${def.require_output})`
  if (!problem && def.forbid_output && new RegExp(def.forbid_output, 'm').test(output)) problem = `printed what it must not (${def.forbid_output})`
  return { id: rule.id, ok: !problem, findings: problem ? [{ evidence: def.argv.join(' '), title: `${problem}: ${output.trim().split('\n').slice(-3).join(' | ').slice(0, 300)}` }] : [] }
}

function diffFile(ctx, state, changes, name) {
  const tracked = changes.length ? git(ctx.tree, ['diff', state.base, '--', ...changes.map((c) => c.file)], { allowFail: true }).out : ''
  const fresh = zNames(ctx.tree, ['ls-files', '--others', '--exclude-standard', '-z']).filter((f) => changes.some((c) => c.file === f))
  return keepFixed(ctx, name, '.patch', [tracked, ...fresh.map((f) => `\n+++ new file ${f}\n${fs.readFileSync(path.join(ctx.tree, f), 'utf8')}`)].join('\n'))
}

// The impact the actual change has, against the impact the design was classified with.
function escalationOf(ctx, state) {
  const computed = computeImpact(ctx.config, { tree: ctx.tree, base: state.base, files: judgedChanges(ctx, state).map((c) => c.file), declared: {} })
  return rank(computed.floor) > rank(state.impact) ? { to: computed.floor, reasons: computed.reasons } : null
}
// The deterministic half of a check: escalation, scope, coverage and the objective rules. No opinion here.
function objectiveCheck(ctx, state, slice) {
  const findings = []
  const mode = scopeMode(ctx)
  const changes = taskChanges(ctx.tree, state)
  const inScope = inDesign(state, changes)
  const outside = changes.filter((c) => !inScope.includes(c))
  const escalation = escalationOf(ctx, state)
  if (escalation) findings.push({ kind: 'objective', source: 'impact', severity: 'blocker', title: `the change is ${escalation.to}, the design was classified ${state.impact}`, evidence: escalation.reasons.join('; ') })
  if (mode === 'strict') for (const c of outside) findings.push({ kind: 'objective', source: 'scope', severity: 'major', title: 'changed outside the design\'s files', evidence: c.file })
  // The whole change of a sliced design: a changed file no slice owns was verified by nobody.
  if (!slice && state.slices.length) for (const c of inScope.filter((x) => !state.slices.some((s) => matchAny(x.file, s.files)))) findings.push({ kind: 'objective', source: 'coverage', severity: 'major', title: 'changed, and in no slice — no slice check ever read it', evidence: c.file })
  const mine = slice ? inScope.filter((c) => matchAny(c.file, slice.files)) : inScope
  const results = escalation ? [] : objectiveRules(ctx, state, mine, slice).map((rule) => runRule(ctx, rule))
  for (const r of results) for (const f of r.findings) findings.push({ kind: 'objective', source: r.id, severity: 'major', ...f })
  return { findings, escalation, mine, results: results.map(({ id, ok, scanned }) => ({ id, ok, ...(scanned !== undefined ? { scanned } : {}) })), outside: outside.map((c) => c.file), scope: mode }
}
// The guardian's reading of a change: a journal review (slot `architecture`) whose request carries the mark of
// exactly what was checked — or the owner's waiver, recorded as what it is: nobody read the change.
function guardianOf(ctx, state, what, evidence, changes, slice, ask) {
  if (exceptionFor(state, 'guardian')) return { status: 'answered', verdict: 'waived', reviewer: 'nobody', review: null, independence: 'owner_exception', blocking: 0, summary: 'the owner waived the guardian for this contract', all: [] }
  const heuristics = fitnessOf(state.architecture.contract).filter((f) => f.kind === 'heuristic')
  const token = mark(state.id, what, evidence)
  return judgements(ctx, state, 'architecture_guardian', token, { slice, heuristics, diff: diffFile(ctx, state, changes, `change-${what}`) }, ask)
}
const guardianRecord = (g) => (g ? { verdict: g.verdict, reviewer: g.reviewer, review: g.review, independence: g.independence, summary: g.summary } : null)
function repair(ctx, s, key, what) {
  s.counters.slice_repairs[key] = (s.counters.slice_repairs[key] || 0) + 1
  if (s.counters.slice_repairs[key] > ctx.config.limits.slice_repairs) s.blocked = { reason: `${what} failed its check ${s.counters.slice_repairs[key]} times (limit ${ctx.config.limits.slice_repairs} repairs) — is the architecture wrong, or the work?`, at: nowIso() }
}
// The guardian's verdicts, brought up to date like the critic's: for every subject the guardian reads (a checked
// slice of a HIGH design, the whole change of a completed one), every answer to the current request is counted
// once by its review id — a rejection is a repair even when an approval followed it before anybody looked — and
// a latest answer that is not an approval withdraws the verification it was about.
function guardianSubjects(ctx, s) {
  if (s.impact === 'LOW' || !s.architecture || exceptionFor(s, 'guardian')) return []
  const out = []
  if (s.impact === 'HIGH') for (const slice of s.slices.filter((x) => s.slice_state[x.id])) out.push({ key: slice.id, what: `slice-${slice.id}`, label: `slice ${slice.id}`, evidence: sliceEvidence(ctx, s, slice), changes: sliceChanges(ctx, s, slice), slice })
  if (s.final || s.final_review) out.push({ key: '_final', what: 'final', label: 'the whole change', evidence: finalId(ctx, s), changes: judgedChanges(ctx, s), slice: null })
  return out
}
const guardianFinding = (g, label) => ({ kind: 'heuristic', source: 'architecture_guardian', severity: 'major', title: `the guardian of ${label} did not approve (review ${g.review}): ${g.summary}`, evidence: g.review })
// Every answer once, by review id: one review read by several commands is one round.
function countGuardian(ctx, s, key, label, all, log) {
  s.guardian_seen ||= []
  for (const a of (all || []).filter((r) => r.review && !s.guardian_seen.includes(r.review))) {
    s.guardian_seen.push(a.review)
    if (a.verdict !== 'approved') repair(ctx, s, key, label)
    log({ event: 'guardian', subject: key, review: a.review, verdict: a.verdict, repairs: s.counters.slice_repairs[key] || 0 })
  }
}
function syncGuardians(ctx, ask) {
  const state = need(ctx)
  if (state.blocked || !state.task) return
  const read = guardianSubjects(ctx, state).map((x) => ({ ...x, j: guardianOf(ctx, state, x.what, x.evidence, x.changes, x.slice, ask) }))
  const seen = new Set(state.guardian_seen || [])
  const latestRejects = (x) => x.j.status === 'answered' && !['approved', 'waived'].includes(x.j.verdict)
  const touched = read.filter((x) => x.j.all.some((a) => !seen.has(a.review)) || (latestRejects(x) && (x.key === '_final' ? Boolean(state.final) : state.slice_state[x.key]?.verified)))
  if (!touched.length) return
  mutate(ctx, 'guardian', (s, log) => {
    s.guardian_seen ||= []
    const now = new Map(guardianSubjects(ctx, s).map((x) => [x.key, x.evidence]))
    for (const x of touched) {
      if (now.get(x.key) !== x.evidence) continue
      countGuardian(ctx, s, x.key, x.label, x.j.all, log)
      if (!latestRejects(x)) continue
      if (x.key === '_final') s.final = null
      else s.slice_state[x.key] = { ...s.slice_state[x.key], verified: false, evidence: null, guardian: guardianRecord(x.j), findings: [guardianFinding(x.j, x.label)] }
    }
    if (s.blocked) s.final = null
  })
}
// What the journal said since the engine last looked: the critic's and the guardian's answers, before any decision.
function syncJournal(ctx, ask) {
  if (!need(ctx).task) return
  syncCritic(ctx, ask)
  syncGuardians(ctx, ask)
}
// What the QA record still owes, as findings.
function qaFindings(ctx, state) {
  if (state.impact === 'LOW' || exceptionFor(state, 'qa')) return []
  const finding = (title, evidence) => ({ kind: 'objective', source: 'qa', severity: 'major', title, evidence })
  if (!state.qa) return [finding('no QA record — `design record --role qa_engineer`', 'qa')]
  if (state.qa.implementation !== implementationId(ctx, state)) return [finding('the QA record is about another implementation: the code, the contract or the slices changed since it was made', state.qa.at)]
  const implementers = state.slices.map((s) => state.slice_state[s.id]?.author).filter(Boolean)
  if (implementers.includes(state.qa.author)) return [finding('the QA record is by a session that implemented a slice', state.qa.author)]
  const met = (c) => state.qa.acceptance.some((a) => a.criterion === c && a.result === 'met' && a.evidence.trim())
  return state.slices.flatMap((s) => s.acceptance).filter((c) => !met(c)).map((c) => finding('acceptance criterion not shown as met, with evidence', c))
}

// ---------- the one evaluation of the present ----------

// Everything that is asked about a design NOW is answered here, from what is recorded and what is on disk:
// the stage, the gate, whether implementation may go on, which verifications are stale, what stands between the
// design and "done", and what to do next. No other function decides any of these.
export function assess(ctx) {
  const s = need(ctx)
  const id = s.id
  const low = s.impact === 'LOW'
  const report = gateReport(ctx)
  const failed = report.filter((c) => !c.pass)
  // The gate holds when it was passed for exactly what stands now AND every criterion still passes.
  const holds = low || (Boolean(s.gate) && s.gate.inputs === critiqueInputs(ctx, s) && !failed.length)
  const admitted = holds && Boolean(s.baseline)
  const escalated = s.escalation || (admitted ? escalationOf(ctx, s) : null)
  const stale = admitted ? s.slices.filter((slice) => !s.slice_state[slice.id]?.verified || s.slice_state[slice.id].evidence !== sliceEvidence(ctx, s, slice)).map((x) => x.id) : s.slices.map((x) => x.id)
  const qa = admitted && !stale.length && s.slices.length ? qaFindings(ctx, s) : []
  const finished = admitted && !s.blocked && !escalated && !stale.length && !qa.length && Boolean(s.final) && s.final.evidence === finalId(ctx, s)
  // A panel's own stages come between the requirements and the contract: which of its criteria is the first to fail.
  const panelStage = s.panel && !holds ? { roster: 'roster', panel: 'positions', cross_critique: 'cross_critique', answers: 'synthesis', disputes: 'synthesis' }[failed.find((c) => PANEL_STAGE_CRITERIA.includes(c.criterion))?.criterion] : null
  const stage = low ? (finished ? 'done' : 'implementing') : !s.requirements ? 'requirements' : panelStage || (!s.architecture ? 'proposals' : holds ? (finished ? 'done' : s.slices.length ? 'implementing' : 'approved') : lastCritique(ctx, s)?.verdict === 'approved' ? 'critiqued' : 'decided')

  const reason = s.blocked ? `blocked: ${s.blocked.reason}`
    : escalated ? `the change outgrew its classification (${escalated.reasons.join('; ')}) — \`design classify ${id}\` again, then finish the design stages it now needs`
    : holds && !admitted ? `the gate holds but the snapshot the task's changes are measured against is missing — \`design gate ${id}\` takes it`
    : !holds ? (s.gate && !failed.length ? 'the architecture, or what it answers, changed since it passed the gate' : failed.length ? `the architecture gate does not hold: ${failed.map((c) => `${c.criterion} (${c.evidence})`).join('; ')}` : 'the architecture has not passed the gate') + ` — \`design next ${id}\``
    : null
  const where = `design ${id} (${s.impact})`
  const problem = finished ? null
    : reason ? `${where}: ${reason}`
    : stale.length ? `${where}: slice(s) ${stale.join(', ')} are not verified on what the tree holds now — \`design next ${id}\``
    : qa.length ? `${where}: ${qa[0].title} (${qa[0].evidence})`
    : s.final ? `${where} was completed on other content than the tree holds now — \`design complete ${id}\` again`
    : `${where} is at stage ${stage} — \`design next ${id}\``

  const act = (action, command, extra = {}) => ({ action, ...(command ? { command: `design ${command}` } : {}), ...extra })
  const who = '--author <vendor>/<model>'
  const contractCmd = s.approved_once ? `amend ${id} --file <architecture.json> ${who} --reason <text>` : `decide ${id} --file <architecture.json> ${who}`
  let next
  if (s.blocked) next = [act('blocked', `unblock ${id}`, { owner: true, reason: s.blocked.reason })]
  else if (escalated) next = [act('reclassify', `classify ${id} --file <facts.json>`, { reason: escalated.reasons.join('; ') })]
  else if (finished) next = [{ action: 'complete' }]
  else if (low) next = [{ action: 'implement' }, act('complete', `complete ${id}`)]
  else if (!holds) {
    // One step per criterion that does not pass, each of which either changes the state or names who is waited for.
    const step = {
      requirements: () => act('requirements', `record ${id} --role requirements_analyst --file <requirements.md> ${who}`),
      product_owner: () => act('confirm_requirements', `record ${id} --role product_owner --file <confirmation.json> ${who}`, { note: 'a different session than the analyst\'s' }),
      roster: () => act('await_owner', `panel-approve ${id}`, { owner: true, note: 'show the owner the table from `design panel` — every seat, why it is in this task, its model, the runs and the estimate — and wait for their word; no seat starts before it' }),
      panel: () => act('positions', `panel ${id}`, { missing: failed.find((c) => c.criterion === 'panel')?.evidence, note: 'each seat a separate fresh session with its own brief (`design brief --role <r> --stage position`); none sees another\'s text' }),
      cross_critique: () => act('cross_critique', `panel ${id}`, { note: 'every seat reads all positions once (`design brief --role <r> --stage critique`) and hands back its objections' }),
      answers: () => act('synthesize', `synthesize ${id} --file <synthesis.json> ${who}`, { note: 'one answer per objection: accepted (with the contract section that takes it), rejected (with the reasoning) or disputed (the owner decides)' }),
      disputes: () => act('await_owner', `resolve ${id} --objection <seat:id> --outcome <text>`, { owner: true, disputed: panelNow(ctx, s).openDisputes }),
      proposals: () => act('proposals', `record ${id} --role <system_architect | alternative_architect> --file <proposal.md> ${who}`, { missing: ARCHITECTS.filter((r) => !currentProposals(s).some((p) => p.role === r)), note: 'two separate fresh sessions, each briefed without the other\'s text (`design brief`)' }),
      contract: () => act(s.architecture ? 'complete_contract' : 'decide', contractCmd, { problems: s.architecture?.problems || [], note: s.impact === 'HIGH' ? 'compare the proposals in "comparison", name "chosen"' : 'one bounded design within the existing architecture' }),
      fitness: () => act('add_fitness', contractCmd, { note: 'at least one objective fitness function' }),
      adrs: () => act('write_adrs', null, { note: 'write the ADR files the contract names, or correct the list' }),
      critic: () => {
        const last = lastCritique(ctx, s)
        if (last) return act('revise', contractCmd, { review: last.review, note: 'answer every blocking finding of that review in one revision; the revised contract is challenged again' })
        return act('critique', `critique ${id}`, { note: 'reads the journal; when no review of this contract exists it prints the request_review to make' })
      },
      owner_approval: () => act('await_owner', `approve ${id}`, { owner: true, reason: `risk class ${s.risk_class}` })
    }
    const contractReady = s.architecture && !s.architecture.problems.length
    // With a panel, the contract is written from its synthesis: nothing about the contract is asked before that.
    // The panel goes one stage at a time (its first open criterion), and its positions step already asks for the
    // architects' proposals.
    const firstPanel = failed.find((c) => PANEL_STAGE_CRITERIA.includes(c.criterion))
    const shown = firstPanel ? failed.filter((c) => !PANEL_STAGE_CRITERIA.includes(c.criterion) || c === firstPanel).filter((c) => !['proposals', 'contract', 'fitness', 'adrs', 'critic'].includes(c.criterion)) : failed
    const steps = shown.filter((c) => !['fitness', 'adrs', 'critic'].includes(c.criterion) || contractReady).map((c) => step[c.criterion]())
    next = steps.length ? steps : [act('gate', `gate ${id}`)]
  } else if (!admitted) next = [act('gate', `gate ${id}`)]
  else if (!s.slices.length) next = [act('cut_slices', `slices ${id} --file <slices.json>`)]
  else if (stale.length) next = s.slices.filter((x) => stale.includes(x.id)).map((x) => act(s.slice_state[x.id]?.findings?.length ? 'repair_slice' : s.slice_state[x.id]?.awaiting ? 'await_guardian' : s.slice_state[x.id] ? 'recheck_slice' : 'implement_slice', `slice-check ${id} ${x.id} ${who}`, { slice: x.id, files: x.files, drift: s.slice_state[x.id]?.findings || [], note: 'a change the contract does not allow is corrected, or the contract is amended (`design amend`) — never both silently' }))
  else if (qa.length) next = [act('qa', `record ${id} --role qa_engineer --file <qa.json> ${who}`, { owed: qa.map((f) => `${f.title}: ${f.evidence}`), note: `\`design brief ${id} --role qa_engineer\` first: it names the implementation the record must be about` })]
  else next = [act('complete', `complete ${id}`)]

  return { stage, gate: report, eligible: !reason, reason, stale, qa, finished, problem, escalation: escalated, next }
}

// May implementation go on, and may these paths be edited for this design? Asked by the engine's own commands,
// the edit hook and the journal.
export function eligibility(ctx, paths = []) {
  const state = ctx.state
  if (!state) return { ok: false, reason: `no design '${ctx.id}'` }
  const a = assess(ctx)
  if (!a.eligible) return { ok: false, impact: state.impact, stage: a.stage, reason: a.reason }
  const outside = paths.filter((p) => !matchAny(p, designFiles(state)))
  if (outside.length) return { ok: false, impact: state.impact, stage: a.stage, reason: `${outside[0]} is outside this design's files (${designFiles(state).join(', ')})` }
  return { ok: true, impact: state.impact, stage: a.stage }
}
// Why a design does not (or no longer does) let its task be called finished; null when it does.
export const completionProblem = (ctx) => assess(ctx).problem
export const nextActions = (ctx) => assess(ctx).next
// `next` and `status` read the journal first, like every command that decides: a verdict given since the last
// command is not hidden behind the copy the engine keeps.
export function refresh(ctx, { ask } = {}) {
  if (ctx.state) syncJournal(ctx, journalOnce(ask))
  return ctx
}

// ---------- slices: each one compared with the contract ----------

export function setSlices(ctx, input) {
  const state = need(ctx)
  const el = eligibility(ctx)
  if (!el.ok) fail(`slices are cut from an approved architecture: ${el.reason}`, 65)
  const slices = Array.isArray(input?.slices) ? input.slices : fail('{ "slices": [{ id, title, files[], acceptance[], fitness?[] }] }', 64)
  const known = new Set(fitnessOf(state.architecture?.contract).map((f) => f.id))
  const ids = new Set()
  for (const s of slices) {
    if (!isObject(s) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(s.id || '') || ids.has(s.id)) fail(`slice '${isObject(s) ? s.id : s}': a unique id of letters, digits, dot, dash, underscore`, 64)
    ids.add(s.id)
    if (typeof s.title !== 'string' || !s.title.trim()) fail(`slice ${s.id}: needs a title`, 64)
    if (!Array.isArray(s.files) || !s.files.length || s.files.some((f) => typeof f !== 'string' || !f || f.startsWith('/') || f.split('/').includes('..'))) fail(`slice ${s.id}: "files" are the paths or globs it may change`, 64)
    if (!Array.isArray(s.acceptance) || !s.acceptance.length || s.acceptance.some((a) => typeof a !== 'string' || !a.trim())) fail(`slice ${s.id}: needs acceptance criteria — a slice is verifiable on its own`, 64)
    if (s.fitness !== undefined && !Array.isArray(s.fitness)) fail(`slice ${s.id}: "fitness" is a list of the contract's fitness ids`, 64)
    for (const f of s.fitness || []) if (!known.has(f)) fail(`slice ${s.id}: fitness '${f}' is not in the contract`, 64)
  }
  // A slice that failed its check keeps its name: renaming it would hand it a fresh repair budget.
  const failedOnce = Object.entries(state.counters.slice_repairs).filter(([id, n]) => n > 0 && id !== '_final' && !ids.has(id)).map(([id]) => id)
  if (failedOnce.length) fail(`slice(s) ${failedOnce.join(', ')} failed a check and cannot be dropped or renamed — repair them, or amend the architecture`, 65)
  return mutate(ctx, 'slices', (s, log) => {
    notBlocked(s)
    s.slices = slices.map((x) => ({ id: x.id, title: x.title.trim(), files: x.files, acceptance: x.acceptance.map((a) => a.trim()), ...(x.fitness ? { fitness: x.fitness } : {}) }))
    s.final = null
    const a = assess({ ...ctx, state: s })
    log({ event: 'slices', ids: s.slices.map((x) => x.id) })
    return { slices: s.slices.map((x) => x.id), stage: a.stage, next: a.next }
  })
}

// A check reaches the state one way: what it stands on is taken BEFORE anything is run or read, and under the
// lock the design must still be eligible and still hold exactly that — or the check was of something else.
// The settings are read again too: a check judged under rules, roles or checks that have changed since is of
// something else. And the answer is checked against a fresh evaluation of what was written: a check never reports
// success that the next `assess` would refuse.
function commitCheck(ctx, command, inputsOf, inputs, fn, agrees) {
  return mutate(ctx, command, (s, log) => {
    notBlocked(s)
    SNAPSHOTS.clear()
    if (JSON.stringify(loadConfig(ctx.stateDir, ctx.machineDir)) !== JSON.stringify(ctx.config)) fail('the design config changed while the check ran — run the check again under the current one', 65)
    if (inputsOf(s) !== inputs) fail('the design or the tree changed while it was being checked (a check or another session edited a file?) — run the check again', 65)
    const out = fn(s, log)
    const why = agrees(assess({ ...ctx, state: s }), out)
    if (why) fail(`the check's result disagrees with the design as it now stands (${why}) — run it again`, 65)
    return out
  })
}

export function sliceCheck(ctx, sliceId, by, { ask: given } = {}) {
  author(by)
  const ask = journalOnce(given)
  syncJournal(ctx, ask)
  const state = ctx.state
  const slice = state.slices.find((s) => s.id === sliceId) || fail(`no slice '${sliceId}' — the slices are ${state.slices.map((s) => s.id).join(', ') || 'not cut yet (`design slices`)'}`, 64)
  const el = eligibility(ctx)
  if (!el.ok) fail(`slice ${sliceId} cannot be accepted: ${el.reason}`, 65)
  const inputsOf = (s) => {
    const now = s.slices.find((x) => x.id === sliceId)
    return now && assess({ ...ctx, state: s }).eligible ? sliceEvidence(ctx, s, now) : 'ineligible'
  }
  const evidence = sliceEvidence(ctx, state, slice)
  const o = objectiveCheck(ctx, state, slice)
  if (!o.mine.length && !o.escalation) fail(`nothing changed in slice ${sliceId}'s files (${slice.files.join(', ')}) — there is nothing to verify`, 65)
  // The guardian's reading is asked for only when the machine found nothing: a red rule is fixed first.
  const g = !o.findings.length && state.impact === 'HIGH' ? guardianOf(ctx, state, `slice-${sliceId}`, evidence, o.mine, slice, ask) : null
  const { all: answers = [], ...gl } = g || {}
  const awaiting = g && g.status !== 'answered' ? gl : null
  const findings = [...o.findings]
  if (g?.status === 'answered' && !['approved', 'waived'].includes(g.verdict)) findings.push(guardianFinding(g, `slice ${sliceId}`))
  return commitCheck(ctx, 'slice-check', inputsOf, evidence, (s, log) => {
    if (o.escalation) s.escalation = { ...o.escalation, at: nowIso() }
    const verified = !findings.length && !awaiting
    // A red rule is a repair each time it is checked; a guardian's answer is counted once, by its review id.
    if (o.findings.length && !o.escalation) repair(ctx, s, sliceId, `slice ${sliceId}`)
    countGuardian(ctx, s, sliceId, `slice ${sliceId}`, answers, log)
    s.slice_state[sliceId] = { verified, evidence: verified ? evidence : null, author: by, at: nowIso(), rules: o.results, guardian: g?.status === 'answered' ? guardianRecord(g) : null, awaiting: awaiting ? awaiting.status : null, findings }
    s.final = null
    const a = assess({ ...ctx, state: s })
    log({ event: 'slice_check', slice: sliceId, verified, objective: o.findings.length, guardian: g?.verdict || awaiting?.status || null, escalation: o.escalation?.to || null, repairs: s.counters.slice_repairs[sliceId] || 0 })
    return { slice: sliceId, verified, drift: findings, rules: o.results, guardian: s.slice_state[sliceId].guardian, awaiting, outside_scope: o.outside, scope: o.scope, escalation: o.escalation, blocked: s.blocked?.reason || null, next: a.next }
  }, (a, out) => (out.verified && a.stale.includes(sliceId) ? `slice ${sliceId} is not verified by it` : out.verified && !a.eligible ? a.reason : null))
}

// The whole change at once: slices that pass one by one can still break the architecture together.
export function complete(ctx, { ask: given } = {}) {
  const ask = journalOnce(given)
  syncJournal(ctx, ask)
  const state = ctx.state
  const before = assess(ctx)
  if (!before.eligible) fail(`cannot complete: ${before.reason}`, 65)
  if (state.impact !== 'LOW' && !state.slices.length) fail('there are no slices — an approved architecture is implemented in slices (`design slices`)', 65)
  if (before.stale.length) fail(`not verified on what is in the tree now: slice(s) ${before.stale.join(', ')} — \`design slice-check\` each`, 65)
  // Under the lock everything completion stands on must still be what it was: admission, the slices, what QA owes.
  const inputsOf = (s) => {
    const a = assess({ ...ctx, state: s })
    return a.eligible && !a.stale.length ? JSON.stringify([finalId(ctx, s), a.qa.map((f) => [f.title, f.evidence])]) : 'ineligible'
  }
  const evidence = finalId(ctx, state)
  const o = objectiveCheck(ctx, state, null)
  const findings = [...o.findings, ...(o.findings.length ? [] : before.qa)]
  let g = null
  if (!findings.length && state.impact !== 'LOW') {
    // One slice the guardian already read needs no second reading — only when it read everything that changed.
    const only = state.slices.length === 1 ? state.slice_state[state.slices[0].id] : null
    const readAll = only?.guardian?.verdict === 'approved' && judgedChanges(ctx, state).every((c) => matchAny(c.file, state.slices[0].files))
    if (!readAll) g = guardianOf(ctx, state, 'final', evidence, judgedChanges(ctx, state), null, ask)
  }
  const { all: answers = [], ...gl } = g || {}
  const awaiting = g && g.status !== 'answered' ? gl : null
  if (g?.status === 'answered' && !['approved', 'waived'].includes(g.verdict)) findings.push(guardianFinding(g, 'the whole change'))
  return commitCheck(ctx, 'complete', inputsOf, inputsOf(state), (s, log) => {
    if (o.escalation) s.escalation = { ...o.escalation, at: nowIso() }
    const done = !findings.length && !awaiting
    // A red rule on the whole change is a repair like a slice's: counted, and bounded. (QA still owed, or a review
    // still awaited, is not a failure.) A guardian's answer is counted once, by its review id.
    if (o.findings.length && !o.escalation) repair(ctx, s, '_final', 'the whole change')
    countGuardian(ctx, s, '_final', 'the whole change', answers, log)
    if (g?.review) s.final_review = g.review
    s.final = done ? { evidence, at: nowIso(), rules: o.results, guardian: g ? guardianRecord(g) : null } : null
    const a = assess({ ...ctx, state: s })
    log({ event: done ? 'done' : awaiting ? 'complete_awaits_guardian' : 'complete_refused', findings: findings.length, guardian: g?.verdict || awaiting?.status || null, escalation: o.escalation?.to || null })
    return { done, stage: a.stage, drift: findings, awaiting, rules: o.results, outside_scope: o.outside, escalation: o.escalation, blocked: s.blocked?.reason || null, next: a.next }
  }, (a, out) => (out.done && !a.finished ? a.problem || `stage ${a.stage}` : null))
}

// For the journal: every design bound to a task, and what stands between it and "done".
export function taskStatus(cwd, task, { ask } = {}) {
  const dir = path.join(locate(cwd).stateDir, 'design')
  const out = []
  for (const id of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!fs.existsSync(path.join(dir, id, 'state.json'))) continue
    const ctx = open(cwd, id)
    if (ctx.state.task !== task) continue
    // What the journal said since the engine last looked counts here too; a journal that cannot be read is a
    // reason not to call the task finished, not a reason to assume nothing changed.
    let unread = null
    try {
      syncJournal(ctx, journalOnce(ask))
    } catch (e) {
      unread = `design ${id}: ${e.message}`
    }
    const a = assess(ctx)
    out.push({ id, impact: ctx.state.impact, stage: a.stage, problem: unread || a.problem })
  }
  return { task, designs: out }
}

export function status(ctx) {
  const s = need(ctx)
  const a = assess(ctx)
  return { id: s.id, title: s.title, task: s.task, impact: s.impact, declared: s.declared_impact, risk_class: s.risk_class, reasons: s.reasons, stage: a.stage, blocked: s.blocked, escalation: a.escalation, config: ctx.config.source, requirements: s.requirements ? { author: s.requirements.author } : null, architecture: s.architecture ? { version: s.architecture.version, sha256: s.architecture.sha256, author: s.architecture.author } : null, proposals: currentProposals(s).map((p) => ({ role: p.role, author: p.author })), critiques: s.critiques.map((c) => ({ review: c.review, version: c.version, verdict: c.verdict, blocking: c.blocking, reviewer: c.reviewer, independence: c.independence, current: c.inputs === critiqueInputs(ctx, s) })), exceptions: s.exceptions, counters: s.counters, gate: a.gate, slices: s.slices.map((x) => ({ id: x.id, verified: !a.stale.includes(x.id), guardian: s.slice_state[x.id]?.guardian?.verdict || s.slice_state[x.id]?.awaiting || null })), eligible: { ok: a.eligible, reason: a.reason }, completion_problem: a.problem, next: a.next }
}
// Who the lead starts now, on which model, with which brief — the panel's seats and where each one stands. Starts
// nobody: the lead starts each seat as a separate fresh session (in Claude Code: the Agent tool with that model).
export function panelPlan(ctx) {
  const s = need(ctx)
  if (!s.panel) return { panel: false, note: `design '${s.id}' has no panel (threshold ${ctx.config.panel.threshold}; \`"panel": true\` in the facts asks for one)` }
  const pn = panelNow(ctx, s)
  const { proposals, critiques } = pn
  const approved = panelOf.rosterApproved(s)
  const competenceOf = (role) => Object.entries(COMPETENCES()).find(([, c]) => c.roles.includes(role))?.[0] || null
  const seats = s.panel.roles.map((role) => {
    const def = ctx.config.roles[role] || {}
    const wrote = role === 'requirements_analyst' ? Boolean(s.requirements) : ARCHITECTS.includes(role) ? proposals.some((p) => p.role === role) : pn.positions.some((p) => p.role === role)
    const critiqued = critiques.some((c) => c.role === role)
    // A waived stage is not asked for: the plan goes on from what there is.
    const now = role === 'requirements_analyst' ? (wrote ? 'done' : 'requirements')
      : !s.requirements ? 'waiting' : !wrote && !pn.waived.has('panel') ? 'position' : !pn.positionsIn ? 'waiting' : !critiqued && !pn.waived.has('cross_critique') ? 'critique' : 'done'
    const brief = ['position', 'critique'].includes(now) ? `design brief ${s.id} --role ${role} --stage ${now}` : now === 'requirements' ? `design brief ${s.id} --role ${role}` : null
    const c = s.panel.competences[competenceOf(role)] || {}
    const waitsOwner = !approved && role !== 'requirements_analyst'
    return { role, title: def.title || role, competence: competenceOf(role), what_it_does: def.summary || '', why_here: c.why || null, rule: c.rule || null, now: waitsOwner && now !== 'done' ? 'waiting_owner' : now, model: ctx.config.panel.models[role] || null, brief: waitsOwner ? null : brief }
  })
  // What the panel costs, before it starts: every writing seat runs twice (its position, its critique), the analyst
  // once, the final reviewer once. Minutes are the settings' rule of thumb, not a measurement.
  const writers = s.panel.roles.filter((r) => r !== 'requirements_analyst')
  const byModel = {}
  for (const r of s.panel.roles) {
    const m = ctx.config.panel.models[r] || 'default'
    byModel[m] = (byModel[m] || 0) + (r === 'requirements_analyst' ? 1 : 2)
  }
  const runs = writers.length * 2 + (s.panel.roles.includes('requirements_analyst') ? 1 : 0)
  const estimate = { seat_runs: runs, by_model: byModel, final_review: { by: s.panel.final_reviewer, runs: 1, minutes: ctx.config.panel.final_minutes }, minutes_one_after_another: runs * ctx.config.panel.run_minutes + ctx.config.panel.final_minutes, minutes_in_parallel: 3 * ctx.config.panel.run_minutes + ctx.config.panel.final_minutes, note: 'rule of thumb from the panel settings (run_minutes, final_minutes), not a measurement' }
  return { panel: true, approved: approved ? s.panel.approved.at : null, approve: approved ? null : `design panel-approve ${s.id}`, final_reviewer: s.panel.final_reviewer, competences: s.panel.competences, seats, estimate, start_now: seats.filter((x) => x.brief).map((x) => ({ role: x.role, model: x.model, brief: x.brief })), note: approved ? 'start each seat as a separate fresh session on its model, give it only its brief, record what it hands back; the final reviewer reads the whole result once as the critic' : 'show the owner the seats (what each does, why it is in this task, its model) and the estimate; nothing but the requirements starts before `design panel-approve`' }
}

// What the owner panel shows of one design: the recorded state and the assessment of it, read only — nothing is
// written, no brief is made. Answers the journal holds that the engine has not read yet are listed as news:
// the next command of the engine reads them (\`design next\`).
export function view(ctx, { journal = null } = {}) {
  const s = need(ctx)
  const a = assess(ctx)
  const seen = new Set([...s.critiques.map((c) => c.review), ...(s.guardian_seen || [])])
  const news = (journal || []).filter((r) => r.task_id === s.task && ['challenger', 'architecture'].includes(r.slot) && ['approved', 'changes_requested'].includes(r.verdict) && String(r.instructions || '').startsWith(`design:${s.id}:`) && !seen.has(r.id)).map((r) => ({ review: r.id, slot: r.slot, verdict: r.verdict, reviewer: r.reviewer }))
  const proposals = currentProposals(s)
  const pn = s.panel ? panelNow(ctx, s) : null
  const panel = s.panel ? {
    plan: panelPlan(ctx),
    positions: [...proposals.map((p) => ({ role: p.role, author: p.author, file: p.file, kind: 'proposal' })), ...pn.positions.map((p) => ({ role: p.role, author: p.author, file: p.file, kind: 'position' }))],
    critiques: pn.critiques.map((c) => ({ role: c.role, author: c.author, objections: c.objections })),
    synthesis: s.synthesis ? { author: s.synthesis.author, current: Boolean(pn.synthesis), answers: s.synthesis.answers } : null,
    resolutions: pn.resolutions
  } : null
  return { id: s.id, title: s.title, task: s.task, impact: s.impact, ux_impact: s.ux_impact || 'NONE', risk_class: s.risk_class, stage: a.stage, blocked: s.blocked?.reason || null, gate: a.gate, eligible: a.eligible, reason: a.reason, problem: a.problem, next: a.next, panel, journal_news: news }
}

export function list(cwd) {
  const dir = path.join(locate(cwd).stateDir, 'design')
  return (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((id) => fs.existsSync(path.join(dir, id, 'state.json'))).map((id) => {
    const ctx = open(cwd, id)
    return { id, title: ctx.state.title, task: ctx.state.task, impact: ctx.state.impact, stage: assess(ctx).stage, blocked: Boolean(ctx.state.blocked) }
  })
}
