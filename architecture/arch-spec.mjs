// Architecture pipeline — what the product does, written down as it is found out (skills/architecture/references/spec.md).
//
// While a feature's architecture is being read anyway, three things are kept that outlive the refactoring:
//   the specification   docs/spec/<feature>.json — numbered rules of how the feature works NOW, each with the place
//                       in the code it was read from; the .md beside it is rendered from the json, never edited
//   the use cases       in the same file: what a user does and what must happen, tied to the rules
//   the documents       every audit, plan and note the project accumulated gets a verdict (current, superseded,
//                       obsolete) and the features it is about, so the next reader starts from the right ones
//
// A use case is ticked only on evidence, like everything else here: the engine ran the test the use case names and
// saw it pass on a commit, or the owner said at their terminal that they checked it by hand. The tick is not stored
// as a tick — it is worked out each time from that record: if the use case was rewritten, or the feature's code has
// commits the record did not see, it reads "check again".

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ArchError, git, mutate, runOwned } from './arch-lib.mjs'

const fail = (message, code = 65) => {
  throw new ArchError(message, code)
}
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex')
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v)
const text = (v) => typeof v === 'string' && v.trim().length > 0
const canonical = (value) => (Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : isObject(value) ? `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}` : JSON.stringify(value))
const plainPath = (p) => typeof p === 'string' && p && !p.startsWith('/') && !p.startsWith('./') && !p.includes('\\') && !p.split('/').some((part) => part === '..' || part === '.')
// A glob is handed to git as a glob; a plain path as itself (a directory then means everything under it).
const pathspecs = (paths) => paths.map((p) => (/[*?]/.test(p) ? `:(glob)${p}` : p))

export const CONFIRMED_BY = Object.freeze(['code', 'test', 'none'])
export const VERDICTS = Object.freeze(['current', 'superseded', 'obsolete'])
export const RULE_KINDS = Object.freeze(['observed', 'required'])
// Where a rule stands in the product's life. "Verified" is not one of them: it is worked out from the use cases'
// records, never written. A rule without `state` is `implemented` — every specification written before states
// existed reads as it did.
export const RULE_STATES = Object.freeze(['planned', 'implemented', 'deprecated'])
export const ruleState = (r) => r.state || 'implemented'

const specDir = (ctx) => path.join(ctx.root, ctx.config.spec.dir)
const archiveDir = (ctx) => path.join(ctx.root, ctx.config.spec.archive_dir)

// ---------- the specification ----------

