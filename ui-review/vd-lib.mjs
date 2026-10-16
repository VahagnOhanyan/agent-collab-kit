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
  { id: 'approval', needs: ['review'], gate: 'approval' },
  { id: 'spec', needs: ['approval'], outputs: ['spec.json'], schema: { 'spec.json': 'spec.schema.json' }, gate: 'approval' },
  { id: 'implement', needs: ['spec'], gate: 'approval' },
  { id: 'validate', needs: ['implement'], outputs: ['validate.json'], schema: { 'validate.json': 'validate.schema.json' } },
  { id: 'report', needs: ['validate'], outputs: ['report.md'] }
])

export const STAGE_IDS = STAGES.map((s) => s.id)
export const STATUSES = Object.freeze(['pending', 'running', 'done', 'failed', 'skipped'])
export const MAX_VALIDATE_ATTEMPTS = 3

export class VdError extends Error {
  constructor(message, code = 65) {
    super(message)
    this.code = code
  }
}

// ---------- state ----------

export function newState({ runId, screen, now = new Date() }) {
  const at = now.toISOString()
  const stages = {}
  for (const s of STAGES) stages[s.id] = { status: 'pending', at: null, note: null, attempts: 0 }
  return { schema_version: SCHEMA_VERSION, run_id: runId, screen, created_at: at, updated_at: at, cancelled: null, approval: null, stages, history: [] }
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
  const stage = STAGES.find((s) => s.id === stageId)
  if (!stage) return `unknown stage '${stageId}' (stages: ${STAGE_IDS.join(', ')})`
  if (!STATUSES.includes(status)) return `unknown status '${status}' (${STATUSES.join(', ')})`
  if (state.cancelled) return `run cancelled at ${state.cancelled.at}: ${state.cancelled.reason}`
  if (status === 'pending') return null
  if (status === 'running' || status === 'done') {
    const missing = stage.needs.filter((n) => state.stages[n].status !== 'done' && state.stages[n].status !== 'skipped')
    if (missing.length) return `stage '${stageId}' needs ${missing.join(', ')} done first`
  }
  // Validation is not optional once something was implemented: skipping it would make `report` reachable
  // without ever comparing the result with the approved concept.
  if (status === 'skipped' && (stage.gate === 'approval' || stageId === 'capture' || stageId === 'validate')) return `stage '${stageId}' cannot be skipped`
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
      const a = state.approval
      if (!a || spec.concept_id !== a.concept || spec.concept_version !== a.version) {
        return `spec.json is for concept ${spec.concept_id}@v${spec.concept_version}, the approval is for ${a ? `${a.concept}@v${a.version}` : 'nothing'}`
      }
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
    const idx = STAGE_IDS.indexOf(stageId)
    for (const later of STAGE_IDS.slice(idx + 1)) {
      if (state.stages[later].status === 'done' || state.stages[later].status === 'running') {
        state.stages[later].status = 'pending'
        state.stages[later].note = `re-opened because ${stageId} re-ran`
      }
    }
    // Re-running anything up to and including the concepts invalidates the approval: it was for other pixels.
    if (idx <= STAGE_IDS.indexOf('review') && state.approval) {
      state.history.push({ at: s.at, stage: 'approval', status: 'pending', note: `approval of ${state.approval.concept}@v${state.approval.version} dropped: ${stageId} re-ran` })
      state.approval = null
    }
  }
  return state
}

