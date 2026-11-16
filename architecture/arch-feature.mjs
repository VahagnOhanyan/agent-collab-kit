// Feature lifecycle — one feature's documentation package and the stages it goes through (skills/feature-lifecycle).
//
//   <features.dir>/<id>/feature.json   the card: stage, size, impacts, links, open questions, discrepancies, the last
//                                      reconciliation of the documents with the code. The only file here an agent edits
//                                      by hand is the card's content fields; `stage` and `synced` are the engine's
//   <features.dir>/<id>/history.jsonl  append-only: every stage change, reconciliation, export, handoff, note
//   <features.dir>/<id>/evidence/      immutable exports of what verified the feature, with the fingerprints they hold for
//   <features.dir>/<id>/handoffs/      one file per session, never overwritten — parallel sessions do not collide
//   <features.dir>/<id>/README.md      rendered from the card, never edited
//
// The card owns only what nobody else owns. Rules and use cases are the specification's (arch-spec.mjs, docs/spec/<id>.json),
// the architecture is the design protocol's (arch-design.mjs — the card names its designs), and a use case's tick is the
// pipeline's record. A stage is entered only when the checks of every stage up to it pass, worked out each time from those
// owners; going back is always allowed and needs a reason.
//
// Reconciled means a fingerprint, not a commit: the content of the feature's code (tracked, untracked, deleted) and of its
// documents when the reconciliation was made. A rebase that keeps the bytes keeps it fresh; any change to them makes it stale.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { acquire, ArchError, DEFAULT_CONFIG, git, globToRegex, locate, open as openPipeline } from './arch-lib.mjs'
import * as spec from './arch-spec.mjs'
import * as design from './arch-design.mjs'

const fail = (message, code = 65) => {
  throw new ArchError(message, code)
}
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex')
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v)
const text = (v) => typeof v === 'string' && v.trim().length > 0
const plainPath = (p) => typeof p === 'string' && p && !p.startsWith('/') && !p.startsWith('./') && !p.includes('\\') && !p.split('/').some((part) => part === '..' || part === '.' || part === '')
const pathspecs = (paths) => paths.map((p) => (/[*?]/.test(p) ? `:(glob)${p}` : p))
const nowIso = () => new Date().toISOString()

export const STAGES = Object.freeze(['discovery', 'spec', 'architecture', 'design', 'planning', 'implementation', 'verification', 'sync', 'done'])
export const SIZES = Object.freeze(['light', 'full'])
const ARCH_IMPACTS = Object.freeze(['LOW', 'MEDIUM', 'HIGH'])
const UX_IMPACTS = Object.freeze(['NONE', 'LOW', 'MEDIUM', 'HIGH'])
const QUESTION_STATUSES = Object.freeze(['open', 'answered', 'dropped'])
const DISCREPANCY_STATUSES = Object.freeze(['open', 'resolved', 'accepted'])
const ID = /^[a-z0-9][a-z0-9-]{0,47}$/

// ---------- context ----------

// The files are the CURRENT worktree's — a feature worked on in a worktree reads and writes that worktree's package. The
// pipeline (ticks, config) is optional: without it the specification's defaults hold and no use case is ticked.
export function open(cwd) {
  const top = git(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true })
  if (top.code !== 0) fail(`${cwd} is not inside a git repository`, 66)
  const where = locate(cwd)
  let config = structuredClone(DEFAULT_CONFIG)
  let state = { verifications: {}, verification_failures: {}, sources: {} }
  let pipeline = false
  if (fs.existsSync(path.join(where.stateDir, 'state.json'))) {
    const p = openPipeline(cwd)
    config = p.config
    state = p.state
    pipeline = true
  }
  const lockDir = path.join(path.dirname(where.stateDir), 'feature-lifecycle')
  return { cwd, tree: top.out, root: top.out, stateDir: where.stateDir, lockDir, config, state, pipeline }
}

const featuresDir = (ctx) => path.join(ctx.tree, ctx.config.features?.dir || 'docs/features')
const packageDir = (ctx, id) => path.join(featuresDir(ctx), id)
const cardFile = (ctx, id) => path.join(packageDir(ctx, id), 'feature.json')
const specFile = (ctx, id) => path.join(ctx.tree, ctx.config.spec.dir, `${id}.json`)
const rel = (ctx, file) => path.relative(ctx.tree, file)

// ---------- the card ----------