export function validateSpec(ctx, data, feature) {
  const at = `spec ${feature}`
  if (!isObject(data)) fail(`${at}: the file is one JSON object`, 64)
  if (data.feature !== feature) fail(`${at}: "feature" must be '${feature}', the file's own name`, 64)
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(feature)) fail(`${at}: a feature id is lower-case letters, digits and dashes`, 64)
  if (!text(data.title)) fail(`${at}: "title" is required`, 64)
  // The paths are what "the feature's code changed" means; without them a tick could never go stale.
  if (!Array.isArray(data.paths) || !data.paths.length || !data.paths.every(plainPath)) fail(`${at}: "paths" — the code of this feature, as plain paths or globs relative to the repository root — are required`, 64)
  // The line of work the feature belongs to — the same label as a journal task's stream (collab/src/domain/tasks.mjs),
  // so the panel can show one stream's features beside its tasks. Optional; `none` is the filter's word, not a name.
  if (data.stream !== undefined && (typeof data.stream !== 'string' || data.stream === 'none' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(data.stream))) fail(`${at}: "stream" is a short label of lowercase latin letters, digits and dashes (at most 32, not "none")`, 64)
  const rules = Array.isArray(data.rules) ? data.rules : fail(`${at}: "rules" is a list`, 64)
  const ruleIds = new Set()
  for (const r of rules) {
    if (!isObject(r) || !new RegExp(`^${feature}-R\\d+$`).test(r.id || '')) fail(`${at}: rule id '${r?.id}' must be ${feature}-R<number>`, 64)
    if (ruleIds.has(r.id)) fail(`${at}: rule ${r.id} is there twice`, 64)
    ruleIds.add(r.id)
    if (!text(r.text)) fail(`${at}: rule ${r.id} says nothing`, 64)
    if (!CONFIRMED_BY.includes(r.confirmed_by)) fail(`${at}: rule ${r.id}: confirmed_by is one of ${CONFIRMED_BY.join(', ')}`, 64)
    // Two different things are written down here and must not be mistaken for each other: what the code does
    // ("observed") and what the product is supposed to do ("required" — and then somebody decided it: say who).
    if (!RULE_KINDS.includes(r.kind || 'observed')) fail(`${at}: rule ${r.id}: kind is one of ${RULE_KINDS.join(', ')}`, 64)
    if (r.kind === 'required' && !text(r.source)) fail(`${at}: rule ${r.id} is a requirement — name its source (the owner's decision, a decision record, a document)`, 64)
    if (!RULE_STATES.includes(ruleState(r))) fail(`${at}: rule ${r.id}: state is one of ${RULE_STATES.join(', ')}`, 64)
    // A planned rule is not in the code yet, so nothing can confirm it there.
    if (ruleState(r) === 'planned' && r.confirmed_by !== 'none') fail(`${at}: rule ${r.id} is planned — it cannot be confirmed by ${r.confirmed_by} yet (confirmed_by: "none")`, 64)
    if (r.deferred !== undefined && (ruleState(r) !== 'planned' || !text(r.deferred))) fail(`${at}: rule ${r.id}: "deferred" is the reason a planned rule stays out of this iteration, and only a planned rule has one`, 64)
    // A deprecated rule keeps its old evidence as history: the files it names may be gone. What replaced it, or why
    // it was dropped, is said in the note.
    if (ruleState(r) === 'deprecated' && !text(r.note)) fail(`${at}: rule ${r.id} is deprecated — say in "note" why, or what replaced it`, 64)
    const evidence = r.evidence || []
    // A rule read from the code names where. One that nobody could find in the code says so, and is shown as such.
    if (r.confirmed_by !== 'none' && !(Array.isArray(evidence) && evidence.length)) fail(`${at}: rule ${r.id} is "confirmed by ${r.confirmed_by}" and names no place in the code — give evidence (file:line), or confirmed_by: "none"`, 64)
    if (ruleState(r) !== 'deprecated') for (const e of evidence) {
      const file = String(e).replace(/:\d+.*$/, '')
      if (!plainPath(file) || !fs.existsSync(path.join(ctx.root, file))) fail(`${at}: rule ${r.id}: evidence '${e}' names a file that does not exist`, 64)
    }
  }
  const cases = Array.isArray(data.usecases) ? data.usecases : fail(`${at}: "usecases" is a list`, 64)
  const caseIds = new Set()
  for (const u of cases) {
    if (!isObject(u) || !new RegExp(`^${feature}-UC\\d+$`).test(u.id || '')) fail(`${at}: use case id '${u?.id}' must be ${feature}-UC<number>`, 64)
    if (caseIds.has(u.id)) fail(`${at}: use case ${u.id} is there twice`, 64)
    caseIds.add(u.id)
    if (!text(u.title)) fail(`${at}: use case ${u.id} has no title`, 64)
    if (!Array.isArray(u.steps) || !u.steps.length || !u.steps.every(text)) fail(`${at}: use case ${u.id}: "steps" — what the user does — are required`, 64)
    if (!text(u.expected)) fail(`${at}: use case ${u.id}: "expected" — what must happen — is required`, 64)
    for (const ref of u.rules || []) if (!ruleIds.has(ref)) fail(`${at}: use case ${u.id} refers to rule '${ref}', which this specification does not have`, 64)
    if (u.test !== undefined) {
      // A use case does not bring its own command — `sh -c "echo ok"` would tick anything. It names one of the
      // runners the owner configured and gives it plain arguments: a test class, a test file.
      const t = u.test
      const runners = Object.keys(ctx.config.spec.runners)
      if (!isObject(t) || !text(t.runner) || !ctx.config.spec.runners[t.runner]) fail(`${at}: use case ${u.id}: test.runner must be one of the configured runners (${runners.join(', ') || 'none are configured: spec.runners in the config'})`, 64)
      if (!Array.isArray(t.args) || !t.args.length || !t.args.every((a) => typeof a === 'string' && /^[\w@%+=:,./-]+$/.test(a) && !a.startsWith('-'))) fail(`${at}: use case ${u.id}: test.args — which test to run — are plain names (no flags, no spaces)`, 64)
      if (!Object.keys(t).every((k) => ['runner', 'args'].includes(k))) fail(`${at}: use case ${u.id}: a test is { runner, args } and nothing else`, 64)
    }
  }
  return data
}

