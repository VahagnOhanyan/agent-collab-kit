#!/usr/bin/env node
// Visual Design Studio — the state and gate CLI behind skills/visual-design/SKILL.md.
//
// It does not call any model. Every agent stage is run by the lead session through the existing
// scripts (capture.sh, codex.sh, gemini.sh) or its own work; this CLI records what each stage produced,
// refuses transitions whose inputs are missing, merges the per-source audits, builds the preview page,
// and keeps the approval gate: the owner chooses a concept by word, the spec is written for it, and nothing
// past `approval` moves without ONE granted collab approval whose text names that concept's artifact
// fingerprint and spec.json's sha256 — exactly as they are on disk. A revoked grant never opens it again.
//
//   vd.mjs init <screen>                       new run under .ui-review/<screen>/<date>-<n>/ (prints the dir)
//   vd.mjs status [RUN]                        all runs, or one run's stages
//   vd.mjs next RUN                            where a resumed run continues (exit 0; nothing left → "done")
//   vd.mjs mark RUN STAGE running|done|failed|skipped|pending [--note TEXT]
//   vd.mjs cancel RUN REASON
//   vd.mjs merge-audit RUN [--sources codex,gemini,claude]
//   vd.mjs combine RUN part=ID[,part=ID…]      hybrid recipe → merge-H.json (+ consistency warnings)
//   vd.mjs concepts-collect RUN                explore.json + variant-*.png + concept-*.html(.png) → concepts.json
//   vd.mjs refine-accept RUN ID src:N[,src:pN…]|-   accept critics' refinements into concept ID (→ new version after
//                                              concepts-collect); `-` clears. src:N = N-th refinement for ID, src:pN = pick's
//   vd.mjs render-html RUN [ID…]               concept-<ID>.html → concept-<ID>.html.png (headless Chrome)
//   vd.mjs preview RUN                         preview.html
//   vd.mjs choose RUN ID "<owner's words>"     the owner's choice of a concept (no grant); the spec is written for it
//   vd.mjs approval-request RUN                after the spec: records the ONE request (concept + spec), prints its collab action summary
//   vd.mjs approval-link RUN APR_ID            links the collab approval id to the request
//   vd.mjs check-approval RUN                  exit 0 only if the gate is open
//   vd.mjs feedback RUN TEXT                   owner's words, verbatim and dated, into decision.md
//   vd.mjs diff RUN STATE --concept ID [--inventory FILE]   pixel comparison → pixels-<STATE>.json + diff-*.png
//   vd.mjs validate-gate RUN                   exit 0 if validate.json has no blocking mismatch
//   vd.mjs check-json FILE SCHEMA              validate any file against one of the schemas here
//   vd.mjs model REF                           model id for a registry ref (collab models), for the shell scripts
//   vd.mjs approval-revoke RUN REASON          drop the approval before implementation; the apr id goes to the
//                                              revocation journal (VD_REVOCATIONS_FILE, default ~/.agent-collab-kit/vd-revocations.jsonl)
//   vd.mjs policy                              activation policy MANUAL|SUGGEST|AUTO (VD_ACTIVATION, ui-review.json visual_design.activation)
//
// Tournament (vd-tournament.mjs; init with --mode tournament; vendors are launched by tournament.sh):
//   vd.mjs brief RUN --design-brief FILE --device name:WxH [--competitors a,b,c] [--matrix FILE|none --adaptive-waiver WORDS] [--dna FILE] [--chrome FILE] [--assets DIR]   fingerprinted inputs
//                                              (.ui-review/profile.json: {"dna": "<path>", "domains": ["travel"]} adds both to every brief)
//   vd.mjs stage-begin RUN PHASE AGENT --vendor V --model M [--context FILE]   staging dir + prompt (JSON)
//   vd.mjs stage-finish RUN PHASE AGENT [--rc N] [--reason T]   parse, validate, render, seal
//   vd.mjs stage-abort RUN PHASE AGENT REASON · vd.mjs mark-unavailable RUN PHASE AGENT REASON
//   vd.mjs collect RUN PHASE                   move sealed results in (only when every participant finished)
//   vd.mjs matrix RUN [PHASE]                  who reviews whom
//   vd.mjs pick RUN AGENT ROUND                show that competitor's other round (new version)
//   vd.mjs request-round RUN N WORDS           an extra refinement round (2..3), with the owner's words
//   vd.mjs hybrid-request RUN AUTHOR [WORDS]   hybrid from merge-H.json (vd.mjs combine) built by AUTHOR
//   vd.mjs tview RUN                           the tournament read model (JSON)
//   vd.mjs tournament-plan --scope entire-app|<screen>[,…] [--inventory F] [--batch N]   a series + estimate
//   vd.mjs tournament-next|tournament-status SERIES · vd.mjs tournament-cancel SERIES REASON
//   vd.mjs dashboard [--inventory F]           .ui-review/dashboard.html over every run and series
//   vd.mjs consistency [--pending]             approved concepts across screens → .ui-review/consistency.{json,md}
//
// RUN is a run directory or a run id (<screen>/<date>-<n>) under the repo's .ui-review/.
// Env: VD_APPROVALS_DIR (default <repo>/.collab/approvals), VD_CHROME (headless Chrome binary),
//      KIT_MODELS_JSON (default ~/.agent-collab-kit/current/collab/config/models.json), VD_ROOT (default: git top level).
//
// Exit codes: 0 ok · 1 gate closed / check failed · 64 usage · 65 bad data · 66 missing input · 69 tool unavailable.

import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as vd from './vd-lib.mjs'
import * as vt from './vd-tournament.mjs'
import * as board from './vd-board.mjs'
import * as vs from './vd-skills.mjs'
import * as va from './vd-adaptive.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

// Concept HTML is model-written: no file access beyond what a file:// page loads by relative path (images
// of the brief), no fetch/XHR of local files, and no network — every request goes to a dead proxy and no
// host resolves (Codex review 16.10.2026: the earlier --allow-file-access-from-files let a page read local
// files and send them out). Containment beyond this — an OS sandbox — is not provided; see docs/adaptive-ui.md.
const CHROME_ISOLATION = ['--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>', '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking', '--disable-sync', '--no-first-run', '--disable-extensions']

// One headless-Chrome render: the same browser, flags and scale for every concept, whoever wrote it.
function renderHtml(chrome, html, png, { width, height, scale = 3 }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-chrome-'))
  const r = spawnSync(chrome, ['--headless=new', '--disable-gpu', '--hide-scrollbars', ...CHROME_ISOLATION, `--user-data-dir=${profile}`, `--window-size=${width},${height}`, `--force-device-scale-factor=${scale}`, `--screenshot=${png}`, `file://${html}`], { encoding: 'utf8', timeout: 60000 })
  fs.rmSync(profile, { recursive: true, force: true })
  if (r.status !== 0 || !fs.existsSync(png)) throw new vd.VdError(`Chrome failed on ${path.basename(html)}: ${(r.stderr || '').slice(-400)}`, 69)
}

// The Device Matrix read model: configurations, each concept's adaptive verdict and renders, its adaptive
// specification and the reviewers' adaptive issues about it, and the app's simulator checks (baseline/after).
function adaptiveView(dir, tview) {
  const apps = ['baseline', 'after'].map((s) => path.join(dir, `adaptive-${s}.json`)).filter((f) => fs.existsSync(f)).map(readJson)
  let configs = null
  try {
    configs = fs.existsSync(path.join(dir, 'tournament.json')) ? readJson(path.join(dir, 'tournament.json')).matrix : null
  } catch {}
  if (!configs && !apps.length) return null
  if (!configs) configs = va.loadMatrix({ override: path.join(repoRoot(), '.ui-review', 'adaptive-matrix.json') })
  const concepts = {}
  if (fs.existsSync(path.join(dir, 'concepts.json'))) {
    for (const c of readJson(path.join(dir, 'concepts.json')).concepts) {
      if (!c.adaptive_file || !fs.existsSync(path.join(dir, c.adaptive_file))) continue
      const a = readJson(path.join(dir, c.adaptive_file))
      const spec = c.spec_file && fs.existsSync(path.join(dir, c.spec_file)) ? readJson(path.join(dir, c.spec_file)).adaptive || null : null
      const agent = c.source ? c.source.agent : null
      concepts[c.id] = { note: c.adaptive_note, verdict: a.verdict, renders: a.renders, spec, reviews: tview ? tview.reviews.filter((r) => r.author === agent) : [] }
    }
  }
  return { configs: configs.map((c) => ({ id: c.id, label: c.label, width: c.width, height: c.height, capture: c.capture, capture_reason: c.capture_reason || '', mandatory: !!c.mandatory })), concepts, app: apps }
}