export function validateCard(ctx, data, id) {
  const at = `feature ${id}`
  if (!ID.test(id)) fail(`${at}: a feature id is lower-case letters, digits and dashes — the same id as its specification`, 64)
  if (!isObject(data)) fail(`${at}: the card is one JSON object`, 64)
  if (data.feature !== id) fail(`${at}: "feature" must be '${id}', the folder's own name`, 64)
  if (!text(data.title)) fail(`${at}: "title" is required`, 64)
  if (!SIZES.includes(data.size)) fail(`${at}: "size" is one of ${SIZES.join(', ')}`, 64)
  if (!STAGES.includes(data.stage)) fail(`${at}: "stage" is one of ${STAGES.join(', ')}`, 64)
  if (!ARCH_IMPACTS.includes(data.arch_impact)) fail(`${at}: "arch_impact" is one of ${ARCH_IMPACTS.join(', ')} — what the work does to the architecture (design classify computes its floor)`, 64)
  if (!UX_IMPACTS.includes(data.ux_impact)) fail(`${at}: "ux_impact" is one of ${UX_IMPACTS.join(', ')}`, 64)
  for (const key of ['designs', 'decisions', 'questions', 'discrepancies']) if (data[key] !== undefined && !Array.isArray(data[key])) fail(`${at}: "${key}" is a list`, 64)
  for (const d of data.designs || []) if (typeof d !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(d)) fail(`${at}: design id '${d}' is not an id of the design protocol`, 64)
  for (const d of data.decisions || []) if (!plainPath(d)) fail(`${at}: decision '${d}' is a path inside the repository`, 64)
  if (data.docs !== undefined && !isObject(data.docs)) fail(`${at}: "docs" is { architecture?, ux?, plan? }`, 64)
  for (const [key, value] of Object.entries(data.docs || {})) {
    if (!['architecture', 'ux', 'plan'].includes(key)) fail(`${at}: docs.${key} — the documents are architecture, ux and plan`, 64)
    const na = isObject(value) && text(value.not_applicable) && Object.keys(value).length === 1
    if (!plainPath(value) && !na) fail(`${at}: docs.${key} is a path inside the repository, or { "not_applicable": "<why>" }`, 64)
  }
  const seen = new Set()
  for (const q of data.questions || []) {
    if (!isObject(q) || !new RegExp(`^${id}-Q\\d+$`).test(q.id || '')) fail(`${at}: question id '${q?.id}' must be ${id}-Q<number>`, 64)
    if (seen.has(q.id)) fail(`${at}: ${q.id} is there twice`, 64)
    seen.add(q.id)
    if (!text(q.text)) fail(`${at}: ${q.id} asks nothing`, 64)
    if (!QUESTION_STATUSES.includes(q.status)) fail(`${at}: ${q.id}: status is one of ${QUESTION_STATUSES.join(', ')}`, 64)
    // A product question is answered by somebody, and the answer is not the agent's invention: name who decided.
    if (q.status === 'answered' && !(text(q.answer) && text(q.decided_by))) fail(`${at}: ${q.id} is answered — give "answer" and "decided_by" (who decided, when, where: "owner, 2026-11-15, chat")`, 64)
    if (q.status === 'dropped' && !(text(q.reason) && text(q.decided_by))) fail(`${at}: ${q.id} is dropped — give "reason" and "decided_by"`, 64)
  }
  for (const d of data.discrepancies || []) {
    if (!isObject(d) || !new RegExp(`^${id}-D\\d+$`).test(d.id || '')) fail(`${at}: discrepancy id '${d?.id}' must be ${id}-D<number>`, 64)
    if (seen.has(d.id)) fail(`${at}: ${d.id} is there twice`, 64)
    seen.add(d.id)
    if (!text(d.text)) fail(`${at}: ${d.id} says nothing`, 64)
    if (!DISCREPANCY_STATUSES.includes(d.status)) fail(`${at}: ${d.id}: status is one of ${DISCREPANCY_STATUSES.join(', ')}`, 64)
    if (d.status === 'resolved' && !text(d.resolution)) fail(`${at}: ${d.id} is resolved — say how ("resolution")`, 64)
    // Accepting that the code and a requirement disagree is the owner's decision, never the lead's alone.
    if (d.status === 'accepted' && !(text(d.resolution) && text(d.decided_by))) fail(`${at}: ${d.id} is accepted — give "resolution" and "decided_by"`, 64)
  }
  if (data.synced !== undefined && !(isObject(data.synced) && text(data.synced.code) && text(data.synced.docs))) fail(`${at}: "synced" is written by \`feature synced\` only`, 64)
  return data
}

export function readCard(ctx, id) {
  const file = cardFile(ctx, id)
  if (!fs.existsSync(file)) fail(`there is no ${rel(ctx, file)} — start with \`feature new ${id}\``, 66)
  let data
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    fail(`${rel(ctx, file)} is not valid JSON: ${e.message}`, 64)
  }
  return validateCard(ctx, data, id)
}

export function listFeatures(ctx) {
  const dir = featuresDir(ctx)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((name) => fs.existsSync(path.join(dir, name, 'feature.json'))).sort()
}

function readSpec(ctx, id) {
  const file = specFile(ctx, id)
  if (!fs.existsSync(file)) return { error: `there is no ${rel(ctx, file)}` }
  try {
    return { data: spec.validateSpec(ctx, JSON.parse(fs.readFileSync(file, 'utf8')), id) }
  } catch (e) {
    return { error: e instanceof ArchError ? e.message : `${rel(ctx, file)} is not valid JSON: ${e.message}` }
  }
}

// ---------- fingerprints ----------

// The feature's code as it stands in this tree: every tracked or untracked (not ignored) file under its paths, by
// the design protocol's file identity (bytes, executable bit, link target), names read NUL-delimited and untrimmed.
// A file that is not there is simply not counted — deleted before or after `git rm`, the tree is the same tree. A
// submodule counts by its checked-out commit and its own uncommitted changes. Independent of commits: it survives a rebase.
export function codeFingerprint(ctx, paths) {
  const files = [...new Set(design.zNames(ctx.tree, ['ls-files', '-z', '-c', '-o', '--exclude-standard', '--', ...pathspecs(paths)]))].sort()
  const h = crypto.createHash('sha256')
  let counted = 0
  for (const f of files) {
    const abs = path.join(ctx.tree, f)
    let id
    try {
      id = fs.lstatSync(abs).isDirectory() ? `gitlink:${git(abs, ['rev-parse', 'HEAD']).out}:${sha256(git(abs, ['status', '--porcelain']).out)}` : design.hashFile(ctx.tree, f)
    } catch {
      id = 'absent'
    }
    if (id === 'absent') continue
    counted++
    h.update(`${f}\0${id}\n`)
  }
  return { hash: h.digest('hex'), files: counted }
}