// Every specification in the project: read, and either valid or carrying the reason it is not.
export function readSpecs(ctx) {
  const dir = specDir(ctx)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort().map((name) => {
    const feature = name.slice(0, -5)
    const file = path.join(dir, name)
    try {
      return { feature, file, data: validateSpec(ctx, JSON.parse(fs.readFileSync(file, 'utf8')), feature) }
    } catch (e) {
      return { feature, file, error: e instanceof ArchError ? e.message : `not valid JSON: ${e.message}` }
    }
  })
}

// What a tick stands on: the use case as written AND the rules it exercises. Rewriting a rule's text — the
// requirement a passing test was taken to prove — makes the tick "check again", even if the use case and the
// code did not change. A rule the use case does not name does not touch its tick.
export const runnerHash = (ctx, usecase) => {
  const def = usecase.test && ctx.config.spec.runners[usecase.test.runner]
  return def ? sha256(canonical({ runner: usecase.test.runner, def, args: usecase.test.args })) : null
}
export const defHash = (spec, usecase) => {
  const rules = (usecase.rules || []).map((id) => spec.rules.find((r) => r.id === id)).filter(Boolean).map((r) => ({ id: r.id, kind: r.kind || 'observed', state: ruleState(r), text: r.text, source: r.source || null }))
  return sha256(canonical({ usecase, rules }))
}

// The tick, worked out from the record: never stored as "ticked".
export function usecaseStatus(ctx, spec, usecase) {
  const v = ctx.state.verifications?.[usecase.id]
  if (!v) return { status: 'none', has_test: Boolean(usecase.test), last_failure: ctx.state.verification_failures?.[usecase.id] || null }
  const base = { kind: v.kind, at: v.at, head: v.head, note: v.note || null, has_test: Boolean(usecase.test) }
  // What ran is part of what was proven: a runner whose command or success conditions changed since did not run.
  if (!usecase.test || v.kind !== 'test') {} else if (v.runner_hash !== runnerHash(ctx, usecase)) return { ...base, status: 'recheck', why: 'the runner it was verified with changed since (or the record predates runner identities)' }
  if (v.def_hash !== defHash(spec, usecase)) return { ...base, status: 'recheck', why: 'the use case, or a rule it exercises, was rewritten after it was verified' }
  const changed = git(ctx.root, ['diff', '--name-only', v.head, 'HEAD', '--', ...pathspecs(spec.paths)], { allowFail: true })
  if (changed.code !== 0) return { ...base, status: 'recheck', why: 'the commit it was verified on is not in this history' }
  if (changed.out) return { ...base, status: 'recheck', why: `the feature's code changed since: ${changed.out.split('\n').slice(0, 3).join(', ')}` }
  // Not committed yet is changed all the same.
  const dirty = git(ctx.root, ['status', '--porcelain', '--', ...pathspecs(spec.paths)], { allowFail: true }).out
  if (dirty) return { ...base, status: 'recheck', why: `the feature's code has uncommitted changes: ${dirty.split('\n').slice(0, 3).map((l) => l.slice(3)).join(', ')}` }
  return { ...base, status: v.kind === 'manual' ? 'manual' : 'tested', dirty_elsewhere: v.dirty_elsewhere || 0 }
}

