// Visual Design Studio — the pure part of the workflow (skills/visual-design/SKILL.md).
//
// One run of the workflow is one directory, `.ui-review/<screen>/<YYYY-MM-DD>-<n>/`, the same
// run directory ui-review uses, with a `state.json` next to the artifacts. This module owns that
// file: the stage graph, what each stage must have produced before it can be marked done, and the
// approval gate in front of everything that touches the application.
//
// The gate is deliberately not ours to open. Approval is a collab approval (`request_user_approval`),
// answered by the owner at their terminal; this module only checks that the granted record names
// exactly the concept, the version and the artifact fingerprint the run recorded when it asked.
// A concept whose files changed after the request no longer matches — the owner approved pixels,
// not a file name.
//
// No dependencies beyond node: the kit has no package.json.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const SCHEMA_VERSION = 1

// The stage graph. `needs` — stages that must be done first. `outputs` — globs (relative to the run
// directory) of which each must match at least one file before the stage may be marked done.
// `schema` — JSON files that must validate against a schema in this directory.
export const STAGES = Object.freeze([
  { id: 'capture', needs: [], outputs: ['baseline-*.png'] },
  { id: 'audit', needs: ['capture'], outputs: ['audit.json'], schema: { 'audit.json': 'audit-merged.schema.json' } },
  { id: 'concepts', needs: ['audit'], outputs: ['concepts.json'], schema: { 'concepts.json': 'concepts.schema.json' } },
  { id: 'review', needs: ['concepts'], outputs: ['preview.html'] },
  // The owner chooses a concept by word (vd.mjs choose), the spec is written for it, and one grant covers both.
  { id: 'spec', needs: ['review'], outputs: ['spec.json'], schema: { 'spec.json': 'spec.schema.json' }, noSkip: true },
  { id: 'approval', needs: ['spec'], gate: 'approval' },
  { id: 'implement', needs: ['approval'], gate: 'approval' },
  { id: 'validate', needs: ['implement'], outputs: ['validate.json'], schema: { 'validate.json': 'validate.schema.json' } },
  { id: 'report', needs: ['validate'], outputs: ['report.md'] }
])

export const STAGE_IDS = STAGES.map((s) => s.id)

// A run's mode picks its stage graph. `studio` (the table above) is the default and every run made before
// modes existed is one; other modes register themselves (vd-tournament.mjs: `tournament`). A stage may carry
// `check(state, runDir, { schemaDir })` → reason string or null, run when it is marked done, and `noSkip`.
const MODES = new Map([['studio', STAGES]])
export function registerMode(name, stages) {
  MODES.set(name, Object.freeze(stages))
}
export function stagesFor(state) {
  const mode = state.mode || 'studio'
  const stages = MODES.get(mode)
  if (!stages) throw new VdError(`run mode '${mode}' is not loaded (import vd-tournament.mjs)`, 65)
  return stages
}
export const stageIdsFor = (state) => stagesFor(state).map((s) => s.id)
export const STATUSES = Object.freeze(['pending', 'running', 'done', 'failed', 'skipped'])
export const MAX_VALIDATE_ATTEMPTS = 3

// One error class for the studio and the skill registries: a registry error raised inside `brief` is reported
// by its own exit code, not as a crash.
import { CliError as VdError } from './skills-lib.mjs'
export { VdError }

// ---------- state ----------

export function newState({ runId, screen, mode = 'studio', now = new Date() }) {
  const at = now.toISOString()
  const stages = {}
  for (const s of stagesFor({ mode })) stages[s.id] = { status: 'pending', at: null, note: null, attempts: 0 }
  const state = { schema_version: SCHEMA_VERSION, run_id: runId, screen, created_at: at, updated_at: at, cancelled: null, approval: null, stages, history: [] }
  if (mode !== 'studio') state.mode = mode
  return state
}

export function readState(runDir) {
  const file = path.join(runDir, 'state.json')
  if (!fs.existsSync(file)) throw new VdError(`no state.json in ${runDir} — not a visual-design run (vd.mjs init creates one)`, 66)
  const state = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (state.schema_version !== SCHEMA_VERSION) throw new VdError(`state.json schema_version ${state.schema_version}, expected ${SCHEMA_VERSION}`)
  return state
}

export function writeState(runDir, state, now = new Date()) {
  state.updated_at = now.toISOString()
  const file = path.join(runDir, 'state.json')
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n')
  fs.renameSync(tmp, file) // atomic: an interrupted write never leaves half a state behind
}

// Run directory: <root>/.ui-review/<screen>/<date>-<n>. `n` is the first free number of the day.
export function allocateRunDir(root, screen, now = new Date()) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(screen)) throw new VdError(`screen slug '${screen}' must be lower-case letters, digits and dashes`, 64)
  const date = now.toISOString().slice(0, 10)
  const base = path.join(root, '.ui-review', screen)
  fs.mkdirSync(base, { recursive: true })
  for (let n = 1; n < 1000; n++) {
    const dir = path.join(base, `${date}-${n}`)
    try {
      fs.mkdirSync(dir)
      return { dir, runId: `${screen}/${date}-${n}` }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
  }
  throw new VdError('no free run number today', 75)
}

export function listRuns(root) {
  const base = path.join(root, '.ui-review')
  const runs = []
  if (!fs.existsSync(base)) return runs
  for (const screen of fs.readdirSync(base)) {
    const sdir = path.join(base, screen)
    if (!fs.statSync(sdir).isDirectory()) continue
    for (const run of fs.readdirSync(sdir)) {
      const file = path.join(sdir, run, 'state.json')
      if (fs.existsSync(file)) runs.push({ dir: path.join(sdir, run), state: JSON.parse(fs.readFileSync(file, 'utf8')) })
    }
  }
  return runs.sort((a, b) => a.state.created_at.localeCompare(b.state.created_at))
}

// ---------- globbing (only `*` inside a file name, which is all the stage table uses) ----------