// The documents a reconciliation vouches for: the specification, every document and decision the card names, and the
// card's own content — answers, reasons, links — without what the engine writes (stage, synced), which would be a circle.
export function docsFingerprint(ctx, card) {
  const files = [specFile(ctx, card.feature), ...Object.values(card.docs || {}).filter((v) => typeof v === 'string').map((p) => path.join(ctx.tree, p)), ...(card.decisions || []).map((p) => path.join(ctx.tree, p))]
  const h = crypto.createHash('sha256')
  for (const f of files) h.update(`${rel(ctx, f)}\0${fs.existsSync(f) ? sha256(fs.readFileSync(f)) : 'missing'}\n`)
  const { stage, synced, ...content } = card
  h.update(JSON.stringify(content))
  return h.digest('hex')
}

const specHash = (ctx, id) => (fs.existsSync(specFile(ctx, id)) ? sha256(fs.readFileSync(specFile(ctx, id))) : null)

// ---------- evidence ----------

const evidenceDir = (ctx, id) => path.join(packageDir(ctx, id), 'evidence')
function latestEvidence(ctx, id) {
  const dir = evidenceDir(ctx, id)
  if (!fs.existsSync(dir)) return null
  let latest = null
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    let data
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
    } catch (e) {
      return { error: `${rel(ctx, path.join(dir, name))} is not valid JSON (${e.message}) — an export is never edited: move it out and export again` }
    }
    if (!isObject(data) || !text(data.at) || !text(data.code_fingerprint) || !Array.isArray(data.usecases)) return { error: `${rel(ctx, path.join(dir, name))} is not an evidence export of this engine` }
    // The latest by its own record, not by its name.
    if (!latest || data.at.localeCompare(latest.at) > 0) latest = { file: path.join(dir, name), ...data }
  }
  return latest
}

// Which records the export stands on: for every live use case, the tick that is there now. An export made before a
// tick (or before a red run took one away) is about other evidence than what stands now.
function verificationsDigest(ctx, s) {
  return sha256(JSON.stringify(liveUsecases(s).map((u) => {
    const v = ctx.state.verifications?.[u.id]
    return [u.id, v ? [v.kind, v.at, v.head, v.def_hash, v.runner_hash || null] : null]
  })))
}

// A use case is live unless every rule it names is planned or deprecated: those are not the product as it is now.
const liveUsecases = (s) => s.usecases.filter((u) => {
  const rules = (u.rules || []).map((r) => s.rules.find((x) => x.id === r)).filter(Boolean)
  return !rules.length || rules.some((r) => spec.ruleState(r) === 'implemented')
})

// ---------- the stages ----------