// The vision half of the render check: a cheap Claude (registry rung `haiku`, VD_QA_MODEL overrides) looks at
// the drawn PNG and names rendering artifacts only — it does not judge the design. Read-only like every
// tournament launch: Read tool only, no settings, an empty MCP config, no prompts.
function lookForArtifacts(png, { device }) {
  const bin = process.env.VD_CLAUDE || 'claude'
  let model = process.env.VD_QA_MODEL
  if (!model) {
    const file = modelsFile()
    const m = fs.existsSync(file) ? readJson(file).models.find((x) => x.ref === 'haiku') : null
    if (!m) return { skipped: 'no haiku rung in the model registry' }
    model = m.id
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-qa-'))
  try {
    const mcp = path.join(tmp, 'mcp.json')
    fs.writeFileSync(mcp, '{"mcpServers":{}}\n')
    const schema = fs.readFileSync(path.join(here, 'tournament-render-qa.schema.json'), 'utf8')
    const prompt = [
      `Open the image ${png} with the Read tool. It is a mock-up of one iPhone screen (${device.width}×${device.height} pt, drawn at 3x) rendered from HTML by a headless browser.`,
      'List RENDERING ARTIFACTS only — places where the drawing is broken, not design choices you would make differently:',
      '- a piece of UI drawn twice (e.g. a second tab bar or status bar, often from a screenshot used as a background);',
      '- blank or placeholder boxes where content should be (white/grey slabs, empty frames);',
      '- elements detached from where they belong (an avatar floating over a photo, a label far from its control);',
      '- text overlapping other text, text cut off, words run together without a space;',
      '- broken images (icons for a missing image, an image stretched or squashed).',
      'Do NOT list taste, colours, spacing preferences, or a floating tab bar lying over content (that is how iOS draws it).',
      'If the picture is clean, return an empty list. Reply with the JSON object only.'
    ].join('\n')
    const r = spawnSync(bin, ['-p', prompt, '--model', model, '--setting-sources', '', '--tools', 'Read', '--permission-mode', 'manual', '--permission-prompts', 'none', '--strict-mcp-config', '--mcp-config', mcp, '--add-dir', path.dirname(png), '--output-format', 'json', '--json-schema', schema], { encoding: 'utf8', timeout: 300000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
    if (r.status !== 0) return { skipped: `the vision check exited ${r.status}: ${(r.stderr || '').slice(-200)}` }
    const reply = vt.extractReply(r.stdout, 'claude')
    if (!reply || !Array.isArray(reply.defects)) return { skipped: 'the vision check returned no defect list' }
    return { defects: reply.defects.filter((d) => d && typeof d.what === 'string'), model }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// The page's DOM after its scripts ran (the adaptive checker writes its report into it).
function dumpDom(chrome, html, { width, height }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-chrome-'))
  const r = spawnSync(chrome, ['--headless=new', '--disable-gpu', '--hide-scrollbars', ...CHROME_ISOLATION, `--user-data-dir=${profile}`, `--window-size=${width},${height}`, '--virtual-time-budget=4000', '--dump-dom', `file://${html}`], { encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024 })
  fs.rmSync(profile, { recursive: true, force: true })
  return r.stdout || ''
}

function parseDevices(list) {
  return list.map((d) => {
    const m = /^([A-Za-z0-9 ._-]+):(\d+)x(\d+)$/.exec(d)
    if (!m) throw new vd.VdError(`device '${d}' must be name:WIDTHxHEIGHT (points)`, 64)
    return { name: m[1].trim(), width: Number(m[2]), height: Number(m[3]) }
  })
}

function flagAll(args, name) {
  const vals = []
  for (let i = args.indexOf(name); i >= 0; i = args.indexOf(name)) {
    vals.push(args[i + 1])
    args.splice(i, 2)
  }
  return vals
}

function boolFlag(args, name) {
  const i = args.indexOf(name)
  if (i < 0) return false
  args.splice(i, 1)
  return true
}

// The project's ui-review.json (trusted registry): VD_UI_REVIEW_JSON, else `collab project --json`.
function uiReviewConfig() {
  const direct = process.env.VD_UI_REVIEW_JSON
  if (direct) return fs.existsSync(direct) ? readJson(direct) : {}
  const bin = process.env.KIT_COLLAB_BIN || path.join(os.homedir(), '.agent-collab-kit', 'current', 'bin', 'collab')
  if (!fs.existsSync(bin)) return {}
  const r = spawnSync(bin, ['project', '--json'], { encoding: 'utf8', cwd: repoRoot() })
  try {
    const p = JSON.parse(r.stdout)
    const f = path.join(p.registryDir, p.projectId, 'ui-review.json')
    return fs.existsSync(f) ? readJson(f) : {}
  } catch {
    return {}
  }
}

const POLICIES = {
  MANUAL: 'only on an explicit /visual-design command',
  SUGGEST: 'when a task is visual (a screen looks wrong, a redesign, "make it nicer"), offer /visual-design in one line and wait — never start it',
  AUTO: 'start capture + audit (+ concepts after the cost is named and accepted) on its own for visual tasks; implementation still needs the owner\'s collab approval'
}

function repoRoot() {
  if (process.env.VD_ROOT) return path.resolve(process.env.VD_ROOT)
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return process.cwd()
  }
}

function resolveRun(arg) {
  if (!arg) throw new vd.VdError('RUN is required', 64)
  const asDir = path.resolve(arg)
  if (fs.existsSync(path.join(asDir, 'state.json'))) return asDir
  if (/^[a-z0-9][a-z0-9-]*\/\d{4}-\d{2}-\d{2}-\d+$/.test(arg)) {
    const byId = path.join(repoRoot(), '.ui-review', arg)
    if (fs.existsSync(path.join(byId, 'state.json'))) return byId
  }
  throw new vd.VdError(`no visual-design run at '${arg}'`, 66)
}

const approvalsDir = () => process.env.VD_APPROVALS_DIR || path.join(repoRoot(), '.collab', 'approvals')
const out = (s) => process.stdout.write(s.endsWith('\n') ? s : s + '\n')

function flag(args, name) {
  const i = args.indexOf(name)
  if (i < 0) return undefined
  const v = args[i + 1]
  args.splice(i, 2)
  return v
}

function printStatus(dir, state) {
  out(`${state.run_id}  (${dir})${state.cancelled ? `  CANCELLED: ${state.cancelled.reason}` : ''}`)
  for (const id of vd.stageIdsFor(state)) {
    const s = state.stages[id]
    out(`  ${id.padEnd(10)} ${s.status.padEnd(8)}${s.attempts ? ` ×${s.attempts}` : ''}${s.note ? `  — ${s.note}` : ''}`)
  }
  if (state.approval) out(`  approval  ${state.approval.concept}@v${state.approval.version} ${state.approval.approval_id || '(not linked)'}`)
  if (state.choice) out(`  chosen    ${state.choice.concept}@v${state.choice.version} — "${state.choice.words}"`)
}

const HINTS = {
  capture: 'capture.sh <run>/baseline-<state>.png --env … per inventory state (under apple-lock), then mark capture done',
  audit: 'codex.sh audit <run>; gemini.sh audit <run> (if Gemini is in the composition); write audit-claude.json; vd.mjs merge-audit <run>',
  concepts: 'codex.sh concepts <run> (paid: owner consent); write concept-<ID>.html; vd.mjs render-html <run>; vd.mjs concepts-collect <run>',
  review: 'codex.sh evaluate <run>; vd.mjs preview <run>; open preview.html for the owner',
  spec: 'the owner chooses: vd.mjs choose <run> <ID> "<owner\'s words>"; then write spec.json for that concept (spec.schema.json); vd.mjs mark <run> spec done',
  approval: 'vd.mjs approval-request <run> → collab request_user_approval with that exact summary (it names the concept and spec.json; list in details what the spec adds beyond the picture) → vd.mjs approval-link <run> <apr_id> → owner runs collab approve',
  implement: 'implementation plan → collab task with the approval id → edits; vd.mjs check-approval <run> must print open before the first edit',
  validate: 'rebuild, capture after-<state>.png, vd.mjs diff, codex.sh validate, write validate.json, vd.mjs validate-gate',
  report: 'write report.md: what was checked by evidence, what was not'
}

function modelsFile() {
  return process.env.KIT_MODELS_JSON || path.join(os.homedir(), '.agent-collab-kit', 'current', 'collab', 'config', 'models.json')
}

function findChrome() {
  const candidates = [
    process.env.VD_CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/opt/pw-browsers/chromium',
    'google-chrome',
    'chromium'
  ].filter(Boolean)
  for (const c of candidates) {
    if (c.includes('/') ? fs.existsSync(c) : spawnSync('which', [c]).status === 0) return c
  }
  return null
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function main(argv) {
  const [cmd, ...args] = argv
  switch (cmd) {
    case 'init': {
      const mode = flag(args, '--mode') || 'studio'
      const screen = args[0]
      if (!screen) throw new vd.VdError('usage: vd.mjs init <screen> [--mode studio|tournament]', 64)
      if (!['studio', 'tournament'].includes(mode)) throw new vd.VdError(`unknown mode '${mode}'`, 64)
      const { dir, runId } = vd.allocateRunDir(repoRoot(), screen)
      vd.writeState(dir, vd.newState({ runId, screen, mode }))
      out(dir)
      return 0
    }
    case 'status': {
      if (args[0]) {
        const dir = resolveRun(args[0])
        printStatus(dir, vd.readState(dir))
      } else {
        const runs = vd.listRuns(repoRoot())
        if (!runs.length) out('no visual-design runs')
        for (const r of runs) {
          const n = vd.nextStage(r.state)
          out(`${r.state.run_id.padEnd(40)} ${r.state.cancelled ? 'cancelled' : n ? `next: ${n.id} (${n.status})` : 'done'}`)
        }
      }
      return 0
    }
    case 'next': {
      const dir = resolveRun(args[0])
      const state = vd.readState(dir)
      if (state.cancelled) {
        out(`cancelled: ${state.cancelled.reason}`)
        return 0
      }
      const n = vd.nextStage(state)
      if (!n) {
        out('done')
        return 0
      }
      out(`${n.id} (${n.status}${n.attempts ? `, ${n.attempts} attempt(s)` : ''})`)
      out(`  ${HINTS[n.id]}`)
      return 0
    }
    case 'mark': {
      const note = flag(args, '--note') ?? null
      const [run, stage, status] = args
      if (!stage || !status) throw new vd.VdError('usage: vd.mjs mark RUN STAGE STATUS [--note TEXT]', 64)
      const dir = resolveRun(run)
      const state = vd.readState(dir)
      const st = vd.stagesFor(state).find((s) => s.id === stage)
      const approvalCheck = st && st.gate === 'approval' ? vd.checkApproval(state, dir, approvalsDir()) : undefined
      const blocker = vd.transitionBlocker(state, dir, stage, status, { schemaDir: here, approvalCheck })
      if (blocker) {
        out(`refused: ${blocker}`)
        return 1
      }
      vd.applyTransition(state, stage, status, { note })
      vd.writeState(dir, state)
      out(`${stage} → ${status}`)
      return 0
    }
    case 'cancel': {
      const dir = resolveRun(args[0])
      const reason = args.slice(1).join(' ') || 'no reason given'
      const state = vd.readState(dir)
      state.cancelled = { at: new Date().toISOString(), reason }
      state.history.push({ at: state.cancelled.at, stage: null, status: 'cancelled', note: reason })
      vd.writeState(dir, state)
      out(`cancelled ${state.run_id}`)
      return 0
    }
    case 'merge-audit': {
      const sources = (flag(args, '--sources') || 'codex,gemini,claude').split(',').filter(Boolean)
      const dir = resolveRun(args[0])
      const state = vd.readState(dir)
      const merged = vd.mergeAudits(dir, { runId: state.run_id, sources })
      fs.writeFileSync(path.join(dir, 'audit.json'), JSON.stringify(merged, null, 2) + '\n')
      for (const s of merged.sources) out(`${s.source}: ${s.status}${s.reason ? ` — ${s.reason}` : ''}`)
      out(`${merged.findings.length} findings → audit.json`)
      return 0
    }
    case 'combine': {
      const dir = resolveRun(args[0])
      // part=ID or part=ID@pillar — the travel design pillar the part is taken for (editorial, cinematic, explorer).
      const PILLARS = ['editorial', 'cinematic', 'explorer']
      const pillars = {}
      const recipe = (args[1] || '').split(',').filter(Boolean).map((kv) => {
        const [part, rhs = ''] = kv.split('=')
        const [id, pillar] = rhs.split('@')
        if (pillar !== undefined) {
          if (!PILLARS.includes(pillar)) throw new vd.VdError(`part ${part}: pillar '${pillar}' must be one of ${PILLARS.join(', ')}`, 64)
          pillars[part] = pillar
        }
        return rhs ? [part, id] : [part]
      })
      if (!recipe.length || recipe.some((p) => p.length !== 2)) throw new vd.VdError('usage: vd.mjs combine RUN part=ID[@editorial|cinematic|explorer][,part=ID…]', 64)
      const concepts = vd.readConcepts(dir)
      const ids = new Set(concepts.concepts.map((c) => c.id))
      const warnings = []
      for (const [part, id] of recipe) {
        if (!ids.has(id)) throw new vd.VdError(`part ${part}: no concept ${id}`, 64)
        if (!concepts.parts.includes(part)) warnings.push(`part '${part}' is not one of ${concepts.parts.join(', ')}`)
      }
      const from = [...new Set(recipe.map(([, id]) => id))]
      const behaviour = from.flatMap((id) => concepts.concepts.find((c) => c.id === id).behaviour_changes.map((b) => `${id}: ${b}`))
      if (behaviour.length) warnings.push(`behaviour changes come along and need separate approval: ${behaviour.join('; ')}`)
      if (from.length > 1) warnings.push(`mixes ${from.join(' + ')}: check that typography scale, radii and surface treatment agree — write concept-H.html as one coherent design, not a collage`)
      const used = [...new Set(Object.values(pillars))]
      if (used.length > 1) warnings.push(`takes several pillars (${used.join(', ')}): each leads its own part, and the result is still ONE product — one type family and scale, one colour system, one radius family, one motion vocabulary, one map language`)
      const merge = { recipe: Object.fromEntries(recipe), pillars, from, warnings, at: new Date().toISOString() }
      fs.writeFileSync(path.join(dir, 'merge-H.json'), JSON.stringify(merge, null, 2) + '\n')
      out('merge-H.json written')
      for (const w of warnings) out(`warning: ${w}`)
      return 0
    }
    case 'concepts-collect': {
      const dir = resolveRun(args[0])
      const state = vd.readState(dir)
      if (state.mode === 'tournament') throw new vd.VdError('a tournament builds concepts.json on collect (vd.mjs collect RUN PHASE), not from loose files', 64)
      const explore = fs.existsSync(path.join(dir, 'explore.json')) ? readJson(path.join(dir, 'explore.json')) : { variants: [] }
      const prevFile = path.join(dir, 'concepts.json')
      const prev = fs.existsSync(prevFile) ? readJson(prevFile) : { concepts: [] }
      const fpFile = path.join(dir, '.concepts-fingerprints.json')
      const prevFps = fs.existsSync(fpFile) ? readJson(fpFile) : {}
      const fps = {}
      const meta = fs.existsSync(path.join(dir, 'concepts-meta.json')) ? readJson(path.join(dir, 'concepts-meta.json')) : {}
      const accepted = vd.readAccepted(dir)
      const ids = new Set([
        ...explore.variants.map((v) => v.id),
        ...vd.matchOutputs(dir, 'concept-*.html').map((f) => f.replace(/^concept-(.+)\.html$/, '$1'))
      ])
      const exists = (f) => (fs.existsSync(path.join(dir, f)) ? f : '')
      const concepts = []
      for (const id of [...ids].sort()) {
        if (!/^[A-Z]$/.test(id)) continue
        const v = explore.variants.find((x) => x.id === id) || {}
        const m = meta[id] || {}
        const c = {
          id,
          name: m.name || v.name || (id === 'H' ? 'Hybrid' : id),
          version: 1,
          direction: m.direction || v.direction || '',
          codex_image: exists(`variant-${id}.png`) || (id === 'H' ? exists('hybrid.png') : ''),
          html: exists(`concept-${id}.html`),
          html_image: exists(`concept-${id}.html.png`),
          changes: m.changes || v.changes || [],
          preserved: m.preserved || v.preserved || [],
          // Codex marks behaviour changes inside `changes` (concepts.prompt.md: prefix BEHAVIOUR:); they are approved
          // separately, so they are lifted into behaviour_changes, where the preview and the gate see them.
          behaviour_changes: [
            ...(m.behaviour_changes || []),
            ...(m.changes || v.changes || []).filter((x) => /^BEHAVIOUR:/i.test(x)).map((x) => x.replace(/^BEHAVIOUR:\s*/i, ''))
          ],
          authors: {
            ...(exists(`variant-${id}.png`) || (id === 'H' && exists('hybrid.png')) ? { codex_image: m.codex_author || 'codex' } : {}),
            ...(exists(`concept-${id}.html`) ? { html: m.html_author || 'claude' } : {})
          }
        }
        if (id === 'H' && exists('merge-H.json')) {
          c.merge_spec = 'merge-H.json'
          // A hybrid carries every behaviour change of the concepts it takes parts from, whatever its own
          // meta says: the owner approves H knowing what comes along.
          const merge = readJson(path.join(dir, 'merge-H.json'))
          const inherited = (merge.from || []).flatMap((src) => {
            // Sources sort before H, so their list from THIS pass (meta + accepted REFINE lines) is already
            // built: taking it keeps a collect idempotent and shows a just-accepted refinement at once.
            const cur = concepts.find((x) => x.id === src)
            if (cur) return cur.behaviour_changes.map((b) => `${src}: ${b}`)
            const srcMeta = meta[src] || {}
            const prevSrc = prev.concepts.find((x) => x.id === src) || {}
            return (srcMeta.behaviour_changes || prevSrc.behaviour_changes || []).map((b) => `${src}: ${b}`)
          })
          c.behaviour_changes = [...new Set([...c.behaviour_changes, ...inherited])]
        }
        const refined = accepted[id] || []
        if (refined.length) {
          c.changes = [...c.changes, ...refined.map(vd.refinementLine)]
          c.behaviour_changes = [...c.behaviour_changes, ...refined.filter((r) => r.behaviour_change).map(vd.refinementLine)]
          c.authors.refinements = [...new Set(refined.map((r) => r.source))].join(', ')
        }
        if (!c.codex_image && !c.html && !c.html_image) continue
        // A concept whose artifacts changed is a new version: an approval of v1 does not cover v2.
        const fp = vd.conceptFingerprint(dir, c)
        const old = prev.concepts.find((x) => x.id === id)
        if (old) c.version = prevFps[id] === fp ? old.version : old.version + 1
        fps[id] = fp
        concepts.push(c)
      }
      if (!concepts.length) throw new vd.VdError('no concept artifacts (variant-*.png, concept-*.html) in the run', 66)
      const doc = { run_id: state.run_id, parts: meta._parts || ['typography', 'color', 'cards', 'sheet', 'overlays', 'motion'], concepts }
      const errors = vd.validateSchema(doc, vd.loadSchema(here, 'concepts.schema.json'))
      if (errors.length) throw new vd.VdError(`concepts.json invalid: ${errors.join('; ')}`, 65)
      fs.writeFileSync(prevFile, JSON.stringify(doc, null, 2) + '\n')
      fs.writeFileSync(fpFile, JSON.stringify(fps, null, 2) + '\n')
      for (const c of concepts) out(`${c.id}@v${c.version} ${c.name}: codex=${c.codex_image || '—'} html=${c.html || '—'} png=${c.html_image || '—'}`)
      return 0
    }
    case 'refine-accept': {
      const dir = resolveRun(args[0])
      const id = args[1]
      if (!id || !args[2]) throw new vd.VdError('usage: vd.mjs refine-accept RUN ID src:N[,src:pN…]|-', 64)
      const refs = args[2] === '-' ? [] : args[2].split(',').filter(Boolean)
      const list = vd.acceptRefinements(dir, here, id, refs)
      for (const r of list) out(`${id} ← ${r.ref}${r.behaviour_change ? ' [behaviour]' : ''}: ${r.element} — ${r.change}`)
      if (!list.length) out(`${id}: no accepted refinements`)
      out('next: vd.mjs concepts-collect RUN (new concept version), vd.mjs preview RUN, show the owner again')
      return 0
    }
    case 'render-html': {
      const dir = resolveRun(args[0])
      const width = Number(flag(args, '--width') || 440)
      const height = Number(flag(args, '--height') || 956)
      const scale = Number(flag(args, '--scale') || 3)
      const chrome = findChrome()
      if (!chrome) throw new vd.VdError('no headless Chrome/Chromium found (set VD_CHROME)', 69)
      const ids = args.slice(1).length ? args.slice(1) : vd.matchOutputs(dir, 'concept-*.html').map((f) => f.replace(/^concept-(.+)\.html$/, '$1'))
      if (!ids.length) throw new vd.VdError('no concept-*.html to render', 66)
      const badId = ids.find((id) => !/^[A-Z]$/.test(id))
      if (badId) throw new vd.VdError(`concept id '${badId}' must be one capital letter`, 64)
      for (const id of ids) {
        const html = path.join(dir, `concept-${id}.html`)
        if (!fs.existsSync(html)) throw new vd.VdError(`${html} missing`, 66)
        const png = path.join(dir, `concept-${id}.html.png`)
        renderHtml(chrome, html, png, { width, height, scale })
        out(`${id} → ${png}`)
      }
      return 0
    }
    case 'preview': {
      const dir = resolveRun(args[0])
      const state = vd.readState(dir)
      const w = flag(args, '--width')
      const h = flag(args, '--height')
      const conceptState = flag(args, '--state') || null
      const tournament = state.mode === 'tournament' ? vt.tournamentView(dir) : null
      // A tournament draws at the brief's first device unless the owner asks for another size.
      const dev0 = tournament && tournament.devices && tournament.devices[0]
      const device = { width: Number(w || (dev0 ? dev0.width : 440)), height: Number(h || (dev0 ? dev0.height : 956)) }
      fs.writeFileSync(path.join(dir, 'preview.html'), vd.buildPreview(dir, state, { device, conceptState, schemaDir: here, tournament, adaptive: adaptiveView(dir, tournament) }))
      out(path.join(dir, 'preview.html'))
      return 0
    }
    case 'choose': {
      const dir = resolveRun(args[0])
      if (!args[1]) throw new vd.VdError('usage: vd.mjs choose RUN CONCEPT_ID "<owner\'s words>"', 64)
      const state = vd.readState(dir)
      const c = vd.chooseConcept(state, dir, args[1], args.slice(2).join(' '))
      state.history.push({ at: c.at, stage: 'review', status: 'chosen', note: `${c.concept}@v${c.version}: ${c.words}` })
      vd.writeState(dir, state)
      out(`chosen ${c.concept}@v${c.version} — now write spec.json for it`)
      return 0
    }
    case 'approval-request': {
      const dir = resolveRun(args[0])
      const state = vd.readState(dir)
      if (args[1] && state.choice && args[1] !== state.choice.concept) throw new vd.VdError(`the chosen concept is ${state.choice.concept}, not ${args[1]}`, 64)
      const a = vd.recordApprovalRequest(state, dir)
      state.history.push({ at: a.requested_at, stage: 'approval', status: 'requested', note: a.summary })
      vd.writeState(dir, state)
      out(a.summary)
      return 0
    }
    case 'approval-link': {
      const dir = resolveRun(args[0])
      const id = args[1]
      if (!/^apr_[A-Za-z0-9_]+$/.test(id || '')) throw new vd.VdError('usage: vd.mjs approval-link RUN apr_<id>', 64)
      const state = vd.readState(dir)
      if (!state.approval) throw new vd.VdError('no approval request recorded — vd.mjs approval-request first', 66)
      state.approval.approval_id = id
      vd.writeState(dir, state)
      out(`linked ${id} to ${state.approval.concept}@v${state.approval.version}`)
      return 0
    }
    case 'check-approval': {
      const dir = resolveRun(args[0])
      const r = vd.checkApproval(vd.readState(dir), dir, approvalsDir())
      out(`${r.ok ? 'open' : 'closed'}: ${r.reason}`)
      return r.ok ? 0 : 1
    }
    case 'feedback': {
      const dir = resolveRun(args[0])
      const text = args.slice(1).join(' ')
      if (!text) throw new vd.VdError('usage: vd.mjs feedback RUN TEXT', 64)
      fs.appendFileSync(path.join(dir, 'decision.md'), `\n## ${new Date().toISOString()}\n\n> ${text.replace(/\n/g, '\n> ')}\n`)
      out('appended to decision.md')
      return 0
    }
    case 'diff': {
      const concept = flag(args, '--concept')
      const inventory = flag(args, '--inventory')
      const fuzz = flag(args, '--fuzz') || '8%'
      const [run, st] = args
      const dir = resolveRun(run)
      if (!st || !concept) throw new vd.VdError('usage: vd.mjs diff RUN STATE --concept ID [--inventory FILE]', 64)
      if (spawnSync('which', ['magick']).status !== 0) throw new vd.VdError('ImageMagick 7 (magick) not found', 69)
      const state = vd.readState(dir)
      let masks = []
      if (inventory) {
        const inv = readJson(inventory)
        const scr = inv.screens.find((s) => s.id === state.screen)
        const sd = scr && scr.states.find((s) => s.id === st)
        masks = sd ? sd.masks : []
      }
      const after = path.join(dir, `after-${st}.png`)
      if (!fs.existsSync(after)) throw new vd.VdError(`${after} missing`, 66)
      const concepts = vd.readConcepts(dir)
      const c = concepts.concepts.find((x) => x.id === concept)
      if (!c) throw new vd.VdError(`no concept ${concept}`, 64)
      const pairs = { baseline: path.join(dir, `baseline-${st}.png`), concept: path.join(dir, c.html_image || c.codex_image) }
      const size = execFileSync('magick', ['identify', '-format', '%wx%h', after], { encoding: 'utf8' }).trim()
      const maskArgs = masks.flatMap((m) => ['-fill', 'black', '-draw', `rectangle ${m.x},${m.y} ${m.x + m.w},${m.y + m.h}`])
      const result = { state: st, size, fuzz, masks, against: {} }
      for (const [name, ref] of Object.entries(pairs)) {
        if (!fs.existsSync(ref)) {
          result.against[name] = { error: `${path.basename(ref)} missing` }
          continue
        }
        const a = path.join(dir, `.diff-a-${name}.png`)
        const b = path.join(dir, `.diff-b-${name}.png`)
        execFileSync('magick', [after, ...maskArgs, a])
        execFileSync('magick', [ref, '-resize', `${size}!`, ...maskArgs, b])
        const diffPng = path.join(dir, `diff-${st}-vs-${name}.png`)
        const r = spawnSync('magick', ['compare', '-metric', 'AE', '-fuzz', fuzz, a, b, diffPng], { encoding: 'utf8' })
        const changed = Number.parseFloat((r.stderr || '').trim().split(/\s/)[0])
        const [w, h] = size.split('x').map(Number)
        result.against[name] = { changed_pixels: changed, changed_ratio: Number.isFinite(changed) ? +(changed / (w * h)).toFixed(4) : null, diff_image: path.basename(diffPng) }
        fs.rmSync(a, { force: true })
        fs.rmSync(b, { force: true })
      }
      result.note = 'Pixel ratios are a signal, not a verdict: a concept image is approximate, maps and photos differ by nature. The semantic comparison (codex.sh validate) decides.'
      fs.writeFileSync(path.join(dir, `pixels-${st}.json`), JSON.stringify(result, null, 2) + '\n')
      out(JSON.stringify(result.against))
      return 0
    }
    case 'validate-gate': {
      const dir = resolveRun(args[0])
      const file = path.join(dir, 'validate.json')
      if (!fs.existsSync(file)) throw new vd.VdError('no validate.json', 66)
      const v = readJson(file)
      const errors = vd.validateSchema(v, vd.loadSchema(here, 'validate.schema.json'))
      if (errors.length) throw new vd.VdError(`validate.json invalid: ${errors.join('; ')}`, 65)
      const verdict = vd.validationVerdict(v)
      const state = vd.readState(dir)
      const attempts = state.stages.validate.attempts
      if (verdict.pass) out('pass')
      else {
        out(`fail: ${verdict.blocking.length} blocking mismatch(es)`)
        for (const b of verdict.blocking) out(`  [${b.severity}/${b.class}] ${b.state}: ${b.description} (${b.component || 'component unknown'})`)
        out(attempts >= vd.MAX_VALIDATE_ATTEMPTS ? `  ${attempts} attempts used — stop and escalate to the owner` : `  attempt ${attempts} of ${vd.MAX_VALIDATE_ATTEMPTS}: fix the named components, rebuild, re-capture, re-run validate`)
      }
      return verdict.pass ? 0 : 1
    }
    case 'check-json': {
      const [file, schema] = args
      if (!file || !schema) throw new vd.VdError('usage: vd.mjs check-json FILE SCHEMA', 64)
      const errors = vd.validateSchema(readJson(file), vd.loadSchema(here, schema))
      out(errors.length ? errors.join('\n') : 'valid')
      return errors.length ? 1 : 0
    }
    case 'model': {
      const ref = args[0]
      if (!ref) throw new vd.VdError('usage: vd.mjs model REF', 64)
      const file = modelsFile()
      if (!fs.existsSync(file)) throw new vd.VdError(`model registry not found at ${file}`, 69)
      const m = readJson(file).models.find((x) => x.ref === ref)
      if (!m) throw new vd.VdError(`no model with ref '${ref}' in ${file}`, 65)
      out(m.id)
      return 0
    }
    // ---------- tournament (vd-tournament.mjs) ----------
    case 'brief': {
      const designBrief = flag(args, '--design-brief')
      const devices = parseDevices(flagAll(args, '--device'))
      const competitors = (flag(args, '--competitors') || vt.COMPETITORS.join(',')).split(',').filter(Boolean)
      // --domains auto (default: the screen's domains from the inventory) | a,b,c | none (no skill package)
      const domainsArg = flag(args, '--domains') || 'auto'
      const inventory = flag(args, '--inventory') || path.join(repoRoot(), '.ui-review', 'inventory.json')
      const dir = resolveRun(args[0])
      const state = vd.readState(dir)
      // The project's design profile (.ui-review/profile.json): its design DNA file and the domains the product
      // belongs to (e.g. travel) — added to every brief of this project, so every competitor gets them.
      const profileFile = path.join(repoRoot(), '.ui-review', 'profile.json')
      const profile = fs.existsSync(profileFile) ? readJson(profileFile) : {}
      const dnaArg = flag(args, '--dna') || (profile.dna ? path.resolve(repoRoot(), profile.dna) : null)
      let skills = null
      if (domainsArg !== 'none') {
        const reg = vs.loadRegistry()
        let domains = []
        if (domainsArg === 'auto') {
          const scr = fs.existsSync(inventory) ? readJson(inventory).screens.find((s) => s.id === state.screen) : null
          domains = scr ? vs.domainsForScreen(scr) : []
        } else domains = domainsArg.split(',').filter(Boolean)
        domains = [...new Set([...domains, ...(Array.isArray(profile.domains) ? profile.domains : [])])]
        const sel = vs.select(reg, { domains, stage: 'tournament' })
        skills = (dest) => vs.buildPackage(reg, sel, dest)
      }
      // Adaptive design is mandatory (owner, 26.10.2026, reverses 16.10.2026): the kit's default device matrix +
      // the project's .ui-review/adaptive-matrix.json override; `--matrix none` = off, and only with the owner's words.
      const matrixArg = flag(args, '--matrix') || 'default'
      const waiver = flag(args, '--adaptive-waiver') || null
      const matrix = matrixArg === 'none' ? null : va.loadMatrix({ ...(matrixArg !== 'default' ? { file: matrixArg } : {}), override: path.join(repoRoot(), '.ui-review', 'adaptive-matrix.json') })
      if (!matrix && !waiver) throw new vd.VdError('adaptive design is mandatory: --matrix none needs --adaptive-waiver "<the owner\'s words>"', 64)
      // Coverage and the waiver are enforced by buildBrief itself.
      const brief = vt.buildBrief(dir, state, { devices: devices.length ? devices : [{ name: 'phone', width: 440, height: 956 }], designBrief, competitors, skills, matrix, adaptiveWaiver: waiver, dna: dnaArg, chrome: flag(args, '--chrome') || null, assets: flag(args, '--assets') || null })
      if (brief.skills) out(`skills (${brief.skills.domains.join(', ')}): ${brief.skills.skills.map((s) => s.id).join(', ')} · ${Math.round(brief.skills.bytes / 1024)} KB`)
      const top = brief.files.filter((f) => !f.name.startsWith('skills/'))
      out(`brief ${brief.sha256.slice(0, 16)}: ${top.map((f) => f.name).join(', ')}${brief.files.length > top.length ? ` + ${brief.files.length - top.length} skill file(s)` : ''}`)
      if (matrix) out(`matrix: ${matrix.map((c) => `${c.id}${c.capture !== 'auto' ? `(${c.capture})` : ''}`).join(', ')}`)
      out(`competitors: ${competitors.join(', ')} · devices: ${brief.devices.map((d) => `${d.name} ${d.width}x${d.height}`).join(', ')}`)
      return 0
    }
    case 'stage-begin': {
      const vendor = flag(args, '--vendor')
      const model = flag(args, '--model') || ''
      const ctxFile = flag(args, '--context')
      const launch = flag(args, '--launch') || null
      const [run, phase, agent] = args
      if (!phase || !agent) throw new vd.VdError('usage: vd.mjs stage-begin RUN PHASE AGENT --vendor V --model M [--context FILE]', 64)
      const dir = resolveRun(run)
      const r = vt.stageBegin(dir, vd.readState(dir), phase, agent, { schemaDir: here, projectContext: ctxFile && fs.existsSync(ctxFile) ? fs.readFileSync(ctxFile, 'utf8') : '', model, vendor: vendor || agent, launch })
      out(JSON.stringify(r))
      return 0
    }
    case 'stage-finish': {
      const rc = Number(flag(args, '--rc') || 0)
      const reason = flag(args, '--reason') || null
      const noRender = boolFlag(args, '--no-render')
      const [run, phase, agent] = args
      if (!phase || !agent) throw new vd.VdError('usage: vd.mjs stage-finish RUN PHASE AGENT [--rc N] [--reason TEXT]', 64)
      const dir = resolveRun(run)
      const t = vt.readT(dir)
      let render = null
      if (!noRender) {
        const chrome = findChrome()
        // Without a renderer the concept would be a description only — that is a failed concept, not a pass.
        render = (html, outDir) => {
          if (!chrome) throw new Error('no headless Chrome/Chromium (set VD_CHROME)')
          t.devices.forEach((d, i) => {
            const png = path.join(outDir, i === 0 ? 'concept.html.png' : `concept.${d.name.replace(/[^A-Za-z0-9-]/g, '-')}.png`)
            renderHtml(chrome, html, png, { width: d.width, height: d.height })
          })
          // Every renderable configuration of the device matrix: screenshot + measured layout report.
          if (t.matrix && t.matrix.length) {
            va.renderMatrix(outDir, t.matrix, {
              chrome: (file, { width, height, png }) => renderHtml(chrome, file, png, { width, height }),
              dumpDom: (file, { width, height }) => dumpDom(chrome, file, { width, height })
            })
          }
        }
      }
      const r = vt.stageFinish(dir, vd.readState(dir), phase, agent, { schemaDir: here, rc, reason, render })
      out(r.ok ? `${agent} ${phase}: sealed${r.isolation && r.isolation.hits.length ? ` — ISOLATION: ${r.isolation.hits.join(', ')}` : ''}` : `${agent} ${phase}: failed — ${r.reason}`)
      return r.ok ? 0 : 1
    }
    // ---------- render check (vd-tournament.mjs renderCheck): exit 0 clean or nothing to draw, 1 defects ----------
    case 'render-check': {
      const [run, phase, agent] = args
      if (!phase || !agent) throw new vd.VdError('usage: vd.mjs render-check RUN PHASE AGENT', 64)
      const dir = resolveRun(run)
      const chrome = findChrome()
      if (!chrome) throw new vd.VdError('no headless Chrome/Chromium (set VD_CHROME)', 69)
      const measure = (html, outDir, dev) => {
        const png = path.join(outDir, 'concept.html.png')
        renderHtml(chrome, html, png, { width: dev.width, height: dev.height })
        const cfg = { id: 'render-check', class: 'compact', width: dev.width, height: dev.height, capture: 'auto', safe: { top: 0, bottom: 0 }, type_scale: 1 }
        const r = va.renderMatrix(outDir, [cfg], {
          chrome: (file, o) => renderHtml(chrome, file, o.png, { width: o.width, height: o.height }),
          dumpDom: (file, o) => dumpDom(chrome, file, o)
        })
        for (const f of ['concept.render-check.png', 'concept.render-check.layout.json']) fs.rmSync(path.join(outDir, f), { force: true })
        return { png, report: r.configs['render-check'].report }
      }
      const r = vt.renderCheck(dir, phase, agent, { schemaDir: here, measure, look: process.env.VD_RENDER_QA === 'off' ? null : lookForArtifacts })
      if (!r.checked) out(`${agent} ${phase}: nothing to draw (stage-finish will judge the reply)`)
      else if (!r.defects.length) out(`${agent} ${phase}: render clean`)
      else for (const d of r.defects) out(`${agent} ${phase}: render defect — ${d.source === 'layout' ? `${d.check}: ${d.where}` : `${d.what} (${d.where})`}`)
      return r.checked && r.defects.length ? 1 : 0
    }
    case 'render-fix-begin': {
      const [run, phase, agent] = args
      out(JSON.stringify(vt.renderFixBegin(resolveRun(run), phase, agent, { schemaDir: here })))
      return 0
    }
    case 'render-fix-apply': {
      const rc = Number(flag(args, '--rc') || 0)
      const [run, phase, agent] = args
      const r = vt.renderFixApply(resolveRun(run), phase, agent, { schemaDir: here, rc })
      out(r.applied ? `${agent} ${phase}: render fix applied` : `${agent} ${phase}: render fix not applied — ${r.reason}`)
      return r.applied ? 0 : 1
    }
    case 'stage-abort': {
      const dir = resolveRun(args[0])
      const launch = flag(args, '--launch') || null
      vt.stageAbort(dir, args[1], args[2], args.slice(3).join(' ') || 'aborted by the lead', { launch })
      out(`${args[2]} ${args[1]}: failed (aborted)`)
      return 0
    }
    case 'stage-retry': {
      const dir = resolveRun(args[0])
      if (!args[1] || !args[2]) throw new vd.VdError('usage: vd.mjs stage-retry RUN PHASE AGENT "<owner\'s words: what changed>"', 64)
      vt.stageRetry(dir, args[1], args[2], args.slice(3).join(' '))
      out(`${args[2]} ${args[1]}: one more attempt allowed`)
      return 0
    }
    case 'mark-unavailable': {
      const dir = resolveRun(args[0])
      vt.markUnavailable(dir, args[1], args[2], args.slice(3).join(' '))
      out(`${args[2]} ${args[1]}: unavailable`)
      return 0
    }
    case 'collect': {
      const dir = resolveRun(args[0])
      if (!args[1]) throw new vd.VdError('usage: vd.mjs collect RUN PHASE', 64)
      const r = vt.collect(dir, vd.readState(dir), args[1], { schemaDir: here })
      for (const [a, s] of Object.entries(r.participants)) out(`${a}: ${s}`)
      for (const c of r.concepts.concepts) out(`${c.id}@v${c.version} ${c.name} (${c.source.agent} ${c.source.round})`)
      return 0
    }
    case 'matrix': {
      const dir = resolveRun(args[0])
      for (const m of vt.reviewMatrix(vt.readT(dir), args[1] || 'review-r0')) out(`${m.reviewer} → ${m.author} (${m.round})`)
      return 0
    }
    case 'pick': {
      const dir = resolveRun(args[0])
      if (!args[1] || !args[2]) throw new vd.VdError('usage: vd.mjs pick RUN AGENT ROUND (e.g. codex r0)', 64)
      const doc = vt.pickRound(dir, vd.readState(dir), args[1], args[2], { schemaDir: here })
      for (const c of doc.concepts) out(`${c.id}@v${c.version} ${c.name} (${c.source.agent} ${c.source.round})`)
      return 0
    }
    case 'request-round': {
      const dir = resolveRun(args[0])
      vt.requestRound(dir, Number(args[1]), args.slice(2).join(' '))
      out(`round ${args[1]} requested: phases review-r${Number(args[1]) - 1} then refine-r${args[1]}`)
      return 0
    }
    case 'hybrid-request': {
      const dir = resolveRun(args[0])
      if (!args[1]) throw new vd.VdError('usage: vd.mjs hybrid-request RUN AUTHOR [OWNER WORDS]', 64)
      const r = vt.hybridRequest(dir, args[1], args.slice(2).join(' '))
      out(`next: tournament.sh hybrid ${args[1]} RUN (${r.phase}), then tournament.sh review on ${r.review_phase} for every other competitor`)
      return 0
    }
    case 'tview': {
      out(JSON.stringify(vt.tournamentView(resolveRun(args[0])), null, 2))
      return 0
    }
    case 'tournament-plan': {
      const scope = flag(args, '--scope')
      const inventory = flag(args, '--inventory') || path.join(repoRoot(), '.ui-review', 'inventory.json')
      const batch = Number(flag(args, '--batch') || 3)
      const competitors = (flag(args, '--competitors') || vt.COMPETITORS.join(',')).split(',').filter(Boolean)
      if (!scope) throw new vd.VdError('usage: vd.mjs tournament-plan --scope entire-app|<screen>[,<screen>…] [--inventory FILE] [--batch N]', 64)
      if (!fs.existsSync(inventory)) throw new vd.VdError(`${inventory} missing — build the inventory first (skill §0)`, 66)
      const s = vt.planSeries(repoRoot(), { scope, inventory, batch, competitors })
      out(`series ${s.id}: ${Object.keys(s.screens).length} screen(s) in ${s.batches.length} batch(es) of ${batch}`)
      for (const [k, v] of Object.entries(s.estimate.agent_calls)) out(`  ${k}: ${v.calls} calls, ≈${Math.round(v.seconds / 60)} min agent time`)
      out(`  wall ≈${Math.round(s.estimate.wall_seconds / 60)} min (competitors of one screen run in parallel)${s.estimate.assumed_timings.length ? `; guessed timings: ${s.estimate.assumed_timings.join(', ')}` : ''}`)
      for (const sk of s.skipped) out(`  skipped ${sk.id}: ${sk.reason}`)
      out('Nothing was launched. Name this cost to the owner; then vd.mjs tournament-next ' + s.id)
      return 0
    }
    case 'tournament-next': {
      const r = vt.seriesNext(repoRoot(), args[0])
      if (!r.batch) out(`series ${args[0]}: every screen reached the owner's decision`)
      else {
        out(`series ${r.series} batch ${r.batch}/${r.of}:`)
        for (const x of r.runs) out(`  ${x.screen}: ${x.run} → ${x.next}`)
      }
      return 0
    }
    case 'tournament-status': {
      const s = vt.seriesStatus(repoRoot(), args[0])
      out(`series ${s.id} (${s.scope})${s.cancelled ? ` CANCELLED: ${s.cancelled.reason}` : ''}`)
      for (const [sid, p] of Object.entries(s.progress)) out(`  ${sid.padEnd(28)} ${(p.run || '—').padEnd(36)} ${p.next}`)
      return 0
    }
    case 'tournament-cancel': {
      const s = vt.seriesCancel(repoRoot(), args[0], args.slice(1).join(' ') || 'no reason given')
      out(`series ${s.id} cancelled`)
      return 0
    }
    case 'dashboard': {
      const inventory = flag(args, '--inventory') || path.join(repoRoot(), '.ui-review', 'inventory.json')
      const file = path.join(repoRoot(), '.ui-review', 'dashboard.html')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, board.buildDashboard(repoRoot(), { inventory, approvalsDir: approvalsDir() }))
      out(file)
      return 0
    }
    case 'consistency': {
      const c = board.consistency(repoRoot(), { approvalsDir: approvalsDir(), includePending: boolFlag(args, '--pending') })
      const base = path.join(repoRoot(), '.ui-review')
      fs.mkdirSync(base, { recursive: true })
      fs.writeFileSync(path.join(base, 'consistency.json'), JSON.stringify(c, null, 2) + '\n')
      fs.writeFileSync(path.join(base, 'consistency.md'), board.consistencyMarkdown(c))
      out(`${c.screens.length} screen(s), ${c.conflicts.length} conflict(s), ${c.new_tokens.length} new token(s) → .ui-review/consistency.{json,md}`)
      return 0
    }
    case 'policy': {
      const cfg = uiReviewConfig()
      const p = String(process.env.VD_ACTIVATION || (cfg.visual_design && cfg.visual_design.activation) || 'SUGGEST').toUpperCase()
      if (!POLICIES[p]) throw new vd.VdError(`activation '${p}' must be MANUAL, SUGGEST or AUTO`, 65)
      out(`${p}: ${POLICIES[p]}`)
      return 0
    }
    case 'approval-revoke': {
      const dir = resolveRun(args[0])
      const reason = args.slice(1).join(' ')
      if (!reason) throw new vd.VdError('usage: vd.mjs approval-revoke RUN REASON', 64)
      const state = vd.readState(dir)
      if (!state.approval) throw new vd.VdError('no approval recorded', 66)
      if (['running', 'done'].includes(state.stages.implement.status)) throw new vd.VdError('implementation already started — revoking now would leave edits without a gate; stop the implementation with the owner instead', 1)
      const at = new Date().toISOString()
      state.history.push({ at, stage: 'approval', status: 'revoked', note: `${state.approval.concept}@v${state.approval.version} ${state.approval.approval_id || ''}: ${reason}` })
      const was = state.approval
      // Sticky, and outside the run: a revoked grant never opens a gate again, whatever state.json says later.
      if (was.approval_id) vd.recordRevocation({ approval_id: was.approval_id, run_id: state.run_id, kind: 'implement', reason })
      state.approval = null
      if (state.stages.approval.status !== 'pending') vd.applyTransition(state, 'approval', 'pending', { note: `approval revoked: ${reason}` })
      vd.writeState(dir, state)
      out(`revoked ${was.concept}@v${was.version}${was.approval_id ? ` (${was.approval_id} stays granted in collab but is in the revocation journal and opens no gate again)` : ''}`)
      return 0
    }
    // ---------- adaptive UI (vd-adaptive.mjs) ----------
    case 'device-matrix': {
      const configs = va.loadMatrix({ override: path.join(repoRoot(), '.ui-review', 'adaptive-matrix.json') })
      for (const c of configs) out(`${c.id.padEnd(15)} ${String(c.width + '×' + c.height).padEnd(9)} ${c.class.padEnd(8)} ${(c.simulator || '').padEnd(18)} ${c.capture.padEnd(10)} ${c.mandatory ? 'mandatory' : 'advisory '} ${c.capture_reason || ''}`)
      return 0
    }
    case 'adaptive-accept': {
      const dir = resolveRun(args[0])
      const id = args[1]
      const refs = (args[2] || '').split(',').filter(Boolean)
      const words = args.slice(3).join(' ')
      if (!id || !refs.length) throw new vd.VdError('usage: vd.mjs adaptive-accept RUN ID config/check[,config/check…] "<owner\'s words>"', 64)
      const doc = vt.acceptAdaptive(dir, vd.readState(dir), id, refs, words, { schemaDir: here })
      const c = doc.concepts.find((x) => x.id === id)
      out(`${id}@v${c.version}: ${c.adaptive_note}`)
      return 0
    }
    case 'adaptive-rerender': {
      // Re-measure every collected concept with the current checker (after the checker improved); new
      // layout reports → new adaptive verdicts → new concept versions. Never on an approved run.
      const dir = resolveRun(args[0])
      const state = vd.readState(dir)
      if (state.approval && state.approval.approval_id) throw new vd.VdError('this run has an approval request linked — revoke it first; re-measuring changes the concepts', 1)
      const t = vt.readT(dir)
      const chrome = findChrome()
      if (!chrome) throw new vd.VdError('no headless Chrome/Chromium (set VD_CHROME)', 69)
      for (const [agent, round] of Object.entries(t.current)) {
        const cd = vt.conceptDir(dir, agent, round)
        va.renderMatrix(cd, t.matrix, { chrome: (file, { width, height, png }) => renderHtml(chrome, file, png, { width, height }), dumpDom: (file, { width, height }) => dumpDom(chrome, file, { width, height }) })
      }
      for (const c of vt.writeConcepts(dir, state, { schemaDir: here }).concepts) out(`${c.id}@v${c.version}: ${c.adaptive_note}`)
      return 0
    }
    case 'adaptive-visual': {
      // A finding read off a screenshot (what the accessibility tree cannot show: clipped text, overlap with
      // the map, a control on the fold). It is kept apart from the measured issues and survives re-runs.
      const stage = flag(args, '--stage') || 'baseline'
      const [run, config, severity, ...words] = args
      if (!config || !['blocker', 'major', 'minor', 'nit'].includes(severity) || !words.length) throw new vd.VdError('usage: vd.mjs adaptive-visual RUN --stage S CONFIG blocker|major|minor|nit "<what is seen, where>"', 64)
      const dir = resolveRun(run)
      const f = path.join(dir, `adaptive-${stage}.visual.json`)
      const list = fs.existsSync(f) ? readJson(f) : []
      list.splice(list.length, 0, { config, severity, finding: words.join(' '), png: `device-${stage}-${config}.png`, at: new Date().toISOString(), by: 'visual review (lead session)' })
      fs.writeFileSync(f, JSON.stringify(list, null, 2) + '\n')
      out(`${config} [${severity}] recorded → ${path.basename(f)}`)
      return 0
    }
    case 'adaptive-app': {
      const stage = flag(args, '--stage') || 'baseline'
      const dir = resolveRun(args[0])
      const configs = va.loadMatrix({ override: path.join(repoRoot(), '.ui-review', 'adaptive-matrix.json') })
      const rows = configs.map((c) => {
        const png = `device-${stage}-${c.id}.png`
        const ax = path.join(dir, `device-${stage}-${c.id}.ax.json`)
        if (c.capture === 'n/a') return { config: c.id, status: 'n/a', reason: c.capture_reason }
        if (!fs.existsSync(path.join(dir, png))) return { config: c.id, status: c.capture === 'auto' ? 'missing' : c.capture, reason: c.capture === 'auto' ? 'not captured (see device-*.log)' : c.capture_reason }
        let tree = null
        try {
          tree = readJson(ax)
        } catch {}
        if (!tree) return { config: c.id, status: 'captured', png, reason: 'no accessibility tree — screenshot only, visual review' }
        // Sanity before judging: a one-colour screenshot is a display that is off (e.g. the Duo's outer display
        // while it is unfolded); a window whose width is not the configuration's means the device is in another
        // posture or display — the frames would be judged against the wrong space.
        const blank = spawnSync('magick', [path.join(dir, png), '-format', '%[fx:standard_deviation]', 'info:'], { encoding: 'utf8' })
        if (blank.status === 0 && Number(blank.stdout) === 0) return { config: c.id, status: 'blank', png, reason: 'the screenshot is one colour — that display is off (wrong posture?); not checked' }
        const appEl = va.flattenAx(tree).find((e) => e.role === 'AXApplication')
        if (appEl && appEl.frame && Math.abs(appEl.frame.width - (c.app_width || c.width)) > 2) {
          return { config: c.id, status: 'mismatch', png, window: { width: appEl.frame.width, height: appEl.frame.height }, reason: `the app window is ${appEl.frame.width}×${appEl.frame.height} pt, the configuration is ${c.width}×${c.height} — the device is in another posture or display; not checked` }
        }
        const report = va.checkAppTree(tree, c)
        // Frames in another coordinate space (seen on the Duo 27.1 runtime: rotated) put most controls outside
        // the window; that is the tool, not the app.
        const outside = report.issues.filter((i) => i.check === 'offscreen').length
        if (report.controls >= 3 && outside / report.controls > 0.3) {
          return { config: c.id, status: 'mismatch', png, reason: `${outside} of ${report.controls} controls lie outside the ${report.window.width}×${report.window.height} window — the accessibility frames are in another coordinate space; not checked, visual review only` }
        }
        const v = va.configVerdict(report)
        return { config: c.id, status: v.status === 'pass' ? 'checked: pass' : 'checked: fail', png, report, evidence: 'simulator capture + axe accessibility tree (not a physical device)' }
      })
      const visualFile = path.join(dir, `adaptive-${stage}.visual.json`)
      const visual = fs.existsSync(visualFile) ? readJson(visualFile) : []
      for (const r of rows) r.visual = visual.filter((v) => v.config === r.config)
      fs.writeFileSync(path.join(dir, `adaptive-${stage}.json`), JSON.stringify({ stage, at: new Date().toISOString(), rows }, null, 2) + '\n')
      for (const r of rows) out(`${r.config.padEnd(15)} ${r.status.padEnd(15)} ${r.report ? `${r.report.issues.length} issue(s): ${[...new Set(r.report.issues.map((i) => i.check))].join(', ')}` : r.reason || ''}`)
      return 0
    }
    // ---------- design skills (vd-skills.mjs) ----------
    case 'skills': {
      const sub = args.shift()
      const reg = vs.loadRegistry()
      if (sub === 'list' || sub === 'status') {
        for (const s of reg.skills) {
          const st = vs.cacheStatus(s)
          out(`${s.id.padEnd(32)} ${s.license.spdx.padEnd(26)} ${(s.baseline ? 'baseline' : s.domains.join(',')).padEnd(28)} ${s.stages.join(',').padEnd(34)} cache:${st.status}`)
        }
        return 0
      }
      if (sub === 'sync') {
        const record = boolFlag(args, '--record')
        const ids = args.length ? args : null
        let bad = 0
        for (const s of reg.skills) {
          if (ids && !ids.includes(s.id)) continue
          try {
            const r = vs.syncSkill(s, { record })
            out(`${s.id}: ${r.files} file(s) → ${r.dir}${record ? `  digest ${r.digest}${r.build ? `  build ${r.build}` : ''}` : ''}`)
          } catch (e) {
            if (!(e instanceof vd.VdError)) throw e
            bad++
            out(`${s.id}: FAILED — ${e.message}`)
          }
        }
        return bad ? 1 : 0
      }
      if (sub === 'select') {
        const domains = (flag(args, '--domains') || '').split(',').filter(Boolean)
        const stage = flag(args, '--stage') || 'tournament'
        const sel = vs.select(reg, { domains, stage })
        out(`domains: ${sel.domains.join(', ')} · stage ${stage} · ${Math.round(sel.bytes / 1024)} KB`)
        for (const it of sel.items) out(`  ${it.id}: ${it.files.join(', ')}`)
        for (const d of sel.dropped) out(`  left out ${d.skill}/${d.file} — covered by ${d.because}`)
        return 0
      }
      if (sub === 'domains') {
        const screen = args[0]
        const inv = readJson(flag(args, '--inventory') || path.join(repoRoot(), '.ui-review', 'inventory.json'))
        const s = inv.screens.find((x) => x.id === screen)
        if (!s) throw new vd.VdError(`no screen ${screen} in the inventory`, 64)
        out(vs.domainsForScreen(s).join(','))
        return 0
      }
      if (sub === 'install') {
        const providers = (flag(args, '--providers') || 'claude,codex,gemini').split(',').filter(Boolean)
        const dryRun = boolFlag(args, '--dry-run')
        for (const r of vs.installNative(reg, { providers, ids: args.length ? args : null, dryRun })) out(`${r.provider.padEnd(7)} ${r.id.padEnd(32)} ${r.result}  (${r.target})`)
        return 0
      }
      throw new vd.VdError('usage: vd.mjs skills list|sync [--record] [ID…]|select --domains a,b [--stage S]|domains SCREEN|install [--providers …] [--dry-run] [ID…]', 64)
    }
    default:
      process.stderr.write(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 58).map((l) => l.replace(/^\/\/ ?/, '')).join('\n') + '\n')
      return 64
  }
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (e) {
  if (e instanceof vd.VdError) {
    process.stderr.write(`vd.mjs: ${e.message}\n`)
    process.exitCode = e.code
  } else throw e
}