export function matchOutputs(runDir, pattern) {
  if (!pattern.includes('*')) return fs.existsSync(path.join(runDir, pattern)) ? [pattern] : []
  const re = new RegExp('^' + pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
  return fs.readdirSync(runDir).filter((f) => re.test(f)).sort()
}

// ---------- JSON schema (the subset the kit's schemas use) ----------

export function validateSchema(value, schema, where = '$', root = schema) {
  if (schema.$ref) {
    const m = /^#\/\$defs\/(.+)$/.exec(schema.$ref)
    if (!m || !root.$defs || !root.$defs[m[1]]) return [`${where}: unresolvable $ref ${schema.$ref}`]
    return validateSchema(value, root.$defs[m[1]], where, root)
  }
  const errors = []
  const types = schema.type === undefined ? null : Array.isArray(schema.type) ? schema.type : [schema.type]
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v)
  if (types) {
    const t = typeOf(value)
    const ok = types.some((want) => want === t || (want === 'number' && t === 'integer'))
    if (!ok) return [`${where}: expected ${types.join('|')}, got ${t}`]
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${where}: '${value}' not one of ${schema.enum.join(', ')}`)
  if (typeof value === 'string' && schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${where}: '${value}' does not match ${schema.pattern}`)
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${where}: ${value} < ${schema.minimum}`)
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${where}: ${value} > ${schema.maximum}`)
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${where}: needs at least ${schema.minItems} items`)
    if (schema.items) value.forEach((item, i) => errors.push(...validateSchema(item, schema.items, `${where}[${i}]`, root)))
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required || []) if (!(key in value)) errors.push(`${where}: missing '${key}'`)
    const props = schema.properties || {}
    for (const [key, v] of Object.entries(value)) {
      if (props[key]) errors.push(...validateSchema(v, props[key], `${where}.${key}`, root))
      else if (schema.additionalProperties === false) errors.push(`${where}: unexpected '${key}'`)
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') errors.push(...validateSchema(v, schema.additionalProperties, `${where}.${key}`, root))
    }
  }
  return errors
}

export function loadSchema(schemaDir, name) {
  return JSON.parse(fs.readFileSync(path.join(schemaDir, name), 'utf8'))
}

// ---------- transitions ----------

// Why `stage` cannot move to `status` now, or null if it can. `approvalCheck` is the result of
// checkApproval() — passed in so this stays pure and the caller decides where approvals live.
export function transitionBlocker(state, runDir, stageId, status, { schemaDir, approvalCheck } = {}) {
  const stages = stagesFor(state)
  const stage = stages.find((s) => s.id === stageId)
  if (!stage) return `unknown stage '${stageId}' (stages: ${stages.map((s) => s.id).join(', ')})`
  if (!STATUSES.includes(status)) return `unknown status '${status}' (${STATUSES.join(', ')})`
  if (state.cancelled) return `run cancelled at ${state.cancelled.at}: ${state.cancelled.reason}`
  if (status === 'pending') return null
  if (status === 'running' || status === 'done') {
    const missing = stage.needs.filter((n) => state.stages[n].status !== 'done' && state.stages[n].status !== 'skipped')
    if (missing.length) return `stage '${stageId}' needs ${missing.join(', ')} done first`
  }
  // Validation is not optional once something was implemented: skipping it would make `report` reachable
  // without ever comparing the result with the approved concept.
  if (status === 'skipped' && (stage.gate === 'approval' || stage.noSkip || stageId === 'capture' || stageId === 'validate')) return `stage '${stageId}' cannot be skipped`
  if (stageId === 'spec' && (status === 'running' || status === 'done') && !state.choice) return 'no concept chosen yet — the spec is written for the concept the owner chose (vd.mjs choose RUN ID "<owner\'s words>")'
  if (stage.gate === 'approval' && (status === 'running' || status === 'done')) {
    if (!approvalCheck) return `stage '${stageId}' needs an approval check`
    if (!approvalCheck.ok) return `approval gate closed: ${approvalCheck.reason}`
  }
  if (stageId === 'validate' && status === 'running' && state.stages.validate.attempts >= MAX_VALIDATE_ATTEMPTS) {
    return `validate already ran ${MAX_VALIDATE_ATTEMPTS} times — escalate to the owner instead of another correction round`
  }
  if (status === 'done') {
    for (const pattern of stage.outputs || []) {
      if (!matchOutputs(runDir, pattern).length) return `stage '${stageId}' has no ${pattern} yet`
    }
    for (const [file, schemaName] of Object.entries(stage.schema || {})) {
      let data
      try {
        data = JSON.parse(fs.readFileSync(path.join(runDir, file), 'utf8'))
      } catch (e) {
        return `${file}: not valid JSON (${e.message})`
      }
      const errors = validateSchema(data, loadSchema(schemaDir, schemaName))
      if (errors.length) return `${file} does not match ${schemaName}: ${errors.slice(0, 5).join('; ')}`
    }
    if (stageId === 'spec') {
      const spec = JSON.parse(fs.readFileSync(path.join(runDir, 'spec.json'), 'utf8'))
      const c = state.choice
      if (!c || spec.concept_id !== c.concept || spec.concept_version !== c.version) {
        return `spec.json is for concept ${spec.concept_id}@v${spec.concept_version}, the chosen one is ${c ? `${c.concept}@v${c.version}` : 'nothing'}`
      }
      if (spec.concept_fingerprint !== c.fingerprint) return `spec.json names concept fingerprint ${String(spec.concept_fingerprint).slice(0, 16)}…, the chosen concept is ${String(c.fingerprint).slice(0, 16)}…`
    }
    if (stage.check) {
      const why = stage.check(state, runDir, { schemaDir })
      if (why) return why
    }
    if (stageId === 'validate') {
      const verdict = validationVerdict(JSON.parse(fs.readFileSync(path.join(runDir, 'validate.json'), 'utf8')))
      if (!verdict.pass) return `validate.json has ${verdict.blocking.length} blocking mismatch(es) — fix and re-run, or escalate after ${MAX_VALIDATE_ATTEMPTS} attempts`
    }
  }
  return null
}

export function applyTransition(state, stageId, status, { note = null, now = new Date() } = {}) {
  const s = state.stages[stageId]
  if (status === 'running') s.attempts += 1
  s.status = status
  s.at = now.toISOString()
  s.note = note
  state.history.push({ at: s.at, stage: stageId, status, note })
  // A stage re-opened after later stages ran invalidates them: their inputs changed.
  if (status === 'running' || status === 'pending') {
    const ids = stageIdsFor(state)
    const idx = ids.indexOf(stageId)
    for (const later of ids.slice(idx + 1)) {
      if (state.stages[later].status === 'done' || state.stages[later].status === 'running') {
        state.stages[later].status = 'pending'
        state.stages[later].note = `re-opened because ${stageId} re-ran`
      }
    }
    // Re-running anything up to and including the review drops the choice: it was of other pixels.
    if (idx <= ids.indexOf('review') && state.choice) {
      state.history.push({ at: s.at, stage: 'review', status: 'pending', note: `choice of ${state.choice.concept}@v${state.choice.version} dropped: ${stageId} re-ran` })
      state.choice = null
    }
    // The approval names the concept and the spec's bytes: re-writing either ends it.
    if (idx <= ids.indexOf('spec') && state.approval) {
      state.history.push({ at: s.at, stage: 'approval', status: 'pending', note: `approval of ${state.approval.concept}@v${state.approval.version} dropped: ${stageId} re-ran` })
      state.approval = null
    }
  }
  return state
}

// The first stage that is not done or skipped — where `resume` continues.
export function nextStage(state) {
  if (state.cancelled) return null
  for (const id of stageIdsFor(state)) {
    const st = state.stages[id].status
    if (st !== 'done' && st !== 'skipped') return { id, status: st, attempts: state.stages[id].attempts }
  }
  return null
}

// ---------- concepts ----------

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

// The files a concept is made of, in a fixed order. The fingerprint covers all of them, so the owner
// approves exactly what they saw.
export function conceptFiles(runDir, concept) {
  return [concept.codex_image, concept.html, concept.html_image, concept.merge_spec, concept.spec_file, concept.adaptive_file]
    .filter((f) => typeof f === 'string' && f.length)
    .map((f) => (path.isAbsolute(f) ? f : path.join(runDir, f)))
}

// The words the owner read next to the pixels. Dropping a behaviour change after the grant must close
// the gate just like redrawing the image does.
const conceptWords = (c) => JSON.stringify([c.id, c.name, c.direction, c.changes || [], c.preserved || [], c.behaviour_changes || [], ...(c.adaptive_note ? [c.adaptive_note] : []), ...(c.adaptive_risk ? [c.adaptive_risk] : [])])

export function conceptFingerprint(runDir, concept) {
  const files = conceptFiles(runDir, concept)
  if (!files.length) throw new VdError(`concept ${concept.id} has no artifact files — nothing to approve`)
  const h = crypto.createHash('sha256')
  for (const f of files) {
    if (!fs.existsSync(f)) throw new VdError(`concept ${concept.id}: ${f} is missing`, 66)
    h.update(path.basename(f)).update('\0').update(fs.readFileSync(f)).update('\0')
  }
  h.update('words\0').update(conceptWords(concept))
  return h.digest('hex')
}

export function readConcepts(runDir) {
  const file = path.join(runDir, 'concepts.json')
  if (!fs.existsSync(file)) throw new VdError('no concepts.json — run the concepts stage first', 66)
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

// ---------- the choice, the spec and the one approval ----------
//
// One approval (owner, 16.10.2026): what protects the owner is that exactly what they saw gets built, and
// what gets built is the spec. So the owner first CHOOSES a concept by word (`choose` — no grant), the spec
// is written for that concept, and ONE collab grant covers the pair: its text names the concept's full
// artifact fingerprint and spec.json's sha256. A spec that adds what the picture did not show is approved
// with it, in the same words (Codex review 16.10.2026, finding 7); a change of either after the request
// closes the gate. The full digests are in the text itself, so nothing in the editable state.json can stand
// in for them (finding 8).
export const specSha = (runDir) => sha256File(path.join(runDir, 'spec.json'))

// The approval request text — the collab approval's action summary verbatim (the journal fingerprints it).
export function approvalSummary(state, concept, fingerprint, sha) {
  const risk = concept.adaptive_risk ? ` — adaptive risk ${concept.adaptive_risk.split(':')[0]}` : ''
  return `visual-design: implement concept ${concept.id}@v${concept.version} (${concept.name}) of run ${state.run_id} — concept sha256:${fingerprint} — spec.json sha256:${sha}${concept.adaptive_note ? ` — ${concept.adaptive_note}` : ''}${risk}`
}

// Adaptive design is mandatory (owner, 26.10.2026, reverses 16.10.2026): a concept is offered for approval only
// when its adaptive verdict passes every mandatory configuration, or the owner accepted the failures as
// documented exceptions (vd.mjs adaptive-accept), or the run was built with the owner's waiver. A concept
// of the style-first interval (16-26.10.2026: a risk note, no verdict) stays approvable as it was. Checked
// when the owner chooses AND when the approval is requested, against the verdict as it is then.
export function adaptiveGate(runDir, concept) {
  // Which escape applies is read from the run's own brief, never from fields a concept carries (Codex review
  // 26.10.2026, ADAPTIVE-GATE: a concept with a blank adaptive_risk or a typed "waived" note passed).
  if (concept.source) {
    const bf = path.join(runDir, 'brief', 'brief.json')
    const brief = fs.existsSync(bf) ? JSON.parse(fs.readFileSync(bf, 'utf8')) : null
    if (!brief) throw new VdError(`concept ${concept.id}: the run has no brief/brief.json — no adaptive decision can be made`, 1)
    const hasMatrix = Array.isArray(brief.matrix) && brief.matrix.length > 0
    const waived = typeof brief.adaptive_waiver === 'string' && brief.adaptive_waiver.trim().length > 0
    if (hasMatrix && !concept.adaptive_file) throw new VdError(`concept ${concept.id} has no adaptive verdict — every concept of a matrix tournament is rendered and checked at every configuration`, 1)
    // The style-first interval (16-26.10.2026): no matrix, no waiver — only a real risk note keeps it approvable.
    if (!hasMatrix && !waived && !String(concept.adaptive_risk || '').trim()) throw new VdError(`concept ${concept.id} has no adaptive verdict and no owner waiver — a tournament brief needs a device matrix (or --adaptive-waiver)`, 1)
  }
  if (concept.adaptive_file) {
    const f = path.join(runDir, concept.adaptive_file)
    const a = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null
    if (!a || !a.verdict || !a.verdict.pass) {
      const why = !a ? 'no adaptive verdict' : a.verdict.spec_missing ? 'no adaptive specification' : `fails in ${a.verdict.failing.join(', ')}`
      throw new VdError(`concept ${concept.id}@v${concept.version} ${why} — fix it in a refinement round, or the owner accepts the exceptions (vd.mjs adaptive-accept RUN ${concept.id} <config>/<check>… "<owner's words>")`, 1)
    }
  }
}

// The owner's choice of a style: a concept as it is now, with their words. Not a grant — nothing past the
// spec moves on it — but the spec must be written for exactly this concept.
export function chooseConcept(state, runDir, conceptId, words, { now = new Date() } = {}) {
  if (!words) throw new VdError("a choice needs the owner's words", 64)
  if (state.stages.review.status !== 'done') throw new VdError('the review stage (preview.html shown to the owner) is not done yet')
  const concepts = readConcepts(runDir)
  const concept = concepts.concepts.find((c) => c.id === conceptId)
  if (!concept) throw new VdError(`no concept '${conceptId}' in concepts.json (have: ${concepts.concepts.map((c) => c.id).join(', ')})`, 64)
  adaptiveGate(runDir, concept)
  state.choice = { concept: concept.id, version: concept.version, fingerprint: conceptFingerprint(runDir, concept), words, at: now.toISOString() }
  state.approval = null
  return state.choice
}

export function recordApprovalRequest(state, runDir, { now = new Date() } = {}) {
  const c = state.choice
  if (!c) throw new VdError('no concept chosen yet (vd.mjs choose RUN ID "<owner\'s words>")', 1)
  if (state.stages.spec.status !== 'done') throw new VdError('the spec is not done — the one approval covers the concept and its final spec together', 1)
  const concept = readConcepts(runDir).concepts.find((x) => x.id === c.concept)
  if (!concept || concept.version !== c.version) throw new VdError(`the chosen concept ${c.concept}@v${c.version} is not in concepts.json any more`, 1)
  adaptiveGate(runDir, concept)
  const fingerprint = conceptFingerprint(runDir, concept)
  if (fingerprint !== c.fingerprint) throw new VdError(`concept ${c.concept} changed since the owner chose it — choose again`, 1)
  const sha = specSha(runDir)
  state.approval = { concept: concept.id, version: concept.version, fingerprint, spec_sha256: sha, summary: approvalSummary(state, concept, fingerprint, sha), approval_id: null, requested_at: now.toISOString() }
  return state.approval
}

// ---------- revocations ----------

// A revoked approval never opens a gate again. The record lives outside every repository, in an owner-only
// append-only file, and every gate check reads it directly: a run's state.json is editable by anything that
// can write the tree, so a tombstone there can be edited away (Codex review 16.10.2026, finding 8). This
// is the same trust level as the vd-staging store — not a security boundary against a process of the
// owner's own account, only against edits of the run.
export const revocationsFile = () => process.env.VD_REVOCATIONS_FILE || path.join(os.homedir(), '.agent-collab-kit', 'vd-revocations.jsonl')

export function readRevocations(file = revocationsFile()) {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => {
      // Fail closed: a line that is not a revocation record means the journal was damaged or edited — every
      // gate stays shut until a person repairs it, instead of the damaged line silently not counting.
      let r = null
      try {
        r = JSON.parse(l)
      } catch {}
      if (!r || typeof r.approval_id !== 'string') throw new VdError(`the revocation journal ${file} is damaged at line ${i + 1} — every approval gate stays closed until it is repaired`, 65)
      return r
    })
}
export const revocationOf = (approvalId, file = revocationsFile()) => readRevocations(file).find((r) => r.approval_id === approvalId) || null

export function recordRevocation({ approval_id, run_id, kind, reason }, { file = revocationsFile(), now = new Date() } = {}) {
  if (!/^apr_[A-Za-z0-9_]+$/.test(approval_id || '')) throw new VdError(`'${approval_id}' is not a collab approval id`, 64)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const rec = { approval_id, run_id, kind, reason, at: now.toISOString() }
  fs.appendFileSync(file, JSON.stringify(rec) + '\n', { mode: 0o600 })
  return rec
}

// The granted action summary of a collab approval, or { reason } why there is none to trust.
function grantedSummary(approvalId, approvalsDir, revocations) {
  let revoked
  try {
    revoked = revocationOf(approvalId, revocations)
  } catch (e) {
    return { reason: e.message }
  }
  if (revoked) return { reason: `collab approval ${approvalId} was revoked at ${revoked.at} (${revoked.reason}) — ask for a new one` }
  const file = path.join(approvalsDir, `${approvalId}.json`)
  if (!fs.existsSync(file)) return { reason: `collab approval ${approvalId} not found in ${approvalsDir}` }
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (rec.status !== 'granted') return { reason: `collab approval ${approvalId} is '${rec.status}', not 'granted'` }
  return { summary: rec.action && typeof rec.action === 'object' ? rec.action.summary : rec.action, resolved_by: rec.resolved_by || null }
}

// Is the gate open? What was approved is the granted record's text, and only that: every value the run
// recorded is re-derived from disk — the concept's fingerprint and spec.json's sha256 as they are NOW —
// and the summary rebuilt from them must be the granted one. Editing state.json yields a summary the owner
// never approved; editing the concept or the spec does too.
//
// Not covered here: who wrote the approval record. Only the owner can grant through collab, but the
// journal is files in the tree and collab is not a security boundary (docs/tooling/collab.md) — a
// process that writes .collab/approvals/ directly is outside what this check can see.
export function checkApproval(state, runDir, approvalsDir, { revocations = revocationsFile() } = {}) {
  const a = state.approval
  if (!a) return { ok: false, reason: 'no approval requested for this run (choose a concept, write the spec, then vd.mjs approval-request <run>)' }
  if (!a.approval_id) return { ok: false, reason: 'the approval request is not linked to a collab approval yet (vd.mjs approval-link <run> <apr_id>)' }
  const g = grantedSummary(a.approval_id, approvalsDir, revocations)
  if (g.reason) return { ok: false, reason: g.reason }
  if (g.summary !== a.summary) return { ok: false, reason: `collab approval ${a.approval_id} approves a different action: '${g.summary}'` }
  let concept, fp, sha
  try {
    concept = readConcepts(runDir).concepts.find((c) => c.id === a.concept)
    if (!concept) return { ok: false, reason: `approved concept ${a.concept} is no longer in concepts.json` }
    if (concept.version !== a.version) return { ok: false, reason: `concept ${a.concept} is now v${concept.version}, the owner approved v${a.version}` }
    fp = conceptFingerprint(runDir, concept)
    if (!fs.existsSync(path.join(runDir, 'spec.json'))) return { ok: false, reason: 'spec.json is missing' }
    sha = specSha(runDir)
  } catch (e) {
    return { ok: false, reason: e.message }
  }
  if (fp !== a.fingerprint) return { ok: false, reason: `concept ${a.concept} artifacts changed after the approval request (fingerprint mismatch)` }
  if (g.summary !== approvalSummary(state, concept, fp, sha)) {
    return { ok: false, reason: `the granted action does not describe concept ${concept.id}@v${concept.version} and spec.json as they are on disk — one of them changed after the request` }
  }
  return { ok: true, reason: `granted ${a.approval_id} for ${a.concept}@v${a.version} with spec.json ${sha.slice(0, 12)}…`, resolved_by: g.resolved_by }
}

// ---------- audit ----------

const SEVERITY_ORDER = { blocker: 0, major: 1, minor: 2, nit: 3 }

// Merge per-source audits (audit-<source>.json) into audit.json. A source that failed or was skipped is
// recorded with its reason, never silently dropped: the owner must see that "Gemini found nothing" and
// "Gemini did not run" are different things.
export function mergeAudits(runDir, { runId, sources }) {
  const merged = { run_id: runId, sources: [], findings: [] }
  let n = 0
  for (const src of sources) {
    const file = path.join(runDir, `audit-${src}.json`)
    const failFile = path.join(runDir, `audit-${src}.failed`)
    if (fs.existsSync(file)) {
      let data
      try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch (e) {
        merged.sources.push({ source: src, status: 'failed', model: '', reason: `audit-${src}.json is not JSON: ${e.message}` })
        continue
      }
      merged.sources.push({ source: src, status: 'ok', model: data.model || '', reason: '' })
      for (const f of data.findings || []) {
        n += 1
        merged.findings.push({ ...f, id: `VD-${String(n).padStart(2, '0')}`, source: src, source_id: f.id || '' })
      }
    } else if (fs.existsSync(failFile)) {
      merged.sources.push({ source: src, status: 'failed', model: '', reason: fs.readFileSync(failFile, 'utf8').trim().slice(0, 500) })
    } else {
      merged.sources.push({ source: src, status: 'skipped', model: '', reason: `no audit-${src}.json` })
    }
  }
  merged.findings.sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9))
  if (!merged.sources.some((s) => s.status === 'ok')) throw new VdError('no audit source produced findings — at least one must succeed', 65)
  return merged
}

// ---------- refinements ----------

// The critics that judge concepts with refinements (gemini.sh refine, codex.sh refine), in display order.
export const REFINE_SOURCES = Object.freeze(['gemini', 'codex'])
export const ACCEPTED_FILE = 'refinements-accepted.json'

// Every critic's refine-<src>.json, validated; a failed or invalid one is reported, not dropped.
export function readRefines(runDir, schemaDir) {
  const schema = loadSchema(schemaDir, 'refine.schema.json')
  const out = {}
  for (const src of REFINE_SOURCES) {
    const file = path.join(runDir, `refine-${src}.json`)
    const failFile = path.join(runDir, `refine-${src}.failed`)
    if (fs.existsSync(file)) {
      let data
      try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch (e) {
        out[src] = { status: 'failed', reason: `refine-${src}.json is not JSON: ${e.message}` }
        continue
      }
      const errors = validateSchema(data, schema)
      out[src] = errors.length ? { status: 'failed', reason: `refine-${src}.json: ${errors.slice(0, 3).join('; ')}` } : { status: 'ok', ...normalizeRefineIds(data) }
    } else if (fs.existsSync(failFile)) {
      out[src] = { status: 'failed', reason: fs.readFileSync(failFile, 'utf8').trim().slice(0, 500) }
    }
  }
  return out
}

// The prompt lists concepts as `B@v1 (Premium)`; a critic may echo `B@v1` as the id (Codex did on the
// first pilot). The id is the letter — the version is the concept's, not the critic's.
const bareId = (id) => String(id).replace(/@v\d+$/, '').trim()
function normalizeRefineIds(data) {
  return {
    ...data,
    concepts: data.concepts.map((c) => ({ ...c, concept_id: bareId(c.concept_id) })),
    pick: { ...data.pick, base_concept_id: bareId(data.pick.base_concept_id), borrow: data.pick.borrow.map((b) => ({ ...b, from_concept_id: bareId(b.from_concept_id) })) }
  }
}

export function readAccepted(runDir) {
  const file = path.join(runDir, ACCEPTED_FILE)
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
}

// Refs are `<source>:<n>` (n-th refinement the source proposed for this concept, 1-based) or `<source>:p<n>`
// (n-th refinement of the source's pick — only when the pick's base is this concept). `-` clears the list.
// The accepted list replaces the previous one for the concept, and the refinement's words are copied in:
// what the owner accepted stays as they read it even if the critic is re-run.
export function acceptRefinements(runDir, schemaDir, conceptId, refs) {
  const concepts = readConcepts(runDir)
  if (!concepts.concepts.some((c) => c.id === conceptId)) throw new VdError(`no concept '${conceptId}' in concepts.json`, 64)
  const refines = readRefines(runDir, schemaDir)
  const list = []
  for (const ref of refs) {
    const m = /^([a-z]+):(p?)([1-9][0-9]*)$/.exec(ref)
    if (!m) throw new VdError(`refinement ref '${ref}' must be <source>:<n> or <source>:p<n>`, 64)
    const [, src, inPick, nStr] = m
    const data = refines[src]
    if (!data) throw new VdError(`no refine-${src}.json in the run (sources: ${REFINE_SOURCES.join(', ')})`, 64)
    if (data.status !== 'ok') throw new VdError(`refine-${src} failed: ${data.reason}`, 65)
    let pool
    if (inPick) {
      if (data.pick.base_concept_id !== conceptId) throw new VdError(`${src}'s pick is ${data.pick.base_concept_id}, not ${conceptId}: ${ref} does not refine ${conceptId}`, 64)
      pool = data.pick.refinements
    } else {
      const entry = data.concepts.find((c) => c.concept_id === conceptId)
      if (!entry) throw new VdError(`${src} did not judge concept ${conceptId}`, 64)
      pool = entry.refinements
    }
    const r = pool[Number(nStr) - 1]
    if (!r) throw new VdError(`${ref}: ${src} has ${pool.length} refinement(s) there`, 64)
    if (!list.some((x) => x.ref === ref)) list.push({ ref, source: src, element: r.element, change: r.change, why: r.why, finding_ids: r.finding_ids, behaviour_change: r.behaviour_change })
  }
  const accepted = readAccepted(runDir)
  if (list.length) accepted[conceptId] = list
  else delete accepted[conceptId]
  fs.writeFileSync(path.join(runDir, ACCEPTED_FILE), JSON.stringify(accepted, null, 2) + '\n')
  return list
}