// The checks of one stage. Each is { stage, check, ok, detail }. Entering a stage needs every check of every stage up
// to it — worked out now, from the owners of the facts, never remembered.
function stageChecks(ctx, card, stage, memo) {
  const out = []
  const add = (check, ok, detail = null) => out.push({ stage, check, ok: Boolean(ok), detail })
  const s = memo.spec ?? (memo.spec = readSpec(ctx, card.feature))
  const docOk = (key) => {
    const v = card.docs?.[key]
    if (isObject(v)) return { ok: true, detail: `not applicable: ${v.not_applicable}` }
    if (typeof v !== 'string') return { ok: false, named: false, detail: `docs.${key} is not named in the card` }
    return fs.existsSync(path.join(ctx.tree, v)) ? { ok: true, detail: v } : { ok: false, detail: `${v} does not exist` }
  }
  // A document the card names must exist whatever the size; a full package must name it.
  const doc = (key, label) => {
    const r = docOk(key)
    if (card.size === 'full' || r.named !== false) add(label, r.ok, r.detail)
  }
  const designs = () => memo.designs ?? (memo.designs = (card.designs || []).map((id) => {
    try {
      // The journal is read again here, as the design protocol does before every decision: a later rejection of the
      // critic or the guardian withdraws what an earlier approval gave. A journal that cannot be read blocks.
      return { id, ctx: design.refresh(design.open(ctx.cwd, id)) }
    } catch (e) {
      return { id, error: e.message }
    }
  }))
  switch (stage) {
    case 'discovery':
      add('card', true, rel(ctx, cardFile(ctx, card.feature)))
      {
        // A package git ignores is documentation on one machine only — the opposite of what it is for. Measured in the
        // first pilot (15.11.2026): a project's `docs/*` ignore rule took the whole package out of git, silently.
        // A file git already tracks is under version control whatever an ignore rule says (it was added on purpose).
        const tracked = (f) => git(ctx.tree, ['ls-files', '--error-unmatch', '--', rel(ctx, f)], { allowFail: true }).code === 0
        const anyEvidenceTracked = git(ctx.tree, ['ls-files', '--', rel(ctx, evidenceDir(ctx, card.feature))], { allowFail: true }).out !== ''
        const probes = [cardFile(ctx, card.feature), path.join(packageDir(ctx, card.feature), 'history.jsonl'), ...(anyEvidenceTracked ? [] : [path.join(evidenceDir(ctx, card.feature), 'x.json')])]
        const ignored = probes.filter((f) => !tracked(f) && git(ctx.tree, ['check-ignore', '-q', '--no-index', rel(ctx, f)], { allowFail: true }).code === 0).map((f) => rel(ctx, f))
        add('package is under version control', !ignored.length, ignored.length ? `git ignores ${ignored.join(', ')} — add an exception (e.g. "!${ctx.config.features?.dir || 'docs/features'}/") to the project's .gitignore` : null)
      }
      for (const d of card.decisions || []) add(`decision ${d}`, fs.existsSync(path.join(ctx.tree, d)), fs.existsSync(path.join(ctx.tree, d)) ? null : `${d} does not exist`)
      break
    case 'spec': {
      add('specification is valid', !s.error, s.error || rel(ctx, specFile(ctx, card.feature)))
      if (s.error) break
      add('specification has rules and use cases', s.data.rules.length && s.data.usecases.length, `${s.data.rules.length} rules, ${s.data.usecases.length} use cases`)
      const covered = new Set(s.data.usecases.flatMap((u) => u.rules || []))
      const bare = s.data.rules.filter((r) => r.kind === 'required' && spec.ruleState(r) !== 'deprecated' && !covered.has(r.id)).map((r) => r.id)
      add('every requirement has a use case', !bare.length, bare.length ? `no use case exercises ${bare.join(', ')}` : null)
      break
    }
    case 'architecture': {
      if (card.arch_impact !== 'LOW') {
        add(`arch_impact ${card.arch_impact} has a design`, (card.designs || []).length, (card.designs || []).length ? card.designs.join(', ') : 'name the design protocol\'s id in "designs" (design classify <id> …)')
        for (const d of designs()) add(`design ${d.id} exists`, !d.error && d.ctx.state, d.error || (d.ctx.state ? `impact ${d.ctx.state.impact}` : `no design '${d.id}' here`))
        const known = designs().filter((d) => !d.error && d.ctx.state)
        if (known.length) {
          // A design of a lower impact, or one about other code, does not carry this feature's architecture.
          const rank = (i) => ARCH_IMPACTS.indexOf(i)
          const top = known.reduce((m, d) => Math.max(m, rank(d.ctx.state.impact)), -1)
          add(`a design is at least ${card.arch_impact}`, top >= rank(card.arch_impact), `designs: ${known.map((d) => `${d.id} ${d.ctx.state.impact}`).join(', ')}`)
          const paths = s.data?.paths || []
          const outside = known.filter((d) => !overlaps(d.ctx.state.files || [], paths)).map((d) => d.id)
          add('the designs are about this feature\'s code', !outside.length, outside.length ? `${outside.join(', ')}: none of its files is under the specification's paths (${paths.join(', ')})` : null)
        }
      }
      doc('architecture', 'architecture document')
      break
    }
    case 'design':
      if (card.ux_impact !== 'NONE' || card.docs?.ux !== undefined) {
        const r = docOk('ux')
        add(card.ux_impact !== 'NONE' ? `ux_impact ${card.ux_impact} has a UX document` : 'UX document', r.ok, r.detail)
      }
      break
    case 'planning':
      if (card.arch_impact !== 'LOW') for (const d of designs()) {
        if (d.error || !d.ctx.state) continue // reported at architecture
        const e = design.eligibility(d.ctx)
        add(`design ${d.id} admits implementation`, e.ok, e.ok ? `stage ${e.stage}` : e.reason)
      }
      doc('plan', 'plan document')
      break
    case 'implementation': {
      const open = (card.questions || []).filter((q) => q.status === 'open').map((q) => q.id)
      add('no open questions', !open.length, open.length ? `${open.join(', ')} — the owner answers; requirements are not invented` : null)
      break
    }
    case 'verification': {
      if (s.error) break
      const planned = s.data.rules.filter((r) => spec.ruleState(r) === 'planned' && !text(r.deferred)).map((r) => r.id)
      add('no planned rule left without a reason', !planned.length, planned.length ? `${planned.join(', ')}: implement (state implemented, with evidence), deprecate, or give "deferred"` : null)
      const unconfirmed = s.data.rules.filter((r) => r.kind === 'required' && spec.ruleState(r) === 'implemented' && r.confirmed_by === 'none').map((r) => r.id)
      add('every implemented requirement is found in the code', !unconfirmed.length, unconfirmed.length ? `${unconfirmed.join(', ')} confirmed_by none` : null)
      break
    }
    case 'sync': {
      const open = (card.discrepancies || []).filter((d) => d.status === 'open').map((d) => d.id)
      add('no open discrepancies', !open.length, open.length ? open.join(', ') : null)
      if (s.error) break
      const pending = liveUsecases(s.data).map((u) => ({ id: u.id, ...spec.usecaseStatus(ctx, s.data, u) })).filter((u) => !['tested', 'manual'].includes(u.status))
      add('every live use case is verified', !pending.length, pending.length ? pending.map((u) => `${u.id} ${u.status}${u.why ? ` (${u.why})` : ''}`).join('; ') : null)
      const ev = latestEvidence(ctx, card.feature)
      const code = memo.code ?? (memo.code = codeFingerprint(ctx, s.data.paths).hash)
      const fresh = ev && !ev.error && ev.code_fingerprint === code && ev.spec_sha256 === specHash(ctx, card.feature) && ev.verifications_digest === verificationsDigest(ctx, s.data) && ev.usecases.filter((u) => u.live).every((u) => ['tested', 'manual'].includes(u.status))
      add('verification evidence exported for this code', fresh, !ev ? 'no export yet: feature evidence <id>' : ev.error ? ev.error : fresh ? rel(ctx, ev.file) : `${rel(ctx, ev.file)} is about other code, another specification or other ticks, or records a use case unverified — export again`)
      break
    }
    case 'done': {
      if (s.error) break
      const code = memo.code ?? (memo.code = codeFingerprint(ctx, s.data.paths).hash)
      const fresh = card.synced && card.synced.code === code && card.synced.docs === docsFingerprint(ctx, card)
      add('documents reconciled with this code', fresh, !card.synced ? 'never reconciled: feature synced <id>' : fresh ? `on ${card.synced.head?.slice(0, 8)} at ${card.synced.at}` : 'the code or the documents changed since the reconciliation')
      if (card.arch_impact !== 'LOW') for (const d of designs()) {
        if (d.error || !d.ctx.state) continue
        const problem = design.completionProblem(d.ctx)
        add(`design ${d.id} is complete`, !problem, problem)
      }
      break
    }
  }
  return out
}