const testLine = (ctx, usecase) => [...ctx.config.spec.runners[usecase.test.runner].argv, ...usecase.test.args].join(' ')
const CONFIRMED_MD = { code: 'по коду', test: 'по тесту', none: 'не подтверждено' }

export function renderSpec(ctx, data) {
  const lines = [`# ${data.title}`, '', `<!-- Сгенерировано из ${data.feature}.json командой \`arch.mjs spec check\`. Править json, не этот файл. -->`, '']
  if (text(data.summary)) lines.push(data.summary.trim(), '')
  lines.push(`Код функционала: ${data.paths.map((p) => `\`${p}\``).join(', ')}`, '', '## Правила', '')
  if (!data.rules.length) lines.push('Пока не записаны.', '')
  for (const r of data.rules) {
    const state = ruleState(r) === 'planned' ? `*(запланировано${text(r.deferred) ? `, отложено: ${r.deferred.trim()}` : ''})* ` : ruleState(r) === 'deprecated' ? '*(устарело)* ' : ''
    lines.push(`- **${r.id}** — ${state}${r.kind === 'required' ? `*(требование: ${r.source.trim()})* ` : ''}${r.text.trim()}`, `  - ${CONFIRMED_MD[r.confirmed_by]}${(r.evidence || []).length ? `: ${r.evidence.map((e) => `\`${e}\``).join(', ')}` : ''}`)
    if (text(r.note)) lines.push(`  - ${r.note.trim()}`)
  }
  lines.push('', '## Сценарии', '', 'Какие из них проверены и чем — `arch.mjs spec status` и экран «Сценарии» в панели.', '')
  if (!data.usecases.length) lines.push('Пока не записаны.', '')
  for (const u of data.usecases) {
    // No tick here: the file is under git, and a tick is a record about one checkout at one commit — it is
    // shown where it is worked out (`spec status`, the panel), not frozen into a document.
    lines.push(`### ${u.id} — ${u.title.trim()}`, '')
    u.steps.forEach((step, i) => lines.push(`${i + 1}. ${step.trim()}`))
    lines.push('', `**Ожидается:** ${u.expected.trim()}`)
    if ((u.rules || []).length) lines.push(`**Правила:** ${u.rules.join(', ')}`)
    lines.push(u.test ? `**Тест:** \`${testLine(ctx, u)}\`` : '**Тест:** нет — проверяется вручную', '')
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}

const slashed = (p) => p.split(path.sep).join('/')

// Validates the specifications (one, or all) and writes the readable .md beside each valid json.
export function specCheck(ctx, feature) {
  const specs = readSpecs(ctx).filter((s) => !feature || s.feature === feature)
  if (feature && !specs.length) fail(`there is no ${path.join(ctx.config.spec.dir, `${feature}.json`)}`, 66)
  const bad = specs.filter((s) => s.error)
  if (bad.length) fail(bad.map((s) => s.error).join('\n'), 64)
  return specs.map((s) => {
    const md = s.file.replace(/\.json$/, '.md')
    const rendered = renderSpec(ctx, s.data)
    if (!fs.existsSync(md) || fs.readFileSync(md, 'utf8') !== rendered) fs.writeFileSync(md, rendered)
    return { feature: s.feature, rules: s.data.rules.length, usecases: s.data.usecases.length, md: slashed(path.relative(ctx.root, md)) }
  })
}

function findUsecase(ctx, id) {
  for (const s of readSpecs(ctx)) {
    if (s.error) continue
    const usecase = s.data.usecases.find((u) => u.id === id)
    if (usecase) return { spec: s.data, usecase }
  }
  fail(`no use case '${id}' in a valid specification under ${ctx.config.spec.dir}`, 64)
}

