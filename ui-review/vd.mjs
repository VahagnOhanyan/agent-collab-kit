#!/usr/bin/env node
// Visual Design Studio — the state and gate CLI behind skills/visual-design/SKILL.md.
//
// It does not call any model. Every agent stage is run by the lead session through the existing
// scripts (capture.sh, codex.sh, gemini.sh) or its own work; this CLI records what each stage produced,
// refuses transitions whose inputs are missing, merges the per-source audits, builds the preview page,
// and keeps the approval gate: nothing past `approval` moves without a granted collab approval for the
// exact concept, version and artifact fingerprint the run recorded.
//
//   vd.mjs init <screen>                       new run under .ui-review/<screen>/<date>-<n>/ (prints the dir)
//   vd.mjs status [RUN]                        all runs, or one run's stages
//   vd.mjs next RUN                            where a resumed run continues (exit 0; nothing left → "done")
//   vd.mjs mark RUN STAGE running|done|failed|skipped|pending [--note TEXT]
//   vd.mjs cancel RUN REASON
//   vd.mjs merge-audit RUN [--sources codex,gemini,claude]
//   vd.mjs combine RUN part=ID[,part=ID…]      hybrid recipe → merge-H.json (+ consistency warnings)
//   vd.mjs concepts-collect RUN                explore.json + variant-*.png + concept-*.html(.png) → concepts.json
//   vd.mjs render-html RUN [ID…]               concept-<ID>.html → concept-<ID>.html.png (headless Chrome)
//   vd.mjs preview RUN                         preview.html
//   vd.mjs approval-request RUN ID             records the request, prints the exact collab action summary
//   vd.mjs approval-link RUN APR_ID            links the collab approval id to the request
//   vd.mjs check-approval RUN                  exit 0 only if the gate is open
//   vd.mjs feedback RUN TEXT                   owner's words, verbatim and dated, into decision.md
//   vd.mjs diff RUN STATE --concept ID [--inventory FILE]   pixel comparison → pixels-<STATE>.json + diff-*.png
//   vd.mjs validate-gate RUN                   exit 0 if validate.json has no blocking mismatch
//   vd.mjs check-json FILE SCHEMA              validate any file against one of the schemas here
//   vd.mjs model REF                           model id for a registry ref (collab models), for the shell scripts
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

const here = path.dirname(fileURLToPath(import.meta.url))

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
  for (const id of vd.STAGE_IDS) {
    const s = state.stages[id]
    out(`  ${id.padEnd(10)} ${s.status.padEnd(8)}${s.attempts ? ` ×${s.attempts}` : ''}${s.note ? `  — ${s.note}` : ''}`)
  }
  if (state.approval) out(`  approval  ${state.approval.concept}@v${state.approval.version} ${state.approval.approval_id || '(not linked)'}`)
}

const HINTS = {
  capture: 'capture.sh <run>/baseline-<state>.png --env … per inventory state (under apple-lock), then mark capture done',
  audit: 'codex.sh audit <run>; gemini.sh audit <run> (if Gemini is in the composition); write audit-claude.json; vd.mjs merge-audit <run>',
  concepts: 'codex.sh concepts <run> (paid: owner consent); write concept-<ID>.html; vd.mjs render-html <run>; vd.mjs concepts-collect <run>',
  review: 'codex.sh evaluate <run>; vd.mjs preview <run>; open preview.html for the owner',
  approval: 'vd.mjs approval-request <run> <ID> → collab request_user_approval with that exact summary → vd.mjs approval-link <run> <apr_id> → owner runs collab approve',
  spec: 'write spec.json for the approved concept (spec.schema.json); vd.mjs mark <run> spec done',
  implement: 'implementation plan → collab task with the approval id → edits; vd.mjs check-approval before the first edit',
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
      const screen = args[0]
      if (!screen) throw new vd.VdError('usage: vd.mjs init <screen>', 64)
      const { dir, runId } = vd.allocateRunDir(repoRoot(), screen)
      vd.writeState(dir, vd.newState({ runId, screen }))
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
      const st = vd.STAGES.find((s) => s.id === stage)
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
      const recipe = (args[1] || '').split(',').filter(Boolean).map((kv) => kv.split('='))
      if (!recipe.length || recipe.some((p) => p.length !== 2)) throw new vd.VdError('usage: vd.mjs combine RUN part=ID[,part=ID…]', 64)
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
      const merge = { recipe: Object.fromEntries(recipe), from, warnings, at: new Date().toISOString() }
      fs.writeFileSync(path.join(dir, 'merge-H.json'), JSON.stringify(merge, null, 2) + '\n')
      out('merge-H.json written')
      for (const w of warnings) out(`warning: ${w}`)
      return 0
    }
    case 'concepts-collect': {
      const dir = resolveRun(args[0])
      const state = vd.readState(dir)
      const explore = fs.existsSync(path.join(dir, 'explore.json')) ? readJson(path.join(dir, 'explore.json')) : { variants: [] }
      const prevFile = path.join(dir, 'concepts.json')
      const prev = fs.existsSync(prevFile) ? readJson(prevFile) : { concepts: [] }
      const fpFile = path.join(dir, '.concepts-fingerprints.json')
      const prevFps = fs.existsSync(fpFile) ? readJson(fpFile) : {}
      const fps = {}
      const meta = fs.existsSync(path.join(dir, 'concepts-meta.json')) ? readJson(path.join(dir, 'concepts-meta.json')) : {}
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
            const srcMeta = meta[src] || {}
            const prevSrc = prev.concepts.find((x) => x.id === src) || {}
            return (srcMeta.behaviour_changes || prevSrc.behaviour_changes || []).map((b) => `${src}: ${b}`)
          })
          c.behaviour_changes = [...new Set([...c.behaviour_changes, ...inherited])]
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
        const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-chrome-'))
        const r = spawnSync(chrome, ['--headless=new', '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${profile}`, `--window-size=${width},${height}`, `--force-device-scale-factor=${scale}`, `--screenshot=${png}`, `file://${html}`], { encoding: 'utf8', timeout: 60000 })
        fs.rmSync(profile, { recursive: true, force: true })
        if (r.status !== 0 || !fs.existsSync(png)) throw new vd.VdError(`Chrome failed on ${id}: ${(r.stderr || '').slice(-400)}`, 69)
        out(`${id} → ${png}`)
      }
      return 0
    }
    case 'preview': {
      const dir = resolveRun(args[0])
      const state = vd.readState(dir)
      const width = Number(flag(args, '--width') || 440)
      const height = Number(flag(args, '--height') || 956)
      const conceptState = flag(args, '--state') || null
      fs.writeFileSync(path.join(dir, 'preview.html'), vd.buildPreview(dir, state, { device: { width, height }, conceptState }))
      out(path.join(dir, 'preview.html'))
      return 0
    }
    case 'approval-request': {
      const dir = resolveRun(args[0])
      if (!args[1]) throw new vd.VdError('usage: vd.mjs approval-request RUN CONCEPT_ID', 64)
      const state = vd.readState(dir)
      const a = vd.recordApprovalRequest(state, dir, args[1])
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
    default:
      process.stderr.write(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 30).map((l) => l.replace(/^\/\/ ?/, '')).join('\n') + '\n')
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