// Every check of every stage up to `target` (inclusive), from discovery on.
export function checks(ctx, card, target) {
  const memo = {}
  return STAGES.slice(0, STAGES.indexOf(target) + 1).flatMap((stage) => stageChecks(ctx, card, stage, memo))
}

// Do two lists of paths or globs reach any common file? Each is cut to its literal folder; two folders overlap when
// one contains the other, and a glob is also matched against the other side's literal paths.
function overlaps(a, b) {
  const stem = (p) => p.split('/').filter((part, i, all) => !/[*?[]/.test(all.slice(0, i + 1).join('/'))).join('/')
  return a.some((x) => b.some((y) => {
    const sx = stem(x)
    const sy = stem(y)
    return sx === sy || sx.startsWith(`${sy}/`) || sy.startsWith(`${sx}/`) || !sx || !sy || globToRegex(y).test(x) || globToRegex(x).test(y)
  }))
}

const nextStage = (stage) => STAGES[Math.min(STAGES.indexOf(stage) + 1, STAGES.length - 1)]

export function check(ctx, id, { target } = {}) {
  const card = readCard(ctx, id)
  const to = target || nextStage(card.stage)
  if (!STAGES.includes(to)) fail(`--for is one of ${STAGES.join(', ')}`, 64)
  const list = checks(ctx, card, to)
  return { feature: id, stage: card.stage, for: to, ok: list.every((c) => c.ok), failed: list.filter((c) => !c.ok), checks: list }
}

// ---------- writes: one writer at a time, read again under the lock, written whole ----------

function withCard(ctx, id, fn) {
  fs.mkdirSync(ctx.lockDir, { recursive: true })
  const release = acquire(path.join(ctx.lockDir, `${id}.lock`), { waitMs: 15000, info: { feature: id }, busy: (h) => fail(`feature ${id} is being changed by pid ${h.pid} — try again when it ends`, 75) })
  try {
    return fn()
  } finally {
    release()
  }
}
function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, content)
  fs.renameSync(tmp, file)
}
const writeCard = (ctx, card) => writeAtomic(cardFile(ctx, card.feature), JSON.stringify(card, null, 2) + '\n')
const head = (ctx) => git(ctx.tree, ['rev-parse', 'HEAD'], { allowFail: true }).out || null
function appendHistory(ctx, id, event) {
  const file = path.join(packageDir(ctx, id), 'history.jsonl')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, JSON.stringify({ at: nowIso(), head: head(ctx), ...event }) + '\n')
}
const by = (author) => (text(author) ? author.trim() : os.userInfo().username)

export function create(ctx, id, { title, size = 'light', stage = 'discovery', paths, archImpact = 'LOW', uxImpact = 'NONE', author, reason } = {}) {
  if (!ID.test(id || '')) fail('a feature id is lower-case letters, digits and dashes', 64)
  if (fs.existsSync(cardFile(ctx, id))) fail(`${rel(ctx, cardFile(ctx, id))} already exists`, 65)
  const card = validateCard(ctx, { feature: id, title, size, stage, arch_impact: archImpact, ux_impact: uxImpact, designs: [], docs: {}, decisions: [], questions: [], discrepancies: [] }, id)
  const newSpec = !fs.existsSync(specFile(ctx, id))
  if (newSpec) {
    const list = (paths || '').split(',').map((p) => p.trim()).filter(Boolean)
    if (!list.length || !list.every(plainPath)) fail(`there is no ${rel(ctx, specFile(ctx, id))} — give --paths a,b: the feature's code, as paths or globs inside the repository`, 64)
    spec.validateSpec(ctx, { feature: id, title, paths: list, rules: [], usecases: [] }, id)
  }
  // An existing feature can be adopted at a later stage — through the same checks as everybody else.
  if (stage !== 'discovery') {
    if (newSpec) fail(`a feature adopted at stage ${stage} needs its specification first (${rel(ctx, specFile(ctx, id))})`, 65)
    if (!text(reason)) fail('--reason is required to adopt a feature past discovery: why it starts there', 64)
    const failed = checks(ctx, card, stage).filter((c) => !c.ok)
    if (failed.length) fail(`cannot adopt ${id} at ${stage}:\n${failed.map((c) => `  ${c.stage} · ${c.check}: ${c.detail || 'fails'}`).join('\n')}`, 65)
  }
  return withCard(ctx, id, () => {
    if (fs.existsSync(cardFile(ctx, id))) fail(`${rel(ctx, cardFile(ctx, id))} already exists`, 65)
    if (newSpec) writeAtomic(specFile(ctx, id), JSON.stringify({ feature: id, title, paths: (paths || '').split(',').map((p) => p.trim()).filter(Boolean), rules: [], usecases: [] }, null, 2) + '\n')
    writeCard(ctx, card)
    appendHistory(ctx, id, { event: 'created', by: by(author), stage, size, ...(stage !== 'discovery' ? { reason } : {}) })
    renderLocked(ctx, id)
    return { feature: id, card: rel(ctx, cardFile(ctx, id)), spec: rel(ctx, specFile(ctx, id)), spec_created: newSpec, stage }
  })
}