// By a test: the engine runs the command the use case names, on committed code of the feature, and records what
// it saw. By hand: the owner says so, at their terminal (the command line gates that; this records it).
export function verifyUsecase(ctx, id, { manual = false, note = null, owner = false } = {}) {
  const { spec, usecase } = findUsecase(ctx, id)
  const head = git(ctx.root, ['rev-parse', 'HEAD']).out
  const record = (v) =>
    mutate(ctx, 'usecase', (state, log) => {
      state.verifications = state.verifications || {}
      state.verification_failures = state.verification_failures || {}
      if (v.ok) {
        state.verifications[id] = { kind: v.kind, at: new Date().toISOString(), head, def_hash: defHash(spec, usecase), runner_hash: v.kind === 'test' ? runnerHash(ctx, usecase) : null, argv: v.argv || null, note: v.note || null, log: v.log || null, user: v.kind === 'manual' ? os.userInfo().username : null, dirty_elsewhere: v.dirty_elsewhere || 0 }
        delete state.verification_failures[id]
      } else {
        // A test that is red takes the tick away: what was true on an older commit is not true of this one.
        delete state.verifications[id]
        state.verification_failures[id] = { at: new Date().toISOString(), head, why: v.why, log: v.log }
      }
      log({ event: 'usecase', task: id, result: v.ok ? (v.kind === 'manual' ? 'verified by hand' : 'passed') : 'failed', reason: v.why || null })
      return { usecase: id, verified: v.ok, kind: v.kind, head, why: v.why || null, log: v.log || null }
    })
  if (manual) {
    if (!owner) fail('a use case is ticked by hand only by the owner: run it yourself at an interactive terminal', 77)
    if (!text(note)) fail('--note is required: what was checked, on what (device, build)', 64)
    return record({ ok: true, kind: 'manual', note })
  }
  if (!usecase.test) fail(`use case ${id} names no test — it can only be verified by hand (the owner: usecase verify ${id} --manual --note …)`, 65)
  const clean = () => {
    const dirty = git(ctx.root, ['status', '--porcelain', '--', ...pathspecs(spec.paths)]).out
    if (dirty) fail(`the feature's code has uncommitted changes — a tick is for a commit:\n${dirty.split('\n').slice(0, 8).join('\n')}`, 65)
  }
  clean()
  const dir = path.join(ctx.stateDir, 'evidence', '_usecases')
  fs.mkdirSync(dir, { recursive: true })
  const logFile = path.join(dir, `${id}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`)
  const runner = ctx.config.spec.runners[usecase.test.runner]
  const argv = [...runner.argv, ...usecase.test.args]
  // The test runs in the main checkout, which other work shares: its own feature's code is committed (checked
  // above), but tracked files elsewhere may not be. That is not hidden — the tick carries how many there were.
  const dirtyElsewhere = git(ctx.root, ['status', '--porcelain', '--untracked-files=no']).out.split('\n').filter(Boolean).length
  const r = runOwned(argv, { cwd: path.join(ctx.root, runner.cwd || ''), timeoutS: runner.timeout_s || 1800 })
  const printed = `${r.stdout}${r.stderr}`
  fs.writeFileSync(logFile, `$ ${argv.join(' ')}\n${printed}${r.error ? `\n[engine] ${r.error}\n` : ''}`)
  // What ran is recorded for this commit, so the tree must still be this commit when it ends.
  if (git(ctx.root, ['rev-parse', 'HEAD']).out !== head) fail('the checkout moved while the test was running — nothing is recorded; run it again', 65)
  clean()
  const missing = runner.require_output && !new RegExp(runner.require_output, 'm').test(printed) ? `output does not match ${runner.require_output}` : null
  const forbidden = runner.forbid_output && new RegExp(runner.forbid_output, 'm').test(printed) ? `output matches ${runner.forbid_output}` : null
  const why = r.timedOut ? 'timed out' : r.status !== 0 ? `exit ${r.status}` : missing || forbidden
  return record({ ok: !why, kind: 'test', why, log: logFile, argv, dirty_elsewhere: dirtyElsewhere })
}