// The first stage that is not done or skipped — where `resume` continues.
export function nextStage(state) {
  if (state.cancelled) return null
  for (const id of STAGE_IDS) {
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
  return [concept.codex_image, concept.html, concept.html_image, concept.merge_spec]
    .filter((f) => typeof f === 'string' && f.length)
    .map((f) => (path.isAbsolute(f) ? f : path.join(runDir, f)))
}

// The words the owner read next to the pixels. Dropping a behaviour change after the grant must close
// the gate just like redrawing the image does.
const conceptWords = (c) => JSON.stringify([c.id, c.name, c.direction, c.changes || [], c.preserved || [], c.behaviour_changes || []])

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

// The approval request text. It is the collab approval's action summary verbatim — the journal
// fingerprints the action, so the text recorded here and the text the owner approved must be equal.
export function approvalSummary(state, concept, fingerprint) {
  return `visual-design: implement concept ${concept.id}@v${concept.version} (${concept.name}) of run ${state.run_id} — artifacts sha256:${fingerprint.slice(0, 16)}`
}

export function recordApprovalRequest(state, runDir, conceptId, { now = new Date() } = {}) {
  const concepts = readConcepts(runDir)
  const concept = concepts.concepts.find((c) => c.id === conceptId)
  if (!concept) throw new VdError(`no concept '${conceptId}' in concepts.json (have: ${concepts.concepts.map((c) => c.id).join(', ')})`, 64)
  if (state.stages.review.status !== 'done') throw new VdError('the review stage (preview.html shown to the owner) is not done yet')
  const fingerprint = conceptFingerprint(runDir, concept)
  state.approval = {
    concept: concept.id,
    version: concept.version,
    fingerprint,
    summary: approvalSummary(state, concept, fingerprint),
    approval_id: null,
    requested_at: now.toISOString()
  }
  return state.approval
}

// Is the gate open? Reads the collab approval record and re-fingerprints the concept on disk.
//
// What was approved is the granted record's text, and only that: the request recorded in state.json is
// an editable file, so every value from it is re-derived from disk and the summary is rebuilt from the
// concept and fingerprint as they are NOW. Editing state.json (another concept, a refreshed fingerprint)
// yields a summary the owner never approved.
//
// Not covered here: who wrote the approval record. Only the owner can grant through collab, but the
// journal is files in the tree and collab is not a security boundary (docs/tooling/collab.md) — a
// process that writes .collab/approvals/ directly is outside what this check can see.
export function checkApproval(state, runDir, approvalsDir) {
  const a = state.approval
  if (!a) return { ok: false, reason: 'no approval requested for this run (vd.mjs approval-request <run> <concept>)' }
  if (!a.approval_id) return { ok: false, reason: 'the approval request is not linked to a collab approval yet (vd.mjs approval-link <run> <apr_id>)' }
  const file = path.join(approvalsDir, `${a.approval_id}.json`)
  if (!fs.existsSync(file)) return { ok: false, reason: `collab approval ${a.approval_id} not found in ${approvalsDir}` }
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (rec.status !== 'granted') return { ok: false, reason: `collab approval ${a.approval_id} is '${rec.status}', not 'granted'` }
  const summary = rec.action && typeof rec.action === 'object' ? rec.action.summary : rec.action
  if (summary !== a.summary) return { ok: false, reason: `collab approval ${a.approval_id} approves a different action: '${summary}'` }
  let concepts
  try {
    concepts = readConcepts(runDir)
  } catch (e) {
    return { ok: false, reason: e.message }
  }
  const concept = concepts.concepts.find((c) => c.id === a.concept)
  if (!concept) return { ok: false, reason: `approved concept ${a.concept} is no longer in concepts.json` }
  if (concept.version !== a.version) return { ok: false, reason: `concept ${a.concept} is now v${concept.version}, the owner approved v${a.version}` }
  let fp
  try {
    fp = conceptFingerprint(runDir, concept)
  } catch (e) {
    return { ok: false, reason: e.message }
  }
  if (fp !== a.fingerprint) return { ok: false, reason: `concept ${a.concept} artifacts changed after the approval request (fingerprint mismatch)` }
  if (summary !== approvalSummary(state, concept, fp)) {
    return { ok: false, reason: `the granted action does not describe concept ${concept.id}@v${concept.version} as it is on disk (fingerprint mismatch)` }
  }
  return { ok: true, reason: `granted ${a.approval_id} for ${a.concept}@v${a.version}`, resolved_by: rec.resolved_by || null }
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
export function buildPreview(runDir, state, { device = { width: 440, height: 956 }, conceptState = null } = {}) {
  const baselines = matchOutputs(runDir, 'baseline-*.png')
  const afters = matchOutputs(runDir, 'after-*.png')
  const audit = fs.existsSync(path.join(runDir, 'audit.json')) ? JSON.parse(fs.readFileSync(path.join(runDir, 'audit.json'), 'utf8')) : { sources: [], findings: [] }
  const concepts = fs.existsSync(path.join(runDir, 'concepts.json')) ? JSON.parse(fs.readFileSync(path.join(runDir, 'concepts.json'), 'utf8')) : { concepts: [] }
  const evaluate = fs.existsSync(path.join(runDir, 'evaluate.json')) ? JSON.parse(fs.readFileSync(path.join(runDir, 'evaluate.json'), 'utf8')) : null
  const parts = concepts.parts || ['typography', 'color', 'cards', 'sheet', 'overlays', 'motion']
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
      authors: c.authors || {}
    })),
    findings: audit.findings,
    sources: audit.sources,
    scores: evaluate ? evaluate.scores || [] : [],
    recommendation: evaluate ? evaluate.recommendation || null : null,
    parts,
    approval: state.approval,
    concept_state: conceptState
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
  <section><h2>Оценки Codex</h2><div id="scores"></div></section>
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
    const ul = el('ul'); for (const ch of c.changes) ul.append(el('li', { text: ch })); meta.append(ul)
    const auth = Object.entries(c.authors).map(([k, v]) => k + ': ' + v).join(' · ')
    if (auth) meta.append(el('p', { text: 'Авторы: ' + auth }))
    const h = el('h3', { text: c.id + ' — ' + c.name }); h.append(el('span', { class: 'badge', text: 'v' + c.version }))
    if (shown !== kind) h.append(el('span', { class: 'badge', text: shown === 'codex' ? 'картинка Codex' : 'PNG прототипа' }))
    row.append(el('div', { class: 'col' }, h, frame(src, shown === 'html' ? 'html' : 'img'), meta))
  }
  const after = D.afters.find((a) => a.state === st)
  if (after) row.append(el('div', { class: 'col' }, el('h3', { text: 'Реализовано' }), frame(after.file, 'img')))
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
$('#appr').textContent = D.approval ? 'Запрошено одобрение: ' + D.approval.concept + '@v' + D.approval.version + (D.approval.approval_id ? ' (' + D.approval.approval_id + ')' : '') : 'Одобрения нет'
for (const id of ['#state', '#render', '#scale']) $(id).addEventListener('change', () => { render(); findings() })
$('#sev').addEventListener('change', findings)
render(); findings(); scores(); pick()
</script></body></html>
`
}