export function setStage(ctx, id, to, { reason, author } = {}) {
  if (!STAGES.includes(to)) fail(`stage is one of ${STAGES.join(', ')}`, 64)
  return withCard(ctx, id, () => {
    const card = readCard(ctx, id)
    const from = card.stage
    if (to === from) fail(`${id} is already at ${to}`, 65)
    const back = STAGES.indexOf(to) < STAGES.indexOf(from)
    if (back && !text(reason)) fail(`going back from ${from} to ${to} needs --reason: what was found that sends it back`, 64)
    if (!back) {
      const failed = checks(ctx, card, to).filter((c) => !c.ok)
      if (failed.length) fail(`${id} cannot enter ${to}:\n${failed.map((c) => `  ${c.stage} · ${c.check}: ${c.detail || 'fails'}`).join('\n')}`, 65)
    }
    card.stage = to
    writeCard(ctx, card)
    appendHistory(ctx, id, { event: back ? 'back' : 'stage', by: by(author), from, to, ...(reason ? { reason } : {}) })
    renderLocked(ctx, id)
    return { feature: id, from, to, back }
  })
}

// The documents were read against the code and say what it does: recorded as the fingerprints of both, after the
// checks of the sync stage pass (the freshness of an earlier reconciliation is not one of them — this is what renews it).
export function reconcile(ctx, id, { author } = {}) {
  return withCard(ctx, id, () => {
    const card = readCard(ctx, id)
    const failed = checks(ctx, card, 'sync').filter((c) => !c.ok)
    if (failed.length) fail(`${id} cannot be called reconciled:\n${failed.map((c) => `  ${c.stage} · ${c.check}: ${c.detail || 'fails'}`).join('\n')}`, 65)
    const s = readSpec(ctx, id).data
    card.synced = { code: codeFingerprint(ctx, s.paths).hash, docs: docsFingerprint(ctx, card), head: head(ctx), at: nowIso(), by: by(author) }
    writeCard(ctx, card)
    appendHistory(ctx, id, { event: 'synced', by: by(author), code: card.synced.code.slice(0, 12), docs: card.synced.docs.slice(0, 12) })
    renderLocked(ctx, id)
    return { feature: id, synced: card.synced }
  })
}

// What verified the feature, copied out of the pipeline's private state into the repository, never rewritten. Whether
// it still applies is worked out on reading, from the fingerprints it carries.
export function exportEvidence(ctx, id, { author } = {}) {
  if (!ctx.pipeline) fail('the use case ticks live in the architecture pipeline of this repository, and it has none — `arch.mjs init` first', 66)
  return withCard(ctx, id, () => {
    readCard(ctx, id)
    const s = readSpec(ctx, id)
    if (s.error) fail(s.error, 64)
    const code = codeFingerprint(ctx, s.data.paths)
    const live = new Set(liveUsecases(s.data).map((u) => u.id))
    const usecases = s.data.usecases.map((u) => {
      const st = spec.usecaseStatus(ctx, s.data, u)
      const v = ctx.state.verifications?.[u.id]
      const runner = u.test ? ctx.config.spec.runners[u.test.runner] : null
      const failure = ctx.state.verification_failures?.[u.id]
      // The command that RAN (recorded with the tick), not the one the config would run today. Paths are relative to
      // the pipeline's state directory: an export in git names no machine.
      return { id: u.id, title: u.title, live: live.has(u.id), rules: u.rules || [], status: st.status, why: st.why || null, kind: v?.kind || null, verified_at: v?.at || null, verified_head: v?.head || null, note: v?.note || null, command: v?.argv ? v.argv.join(' ') : null, configured_command: runner ? [...runner.argv, ...u.test.args].join(' ') : null, log: v?.log ? path.relative(ctx.stateDir, v.log) : null, last_failure: failure ? { at: failure.at, head: failure.head, why: failure.why, log: failure.log ? path.relative(ctx.stateDir, failure.log) : null } : null }
    })
    const at = nowIso()
    const record = { feature: id, at, by: by(author), head: head(ctx), code_fingerprint: code.hash, code_files: code.files, spec_sha256: specHash(ctx, id), verifications_digest: verificationsDigest(ctx, s.data), usecases }
    // Named by its moment and its own content: a second export of the same code (after a tick, after a spec change)
    // is a second file, and an existing one is never written over.
    const file = path.join(evidenceDir(ctx, id), `${at.replace(/[:.]/g, '-')}-${sha256(JSON.stringify(record)).slice(0, 8)}.json`)
    if (fs.existsSync(file)) fail(`${rel(ctx, file)} already exists`, 65)
    writeAtomic(file, JSON.stringify(record, null, 2) + '\n')
    appendHistory(ctx, id, { event: 'evidence', by: by(author), file: rel(ctx, file), verified: usecases.filter((u) => ['tested', 'manual'].includes(u.status)).length, of: usecases.length })
    renderLocked(ctx, id)
    return { feature: id, file: rel(ctx, file), usecases: usecases.map((u) => `${u.id} ${u.status}`) }
  })
}