export function specStatus(ctx) {
  const features = readSpecs(ctx).map((s) => {
    if (s.error) return { feature: s.feature, error: s.error }
    const usecases = s.data.usecases.map((u) => ({ id: u.id, title: u.title, steps: u.steps, expected: u.expected, rules: u.rules || [], test: u.test ? testLine(ctx, u) : null, ...usecaseStatus(ctx, s.data, u) }))
    const count = (status) => usecases.filter((u) => u.status === status).length
    return {
      feature: s.feature, title: s.data.title, paths: s.data.paths, ...(s.data.stream ? { stream: s.data.stream } : {}),
      rules: { total: s.data.rules.length, code: s.data.rules.filter((r) => r.confirmed_by === 'code').length, test: s.data.rules.filter((r) => r.confirmed_by === 'test').length, none: s.data.rules.filter((r) => r.confirmed_by === 'none').length },
      counts: { total: usecases.length, tested: count('tested'), manual: count('manual'), recheck: count('recheck'), none: count('none') },
      usecases,
      documents: Object.entries(ctx.state.sources).filter(([, src]) => (src.features || []).includes(s.feature) && src.status !== 'removed').map(([rel, src]) => ({ path: rel, verdict: src.verdict || null }))
    }
  })
  const sum = (key) => features.reduce((n, f) => n + (f.counts?.[key] || 0), 0)
  const sources = Object.values(ctx.state.sources).filter((s) => s.status !== 'removed')
  return {
    spec_dir: ctx.config.spec.dir,
    features,
    totals: { features: features.length, usecases: sum('total'), tested: sum('tested'), manual: sum('manual'), recheck: sum('recheck'), none: sum('none') },
    documents: { total: sources.length, current: sources.filter((s) => s.verdict === 'current').length, superseded: sources.filter((s) => s.verdict === 'superseded').length, obsolete: sources.filter((s) => s.verdict === 'obsolete').length, undecided: sources.filter((s) => !s.verdict).length, archived: Object.values(ctx.state.sources).filter((s) => s.archived_to).length }
  }
}

// ---------- the documents ----------

// A verdict is about the version that was read: the hash travels with it, as it does for digested sources.
export function setSourceVerdicts(ctx, input) {
  const list = Array.isArray(input.verdicts) ? input.verdicts : fail('the file needs a "verdicts" array', 64)
  for (const v of list) {
    if (!isObject(v) || !text(v.path) || !text(v.hash)) fail('every verdict is { "path", "hash" (from `audit`), "verdict", "reason", … }', 64)
    if (!VERDICTS.includes(v.verdict)) fail(`${v.path}: verdict is one of ${VERDICTS.join(', ')}`, 64)
    if (v.verdict !== 'current' && !text(v.reason)) fail(`${v.path}: a document called ${v.verdict} needs the reason`, 64)
    if (v.verdict === 'superseded' && !text(v.replaced_by)) fail(`${v.path}: superseded by what? ("replaced_by")`, 64)
    if (v.features !== undefined && !(Array.isArray(v.features) && v.features.every((f) => /^[a-z0-9][a-z0-9-]*$/.test(f)))) fail(`${v.path}: "features" is a list of feature ids`, 64)
  }
  return mutate(ctx, 'sources', (state, log) => {
    for (const v of list) {
      const s = state.sources[v.path] || fail(`'${v.path}' is not a known source — run audit first`, 64)
      const file = path.join(ctx.root, v.path)
      const now = fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null
      if (now !== v.hash) fail(`'${v.path}' changed after it was read — run audit and read it again`, 65)
      Object.assign(s, { verdict: v.verdict, verdict_hash: v.hash, reason: v.reason || null, replaced_by: v.replaced_by || null, features: v.features || s.features || [], verdict_at: new Date().toISOString() })
    }
    log({ event: 'sources', count: list.length })
    return { recorded: list.length }
  })
}