// How an accepted refinement reads inside the concept. It joins `changes` (and `behaviour_changes` when it
// changes behaviour), which the fingerprint covers: accepting one makes a new version, and an approval of
// the concept without it no longer opens the gate.
export const refinementLine = (r) => `REFINE (${r.source}): ${r.element} — ${r.change}`

// ---------- validation verdict ----------

// Blocking: blocker/major findings whose class is not an expected dynamic difference.
export function validationVerdict(validate) {
  const blocking = []
  for (const st of validate.states || []) {
    for (const m of st.mismatches || []) {
      if ((m.severity === 'blocker' || m.severity === 'major') && m.class !== 'dynamic_content') blocking.push({ state: st.state, ...m })
    }
  }
  return { pass: blocking.length === 0, blocking }
}

// ---------- preview ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const rel = (runDir, f) => (f ? (path.isAbsolute(f) ? path.relative(runDir, f) : f) : '')

// `conceptState` — the captured state the concepts depict; the page opens on it so "now" and the concepts
// compare like with like.
export function buildPreview(runDir, state, { device = { width: 440, height: 956 }, conceptState = null, schemaDir = null, tournament = null, adaptive = null } = {}) {
  const baselines = matchOutputs(runDir, 'baseline-*.png')
  const afters = matchOutputs(runDir, 'after-*.png')
  const audit = fs.existsSync(path.join(runDir, 'audit.json')) ? JSON.parse(fs.readFileSync(path.join(runDir, 'audit.json'), 'utf8')) : { sources: [], findings: [] }
  const concepts = fs.existsSync(path.join(runDir, 'concepts.json')) ? JSON.parse(fs.readFileSync(path.join(runDir, 'concepts.json'), 'utf8')) : { concepts: [] }
  const evaluate = fs.existsSync(path.join(runDir, 'evaluate.json')) ? JSON.parse(fs.readFileSync(path.join(runDir, 'evaluate.json'), 'utf8')) : null
  const parts = concepts.parts || ['typography', 'color', 'cards', 'sheet', 'overlays', 'motion']
  // Critics' refinements (refine-<src>.json) and the ones the owner accepted; shown under each concept.
  const refines = schemaDir ? readRefines(runDir, schemaDir) : {}
  const accepted = readAccepted(runDir)
  const stateName = (f) => f.replace(/^(baseline|after)-/, '').replace(/\.png$/, '')
  const data = {
    run_id: state.run_id,
    screen: state.screen,
    device,
    baselines: baselines.map((f) => ({ state: stateName(f), file: f })),
    afters: afters.map((f) => ({ state: stateName(f), file: f })),
    concepts: concepts.concepts.map((c) => ({
      id: c.id,
      name: c.name,
      version: c.version,
      direction: c.direction,
      codex_image: rel(runDir, c.codex_image),
      html: rel(runDir, c.html),
      html_image: rel(runDir, c.html_image),
      changes: c.changes || [],
      preserved: c.preserved || [],
      behaviour_changes: c.behaviour_changes || [],
      adaptive_risk: c.adaptive_risk || '',
      authors: c.authors || {}
    })),
    findings: audit.findings,
    sources: audit.sources,
    scores: evaluate ? evaluate.scores || [] : [],
    recommendation: evaluate ? evaluate.recommendation || null : null,
    parts,
    approval: state.approval,
    concept_state: conceptState,
    refines,
    accepted,
    tournament,
    adaptive
  }
  // The data is embedded as JSON in a <script type="application/json"> block: `<` is escaped so no string
  // in it can close the tag. The page is static — it writes nothing; decisions leave it as a command the
  // owner copies, and approval itself happens in collab.
  const json = JSON.stringify(data).replace(/</g, '\\u003c')
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file: data:; frame-src 'self' file:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Visual Design — ${esc(state.screen)} — ${esc(state.run_id)}</title>
<style>
:root{color-scheme:dark light;--bg:#111;--fg:#eee;--mut:#999;--card:#1c1c1e;--line:#333;--acc:#0a84ff}
@media (prefers-color-scheme: light){:root{--bg:#f5f5f7;--fg:#111;--mut:#666;--card:#fff;--line:#ddd}}
body{margin:0;font:14px -apple-system,system-ui,sans-serif;background:var(--bg);color:var(--fg)}
header{position:sticky;top:0;z-index:5;background:var(--bg);border-bottom:1px solid var(--line);padding:10px 16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap}
header h1{font-size:16px;margin:0 12px 0 0}
button,select{font:inherit;background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:5px 10px;cursor:pointer}
button.on{border-color:var(--acc);color:var(--acc)}
main{padding:16px}
.row{display:flex;gap:16px;overflow-x:auto;align-items:flex-start;padding-bottom:12px}
.col{flex:0 0 auto;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px}
.col h3{margin:0 0 6px;font-size:14px}
.frame{overflow:hidden;border-radius:10px;background:#000;cursor:zoom-in}
.frame img,.frame iframe{display:block;border:0;transform-origin:0 0}
.meta{max-width:var(--w);color:var(--mut);font-size:12px}
.meta ul{padding-left:16px;margin:4px 0}
.badge{display:inline-block;font-size:11px;border:1px solid var(--line);border-radius:6px;padding:0 5px;margin-left:4px}
.warn{color:#ff9f0a}
table{border-collapse:collapse;width:100%;font-size:12px}
td,th{border-bottom:1px solid var(--line);padding:4px 6px;text-align:left;vertical-align:top}
#zoom{position:fixed;inset:0;background:rgba(0,0,0,.92);display:none;overflow:auto;z-index:10;cursor:zoom-out}
#zoom img{display:block;margin:20px auto;max-width:none}
textarea{width:100%;min-height:60px;font:inherit;background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:8px}
pre{white-space:pre-wrap;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px}
section{margin:18px 0}
</style></head><body>
<header>
  <h1>${esc(state.screen)} · ${esc(state.run_id)}</h1>
  <label>Состояние <select id="state"></select></label>
  <label>Рендер <select id="render"><option value="codex">картинка Codex</option><option value="html">HTML-прототип</option><option value="html_image">PNG прототипа</option></select></label>
  <label>Масштаб <select id="scale"><option>0.5</option><option selected>0.75</option><option>1</option></select></label>
  <span id="appr"></span>
</header>
<main>
  <section><div class="row" id="compare"></div></section>
  <section id="asec" hidden><h2>Device Matrix — адаптивность по конфигурациям</h2>
    <p class="meta">Концепции — HTML-рендер общим браузером в каждой конфигурации и измерение раскладки (не устройство). «Приложение» — снимок и дерево доступности с симулятора (не телефон). Статусы: pass · fail · accepted (исключение владельца) · missing · manual (нужен владелец) · unverified (нет инструмента) · n/a (продукт не поддерживает).</p>
    <div style="overflow-x:auto"><table id="amatrix"></table></div><div id="adetail"></div><pre id="acmd"></pre></section>
  <section id="tsec" hidden><h2>Турнир</h2>
    <div id="tcomp"></div>
    <h3>Раунды конкурентов</h3><label>Устройство <select id="tdev"></select></label><div id="trounds"></div>
    <h3>Перекрёстные ревью — кто кого (средний балл 1–10)</h3><div id="tmatrix"></div><div id="treview"></div>
    <h3>Действия турнира</h3><div id="tact"></div><pre id="tcmd"></pre>
  </section>
  <section><h2>Оценки Codex</h2><div id="scores"></div></section>
  <section><h2>Доработки оценщиков</h2>
    <p>Под каждой концепцией — что предлагают оценщики: оставить, доработать или отбросить, и как именно. Отметьте доработки, которые принимаете: ниже появится команда. Принятые доработки входят в концепцию — у неё растёт версия, одобряется уже она.</p>
    <div id="refines"></div><pre id="refcmd"></pre></section>
  <section><h2>Находки аудита</h2><div id="sources"></div>
    <label>Тяжесть <select id="sev"><option value="">все</option><option>blocker</option><option>major</option><option>minor</option><option>nit</option></select></label>
    <table id="findings"></table></section>
  <section><h2>Решение</h2>
    <p>Страница ничего не записывает. Выберите концепцию или соберите гибрид — ниже появится команда; одобрение даёт только <code>collab approve</code> в вашем терминале.</p>
    <div id="pick"></div>
    <p><textarea id="fb" placeholder="Отзыв (необязательно)"></textarea></p>
    <pre id="cmd"></pre>
  </section>
</main>
<div id="zoom"><img alt=""></div>
<script type="application/json" id="data">${json}</script>
<script>
const D = JSON.parse(document.getElementById('data').textContent)
const $ = (s) => document.querySelector(s)
const el = (t, a = {}, ...kids) => { const e = document.createElement(t); for (const [k, v] of Object.entries(a)) { if (k === 'text') e.textContent = v; else e.setAttribute(k, v) } for (const k of kids) if (k) e.append(k); return e }
const states = [...new Set([...D.baselines.map((b) => b.state), ...D.afters.map((a) => a.state)])]
for (const s of states) $('#state').append(el('option', { text: s, value: s }))
if (D.concept_state && states.includes(D.concept_state)) $('#state').value = D.concept_state
function frame(src, kind) {
  const sc = Number($('#scale').value), w = D.device.width, h = D.device.height
  const box = el('div', { class: 'frame', style: 'width:' + w * sc + 'px;height:' + h * sc + 'px' })
  if (!src) { box.append(el('div', { style: 'color:#999;padding:20px', text: 'нет артефакта' })); return box }
  if (kind === 'html') { const f = el('iframe', { src, sandbox: '', style: 'width:' + w + 'px;height:' + h + 'px;transform:scale(' + sc + ')' }); box.append(f); return box }
  const img = el('img', { src, alt: '', style: 'width:' + w * sc + 'px;height:' + h * sc + 'px;object-fit:contain' })
  box.addEventListener('click', () => { $('#zoom img').src = src; $('#zoom').style.display = 'block' })
  box.append(img); return box
}
$('#zoom').addEventListener('click', () => { $('#zoom').style.display = 'none' })
function render() {
  const st = $('#state').value, kind = $('#render').value, row = $('#compare'), w = D.device.width * Number($('#scale').value)
  row.replaceChildren()
  const base = D.baselines.find((b) => b.state === st)
  row.append(el('div', { class: 'col' }, el('h3', { text: 'Сейчас' }), frame(base && base.file, 'img')))
  for (const c of D.concepts) {
    // A concept may have only one kind of artifact (a Codex image or an HTML prototype): show what it has
    // rather than an empty frame, and say which one it is.
    let src = kind === 'codex' ? c.codex_image : kind === 'html' ? c.html : c.html_image
    let shown = kind
    if (!src) { src = c.codex_image || c.html_image; shown = c.codex_image ? 'codex' : 'html_image' }
    const meta = el('div', { class: 'meta', style: '--w:' + w + 'px' })
    meta.append(el('p', { text: c.direction }))
    if (c.behaviour_changes.length) meta.append(el('p', { class: 'warn', text: 'Меняет поведение (одобряется отдельно): ' + c.behaviour_changes.join('; ') }))
    // The adaptive risk note: adaptation is designed after the style is chosen, so this is the only adaptive word here.
    if (c.adaptive_risk) meta.append(el('p', { class: /^high:/.test(c.adaptive_risk) ? 'warn' : '', text: 'Риск адаптивности (' + ({ low: 'низкий', medium: 'средний', high: 'высокий' }[c.adaptive_risk.split(':')[0]] || c.adaptive_risk.split(':')[0]) + '): ' + c.adaptive_risk.replace(/^[a-z]+:\s*/, '') }))
    const ul = el('ul'); for (const ch of c.changes) ul.append(el('li', { text: ch })); meta.append(ul)
    const auth = Object.entries(c.authors).map(([k, v]) => k + ': ' + v).join(' · ')
    if (auth) meta.append(el('p', { text: 'Авторы: ' + auth }))
    meta.append(refineBlock(c.id))
    const h = el('h3', { text: c.id + ' — ' + c.name }); h.append(el('span', { class: 'badge', text: 'v' + c.version }))
    if (shown !== kind) h.append(el('span', { class: 'badge', text: shown === 'codex' ? 'картинка Codex' : 'PNG прототипа' }))
    row.append(el('div', { class: 'col' }, h, frame(src, shown === 'html' ? 'html' : 'img'), meta))
  }
  const after = D.afters.find((a) => a.state === st)
  if (after) row.append(el('div', { class: 'col' }, el('h3', { text: 'Реализовано' }), frame(after.file, 'img')))
}
const VERDICT = { keep: 'оставить как есть', refine: 'доработать', drop: 'отбросить' }
const chosen = {}
for (const [id, list] of Object.entries(D.accepted || {})) chosen[id] = new Set(list.map((r) => r.ref))
function refLine(r) { return r.element + ' — ' + r.change + (r.why ? ' (' + r.why + ')' : '') + (r.finding_ids && r.finding_ids.length ? ' [' + r.finding_ids.join(', ') + ']' : '') }
function refItem(id, ref, r) {
  const li = el('li', r.behaviour_change ? { class: 'warn' } : {})
  const cb = el('input', { type: 'checkbox' })
  cb.checked = !!(chosen[id] && chosen[id].has(ref))
  cb.addEventListener('change', () => { chosen[id] = chosen[id] || new Set(); cb.checked ? chosen[id].add(ref) : chosen[id].delete(ref); refCmd() })
  li.append(cb, ' ' + ref + ' ' + (r.behaviour_change ? 'МЕНЯЕТ ПОВЕДЕНИЕ: ' : ''), refLine(r))
  return li
}
function refineBlock(id) {
  const box = el('div')
  for (const [src, data] of Object.entries(D.refines || {})) {
    if (data.status !== 'ok') { box.append(el('p', { class: 'warn', text: src + ': оценка не получена — ' + data.reason })); continue }
    const e = data.concepts.find((x) => x.concept_id === id)
    if (!e) continue
    const h = el('p'); h.append(el('b', { text: src + ': ' + (VERDICT[e.verdict] || e.verdict) }))
    box.append(h)
    if (e.keep.length) box.append(el('p', { text: 'Оставить: ' + e.keep.join('; ') }))
    const ul = el('ul')
    e.refinements.forEach((r, i) => ul.append(refItem(id, src + ':' + (i + 1), r)))
    if (data.pick.base_concept_id === id) data.pick.refinements.forEach((r, i) => ul.append(refItem(id, src + ':p' + (i + 1), r)))
    if (ul.childNodes.length) box.append(ul)
    if (e.notes) box.append(el('p', { text: e.notes }))
  }
  const acc = (D.accepted || {})[id]
  if (acc && acc.length) box.append(el('p', { text: 'Уже принято (входит в v' + (D.concepts.find((c) => c.id === id) || {}).version + '): ' + acc.map((r) => r.ref).join(', ') }))
  return box
}
function refines() {
  const box = $('#refines'); box.replaceChildren()
  const entries = Object.entries(D.refines || {})
  if (!entries.length) { box.textContent = 'нет refine-*.json (gemini.sh refine / codex.sh refine)'; return }
  for (const [src, data] of entries) {
    if (data.status !== 'ok') { box.append(el('p', { class: 'warn', text: src + ': ' + data.reason })); continue }
    const p = data.pick
    const t = src + ' (' + data.model + ') выбирает ' + p.base_concept_id + (p.refinements.length ? ' + ' + p.refinements.length + ' доработк(и): ' + p.refinements.map((r, i) => 'p' + (i + 1) + ' ' + r.element + ' — ' + r.change).join('; ') : '') +
      (p.borrow.length ? '. Взять у других: ' + p.borrow.map((b) => b.from_concept_id + ' — ' + b.element).join('; ') : '') + '. ' + p.why
    box.append(el('p', { text: t }))
    if (data.risks.length) box.append(el('p', { class: 'warn', text: 'Риски: ' + data.risks.join('; ') }))
  }
  refCmd()
}
function refCmd() {
  const lines = Object.entries(chosen).map(([id, set]) => '/visual-design refine-accept ' + D.run_id + ' ' + id + ' ' + (set.size ? [...set].join(',') : '-'))
  $('#refcmd').textContent = lines.length ? lines.join('\\n') + '\\n\\nСкопируйте это в чат ведущей сессии.' : ''
}
function findings() {
  const sev = $('#sev').value, st = $('#state').value, t = $('#findings')
  t.replaceChildren(el('tr', {}, ...['ID', 'Источник', 'Состояние', 'Тяжесть', 'Проблема', 'Улика', 'Предложение', 'Сложность', 'Уверенность'].map((h) => el('th', { text: h }))))
  for (const f of D.findings) {
    if (sev && f.severity !== sev) continue
    t.append(el('tr', {}, ...[f.id, f.source, f.state, f.severity, f.issue, f.evidence, f.proposal, f.complexity, f.confidence].map((v) => el('td', { text: v ?? '' }))))
  }
  $('#sources').textContent = 'Источники: ' + D.sources.map((s) => s.source + ' — ' + s.status + (s.reason ? ' (' + s.reason + ')' : '')).join('; ')
}
function scores() {
  const box = $('#scores'); box.replaceChildren()
  if (!D.scores.length) { box.textContent = 'нет evaluate.json'; return }
  const keys = Object.keys(D.scores[0]).filter((k) => k !== 'variant_id' && k !== 'notes')
  const t = el('table'); t.append(el('tr', {}, el('th', { text: 'Концепция' }), ...keys.map((k) => el('th', { text: k }))))
  for (const s of D.scores) t.append(el('tr', {}, el('td', { text: s.variant_id }), ...keys.map((k) => el('td', { text: String(s[k]) }))))
  box.append(t)
  if (D.recommendation) box.append(el('p', { text: 'Рекомендация Codex: ' + D.recommendation.base_variant_id + (D.recommendation.borrow_from_others && D.recommendation.borrow_from_others.length ? ' + ' + D.recommendation.borrow_from_others.join('; ') : '') }))
}
function pick() {
  const box = $('#pick'); box.replaceChildren()
  const ids = D.concepts.map((c) => c.id)
  box.append(el('p', { text: 'Целиком:' }))
  for (const id of ids) { const b = el('button', { text: id }); b.addEventListener('click', () => cmd('approve ' + id)); box.append(b, ' ') }
  box.append(el('p', { text: 'Гибрид — откуда брать каждую часть:' }))
  const sel = {}
  for (const p of D.parts) { const s = el('select', { 'data-part': p }); s.append(el('option', { text: '—', value: '' })); for (const id of ids) s.append(el('option', { text: id, value: id })); sel[p] = s; box.append(el('label', { text: p + ' ' }), s, ' ') }
  const hb = el('button', { text: 'Собрать гибрид' })
  hb.addEventListener('click', () => { const m = Object.entries(sel).filter(([, s]) => s.value).map(([p, s]) => p + '=' + s.value); cmd('combine ' + m.join(',')) })
  box.append(' ', hb)
}
function cmd(what) {
  const fb = $('#fb').value.trim()
  $('#cmd').textContent = '/visual-design ' + what + ' ' + D.run_id + (fb ? '\\nОтзыв: ' + fb : '') + '\\n\\nСкопируйте это в чат ведущей сессии.'
}
const T = D.tournament
const ST_RU = { ok: 'готово', sealed: 'запечатано', running: 'идёт', failed: 'ошибка', unavailable: 'недоступен', pending: 'ждёт' }
function tcmd(c) { $('#tcmd').textContent = '/visual-design ' + c + '\\n\\nСкопируйте это в чат ведущей сессии.' }
function tournament() {
  if (!T) return
  $('#tsec').hidden = false
  const comp = $('#tcomp'); comp.replaceChildren()
  const phases = Object.keys(T.phases)
  const tbl = el('table'); tbl.append(el('tr', {}, el('th', { text: 'Конкурент' }), el('th', { text: 'Буква' }), el('th', { text: 'Показан раунд' }), ...phases.map((p) => el('th', { text: p }))))
  for (const c of T.competitors) {
    tbl.append(el('tr', {}, el('td', { text: c.agent }), el('td', { text: c.letter }), el('td', { text: c.current || '—' }), ...phases.map((p) => {
      const s = c.statuses[p]; if (!s) return el('td', { text: '' })
      const td = el('td', { class: s.status === 'ok' ? '' : 'warn', text: (ST_RU[s.status] || s.status) + (s.model ? ' · ' + s.model : '') + (s.reason ? ' — ' + s.reason : '') })
      if (s.isolation && s.isolation.hits.length) td.append(el('div', { class: 'warn', text: '⚠ изоляция: ' + s.isolation.hits.join(', ') }))
      if (s.render_check) td.append(el('div', { class: s.render_check.remaining.length ? 'warn' : '', text: 'рендер: ' + (s.render_check.remaining.length ? '⚠ дефекты не устранены (' + s.render_check.remaining.map(function (d) { return d.check || d.what }).join('; ') + ')' : 'без дефектов') + (s.render_check.fixes ? ', исправлений: ' + s.render_check.fixes : '') }))
      return td
    })))
  }
  comp.append(tbl, el('p', { class: 'meta', text: 'Бриф sha256:' + String(T.brief_sha256).slice(0, 16) + ' — одинаковый для всех конкурентов.' + (T.extra_rounds.length ? ' Доп. раунды: ' + T.extra_rounds.map((r) => r.round + ' («' + r.words + '»)').join(', ') : '') }))
  const dev = $('#tdev'); if (!dev.options.length) T.devices.forEach((d, i) => dev.append(el('option', { value: String(i), text: d.name + ' ' + d.width + '×' + d.height })))
  const di = Number(dev.value || 0), dv = T.devices[di] || T.devices[0], sc = Number($('#scale').value)
  const box = $('#trounds'); box.replaceChildren()
  for (const c of T.competitors) {
    const row = el('div', { class: 'row' })
    for (const r of c.rounds) {
      const col = el('div', { class: 'col' })
      const h = el('h3', { text: c.agent + ' · ' + r.round + (r.round === c.current ? ' (показан)' : '') }); col.append(h)
      const png = di === 0 ? r.png : (r.pngs.find((p) => p.includes('concept.' + dv.name.replace(/[^A-Za-z0-9-]/g, '-') + '.png')) || r.png)
      const img = el('img', { src: png, alt: '', style: 'width:' + dv.width * sc + 'px;height:' + dv.height * sc + 'px;object-fit:contain;display:block;border-radius:10px;background:#000;cursor:zoom-in' })
      img.addEventListener('click', () => { $('#zoom img').src = png; $('#zoom').style.display = 'block' })
      col.append(img)
      const meta = el('div', { class: 'meta', style: '--w:' + dv.width * sc + 'px' })
      if (r.concept) {
        meta.append(el('p', {}, el('b', { text: r.concept.name + ': ' }), r.concept.direction))
        if (r.concept.behaviour_changes.length) meta.append(el('p', { class: 'warn', text: 'Меняет поведение: ' + r.concept.behaviour_changes.join('; ') }))
        const ul = el('ul'); for (const x of r.concept.rationale) ul.append(el('li', { text: x })); meta.append(ul)
        if (r.concept.risks.length) meta.append(el('p', { text: 'Риски реализации: ' + r.concept.risks.join('; ') }))
      }
      if (r.response && (r.response.change_summary.length || r.response.adopted.length || r.response.rejected.length)) {
        if (r.response.change_summary.length) { meta.append(el('p', { text: 'Что изменилось:' })); const u = el('ul'); for (const x of r.response.change_summary) u.append(el('li', { text: x })); meta.append(u) }
        if (r.response.adopted.length) { meta.append(el('p', { text: 'Принято из ревью:' })); const u = el('ul'); for (const x of r.response.adopted) u.append(el('li', { text: x.from + ': ' + x.point + ' → ' + x.detail })); meta.append(u) }
        if (r.response.rejected.length) { meta.append(el('p', { text: 'Отклонено:' })); const u = el('ul'); for (const x of r.response.rejected) u.append(el('li', { text: x.from + ': ' + x.point + ' — ' + x.detail })); meta.append(u) }
      }
      if (r.round !== c.current) { const b = el('button', { text: 'показать этот раунд' }); b.addEventListener('click', () => tcmd('pick ' + D.run_id + ' ' + c.agent + ' ' + r.round)); meta.append(b) }
      col.append(meta); row.append(col)
    }
    if (c.rounds.length) box.append(row)
  }
  const authors = [...new Set(T.reviews.map((r) => r.author + ' ' + r.round))]
  const reviewers = [...new Set(T.reviews.map((r) => r.reviewer))]
  const mx = el('table'); mx.append(el('tr', {}, el('th', { text: 'ревьюер \\\\ концепция' }), ...authors.map((a) => el('th', { text: a }))))
  for (const rv of reviewers) mx.append(el('tr', {}, el('td', { text: rv }), ...authors.map((a) => {
    const r = T.reviews.find((x) => x.reviewer === rv && x.author + ' ' + x.round === a)
    if (!r) return el('td', { text: rv === a.split(' ')[0] ? '— (своё не ревьюит)' : '' })
    const b = el('button', { text: String(r.average) + ' · ' + r.confidence }); b.addEventListener('click', () => showReview(r)); return el('td', {}, b)
  })))
  $('#tmatrix').replaceChildren(T.reviews.length ? mx : el('p', { text: 'ревью ещё не собраны' }))
  const act = $('#tact'); act.replaceChildren()
  const rb = el('button', { text: 'ещё один раунд доработки' }); rb.addEventListener('click', () => { const fb = $('#fb').value.trim(); tcmd('request-round ' + D.run_id + ' ' + (T.extra_rounds.length + 2) + ' ' + (fb || '<почему этот раунд стоит своих вызовов>')) })
  const hb = el('select'); for (const c of T.competitors.filter((x) => x.agent !== 'hybrid' && x.current)) hb.append(el('option', { value: c.agent, text: 'гибрид строит ' + c.agent }))
  const hbtn = el('button', { text: 'гибрид из выбранных частей (раздел «Решение»)' }); hbtn.addEventListener('click', () => tcmd('hybrid ' + D.run_id + ' --author ' + hb.value + ' (сначала combine из раздела «Решение»)'))
  const rv = el('button', { text: 'отозвать одобрение' }); rv.addEventListener('click', () => tcmd('approval-revoke ' + D.run_id + ' <причина>'))
  act.append(rb, ' ', hb, ' ', hbtn, ' ', rv)
}
function showReview(r) {
  const box = $('#treview'); box.replaceChildren(el('h4', { text: r.reviewer + ' о ' + r.author + ' (' + r.round + ', ' + r.model + ')' }), el('p', { text: r.summary }))
  const list = (title, xs, f) => { if (!xs.length) return; box.append(el('p', {}, el('b', { text: title }))); const u = el('ul'); for (const x of xs) u.append(el('li', { text: f(x) })); box.append(u) }
  list('Сильные стороны', r.strengths, (x) => x)
  list('Слабые стороны', r.weaknesses, (x) => '[' + x.severity + '] ' + x.issue + ' — ' + x.evidence)
  list('Предложения', r.improvements, (x) => '[' + x.priority + '] ' + x.element + ': ' + x.change + ' (' + x.why + ')')
  list('Регрессии UX', r.ux_regressions, (x) => '[' + x.severity + '] ' + x.issue + ' — ' + x.evidence)
  list('Доступность', r.accessibility, (x) => '[' + x.severity + '] ' + x.issue + ' — ' + x.evidence)
  list('Риски реализации', r.implementation_risks, (x) => x)
  if (r.adaptive_risk_check) box.append(el('p', {}, el('b', { text: 'Риск адаптивности по мнению ревьюера: ' }), r.adaptive_risk_check))
  if (r.travel_evidence && r.travel_evidence.length) { box.append(el('p', {}, el('b', { text: 'Как дизайн путешествий' + (r.travel_average != null ? ' (средняя ' + r.travel_average + ')' : '') + ':' }))); const tu = el('ul'); for (const e of r.travel_evidence) tu.append(el('li', { class: e.verdict === 'no' ? 'warn' : '', text: '[' + e.verdict + '] ' + e.question + ' — ' + e.evidence + ' → ' + e.recommendation })); box.append(tu) }
  box.append(el('p', { class: 'meta', text: Object.entries(r.scores).map(([k, v]) => k + ' ' + v).join(' · ') + ' — файл ' + r.file }))
}
$('#tdev').addEventListener('change', tournament)
const A = D.adaptive
const ACOL = { pass: '#30d158', accepted: '#64d2ff', fail: '#ff453a', missing: '#ff9f0a', manual: '#ff9f0a', unverified: '#999', 'n/a': '#666' }
function adaptiveMatrix() {
  if (!A) return
  $('#asec').hidden = false
  const t = $('#amatrix'); t.replaceChildren()
  const sc = Number($('#scale').value) * 0.5
  t.append(el('tr', {}, el('th', { text: '' }), ...A.configs.map((c) => { const th = el('th', { text: c.label + ' · ' + c.width + '×' + c.height + (c.mandatory ? '' : ' (рекоменд.)') }); if (c.capture !== 'auto') th.append(el('div', { class: 'meta', text: c.capture + ': ' + (c.capture_reason || '') })); return th })))
  const cell = (png, status, issues, title) => {
    const td = el('td', { style: 'vertical-align:top' })
    td.append(el('div', { text: status || '—', style: 'font-weight:600;color:' + (ACOL[String(status).replace('checked: ', '')] || '#999') }))
    if (png) { const img = el('img', { src: png, alt: '', style: 'height:' + Math.round(260 * sc / 0.375) + 'px;display:block;border-radius:6px;background:#000;cursor:zoom-in' }); img.addEventListener('click', () => { $('#zoom img').src = png; $('#zoom').style.display = 'block' }); td.append(img) }
    if (issues && issues.length) td.append(el('div', { class: 'meta', text: issues.map((i) => i.check + (i.element ? ' — ' + i.element : '')).slice(0, 6).join('; ') + (issues.length > 6 ? ' …' : '') }))
    if (title) td.title = title
    return td
  }
  for (const [id, a] of Object.entries(A.concepts)) {
    const row = el('tr', {}, el('th', { text: id + (a.note ? ' — ' + a.note : '') }))
    for (const c of A.configs) {
      const r = a.verdict ? a.verdict.rows.find((x) => x.config === c.id) : null
      row.append(r ? cell(a.renders[c.id], r.status, [...r.open, ...r.accepted, ...r.minor]) : cell('', c.capture === 'n/a' ? 'n/a' : 'missing', []))
    }
    t.append(row)
  }
  for (const app of A.app || []) {
    const row = el('tr', {}, el('th', { text: 'Приложение сейчас (' + app.stage + ', симулятор)' }))
    for (const c of A.configs) { const r = app.rows.find((x) => x.config === c.id); row.append(r ? cell(r.png || '', r.status, [...(r.report ? r.report.issues : []), ...(r.visual || []).map((v) => ({ check: 'визуально ' + v.severity, element: v.finding }))], r.reason || r.evidence || '') : cell('', '—', [])) }
    t.append(row)
  }
  const det = $('#adetail'); det.replaceChildren()
  for (const [id, a] of Object.entries(A.concepts)) {
    if (!a.spec) continue
    const s = a.spec
    det.append(el('h4', { text: id + ' — адаптивные правила' }))
    const ul = el('ul')
    for (const [k, v] of [['Основная', s.main_layout], ['Компактная', s.compact_layout], ['Расширенная', s.expanded_layout], ['Шрифт', s.typography_scaling], ['Шторка', s.sheet_adaptation], ['Навигация', s.navigation_adaptation], ['Safe area', s.safe_area], ['Состояние', s.state_preservation], ['Duo сложен', s.foldable && s.foldable.folded], ['Duo раскрыт', s.foldable && s.foldable.unfolded], ['Полураскрыт', s.foldable && s.foldable.half_open], ['Сгиб', s.foldable && s.foldable.hinge_rule]]) if (v) ul.append(el('li', { text: k + ': ' + v }))
    for (const r of s.rearrangement || []) ul.append(el('li', { text: 'Перестановка: ' + r }))
    det.append(ul)
    const rv = (a.reviews || []).filter((x) => x.adaptive_issues && x.adaptive_issues.length)
    if (rv.length) { const u2 = el('ul'); for (const x of rv) for (const i of x.adaptive_issues) u2.append(el('li', { text: x.reviewer + ' · ' + i.config + ' [' + i.severity + ']: ' + i.issue + ' — ' + i.evidence })); det.append(el('p', { text: 'Замечания ревьюеров по адаптиву:' }), u2) }
    if (a.verdict && !a.verdict.pass) { const b = el('button', { text: 'принять исключения для ' + id }); b.addEventListener('click', () => { $('#acmd').textContent = '/visual-design adaptive-accept ' + D.run_id + ' ' + id + ' ' + a.verdict.failing.map((f) => f + '/*').join(',') + ' "<ваши слова: почему это допустимо>"\\n\\nСкопируйте это в чат ведущей сессии.' }); det.append(b) }
  }
}
for (const id2 of ['#scale']) $(id2).addEventListener('change', adaptiveMatrix)
$('#appr').textContent = D.approval ? 'Запрошено одобрение: ' + D.approval.concept + '@v' + D.approval.version + (D.approval.approval_id ? ' (' + D.approval.approval_id + ')' : '') : 'Одобрения нет'
for (const id of ['#state', '#render', '#scale']) $(id).addEventListener('change', () => { render(); findings(); tournament() })
$('#sev').addEventListener('change', findings)
render(); findings(); scores(); refines(); pick(); tournament(); adaptiveMatrix()
</script></body></html>
`
}