// Documents that say a finished feature is something its code no longer is. Only a feature at `done` can be out of
// sync: one in progress is expected to differ, and the sync stage is where it is caught.
export function syncCheck(ctx) {
  const features = listFeatures(ctx).map((id) => {
    let card
    try {
      card = readCard(ctx, id)
    } catch (e) {
      return { feature: id, status: 'invalid', blocking: true, detail: e.message }
    }
    const s = readSpec(ctx, id)
    if (s.error) return { feature: id, stage: card.stage, status: 'invalid', blocking: card.stage === 'done', detail: s.error }
    const fresh = card.synced && card.synced.code === codeFingerprint(ctx, s.data.paths).hash && card.synced.docs === docsFingerprint(ctx, card)
    if (card.stage !== 'done') return { feature: id, stage: card.stage, status: fresh ? 'fresh' : card.synced ? 'stale_in_progress' : 'in_progress', blocking: false }
    // Done is held to everything done requires, now — not only to the fingerprints: a question opened since, a tick a
    // red run took away, a design a later rejection withdrew.
    const failed = checks(ctx, card, 'done').filter((c) => !c.ok)
    return { feature: id, stage: card.stage, status: !failed.length ? 'fresh' : fresh ? 'done_broken' : 'stale', blocking: failed.length > 0, detail: failed.length ? `${failed.map((c) => `${c.stage} · ${c.check}: ${c.detail || 'fails'}`).join('; ')} — fix it, reconcile again (feature synced) or send it back (feature stage … --reason)` : null }
  })
  return { ok: features.every((f) => !f.blocking), features }
}

// A session's handoff for this feature: a new file named by the date and the session, never an existing one, so two
// sessions on one day cannot overwrite each other. The engine fills what it knows; the session writes the rest.
export function handoff(ctx, id, { session, author } = {}) {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(session || '')) fail('--session is a short slug of lower-case letters, digits and dashes (who or what this session is: "lead-auth-fix")', 64)
  return withCard(ctx, id, () => {
    const card = readCard(ctx, id)
    const file = path.join(packageDir(ctx, id), 'handoffs', `${nowIso().slice(0, 10)}-${session}.md`)
    if (fs.existsSync(file)) fail(`${rel(ctx, file)} already exists — a handoff is not rewritten; use another --session`, 65)
    const s = readSpec(ctx, id)
    const paths = s.data?.paths || []
    const pkg = rel(ctx, packageDir(ctx, id))
    const branch = git(ctx.tree, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true }).out
    const status = git(ctx.tree, ['status', '--porcelain', '--', ...pathspecs([...paths, pkg, rel(ctx, specFile(ctx, id))])], { allowFail: true }).out
    const commits = git(ctx.tree, ['log', '--oneline', '-10', '--', ...pathspecs([...paths, pkg])], { allowFail: true }).out
    const next = check(ctx, id)
    const historyFile = path.join(packageDir(ctx, id), 'history.jsonl')
    const recent = fs.existsSync(historyFile) ? fs.readFileSync(historyFile, 'utf8').trim().split('\n').slice(-5) : []
    const list = (items, empty = '- нет') => (items.length ? items.join('\n') : empty)
    const md = `# Передача: ${card.title} — ${nowIso().slice(0, 10)}, сессия ${session}

<!-- Создано \`arch.mjs feature handoff\`. Раздел «Состояние» собран движком; остальное пишет сессия. Файл не перезаписывается. -->

## Состояние (собрано движком)

- Функционал: \`${id}\`, стадия **${card.stage}**, размер ${card.size}, arch_impact ${card.arch_impact}, ux_impact ${card.ux_impact}
- Ветка \`${branch}\` = \`${(head(ctx) || '—').slice(0, 10)}\`, автор передачи — ${by(author)}
- Следующая стадия **${next.for}**: ${next.ok ? 'все проверки проходят' : `не проходят ${next.failed.length}:`}
${list(next.failed.map((c) => `  - ${c.stage} · ${c.check}: ${c.detail || 'fails'}`), '')}
- Открытые вопросы:
${list((card.questions || []).filter((q) => q.status === 'open').map((q) => `  - ${q.id}: ${q.text}`), '  - нет')}
- Открытые расхождения:
${list((card.discrepancies || []).filter((d) => d.status === 'open').map((d) => `  - ${d.id}: ${d.text}`), '  - нет')}

Незакоммиченное в коде и документах функционала:
\`\`\`
${status || '(чисто)'}
\`\`\`

Последние коммиты по функционалу:
\`\`\`
${commits || '(нет)'}
\`\`\`

Последние записи истории:
\`\`\`
${recent.join('\n') || '(нет)'}
\`\`\`

## Сделано

<!-- что сделано в этой сессии, с коммитами; что проверено — командой и результатом -->

## Принятые решения

<!-- кто решил и где записано (ADR, вопрос карточки с decided_by) -->

## Вопросы и блокеры

<!-- чего ждём и от кого; что не проверено -->

## Следующие шаги

<!-- по порядку, первым — то, с чего начать следующей сессии -->
`
    // Only its own file: a session in a worktree must not touch the shared history or README — the lead lists
    // handoffs when it renders (they are read from the folder).
    writeAtomic(file, md)
    return { feature: id, file: rel(ctx, file) }
  })
}

export function note(ctx, id, { text: t, author } = {}) {
  if (!text(t)) fail('--text is required', 64)
  return withCard(ctx, id, () => {
    readCard(ctx, id)
    appendHistory(ctx, id, { event: 'note', by: by(author), text: t.trim() })
    return { feature: id, noted: true }
  })
}