// What an archive run would move: documents judged obsolete or superseded, still exactly the version that was judged.
export function archiveCandidates(ctx) {
  const move = []
  const keep = []
  for (const [rel, s] of Object.entries(ctx.state.sources)) {
    if (!['obsolete', 'superseded'].includes(s.verdict) || s.archived_to) continue
    const file = path.join(ctx.root, rel)
    if (!fs.existsSync(file)) continue
    const row = { path: rel, verdict: s.verdict, reason: s.reason, replaced_by: s.replaced_by || null }
    if (sha256(fs.readFileSync(file)) !== s.verdict_hash) keep.push({ ...row, why: 'changed since the verdict — read it again' })
    else if (fs.existsSync(path.join(archiveDir(ctx), rel))) keep.push({ ...row, why: 'the archive already has a file of that name' })
    else move.push(row)
  }
  return { archive_dir: ctx.config.spec.archive_dir, move, keep }
}

// Nothing is deleted: the documents are moved, with their paths, into the archive folder, and a manifest there
// says where each came from — so the move can be read back and undone by hand. The owner's, at their terminal.
export function archiveSources(ctx, { owner = false } = {}) {
  if (!owner) fail('moving documents out of the project is the owner\'s decision: run it yourself at an interactive terminal', 77)
  const { move, keep } = archiveCandidates(ctx)
  const dir = archiveDir(ctx)
  const moved = []
  // All of them or none: if one cannot be moved, those already moved go back where they were.
  try {
    for (const row of move) {
      const from = path.join(ctx.root, row.path)
      const to = path.join(dir, row.path)
      const hash = ctx.state.sources[row.path].verdict_hash
      // Looked at again at the moment of the move: the list the owner approved was made a moment ago.
      if (sha256(fs.readFileSync(from)) !== hash) fail(`${row.path} changed while the archive was being made`, 65)
      if (fs.existsSync(to)) fail(`${slashed(path.relative(ctx.root, to))} already exists`, 65)
      // Whether git knew the file matters for undoing by hand: an untracked one exists nowhere else.
      const tracked = git(ctx.root, ['ls-files', '--error-unmatch', '--', row.path], { allowFail: true }).code === 0
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.renameSync(from, to)
      moved.push({ ...row, to: slashed(path.relative(ctx.root, to)), hash, tracked })
    }
    if (moved.length) fs.writeFileSync(path.join(dir, `MANIFEST-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify({ at: new Date().toISOString(), moved }, null, 2) + '\n')
  } catch (error) {
    for (const m of moved.reverse()) fs.renameSync(path.join(ctx.root, m.to), path.join(ctx.root, m.path))
    throw error instanceof ArchError ? new ArchError(`${error.message} — nothing was moved`, error.code) : error
  }
  return mutate(ctx, 'sources', (state, log) => {
    for (const m of moved) Object.assign(state.sources[m.path], { archived_to: m.to, archived_at: new Date().toISOString(), status: 'removed' })
    log({ event: 'archive', count: moved.length })
    return { moved, kept: keep }
  })
}

// The way back: every document the last manifest moved returns to where it was, if that place is still free.
export function unarchiveSources(ctx, { owner = false } = {}) {
  if (!owner) fail('moving documents back is the owner\'s decision: run it yourself at an interactive terminal', 77)
  const dir = archiveDir(ctx)
  const manifests = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.startsWith('MANIFEST-')).sort() : []
  if (!manifests.length) fail('there is no archive manifest to undo', 66)
  const file = path.join(dir, manifests[manifests.length - 1])
  const { moved } = JSON.parse(fs.readFileSync(file, 'utf8'))
  const back = []
  const left = []
  for (const m of moved) {
    const from = path.join(ctx.root, m.to)
    const to = path.join(ctx.root, m.path)
    if (!fs.existsSync(from) || fs.existsSync(to)) {
      left.push({ path: m.path, why: fs.existsSync(to) ? 'something is already at the original place' : 'the archived file is gone' })
      continue
    }
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.renameSync(from, to)
    back.push(m.path)
  }
  if (!left.length) fs.renameSync(file, file.replace('MANIFEST-', 'UNDONE-'))
  return mutate(ctx, 'sources', (state, log) => {
    for (const rel of back) if (state.sources[rel]) Object.assign(state.sources[rel], { archived_to: null, archived_at: null, status: 'unchanged' })
    log({ event: 'unarchive', count: back.length })
    return { restored: back, left }
  })
}