export function status(ctx, id) {
  const ids = id ? [id] : listFeatures(ctx)
  const sync = syncCheck(ctx)
  return {
    features_dir: rel(ctx, featuresDir(ctx)),
    pipeline: ctx.pipeline,
    features: ids.map((f) => {
      let card
      try {
        card = readCard(ctx, f)
      } catch (e) {
        return { feature: f, error: e.message }
      }
      const c = check(ctx, f)
      const s = readSpec(ctx, f)
      const counts = s.data ? s.data.usecases.reduce((acc, u) => ((acc[spec.usecaseStatus(ctx, s.data, u).status] = (acc[spec.usecaseStatus(ctx, s.data, u).status] || 0) + 1), acc), {}) : null
      return { feature: f, title: card.title, stage: card.stage, size: card.size, arch_impact: card.arch_impact, ux_impact: card.ux_impact, next: c.for, next_ok: c.ok, next_failed: c.failed.map((x) => `${x.stage} · ${x.check}`), questions_open: (card.questions || []).filter((q) => q.status === 'open').length, discrepancies_open: (card.discrepancies || []).filter((d) => d.status === 'open').length, usecases: counts, sync: sync.features.find((x) => x.feature === f)?.status || null }
    })
  }
}

// The readable card. Rendered by the commands that change the package and by `feature render`; `status` and `check` only read.
export const render = (ctx, id) => withCard(ctx, id, () => renderLocked(ctx, id))
function renderLocked(ctx, id) {
  const card = readCard(ctx, id)
  const s = readSpec(ctx, id)
  const pkg = packageDir(ctx, id)
  const files = (sub) => (fs.existsSync(path.join(pkg, sub)) ? fs.readdirSync(path.join(pkg, sub)).filter((n) => !n.startsWith('.')).sort() : [])
  const historyFile = path.join(pkg, 'history.jsonl')
  const history = fs.existsSync(historyFile) ? fs.readFileSync(historyFile, 'utf8').trim().split('\n').filter(Boolean).slice(-10).map((l) => JSON.parse(l)) : []
  const specRel = path.relative(pkg, specFile(ctx, id)).replace(/\.json$/, '.md')
  const link = (p) => `[${p}](${path.relative(pkg, path.join(ctx.tree, p))})`
  const doc = (key, label) => {
    const v = card.docs?.[key]
    return `- ${label}: ${typeof v === 'string' ? link(v) : isObject(v) ? `не нужен — ${v.not_applicable}` : '—'}`
  }
  const lines = [
    `# ${card.title}`, '',
    `<!-- Сгенерировано из feature.json командами \`arch.mjs feature …\`. Править feature.json, не этот файл. -->`, '',
    `**Стадия:** ${STAGES.map((st) => (st === card.stage ? `**${st}**` : st)).join(' → ')}`, '',
    `Размер пакета: ${card.size} · arch_impact: ${card.arch_impact} · ux_impact: ${card.ux_impact}`, '',
    '## Документы', '',
    `- Спецификация: [${path.basename(specRel)}](${specRel})${s.error ? ` — ⚠️ ${s.error}` : ` — ${s.data.rules.length} правил, ${s.data.usecases.length} сценариев`}`,
    doc('architecture', 'Архитектура'), doc('ux', 'UX'), doc('plan', 'План'),
    `- Проекты архитектуры (design): ${(card.designs || []).length ? card.designs.map((d) => `\`${d}\``).join(', ') : '—'}`,
    `- Решения: ${(card.decisions || []).length ? card.decisions.map(link).join(', ') : '—'}`, '',
    '## Вопросы', ''
  ]
  if (!(card.questions || []).length) lines.push('Нет.', '')
  for (const q of card.questions || []) lines.push(`- **${q.id}** (${q.status}) — ${q.text.trim()}${q.status === 'answered' ? `\n  - ответ: ${q.answer.trim()} — ${q.decided_by}` : q.status === 'dropped' ? `\n  - снят: ${q.reason.trim()} — ${q.decided_by}` : ''}`)
  lines.push('', '## Расхождения кода и требований', '')
  if (!(card.discrepancies || []).length) lines.push('Нет.', '')
  for (const d of card.discrepancies || []) lines.push(`- **${d.id}** (${d.status}) — ${d.text.trim()}${d.resolution ? `\n  - ${d.resolution.trim()}${d.decided_by ? ` — ${d.decided_by}` : ''}` : ''}`)
  lines.push('', '## Сверка и свидетельства', '', card.synced ? `Документы сверены с кодом ${card.synced.at} на \`${(card.synced.head || '').slice(0, 10)}\` (${card.synced.by}). Свежесть — \`arch.mjs feature sync-check\`.` : 'Документы с кодом ещё не сверялись.', '')
  for (const f of files('evidence')) lines.push(`- [evidence/${f}](evidence/${f})`)
  lines.push('', '## Передачи', '')
  if (!files('handoffs').length) lines.push('Нет.')
  for (const f of files('handoffs')) lines.push(`- [handoffs/${f}](handoffs/${f})`)
  lines.push('', '## Последние события', '')
  if (!history.length) lines.push('Нет.')
  for (const h of history) lines.push(`- ${h.at.slice(0, 16).replace('T', ' ')} · ${h.event}${h.from ? ` ${h.from} → ${h.to}` : h.stage ? ` (${h.stage})` : ''}${h.reason ? ` — ${h.reason}` : h.text ? ` — ${h.text}` : ''} · ${h.by || ''}`)
  const md = lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
  const file = path.join(pkg, 'README.md')
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== md) writeAtomic(file, md)
  return { feature: id, readme: rel(ctx, file) }
}
