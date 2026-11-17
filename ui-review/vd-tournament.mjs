// Visual Design Tournament — the competitive mode of the Visual Design Studio (skills/visual-design/SKILL.md).
//
// A tournament is a run (vd-lib.mjs) with `mode: "tournament"`: the same run directory, state.json, approval
// gate, spec, implement and validate stages, but the concepts come from several independent competitors
// instead of one designer, and each competitor's concept goes through peer review and its own refinement
// before the owner compares them.
//
//   brief/                         the inputs every competitor gets, fingerprinted (brief.json)
//   competitors/<agent>/r0/        first-round concept: concept.json (tournament-concept.schema.json minus
//                                  html), concept.html, concept.html.png (+ concept.<device>.png)
//   competitors/<agent>/r1/        refined concept (same files) — r0 stays
//   competitors/hybrid/h<N>/       a hybrid built by one competitor from the owner's recipe (merge-H.json)
//   reviews/<reviewer>-on-<author>.<round>.json   one peer review (an entry of tournament-review.schema.json)
//   tournament.json                phases, participants, statuses, models, timings, current round per agent
//
// Phases: compete-r0 · review-r<N> · refine-r<N> (N ≥ 1) · hybrid-h<N> · review-h<N>. A phase is begun per
// participant (`stageBegin` — a private staging directory outside the repository, the prompt, the image
// list), the agent runs read-only and writes nothing, its reply is parsed and rendered into the staging
// directory (`stageFinish`), and only `collect` moves results into the run — and only when every expected
// participant has finished, failed or been marked unavailable. Until then nothing a competitor produced is
// in the run, so a competitor still working cannot read another's finished concept from it. This is sealing,
// not a sandbox: a read-only agent can still read the file system, so every first-round log is scanned for
// paths of other competitors, other runs and other staging directories, and a hit is reported as a breach.
//
// No model is called here; tournament.sh launches the vendors. No dependencies beyond node.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as vd from './vd-lib.mjs'
import { firstJsonObject } from './gemini-parse.mjs'
import * as va from './vd-adaptive.mjs'

export const COMPETITORS = Object.freeze(['claude', 'codex', 'gemini'])
// Concept letters in concepts.json (one capital letter, the existing approval gate's id).
export const LETTER = Object.freeze({ claude: 'C', codex: 'X', gemini: 'G', hybrid: 'H' })
// The registry rung each vendor competes on: all L2, so the competition is between designers, not budgets.
export const VENDOR_REF = Object.freeze({ claude: 'opus', codex: 'sol', gemini: 'gemini-pro-low' })
export const MAX_REFINE_ROUNDS = 3 // r1 by default; r2, r3 only when the owner asks (requestRound)
export const MAX_ATTEMPTS = 2 // a failed participant may be begun once more, then it stays failed
export const T_FILE = 'tournament.json'
const AGENT_RE = /^[a-z][a-z0-9-]{0,31}$/

// ---------- stage graph ----------

const studioTail = vd.STAGES.filter((s) => ['approval', 'spec', 'implement', 'validate', 'report'].includes(s.id))
export const TOURNAMENT_STAGES = Object.freeze([
  { id: 'capture', needs: [], outputs: ['baseline-*.png'] },
  { id: 'brief', needs: ['capture'], outputs: ['brief/brief.json'], noSkip: true, check: (st, dir) => briefProblem(dir) },
  { id: 'compete', needs: ['brief'], outputs: [T_FILE], noSkip: true, check: (st, dir) => competeProblem(dir) },
  { id: 'crossreview', needs: ['compete'], outputs: [T_FILE], noSkip: true, check: (st, dir) => reviewProblem(dir, 'review-r0') },
  { id: 'refine', needs: ['crossreview'], outputs: [T_FILE], check: (st, dir) => refineProblem(dir) },
  { id: 'review', needs: ['refine'], outputs: ['preview.html', 'concepts.json'], schema: { 'concepts.json': 'concepts.schema.json' } },
  ...studioTail
])
vd.registerMode('tournament', TOURNAMENT_STAGES)

// ---------- files ----------

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'))
function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n')
  fs.renameSync(tmp, file)
}

// Competitors of one phase run in parallel and each records its own progress in tournament.json, so every
// read-modify-write of it holds this lock. Critical sections are short — rendering happens outside it
// (stageFinish) — and the lock is a file naming its holder (pid, host, a random token):
//   - it is taken with open(O_CREAT|O_EXCL), which the kernel decides;
//   - it is taken over only when its holder is a process of this host that no longer exists — never because
//     it is old (Codex review 16.10.2026, finding 9: a slow render outlived the 120 s age limit, a second
//     process took the lock over, and the first then deleted the second's lock);
//   - a takeover renames the lock away first (rename is atomic: of two breakers exactly one wins);
//   - release removes the lock only if it still carries the holder's own token.
// Between the create and the write of the owner there is an instant where the file is empty; an empty or
// unreadable lock younger than LOCK_WRITE_WINDOW_MS is held, not stale. A recycled pid can keep a dead
// holder's lock looking alive; the error then names the holder so a person can remove it.
export const LOCK_FILE = '.tournament.lock.json'
const LOCK_WRITE_WINDOW_MS = 5000
const LOCK_WAIT_MS = Number(process.env.VD_LOCK_WAIT_MS || 60000)
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}
export function readLockOwner(lock) {
  try {
    const raw = fs.readFileSync(lock, 'utf8')
    return raw.trim() ? JSON.parse(raw) : { empty: true }
  } catch (e) {
    return e.code === 'ENOENT' ? null : { empty: true }
  }
}
// Pure: may a lock with this owner, last written at mtimeMs, be taken over now?
export function lockTakeoverAllowed(owner, mtimeMs, now, { host = os.hostname(), alive = pidAlive } = {}) {
  if (!owner) return false
  if (owner.empty) return now - mtimeMs > LOCK_WRITE_WINDOW_MS
  if (owner.host !== host) return false
  return !alive(owner.pid)
}
export function withLock(runDir, fn) {
  const lock = path.join(runDir, LOCK_FILE)
  const token = crypto.randomBytes(12).toString('hex')
  const deadline = Date.now() + LOCK_WAIT_MS
  // The lock file is born complete: the owner is written to a private file first and hard-linked into place
  // (link fails with EEXIST like O_EXCL does), so no other process ever sees it empty (round 2, finding 3).
  const mine = `${lock}.${process.pid}-${token}`
  fs.writeFileSync(mine, JSON.stringify({ pid: process.pid, host: os.hostname(), token, at: new Date().toISOString(), cmd: process.argv.slice(2, 5).join(' ') }), { mode: 0o600 })
  try {
    for (;;) {
      try {
        fs.linkSync(mine, lock)
        break
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
      }
      const owner = readLockOwner(lock)
      let mtimeMs
      try {
        mtimeMs = fs.statSync(lock).mtimeMs
      } catch {
        continue
      }
      if (lockTakeoverAllowed(owner, mtimeMs, Date.now())) {
        const away = `${lock}.stale-${process.pid}-${token}`
        try {
          fs.renameSync(lock, away)
        } catch {
          continue // another breaker won the rename
        }
        // What was moved must be the dead holder we judged. If another breaker replaced it in between with a
        // live lock (ABA), put that one back; if the slot was taken again meanwhile, that lock stays and the
        // moved one is dropped — a two-breaker race on a dead holder, logged, not prevented.
        const moved = readLockOwner(away)
        if (moved && owner && moved.token !== owner.token) {
          try {
            fs.linkSync(away, lock)
          } catch {
            process.stderr.write(`vd-tournament: lock race while breaking a dead holder's lock (${lock})\n`)
          }
        }
        fs.rmSync(away, { force: true })
        continue
      }
      if (Date.now() > deadline) {
        const who = owner && !owner.empty ? `pid ${owner.pid} on ${owner.host} since ${owner.at} (${owner.cmd})` : 'an unreadable lock file'
        throw new vd.VdError(`tournament.json is locked by ${who} — wait for it; remove ${lock} only if that process is gone`, 75)
      }
      sleepMs(50)
    }
  } finally {
    fs.rmSync(mine, { force: true })
  }
  try {
    return fn()
  } finally {
    const owner = readLockOwner(lock)
    if (owner && owner.token === token) fs.rmSync(lock, { force: true })
  }
}

export function readT(runDir) {
  const f = path.join(runDir, T_FILE)
  if (!fs.existsSync(f)) throw new vd.VdError('no tournament.json — build the brief first (vd.mjs brief RUN)', 66)
  return readJson(f)
}
export const writeT = (runDir, t) => writeJsonAtomic(path.join(runDir, T_FILE), t)

// Where each participant's staging directory is lives in an owner-only file outside every repository, never
// in tournament.json: a competitor reading the run could otherwise find and read another's sealed work
// (Codex review 16.10.2026, finding 3).
function stagingFile(runDir) {
  const root = process.env.VD_STAGING_STORE || path.join(os.homedir(), '.agent-collab-kit', 'vd-staging')
  return path.join(root, `${crypto.createHash('sha256').update(path.resolve(runDir)).digest('hex').slice(0, 24)}.json`)
}
// The recorded path is read back from a file, and collect copies from it and removes it recursively — so it
// is trusted only if it really is one of our staging directories: a directory directly under the temp root,
// named vd-stage-*, not a symlink, owned by this user (Codex review 16.10.2026, round 2, finding 1).
export function stagingProblem(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return 'not an absolute path'
  let real, st
  try {
    st = fs.lstatSync(dir)
    real = fs.realpathSync(dir)
  } catch {
    return 'does not exist'
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return 'not a directory'
  if (path.dirname(real) !== fs.realpathSync(os.tmpdir()) || !/^vd-stage-[A-Za-z0-9]+$/.test(path.basename(real))) return 'not a vd-stage-* directory of the temp root'
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return 'not owned by this user'
  return null
}
export function getStaging(runDir, phase, agent) {
  const f = stagingFile(runDir)
  const dir = fs.existsSync(f) ? readJson(f)[`${phase}/${agent}`] || null : null
  if (!dir) return null
  const why = stagingProblem(dir)
  if (why) throw new vd.VdError(`the staging directory recorded for ${agent} in ${phase} is not trusted (${why}): ${dir}`, 65)
  return dir
}
function setStaging(runDir, phase, agent, dir) {
  const f = stagingFile(runDir)
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 })
  const all = fs.existsSync(f) ? readJson(f) : {}
  if (dir) all[`${phase}/${agent}`] = dir
  else delete all[`${phase}/${agent}`]
  const tmp = `${f}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, f)
}

function assertTournament(state) {
  if (state.mode !== 'tournament') throw new vd.VdError(`run ${state.run_id} is not a tournament (vd.mjs init <screen> --mode tournament)`, 64)
}

// ---------- brief ----------

// The brief is what makes "equivalent source materials" checkable: every file a competitor is given, with
// its hash, and one fingerprint over them that each participant records when it begins.
function buildBriefUnlocked(runDir, state, { devices, designBrief, competitors = COMPETITORS, skills = null, matrix = null, adaptiveWaiver = null, chrome = null, assets = null, dna = null }) {
  assertTournament(state)
  const t = fs.existsSync(path.join(runDir, T_FILE)) ? readT(runDir) : null
  if (t && Object.keys(t.phases).length) throw new vd.VdError('the brief is locked: a phase already began on it — start a new run to change the inputs', 1)
  for (const c of competitors) if (!AGENT_RE.test(c) || c === 'hybrid') throw new vd.VdError(`competitor id '${c}' is not valid`, 64)
  if (new Set(competitors).size !== competitors.length || competitors.length < 2) throw new vd.VdError('a tournament needs at least two distinct competitors', 64)
  if (!devices.length) throw new vd.VdError('at least one device (name:WxH)', 64)
  // Adaptive design is mandatory (owner, 26.10.2026, reverses 16.10.2026): every competitor designs for, and is
  // rendered at, every configuration of the device matrix. Without one only the owner's own words excuse it.
  if (adaptiveWaiver !== null && !String(adaptiveWaiver).trim()) throw new vd.VdError('an adaptive waiver needs the owner\'s words, not a blank', 64)
  if (!(matrix && matrix.length) && !adaptiveWaiver) throw new vd.VdError('adaptive design is mandatory: a tournament brief needs a device matrix (or --adaptive-waiver "<the owner\'s words>")', 64)
  // Coverage is owned here, not by the CLI (Codex review 26.10.2026, MATRIX-COVERAGE): a library caller cannot
  // pass a matrix that checks nothing.
  if (matrix && matrix.length && !adaptiveWaiver) {
    const gaps = va.coverageProblems(matrix)
    if (gaps.length) throw new vd.VdError(`the device matrix checks too little: ${gaps.join('; ')} — fix the matrix or pass --adaptive-waiver "<the owner's words>"`, 65)
  }
  const ctx = path.join(runDir, 'context.md')
  if (!fs.existsSync(ctx)) throw new vd.VdError(`${ctx} missing — the lead writes the screen context first`, 66)
  if (!designBrief || !fs.existsSync(designBrief)) throw new vd.VdError('design brief missing (--design-brief FILE: the app-wide design context every competitor gets)', 66)
  const baselines = vd.matchOutputs(runDir, 'baseline-*.png')
  if (!baselines.length) throw new vd.VdError('no baseline-*.png — capture first', 66)
  const bdir = path.join(runDir, 'brief')
  fs.rmSync(bdir, { recursive: true, force: true })
  fs.mkdirSync(bdir)
  const copy = (src, name) => fs.copyFileSync(src, path.join(bdir, name))
  for (const b of baselines) {
    copy(path.join(runDir, b), b)
    const meta = b.replace(/\.png$/, '.meta.json')
    if (fs.existsSync(path.join(runDir, meta))) copy(path.join(runDir, meta), meta)
  }
  copy(ctx, 'context.md')
  copy(designBrief, 'design-brief.md')
  // The app's chrome as one shared HTML skeleton (status bar, top chrome, tab bar) and ready-cut assets (the
  // photo, avatars): every competitor starts from the same frame and draws only the screen, instead of
  // redrawing the app's chrome or cropping a screenshot with its interface in it (Feed pilot, 16.10.2026).
  // The product's design profile ("design DNA"): confirmed facts and proposed directions, the same for everyone.
  if (dna) {
    if (!fs.existsSync(dna) || !fs.statSync(dna).isFile()) throw new vd.VdError(`--dna ${dna}: not a file`, 66)
    copy(dna, 'design-dna.md')
  }
  if (chrome) {
    if (!fs.existsSync(chrome) || !fs.statSync(chrome).isFile()) throw new vd.VdError(`--chrome ${chrome}: not a file`, 66)
    copy(chrome, 'chrome.html')
  }
  if (assets) {
    if (!fs.existsSync(assets) || !fs.statSync(assets).isDirectory()) throw new vd.VdError(`--assets ${assets}: not a directory`, 66)
    fs.mkdirSync(path.join(bdir, 'assets'))
    for (const e of fs.readdirSync(assets, { withFileTypes: true })) {
      if (!e.isFile() || e.name.startsWith('.')) continue // files only: no links, no subdirectories
      fs.copyFileSync(path.join(assets, e.name), path.join(bdir, 'assets', e.name))
    }
  }
  // `skills` — a function (destDir) → package manifest (skills-lib.mjs buildPackage), or null for no package.
  // The package is inside brief/, so it is in the fingerprint: every competitor reads the same guidance.
  const skillsManifest = skills ? skills(path.join(bdir, 'skills')) : null
  const travel = !!(skillsManifest && skillsManifest.domains.includes('travel'))
  const brief = { files: briefFiles(bdir), devices, competitors, skills: skillsManifest, travel, matrix, adaptive_waiver: adaptiveWaiver, design_brief_source: path.resolve(designBrief), built_at: new Date().toISOString() }
  brief.sha256 = briefSha(brief.files)
  writeJsonAtomic(path.join(bdir, 'brief.json'), brief)
  writeT(runDir, { run_id: state.run_id, competitors, brief_sha256: brief.sha256, devices, matrix, adaptive_waiver: adaptiveWaiver, phases: {}, current: {}, extra_rounds: [], hybrids: {} })
  return brief
}

// Every file of the brief, recursively (the design-skills package lives in brief/skills/), except brief.json.
function briefFiles(bdir, rel = '') {
  const out = []
  for (const e of fs.readdirSync(path.join(bdir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith('.') || (!rel && e.name === 'brief.json')) continue
    const name = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...briefFiles(bdir, name))
    else if (e.isFile()) out.push({ name, sha256: vd.sha256File(path.join(bdir, name)) })
  }
  return out
}
const briefSha = (files) => crypto.createHash('sha256').update(JSON.stringify(files.map((f) => [f.name, f.sha256]))).digest('hex')

export function briefProblem(runDir) {
  const f = path.join(runDir, 'brief', 'brief.json')
  if (!fs.existsSync(f)) return 'no brief/brief.json'
  const brief = readJson(f)
  const now = briefSha(briefFiles(path.join(runDir, 'brief')))
  if (now !== brief.sha256) return 'brief files changed after the brief was built — rebuild it (vd.mjs brief) before any phase begins'
  return null
}

// ---------- phases ----------

export function parsePhase(phase) {
  const m = /^(compete|review|refine|hybrid)-(r|h)([0-9]+)$/.exec(phase || '')
  if (!m) throw new vd.VdError(`phase '${phase}' must be compete-r0, review-r<N>, refine-r<N>, hybrid-h<N> or review-h<N>`, 64)
  const [, task, kind, nStr] = m
  const n = Number(nStr)
  const round = `${kind}${n}`
  if (task === 'compete' && round !== 'r0') throw new vd.VdError('only compete-r0 exists', 64)
  if (task === 'refine' && (kind !== 'r' || n < 1)) throw new vd.VdError('refine rounds are r1, r2, …', 64)
  if (task === 'hybrid' && kind !== 'h') throw new vd.VdError('hybrid phases are hybrid-h<N>', 64)
  if (task === 'review' && kind === 'h' && n < 1) throw new vd.VdError('hybrid numbers start at h1', 64)
  if (task === 'hybrid' && n < 1) throw new vd.VdError('hybrid numbers start at h1', 64)
  return { task, kind, n, round }
}

const conceptPhase = (round) => (round === 'r0' ? 'compete-r0' : round.startsWith('h') ? `hybrid-${round}` : `refine-${round}`)
const okIn = (t, phase) => {
  const p = t.phases[phase]
  return p && p.collected_at ? Object.entries(p.participants).filter(([, v]) => v.status === 'ok').map(([k]) => k) : []
}
export const collected = (t, phase) => !!(t.phases[phase] && t.phases[phase].collected_at)
export const conceptDir = (runDir, agent, round) => path.join(runDir, 'competitors', agent, round)

// Who must take part in a phase, given what was collected before it. Throws when the phase cannot begin.
export function expectedParticipants(t, phase) {
  const { task, kind, n, round } = parsePhase(phase)
  if (task === 'compete') return [...t.competitors]
  if (task === 'review' && kind === 'r') {
    const src = conceptPhase(round)
    if (!collected(t, src)) throw new vd.VdError(`${phase} needs ${src} collected first`, 1)
    const ok = okIn(t, src)
    if (ok.length < 2) throw new vd.VdError(`${phase}: fewer than two concepts in ${src} — nobody to review against`, 1)
    return ok
  }
  if (task === 'refine') {
    const rev = `review-r${n - 1}`
    if (!collected(t, rev)) throw new vd.VdError(`${phase} needs ${rev} collected first`, 1)
    if (n > 1 && !t.extra_rounds.some((r) => r.round === n)) throw new vd.VdError(`refine round ${n} was not requested — the default is one round (vd.mjs request-round RUN ${n} "<owner's words>")`, 1)
    return okIn(t, conceptPhase(`r${n - 1}`))
  }
  if (task === 'hybrid') {
    const h = t.hybrids[round]
    if (!h) throw new vd.VdError(`${phase}: no hybrid ${round} recorded (vd.mjs hybrid-request RUN AGENT)`, 1)
    return [h.author]
  }
  // review-h<N>: every competitor that has a concept, except the hybrid's author.
  if (!collected(t, `hybrid-${round}`) || !okIn(t, `hybrid-${round}`).length) throw new vd.VdError(`${phase} needs hybrid-${round} collected with a concept`, 1)
  return okIn(t, 'compete-r0').filter((a) => a !== t.hybrids[round].author)
}

// Which concepts a reviewer is shown: every other competitor's concept of that round (never its own), or
// the hybrid. This is the review matrix — `reviewMatrix` lists it for the whole phase.
export function reviewTargets(t, phase, reviewer) {
  const { kind, round } = parsePhase(phase)
  if (kind === 'h') return [{ author: 'hybrid', round }]
  return okIn(t, conceptPhase(round)).filter((a) => a !== reviewer).map((author) => ({ author, round }))
}
export function reviewMatrix(t, phase) {
  return expectedParticipants(t, phase).flatMap((reviewer) => reviewTargets(t, phase, reviewer).map((x) => ({ reviewer, author: x.author, round: x.round })))
}

// ---------- begin / finish / collect ----------

function participant(t, phase, agent) {
  const ph = (t.phases[phase] = t.phases[phase] || { participants: {}, collected_at: null })
  return (ph.participants[agent] = ph.participants[agent] || { status: 'pending', attempts: 0 })
}

function fill(template, vars) {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m))
}

// The adaptive contract every competitor gets: the configurations the HTML is rendered and checked at, and
// how the shared renderer tells the page which one it is.
export function adaptiveText(matrix, task) {
  if (!matrix || !matrix.length) return '(no device matrix in this brief — design for the device above)'
  const rows = matrix
    .filter((c) => c.capture !== 'n/a')
    .map((c) => `- \`${c.id}\` ${c.label}: ${c.width}×${c.height} pt, ${c.class} width${c.type_scale && c.type_scale !== 1 ? `, Dynamic Type ×${c.type_scale}` : ''}, safe top ${c.safe ? c.safe.top : 0} / bottom ${c.safe ? c.safe.bottom : 0}${c.hinge && c.hinge.applies === 'active' ? `, FOLD: ${c.hinge.axis} band ${c.hinge.width} pt at ${c.hinge.at} pt` : ''}${c.mandatory ? '' : ' (advisory)'}`)
  const na = matrix.filter((c) => c.capture === 'n/a').map((c) => `\`${c.id}\` — ${c.capture_reason}`)
  const contract = [
    'Your ONE HTML document is rendered by the shared browser at EVERY configuration below and its layout is measured there: controls off-screen, overlapping, smaller than 44 pt, under the status bar or home indicator, text clipped, anything on an active fold. A static mockup that only works at one size fails the others.',
    'The renderer sets, before your CSS runs: `<html data-vd-config="<id>" data-vd-class="compact|regular" [data-vd-hinge data-vd-hinge-axis="horizontal|vertical"]>` and CSS variables `--vd-width`, `--vd-height`, `--vd-type-scale` (multiply your font sizes by it), `--vd-safe-top`, `--vd-safe-bottom`, `--vd-hinge-at`, `--vd-hinge-width`. Size `body` from `--vd-width`/`--vd-height` and adapt with CSS (`[data-vd-class=regular]`, `@media (min-width: …)`), never with the configuration id as a device name.',
    'Mark custom tappable elements `data-vd-control`; a visually small control with a larger hit area: `data-vd-hit-width`/`data-vd-hit-height` (points). Map or media layers that may run under the fold or the bars: `data-vd-span` / `data-vd-safe="ignore"` on that layer only — never on controls or text. System chrome that does not follow Dynamic Type (the status bar, a map SDK logo): `data-vd-system`. Every other text scales with `--vd-type-scale` — at accessibility sizes it is measured.',
    'The product decides by available space and capabilities (size class, container size, ReservedRegion), not by device model. On the Duo inner display decide whether extra space improves the screen (e.g. map + detail, map + media) — one column is a valid answer if you say why; no separate layout per posture.'
  ]
  const ask = task === 'review' ? 'Judge each concept at every configuration (its per-configuration renders are listed with it) and fill the adaptive scores and `adaptive_issues`.' : 'Fill `adaptive` completely, with one `per_configuration` entry per configuration id below.'
  return [...contract, '', 'Configurations:', ...rows, ...(na.length ? ['', 'Not applicable to this product: ' + na.join('; ')] : []), '', ask].join('\n')
}

// The product's design profile, when the brief has one: the same file for every competitor. Confirmed facts
// bind; proposed directions are each competitor's to interpret — the profile shares context, not a layout.
export function dnaText(bdir) {
  if (!fs.existsSync(path.join(bdir, 'design-dna.md'))) return '(no product design profile in this brief — rely on the design brief)'
  return `Read ${bdir}/design-dna.md fully — the product's design profile. Its CONFIRMED part is what the product is and already does (with sources): do not contradict it and do not invent features beyond it. Its PROPOSED directions and pillars are guidance you interpret in your own way — the other competitors read the same file, so your concept is worth something only if it is YOUR reading of it, not the most literal one.`
}

// Travel-specific review: the questions every reviewer answers with evidence when the product is a travel app.
export const TRAVEL_QUESTIONS = Object.freeze([
  ['evokes_travel', 'Does the interface evoke exploration and travel (not a generic app with travel photos)?'],
  ['memories_first', "Does it prioritise the traveller's memories and experiences?"],
  ['photography', 'Are photographs presented effectively (hero, aspect respected, nothing on the subject)?'],
  ['map_understanding', 'Does the map support geographic understanding (route, places, orientation)? Answer "no map on this screen" when there is none.'],
  ['routes_locations', 'Are routes and locations visually understandable at a glance?'],
  ['storytelling', 'Does the interface support storytelling (sequence, moments, people)?'],
  ['emotional_balance', 'Is it emotionally engaging without being visually overwhelming?'],
  ['premium_distinctive', 'Does it feel premium and distinctive — recognisable without its logo?'],
  ['real_world_use', 'Is it practical for real-world travel use (one hand, outdoors, poor network)?'],
  ['identity_fit', "Is it consistent with the product's identity (its design profile and existing system)?"]
])
export const TRAVEL_SCORES = Object.freeze(['travel_evocation', 'memory_focus', 'map_understanding', 'route_legibility', 'storytelling', 'emotional_balance', 'real_world_use', 'identity_fit'])
export const isTravelBrief = (brief) => !!(brief && brief.travel)
export function travelText(brief, task) {
  if (!isTravelBrief(brief)) return '(not a travel-product brief — no travel rubric)'
  if (task !== 'review') return 'This is a travel storytelling product: the design-skill package includes travel-design-intelligence (pillars Travel Editorial, Cinematic Journey, Modern Explorer — applied by the function of THIS screen, never mechanically). Say in your rationale which pillar leads here and why.'
  return [
    'This is a travel storytelling product. Besides the general scores, judge each concept as travel design:',
    `- scores ${TRAVEL_SCORES.join(', ')} (1–10, same scale);`,
    '- `travel_evidence`: one entry for EACH question below (`question` = its id), with `verdict` (yes / partly / no), `evidence` (the region of the render or the spec field you point at) and `recommendation` (concrete enough to draw: element, change, why):',
    ...TRAVEL_QUESTIONS.map(([id, q]) => `  - ${id}: ${q}`)
  ].join('\n')
}

// The review schema of a brief: the generic one, plus travel scores and evidence when the product is a travel app.
export function reviewSchema(schemaDir, brief) {
  const s = JSON.parse(JSON.stringify(vd.loadSchema(schemaDir, 'tournament-review.schema.json')))
  if (!isTravelBrief(brief)) return s
  const it = s.properties.reviews.items
  for (const k of TRAVEL_SCORES) {
    it.properties.scores.properties[k] = { $ref: '#/$defs/score' }
    it.properties.scores.required.push(k)
  }
  it.properties.travel_evidence = {
    type: 'array',
    description: 'One entry per travel question of the prompt, with evidence and a drawable recommendation.',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['question', 'verdict', 'evidence', 'recommendation'],
      properties: {
        question: { type: 'string', enum: TRAVEL_QUESTIONS.map(([id]) => id) },
        verdict: { type: 'string', enum: ['yes', 'partly', 'no'] },
        evidence: { type: 'string' },
        recommendation: { type: 'string' }
      }
    }
  }
  it.required.push('travel_evidence')
  return s
}

// What the prompt says about the shared skeleton and assets, when the brief has them.
export function chromeText(bdir) {
  const lines = []
  if (fs.existsSync(path.join(bdir, 'chrome.html'))) {
    lines.push(`- Start from ${bdir}/chrome.html — the app's own chrome (status bar, top chrome, tab bar) as HTML. Copy it into your document and keep those parts as they are: they are the app's, the same in every concept, and not what this tournament redesigns — unless context.md lists them under CAN CHANGE and you change them on purpose (then say so in \`behaviour_changes\` or the rationale). Put your screen in the element the skeleton marks for it.`)
  }
  if (fs.existsSync(path.join(bdir, 'assets'))) {
    const files = fs.readdirSync(path.join(bdir, 'assets')).sort()
    lines.push(`- Ready-cut images in ${bdir}/assets/ (use them by relative path \`../../../brief/assets/<file>\`, never crop the screenshot instead): ${files.join(', ')}.`)
  }
  return lines.length ? lines.join('\n') : '(no shared chrome skeleton or assets in this brief)'
}

const schemaFor = (task) => (task === 'review' ? 'tournament-review.schema.json' : 'tournament-concept.schema.json')

// Prepare one participant: staging directory, prompt, image list. Returns what tournament.sh needs.
function stageBeginUnlocked(runDir, state, phase, agent, { schemaDir, projectContext = '', model, vendor, launch = null }) {
  assertTournament(state)
  if (state.cancelled) throw new vd.VdError(`run cancelled: ${state.cancelled.reason}`, 1)
  const bp = briefProblem(runDir)
  if (bp) throw new vd.VdError(bp, 1)
  const t = readT(runDir)
  const { task, round } = parsePhase(phase)
  if (collected(t, phase)) throw new vd.VdError(`${phase} is already collected — results are never regenerated in place; start a new run or a new round`, 1)
  const expected = expectedParticipants(t, phase)
  if (!expected.includes(agent)) throw new vd.VdError(`${agent} is not a participant of ${phase} (expected: ${expected.join(', ')})`, 64)
  const p = participant(t, phase, agent)
  if (p.status === 'running') throw new vd.VdError(`${agent} is already running ${phase} (begun ${p.started_at}); vd.mjs stage-abort RUN ${phase} ${agent} first`, 1)
  if (p.status === 'ok') throw new vd.VdError(`${agent} already finished ${phase}`, 1)
  if (p.status === 'unavailable') throw new vd.VdError(`${agent} was marked unavailable for ${phase}: ${p.reason}`, 1)
  if (p.attempts >= MAX_ATTEMPTS) throw new vd.VdError(`${agent} failed ${phase} ${p.attempts} times — mark it unavailable (vd.mjs mark-unavailable) and collect`, 1)
  const brief = readJson(path.join(runDir, 'brief', 'brief.json'))
  // A brief built in the style-first interval (16-26.10.2026) has neither a matrix nor a waiver: its replies carried
  // an adaptive risk note instead of the adaptive design, so it cannot take new phases. Its concepts stay.
  if (!(brief.matrix && brief.matrix.length) && !brief.adaptive_waiver) throw new vd.VdError('this run\'s brief has no device matrix (built while a tournament chose the style only) — its concepts can still be compared and approved, but new phases need a new run', 1)
  const dev = brief.devices[0]
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-stage-'))
  fs.chmodSync(staging, 0o700)
  // The concept is rendered inside staging at the depth it will have in the run, so `../../../brief/x.png`
  // resolves the same way before and after collect.
  fs.symlinkSync(path.join(runDir, 'brief'), path.join(staging, 'brief'))
  const bdir = path.join(runDir, 'brief')
  const baselines = brief.files.filter((f) => /^baseline-.*\.png$/.test(f.name)).map((f) => path.join(bdir, f.name))
  const images = [...baselines]
  const vars = {
    AGENT: agent,
    RUN_DIR: runDir,
    BRIEF_DIR: bdir,
    BRIEF_SHA: brief.sha256.slice(0, 16),
    DEVICE: `${dev.name} ${dev.width}×${dev.height} pt`,
    WIDTH: dev.width,
    HEIGHT: dev.height,
    MODEL: model || '',
    PROJECT_CONTEXT: projectContext.trim() || '(no project context registered — rely on the brief)',
    IMAGES: baselines.map((f) => `- ${f}`).join('\n'),
    CHROME: chromeText(bdir),
    DNA: dnaText(bdir),
    TRAVEL: travelText(brief, task),
    SKILLS: brief.skills
      ? `${bdir}/skills/INDEX.md — the design-skill package for this screen (domains: ${brief.skills.domains.join(', ')}; skills: ${brief.skills.skills.map((s) => s.id).join(', ')}). Read the index first and open the files whose topic your decisions depend on. The brief and the project's design system win over any skill. Name what you relied on in \`skills_used\`.`
      : '(no design-skill package in this brief — leave `skills_used` empty)',
    ADAPTIVE: adaptiveText(brief.matrix, task)
  }
  const describe = (author, r) => {
    const d = conceptDir(runDir, author, r)
    images.push(path.join(d, 'concept.html.png'))
    // Per-configuration renders and their measured layout reports, when the brief has a device matrix.
    const per = (brief.matrix || []).filter((c) => fs.existsSync(path.join(d, `concept.${c.id}.png`)))
    for (const c of per) images.push(path.join(d, `concept.${c.id}.png`))
    const perText = per.length ? `\n  per configuration: ${per.map((c) => `${c.id} → ${path.join(d, `concept.${c.id}.png`)} (checks: concept.${c.id}.layout.json)`).join('; ')}` : ''
    return `- ${author}: render ${path.join(d, 'concept.html.png')} · specification ${path.join(d, 'concept.json')} · html ${path.join(d, 'concept.html')}${perText}`
  }
  if (task === 'review') vars.TARGETS = reviewTargets(t, phase, agent).map((x) => describe(x.author, x.round)).join('\n')
  if (task === 'refine') {
    const prev = `r${parsePhase(phase).n - 1}`
    vars.OWN = describe(agent, prev)
    const reviews = vd.matchOutputs(path.join(runDir, 'reviews'), `*-on-${agent}.${prev}.json`)
    vars.REVIEWS = reviews.length ? reviews.map((f) => `- ${path.join(runDir, 'reviews', f)}`).join('\n') : '- (no reviews were collected — every reviewer failed; refine from your own judgement and say so)'
  }
  if (task === 'hybrid') {
    const h = t.hybrids[round]
    // Each part with the concept it comes from and, when the owner named it, the travel pillar it is taken for.
    vars.RECIPE = JSON.stringify(Object.fromEntries(Object.entries(h.recipe).map(([part, id]) => [part, h.pillars && h.pillars[part] ? `${id} — as ${h.pillars[part]}` : id])))
    vars.NOTE = h.note || '(none)'
    vars.TARGETS = h.sources.map((s) => describe(s.agent, s.round)).join('\n')
  }
  // A review of a travel product answers the travel rubric too: its schema is written into staging, so the
  // vendor's structured output and stage-finish check against the same object.
  let schemaFile = path.join(schemaDir, schemaFor(task))
  if (task === 'review' && isTravelBrief(brief)) {
    schemaFile = path.join(staging, 'reply.schema.json')
    fs.writeFileSync(schemaFile, JSON.stringify(reviewSchema(schemaDir, brief), null, 2) + '\n')
  }
  vars.SCHEMA_NOTE =
    vendor === 'codex'
      ? 'Reply with the JSON object the output schema describes.'
      : `Reply with ONLY one JSON object matching this JSON Schema, nothing else. Use exactly the keys the schema lists for each object — no extra keys (an extra key fails the whole reply), none missing:\n${fs.readFileSync(schemaFile, 'utf8')}`
  const prompt = fill(fs.readFileSync(path.join(schemaDir, `tournament-${task}.prompt.md`), 'utf8'), vars)
  fs.writeFileSync(path.join(staging, 'prompt.md'), prompt)
  fs.writeFileSync(path.join(staging, 'images.txt'), images.join('\n') + '\n')
  setStaging(runDir, phase, agent, staging)
  delete p.staging
  Object.assign(p, { status: 'running', attempts: p.attempts + 1, vendor: vendor || agent, model: model || '', started_at: new Date().toISOString(), finished_at: null, brief_sha256: brief.sha256, reason: null, launch })
  writeT(runDir, t)
  return { staging, prompt: path.join(staging, 'prompt.md'), images, schema: schemaFile, raw: path.join(staging, 'raw.json'), log: path.join(staging, 'agent.log') }
}

// The reply object from what the vendor CLI left in raw.json. Codex writes the object itself (-o with an
// output schema); Claude and agy wrap it in an envelope, and may surround it with prose.
export function extractReply(rawText, vendor) {
  let env
  try {
    env = JSON.parse(rawText)
  } catch {
    const obj = firstJsonObject(rawText)
    if (!obj) throw new vd.VdError('the reply is neither JSON nor contains a JSON object', 65)
    return obj
  }
  if (vendor === 'claude' && env && typeof env === 'object' && ('result' in env || 'structured_output' in env)) {
    if (env.is_error) throw new vd.VdError(`claude reported an error: ${String(env.result || env.subtype || '').slice(0, 300)}`, 65)
    if (env.structured_output && typeof env.structured_output === 'object') return env.structured_output
    const obj = firstJsonObject(String(env.result || ''))
    if (!obj) throw new vd.VdError('no JSON object in the Claude reply', 65)
    return obj
  }
  if (vendor === 'gemini' && env && typeof env === 'object' && 'response' in env) {
    if (env.status && env.status !== 'SUCCESS') throw new vd.VdError(`agy status ${env.status}`, 65)
    const obj = firstJsonObject(typeof env.response === 'string' ? env.response : '')
    if (!obj) throw new vd.VdError('no JSON object in the Gemini reply', 65)
    return obj
  }
  return env
}

// An HTML render the shared pipeline can draw offline and the same way for everyone.
export function htmlProblem(html) {
  if (typeof html !== 'string' || html.length < 200 || !/<(html|body|div)\b/i.test(html)) return 'html is not a document'
  if (/(?:src|href)\s*=\s*["']?\s*(?:https?:)?\/\//i.test(html) || /url\(\s*["']?\s*(?:https?:)?\/\//i.test(html) || /@import/i.test(html)) return 'html loads an external URL — the render must be self-contained'
  if (/<script\b[^>]*\bsrc\s*=/i.test(html)) return 'html loads an external script'
  return null
}

// The renderer's own base style, put in front of every concept's CSS. A browser draws form controls with
// its own defaults — a <button> without a reset is a light-grey slab with a border — and those defaults are
// not anyone's design: on 16.10.2026 they painted the story tile and two tabs of a concept as white blocks
// and hid what the competitor meant. The reset only neutralises control chrome; the concept's own rules come
// after it and win. Same for every competitor, and recorded in the stored concept.html (what is fingerprinted
// is what was drawn).
export const BASE_STYLE = '<style id="vd-base">button,input,select,textarea{-webkit-appearance:none;appearance:none;background:none;border:0;border-radius:0;padding:0;margin:0;color:inherit;font:inherit;line-height:inherit;text-align:inherit;letter-spacing:inherit}button{cursor:pointer}</style>'
export function withBaseStyle(html) {
  if (html.includes('<style id="vd-base">')) return html
  const head = /<head[^>]*>/i.exec(html)
  if (head) return html.slice(0, head.index + head[0].length) + BASE_STYLE + html.slice(head.index + head[0].length)
  const doc = /<html[^>]*>/i.exec(html)
  if (doc) return html.slice(0, doc.index + doc[0].length) + BASE_STYLE + html.slice(doc.index + doc[0].length)
  return BASE_STYLE + html
}

// ---------- render check: rendering defects are fixed by the author before anyone sees the concept ----------
//
// Owner, 16.10.2026: defects of the render are not part of the concept and must not reach the reviewers or
// the owner. After the vendor replied (and before stage-finish seals), tournament.sh runs `render-check`:
// the reply's HTML is drawn at the brief's device, measured in the browser (text glued to text, clipped
// text, controls off the page, an empty page) and looked at by a cheap vision model that names only
// rendering artifacts (duplicated chrome, blank boxes, detached elements) — never the design. Defects go
// back to the same author in a `render-fix` call that may change only `html` (the specification is kept by
// construction: only the new html is taken), at most MAX_RENDER_FIXES times. What remains is recorded on
// the participant and shown, not hidden. Everything happens in the participant's private staging directory.
export const RENDER_CHECKS = Object.freeze(['glued-text', 'clipped-text', 'offscreen', 'empty-render'])
export const MAX_RENDER_FIXES = 2
const RC_FILE = 'render-check.json'

export function renderDefectsFromReport(report) {
  return ((report && report.issues) || [])
    .filter((i) => RENDER_CHECKS.includes(i.check) && i.severity !== 'minor')
    .map((i) => ({ source: 'layout', check: i.check, where: i.element, rect: i.rect || null }))
}

// The reply as it lies in staging, with the participant it belongs to; null when there is nothing to draw
// (a review, an unparseable or invalid reply — stage-finish records those failures itself).
function draftOf(runDir, phase, agent, schemaDir) {
  const { task, round } = parsePhase(phase)
  if (task === 'review') return null
  const t = readT(runDir)
  const p = t.phases[phase] && t.phases[phase].participants[agent]
  if (!p || p.status !== 'running') throw new vd.VdError(`${agent} is not running ${phase}`, 1)
  const staging = getStaging(runDir, phase, agent)
  if (!staging || !fs.existsSync(path.join(staging, 'raw.json'))) return null
  let reply
  try {
    reply = extractReply(fs.readFileSync(path.join(staging, 'raw.json'), 'utf8'), p.vendor)
  } catch {
    return null
  }
  if (vd.validateSchema(reply, vd.loadSchema(schemaDir, schemaFor(task))).length || htmlProblem(reply.html)) return null
  const author = task === 'hybrid' ? 'hybrid' : agent
  return { t, p, staging, reply, round, dir: path.join(staging, 'competitors', author, round), device: t.devices[0] }
}

// measure(htmlFile, outDir, device) → { png, report }   — draws and measures (injected: tests run without Chrome)
// look(png, { device }) → { defects: [{ what, where }], model } | { skipped }   — the vision check (injected)
export function renderCheck(runDir, phase, agent, { schemaDir, measure, look = null, now = new Date() }) {
  const draft = draftOf(runDir, phase, agent, schemaDir)
  if (!draft) return { checked: false, defects: [] }
  fs.mkdirSync(draft.dir, { recursive: true })
  const html = path.join(draft.dir, 'concept.html')
  fs.writeFileSync(html, withBaseStyle(draft.reply.html))
  const { png, report } = measure(html, draft.dir, draft.device)
  const layout = renderDefectsFromReport(report)
  let visual = { skipped: 'no vision check configured' }
  if (look) {
    try {
      visual = look(png, { device: draft.device })
    } catch (e) {
      visual = { skipped: `vision check failed: ${e.message}` }
    }
  }
  const defects = [...layout, ...(visual.defects || []).map((d) => ({ source: 'visual', what: d.what, where: d.where }))]
  const file = path.join(draft.staging, RC_FILE)
  const prev = fs.existsSync(file) ? readJson(file) : { checks: [], fixes: 0 }
  const rec = { at: now.toISOString(), layout, visual: visual.defects || [], visual_model: visual.model || null, visual_skipped: visual.skipped || null, defects }
  writeJsonAtomic(file, { ...prev, checks: [...prev.checks, rec], last: rec })
  return { checked: true, defects, fixes: prev.fixes, png }
}

export function renderFixBegin(runDir, phase, agent, { schemaDir }) {
  const draft = draftOf(runDir, phase, agent, schemaDir)
  if (!draft) throw new vd.VdError('nothing to fix: no valid concept reply in staging', 1)
  const file = path.join(draft.staging, RC_FILE)
  const rc = fs.existsSync(file) ? readJson(file) : null
  if (!rc || !rc.last || !rc.last.defects.length) throw new vd.VdError('no render defects recorded — run render-check first', 1)
  if (rc.fixes >= MAX_RENDER_FIXES) throw new vd.VdError(`${agent} already had ${MAX_RENDER_FIXES} render fixes in ${phase}`, 1)
  const list = rc.last.defects.map((d, i) => `${i + 1}. ${d.source === 'layout' ? `${d.check}: ${d.where}${d.rect ? ` at x${d.rect.x} y${d.rect.y} ${d.rect.w}×${d.rect.h} pt` : ''}` : `${d.what}${d.where ? ` — ${d.where}` : ''}`}`).join('\n')
  const png = path.join(draft.dir, 'concept.html.png')
  const vars = {
    AGENT: agent,
    NAME: draft.reply.concept.name,
    DIRECTION: draft.reply.concept.direction,
    DEVICE: `${draft.device.name} ${draft.device.width}×${draft.device.height} pt`,
    WIDTH: draft.device.width,
    HEIGHT: draft.device.height,
    DEFECTS: list,
    PNG: png,
    HTML: draft.reply.html,
    SCHEMA_NOTE: 'Reply with ONLY one JSON object {"html": "<the whole corrected document>"} — nothing else.'
  }
  const prompt = fill(fs.readFileSync(path.join(schemaDir, 'tournament-render-fix.prompt.md'), 'utf8'), vars)
  const out = path.join(draft.staging, 'render-fix.prompt.md')
  fs.writeFileSync(out, prompt)
  return { prompt: out, schema: path.join(schemaDir, 'tournament-render-fix.schema.json'), raw: path.join(draft.staging, 'render-fix.raw.json'), log: path.join(draft.staging, 'render-fix.log'), image: png, staging: draft.staging }
}

// Take ONLY the new html into the reply; the specification the author wrote stays as it was.
export function renderFixApply(runDir, phase, agent, { schemaDir, rc = 0 }) {
  const draft = draftOf(runDir, phase, agent, schemaDir)
  if (!draft) throw new vd.VdError('nothing to fix: no valid concept reply in staging', 1)
  const file = path.join(draft.staging, RC_FILE)
  const rec = readJson(file)
  rec.fixes = (rec.fixes || 0) + 1
  const fixRaw = path.join(draft.staging, 'render-fix.raw.json')
  let html = null
  let why = rc !== 0 ? `the fix call exited ${rc}` : null
  if (!why) {
    try {
      const r = extractReply(fs.readFileSync(fixRaw, 'utf8'), draft.p.vendor)
      html = r && typeof r.html === 'string' ? r.html : null
      if (!html) why = 'the fix reply has no html'
    } catch (e) {
      why = `the fix reply is unreadable: ${e.message}`
    }
  }
  if (html && htmlProblem(html)) {
    why = `the fixed html is not usable: ${htmlProblem(html)}`
    html = null
  }
  rec.fix_log = [...(rec.fix_log || []), { at: new Date().toISOString(), applied: !!html, reason: why }]
  writeJsonAtomic(file, rec)
  if (!html) return { applied: false, reason: why }
  const rawFile = path.join(draft.staging, 'raw.json')
  const n = rec.fixes
  fs.copyFileSync(rawFile, path.join(draft.staging, `raw.before-fix-${n}.json`))
  writeJsonAtomic(rawFile, { ...draft.reply, html })
  return { applied: true }
}

// What stage-finish records on the participant: how many checks and fixes, and what is left.
export function renderCheckSummary(staging) {
  const file = path.join(staging, RC_FILE)
  if (!fs.existsSync(file)) return null
  const r = readJson(file)
  return { checks: r.checks.length, fixes: r.fixes || 0, remaining: r.last ? r.last.defects : [], visual_model: r.last ? r.last.visual_model : null, visual_skipped: r.last ? r.last.visual_skipped : null }
}

// Paths in a first-round log that point at work the competitor must not see.
export function isolationHits(text, { runDir, runId, agent, staging }) {
  const hits = new Set()
  for (const m of text.matchAll(/competitors\/([a-z][a-z0-9-]*)/g)) if (m[1] !== agent) hits.add(m[0])
  for (const m of text.matchAll(/\.ui-review\/([a-z0-9][a-z0-9-]*\/\d{4}-\d{2}-\d{2}-\d+)/g)) if (m[1] !== runId) hits.add(m[0])
  for (const m of text.matchAll(/vd-stage-[A-Za-z0-9]+/g)) if (m[0] !== path.basename(staging)) hits.add(m[0])
  for (const m of text.matchAll(/reviews\/[a-z][a-z0-9-]*-on-/g)) hits.add(m[0])
  return [...hits].sort()
}

// Finishing a participant has three steps, and only the first and the last hold the lock:
//   1. claim (locked): the participant is running, nobody else is finishing it; record who finishes it now;
//   2. prepare (unlocked): parse the reply, validate it, render the HTML and scan the log — all inside the
//      participant's private staging directory, which no other participant writes; a render may take minutes;
//   3. commit (locked): the participant is still the one claimed in step 1 (same attempt, not aborted in
//      between), and its outcome is written.
function stageFinishClaimUnlocked(runDir, state, phase, agent) {
  assertTournament(state)
  const t = readT(runDir)
  const p = t.phases[phase] && t.phases[phase].participants[agent]
  if (!p || p.status !== 'running') throw new vd.VdError(`${agent} is not running ${phase}`, 1)
  if (p.finishing && p.finishing.host === os.hostname() && pidAlive(p.finishing.pid)) throw new vd.VdError(`${agent} ${phase} is already being finished by pid ${p.finishing.pid} since ${p.finishing.at}`, 1)
  const staging = getStaging(runDir, phase, agent)
  if (!staging) throw new vd.VdError(`no staging directory recorded for ${agent} in ${phase}`, 66)
  p.finishing = { pid: process.pid, host: os.hostname(), at: new Date().toISOString(), token: crypto.randomBytes(8).toString('hex') }
  writeT(runDir, t)
  return { staging, attempts: p.attempts, started_at: p.started_at, vendor: p.vendor, brief_sha256: p.brief_sha256, finishing: p.finishing.token }
}

// Step 2: the outcome — { fields } to write on the participant. Writes only into the staging directory.
export function stageFinishPrepare(runDir, state, phase, agent, claim, { schemaDir, rc = 0, render, reason = null }) {
  const { task, round } = parsePhase(phase)
  const staging = claim.staging
  const fields = {}
  const fail = (why) => ({ ok: false, reason: why, fields: { ...fields, status: 'failed', reason: why } })
  if (rc !== 0) return fail(reason || `agent exited ${rc}`)
  const rawFile = path.join(staging, 'raw.json')
  if (!fs.existsSync(rawFile)) return fail('no reply (raw.json missing)')
  const rawText = fs.readFileSync(rawFile, 'utf8')
  let reply
  try {
    reply = extractReply(rawText, claim.vendor)
  } catch (e) {
    return fail(e.message)
  }
  const brief = readJson(path.join(runDir, 'brief', 'brief.json'))
  const errors = vd.validateSchema(reply, task === 'review' ? reviewSchema(schemaDir, brief) : vd.loadSchema(schemaDir, schemaFor(task)))
  if (errors.length) return fail(`reply does not match ${schemaFor(task)}: ${errors.slice(0, 4).join('; ')}`)
  // The schema keeps to what every vendor's structured output accepts; an empty adaptive design is refused here.
  if (task !== 'review' && !String(reply.adaptive.main_layout).trim()) return fail('adaptive.main_layout is empty — the adaptive design is mandatory')
  // The launched model is the record; what the reply says about itself is kept beside it, not over it.
  fields.reply_model = reply.model || ''
  fields.skills = skillsEvidence(runDir, staging, reply)
  if (task !== 'review') fields.render_check = renderCheckSummary(staging)
  if (task === 'review') {
    const want = reviewTargets(readT(runDir), phase, agent).map((x) => x.author).sort()
    const got = reply.reviews.map((r) => r.author).sort()
    if (JSON.stringify(want) !== JSON.stringify(got)) return fail(`reviews cover [${got.join(', ')}], the matrix assigns [${want.join(', ')}]`)
    for (const r of reply.reviews) {
      const bad = Object.entries(r.scores).find(([, v]) => v < 1 || v > 10)
      if (bad) return fail(`score ${bad[0]}=${bad[1]} outside 1..10`)
      if (isTravelBrief(brief)) {
        const asked = new Set((r.travel_evidence || []).filter((e) => String(e.evidence).trim()).map((e) => e.question))
        const missing = TRAVEL_QUESTIONS.map(([id]) => id).filter((id) => !asked.has(id))
        if (missing.length) return fail(`the review of ${r.author} answers the travel rubric without evidence for: ${missing.join(', ')}`)
      }
    }
    fs.mkdirSync(path.join(staging, 'reviews'), { recursive: true })
    for (const r of reply.reviews) {
      const out = { reviewer: agent, author: r.author, round, phase, model: reply.model, ...r }
      writeJsonAtomic(path.join(staging, 'reviews', `${agent}-on-${r.author}.${round}.json`), out)
    }
  } else {
    const hp = htmlProblem(reply.html)
    if (hp) return fail(hp)
    const author = task === 'hybrid' ? 'hybrid' : agent
    const d = path.join(staging, 'competitors', author, round)
    fs.mkdirSync(d, { recursive: true })
    const { html, ...spec } = reply
    writeJsonAtomic(path.join(d, 'concept.json'), { agent, phase, round, brief_sha256: claim.brief_sha256, ...spec })
    fs.writeFileSync(path.join(d, 'concept.html'), withBaseStyle(html))
    if (render) {
      try {
        render(path.join(d, 'concept.html'), d)
      } catch (e) {
        return fail(`render failed: ${e.message}`)
      }
      if (!fs.existsSync(path.join(d, 'concept.html.png'))) return fail('render produced no concept.html.png')
    }
  }
  if (task === 'compete') {
    const logs = ['agent.log', 'raw.json'].map((f) => path.join(staging, f)).filter((f) => fs.existsSync(f))
    const prompt = fs.existsSync(path.join(staging, 'prompt.md')) ? fs.readFileSync(path.join(staging, 'prompt.md'), 'utf8') : ''
    // The prompt itself names the forbidden places; strip it before scanning so only what the agent did counts.
    const text = logs.map((f) => fs.readFileSync(f, 'utf8')).join('\n').split(prompt).join('')
    fields.isolation = { checked: logs.map((f) => path.basename(f)), hits: isolationHits(text, { runDir, runId: state.run_id, agent, staging }) }
    // A first-round concept made after reading someone else's work is not independent: quarantined, not sealed.
    if (fields.isolation.hits.length) return fail(`isolation breach: the log names ${fields.isolation.hits.join(', ')} — not independent, quarantined`)
  }
  return { ok: true, isolation: fields.isolation || null, fields: { ...fields, status: 'sealed', reason: null } }
}

function stageFinishCommitUnlocked(runDir, phase, agent, claim, outcome) {
  const t = readT(runDir)
  const p = t.phases[phase] && t.phases[phase].participants[agent]
  // Aborted, retried or finished by someone else while this one was rendering: its result is not this attempt's.
  if (!p || p.status !== 'running' || p.attempts !== claim.attempts || p.started_at !== claim.started_at || !p.finishing || p.finishing.token !== claim.finishing) {
    throw new vd.VdError(`${agent} ${phase} changed while it was being finished (now ${p ? p.status : 'gone'}, attempt ${p ? p.attempts : '-'}) — this result is discarded`, 1)
  }
  delete p.finishing
  Object.assign(p, outcome.fields, { finished_at: new Date().toISOString() })
  writeT(runDir, t)
  return outcome.ok ? { ok: true, isolation: outcome.isolation } : { ok: false, reason: outcome.reason }
}

export function stageFinish(runDir, state, phase, agent, opts) {
  const claim = withLock(runDir, () => stageFinishClaimUnlocked(runDir, state, phase, agent))
  let outcome
  try {
    outcome = stageFinishPrepare(runDir, state, phase, agent, claim, opts)
  } catch (e) {
    outcome = { ok: false, reason: `finishing failed: ${e.message}`, fields: { status: 'failed', reason: `finishing failed: ${e.message}` } }
  }
  return withLock(runDir, () => stageFinishCommitUnlocked(runDir, phase, agent, claim, outcome))
}

// Did the participant use the design-skill package? Two kinds of evidence, kept apart: what the reply says it
// relied on (`skills_used`, checked against the files actually in the brief) and which package files appear
// in the agent's own log (Claude's stream lists every Read; Codex logs its commands; agy's reply may not).
export function skillsEvidence(runDir, staging, reply) {
  const bdir = path.join(runDir, 'brief')
  const pkg = fs.existsSync(path.join(bdir, 'skills', 'INDEX.md'))
  const norm = (f) => String(f).replace(/^.*?brief\//, '').replace(/^\.?\//, '')
  const declared = (reply.skills_used || []).map((u) => norm(u.file))
  const unknown = declared.filter((f) => !fs.existsSync(path.join(bdir, f.startsWith('skills/') ? f : `skills/${f}`)))
  const text = ['agent.log', 'raw.json'].map((f) => path.join(staging, f)).filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, 'utf8')).join('\n')
  const prompt = fs.existsSync(path.join(staging, 'prompt.md')) ? fs.readFileSync(path.join(staging, 'prompt.md'), 'utf8') : ''
  const read = [...new Set([...text.split(prompt).join('').matchAll(/brief\/(skills\/[a-z0-9-]+\/[A-Za-z0-9_./-]+\.(?:md|swift))/g)].map((m) => m[1]))].sort()
  return { package: pkg, declared: [...new Set(declared)], unknown: [...new Set(unknown)], read_in_log: read }
}

// The owner grants one more attempt after a cause outside the agent's control is gone (a vendor quota reset,
// an outage): the retry bound stays, the extra attempt is recorded with the owner's words.
function stageRetryUnlocked(runDir, phase, agent, words) {
  if (!words) throw new vd.VdError("an extra attempt needs the owner's words (what changed)", 64)
  const t = readT(runDir)
  if (collected(t, phase)) throw new vd.VdError(`${phase} is already collected — a late result cannot join it`, 1)
  const p = t.phases[phase] && t.phases[phase].participants[agent]
  if (!p || !['failed', 'unavailable'].includes(p.status)) throw new vd.VdError(`${agent} is not failed or unavailable in ${phase}`, 1)
  // One extra attempt per participant and phase: the bound stays a bound (Codex review finding 10).
  if ((p.extra_attempts || []).length >= 1) throw new vd.VdError(`${agent} already had its one extra attempt in ${phase} — mark it unavailable or start a new run`, 1)
  p.extra_attempts = [...(p.extra_attempts || []), { words, at: new Date().toISOString(), after: p.reason }]
  p.attempts = MAX_ATTEMPTS - 1
  p.status = 'failed'
  writeT(runDir, t)
}
export const stageRetry = (runDir, ...a) => withLock(runDir, () => stageRetryUnlocked(runDir, ...a))

// `launch`: abort only the participant this launch began — tournament.sh's exit trap passes the token it gave
// stage-begin, so a launch whose begin was refused (someone else is running it) never aborts the other one,
// and a participant already finished is left as it is.
function stageAbortUnlocked(runDir, phase, agent, why, { launch = null } = {}) {
  const t = readT(runDir)
  const p = t.phases[phase] && t.phases[phase].participants[agent]
  if (!p || p.status !== 'running') throw new vd.VdError(`${agent} is not running ${phase}`, 1)
  if (launch && p.launch !== launch) throw new vd.VdError(`${agent} ${phase} is running another launch — not aborted`, 1)
  delete p.finishing
  Object.assign(p, { status: 'failed', reason: `aborted: ${why}`, finished_at: new Date().toISOString() })
  writeT(runDir, t)
}

function markUnavailableUnlocked(runDir, phase, agent, reason) {
  if (!reason) throw new vd.VdError('a reason is required — "unavailable" without one cannot be told apart from "forgot"', 64)
  const t = readT(runDir)
  if (collected(t, phase)) throw new vd.VdError(`${phase} is already collected`, 1)
  const expected = expectedParticipants(t, phase)
  if (!expected.includes(agent)) throw new vd.VdError(`${agent} is not a participant of ${phase}`, 64)
  const p = participant(t, phase, agent)
  if (p.status === 'running' || p.status === 'sealed') throw new vd.VdError(`${agent} is ${p.status} in ${phase}`, 1)
  Object.assign(p, { status: 'unavailable', reason, finished_at: new Date().toISOString() })
  writeT(runDir, t)
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name)
    const d = path.join(dst, e.name)
    if (e.isDirectory()) copyTree(s, d)
    else if (e.isFile()) fs.copyFileSync(s, d)
  }
}

// Move every sealed participant's results into the run. Refused while anyone expected is pending or running.
function collectUnlocked(runDir, state, phase, { schemaDir }) {
  assertTournament(state)
  const t = readT(runDir)
  if (collected(t, phase)) throw new vd.VdError(`${phase} is already collected`, 1)
  const expected = expectedParticipants(t, phase)
  const ph = (t.phases[phase] = t.phases[phase] || { participants: {}, collected_at: null })
  const waiting = expected.filter((a) => !ph.participants[a] || ['pending', 'running'].includes(ph.participants[a].status))
  if (waiting.length) throw new vd.VdError(`${phase} cannot be collected: ${waiting.map((a) => `${a} ${(ph.participants[a] || {}).status || 'not begun'}`).join(', ')} — wait, or mark-unavailable with the reason`, 1)
  const { task, round } = parsePhase(phase)
  for (const a of expected) {
    const p = ph.participants[a]
    if (p.status === 'failed' && p.attempts < MAX_ATTEMPTS) {
      throw new vd.VdError(`${a} failed ${phase} (${p.reason}) with an attempt left — retry it or mark it unavailable with the reason`, 1)
    }
  }
  for (const a of expected) {
    const p = ph.participants[a]
    if (p.status === 'sealed') {
      const st = getStaging(runDir, phase, a)
      for (const sub of ['competitors', 'reviews']) if (fs.existsSync(path.join(st, sub))) copyTree(path.join(st, sub), path.join(runDir, sub))
      for (const f of ['prompt.md', 'agent.log', 'raw.json']) {
        const src = path.join(st, f)
        if (fs.existsSync(src)) {
          const logDir = path.join(runDir, 'logs')
          fs.mkdirSync(logDir, { recursive: true })
          fs.copyFileSync(src, path.join(logDir, `${phase}.${a}.${f}`))
        }
      }
      fs.rmSync(st, { recursive: true, force: true })
      setStaging(runDir, phase, a, null)
      p.status = 'ok'
      if (task !== 'review') t.current[task === 'hybrid' ? 'hybrid' : a] = round
    } else if (getStaging(runDir, phase, a)) {
      fs.rmSync(getStaging(runDir, phase, a), { recursive: true, force: true })
      setStaging(runDir, phase, a, null)
    }
  }
  ph.collected_at = new Date().toISOString()
  writeT(runDir, t)
  const concepts = writeConcepts(runDir, state, { schemaDir })
  return { phase, participants: Object.fromEntries(expected.map((a) => [a, ph.participants[a].status])), concepts }
}

// ---------- concepts.json from the competitors' current rounds ----------

export function writeConcepts(runDir, state, { schemaDir }) {
  const t = readT(runDir)
  const fpFile = path.join(runDir, '.concepts-fingerprints.json')
  const prevFile = path.join(runDir, 'concepts.json')
  const prev = fs.existsSync(prevFile) ? readJson(prevFile) : { concepts: [] }
  const prevFps = fs.existsSync(fpFile) ? readJson(fpFile) : {}
  const fps = {}
  const concepts = []
  const owners = [...t.competitors.filter((a) => t.current[a]), ...(t.current.hybrid ? ['hybrid'] : [])]
  for (const a of owners) {
    const round = t.current[a]
    const d = conceptDir(runDir, a, round)
    const specRel = path.relative(runDir, path.join(d, 'concept.json'))
    if (!fs.existsSync(path.join(d, 'concept.json'))) continue
    const spec = readJson(path.join(d, 'concept.json'))
    const rel = (f) => (fs.existsSync(path.join(d, f)) ? path.relative(runDir, path.join(d, f)) : '')
    const rounds = fs.existsSync(path.join(runDir, 'competitors', a)) ? fs.readdirSync(path.join(runDir, 'competitors', a)).filter((x) => /^[rh][0-9]+$/.test(x)).sort() : [round]
    const c = {
      id: LETTER[a] || a[0].toUpperCase(),
      name: spec.concept.name,
      version: 1,
      direction: spec.concept.direction,
      codex_image: '',
      html: rel('concept.html'),
      html_image: rel('concept.html.png'),
      spec_file: specRel,
      changes: [...spec.response.change_summary.map((x) => `ROUND ${round}: ${x}`), ...spec.concept.rationale],
      preserved: spec.concept.preserved,
      behaviour_changes: spec.concept.behaviour_changes,
      // The model the launch used (tournament.json), not the one the reply names for itself.
      authors: { concept: `${spec.agent}/${t.phases[conceptPhase(round)]?.participants[spec.agent]?.model || spec.model}` },
      source: { agent: a, round, rounds }
    }
    if (a === 'hybrid' && fs.existsSync(path.join(runDir, 'merge-H.json'))) c.merge_spec = 'merge-H.json'
    if (t.matrix && t.matrix.length) Object.assign(c, writeAdaptiveVerdict(runDir, t, c.id, d, spec))
    else if (t.adaptive_waiver) c.adaptive_note = `adaptive: waived by the owner — ${t.adaptive_waiver}`
    // A run of the style-first interval keeps its risk note when its concepts are rewritten (pick, collect) —
    // without it that run's concepts could no longer be approved (Codex review 26.10.2026, LEGACY-RUNS).
    else if (spec.adaptive_risk) c.adaptive_risk = `${spec.adaptive_risk.level}: ${spec.adaptive_risk.note}`
    const fp = vd.conceptFingerprint(runDir, c)
    const old = prev.concepts.find((x) => x.id === c.id)
    if (old) c.version = prevFps[c.id] === fp ? old.version : old.version + 1
    fps[c.id] = fp
    concepts.push(c)
  }
  const doc = { run_id: state.run_id, parts: ['layout', 'typography', 'color', 'cards', 'sheet', 'overlays', 'motion'], concepts }
  if (!concepts.length) return doc
  const errors = vd.validateSchema(doc, vd.loadSchema(schemaDir, 'concepts.schema.json'))
  if (errors.length) throw new vd.VdError(`concepts.json invalid: ${errors.join('; ')}`, 65)
  writeJsonAtomic(prevFile, doc)
  writeJsonAtomic(fpFile, fps)
  return doc
}

// ---------- adaptive verdict per concept ----------

export const EXCEPTIONS_FILE = 'adaptive-exceptions.json'
export const readExceptions = (runDir) => (fs.existsSync(path.join(runDir, EXCEPTIONS_FILE)) ? readJson(path.join(runDir, EXCEPTIONS_FILE)) : {})

// adaptive/<ID>.json: the concept's per-configuration check results and the owner's accepted exceptions.
// It is one of the concept's files (vd-lib conceptFiles), so a changed verdict or exception is a new version.
export function writeAdaptiveVerdict(runDir, t, id, conceptDirAbs, spec) {
  const renders = {}
  for (const cfg of va.renderable(t.matrix)) {
    const f = path.join(conceptDirAbs, `concept.${cfg.id}.layout.json`)
    if (fs.existsSync(f)) renders[cfg.id] = { png: path.relative(runDir, path.join(conceptDirAbs, `concept.${cfg.id}.png`)), report: readJson(f) }
  }
  const exceptions = readExceptions(runDir)[id] || []
  const verdict = va.conceptAdaptiveVerdict({ configs: t.matrix, renders, spec, exceptions })
  const rel = `adaptive/${id}.json`
  writeJsonAtomic(path.join(runDir, rel), { concept: id, source: path.relative(runDir, conceptDirAbs), verdict, exceptions, renders: Object.fromEntries(Object.entries(renders).map(([k, v]) => [k, v.png])) })
  const accepted = verdict.rows.filter((r) => r.status === 'accepted').map((r) => `${r.config}/${[...new Set(r.accepted.map((x) => x.check))].join('+')}`)
  const note = verdict.spec_missing
    ? 'adaptive: FAIL — no adaptive specification'
    : !verdict.pass
      ? `adaptive: FAIL in ${verdict.failing.join(', ')}`
      : accepted.length
        ? `adaptive: pass with owner exceptions ${accepted.join(', ')}`
        : `adaptive: all ${verdict.rows.filter((r) => r.mandatory).length} mandatory configurations pass`
  return { adaptive_file: rel, adaptive_note: note }
}

// The owner accepts a documented adaptive failure: words verbatim, per configuration and check ('*' = all).
export function acceptAdaptiveUnlocked(runDir, state, id, refs, words, { schemaDir }) {
  if (!words) throw new vd.VdError("an exception needs the owner's words", 64)
  const t = readT(runDir)
  const ids = new Set((t.matrix || []).map((c) => c.id))
  const list = refs.map((ref) => {
    const [config, check = '*'] = ref.split('/')
    if (!ids.has(config)) throw new vd.VdError(`no configuration ${config} in this tournament's matrix`, 64)
    if (check !== '*' && !va.CHECKS.includes(check)) throw new vd.VdError(`unknown check ${check} (${va.CHECKS.join(', ')})`, 64)
    return { config, check, words, at: new Date().toISOString() }
  })
  const all = readExceptions(runDir)
  all[id] = [...(all[id] || []).filter((e) => !list.some((l) => l.config === e.config && l.check === e.check)), ...list]
  writeJsonAtomic(path.join(runDir, EXCEPTIONS_FILE), all)
  return writeConcepts(runDir, state, { schemaDir })
}
export const acceptAdaptive = (runDir, ...a) => withLock(runDir, () => acceptAdaptiveUnlocked(runDir, ...a))

// The owner may prefer a competitor's earlier round: the letter then shows that round (a new version, so
// an approval of the other round does not carry over).
function pickRoundUnlocked(runDir, state, agent, round, { schemaDir }) {
  const t = readT(runDir)
  if (!(agent in LETTER) && !t.competitors.includes(agent)) throw new vd.VdError(`unknown competitor '${agent}'`, 64)
  if (!collected(t, conceptPhase(round)) || !okIn(t, conceptPhase(round)).includes(agent === 'hybrid' ? t.hybrids[round]?.author : agent)) {
    throw new vd.VdError(`${agent} has no collected concept in ${round}`, 1)
  }
  t.current[agent] = round
  writeT(runDir, t)
  return writeConcepts(runDir, state, { schemaDir })
}

// ---------- extra rounds and hybrids ----------

function requestRoundUnlocked(runDir, n, words) {
  if (!words) throw new vd.VdError("another round needs the owner's words (why it is worth the cost)", 64)
  if (!Number.isInteger(n) || n < 2 || n > MAX_REFINE_ROUNDS) throw new vd.VdError(`extra rounds are 2..${MAX_REFINE_ROUNDS}`, 64)
  const t = readT(runDir)
  if (n > 2 && !t.extra_rounds.some((r) => r.round === n - 1)) throw new vd.VdError(`round ${n - 1} was not requested`, 1)
  if (!t.extra_rounds.some((r) => r.round === n)) t.extra_rounds.push({ round: n, words, at: new Date().toISOString() })
  writeT(runDir, t)
}

// The hybrid's recipe is merge-H.json (vd.mjs combine), whose ids are concept letters; here they are
// resolved to the competitor and the round the owner saw, so the author gets exactly those concepts.
function hybridRequestUnlocked(runDir, author, note = '') {
  const t = readT(runDir)
  if (!t.competitors.includes(author)) throw new vd.VdError(`${author} is not a competitor`, 64)
  if (!okIn(t, 'compete-r0').includes(author)) throw new vd.VdError(`${author} has no concept in this tournament — it cannot build the hybrid`, 1)
  const mergeFile = path.join(runDir, 'merge-H.json')
  if (!fs.existsSync(mergeFile)) throw new vd.VdError('no merge-H.json — vd.mjs combine RUN part=ID,… first', 66)
  const merge = readJson(mergeFile)
  const byLetter = Object.fromEntries(Object.entries(LETTER).map(([a, l]) => [l, a]))
  const sources = merge.from.map((id) => {
    const a = byLetter[id]
    if (!a || !t.current[a]) throw new vd.VdError(`recipe takes from ${id}, which is not a tournament concept`, 64)
    return { id, agent: a, round: t.current[a] }
  })
  const n = Object.keys(t.hybrids).length + 1
  const round = `h${n}`
  t.hybrids[round] = { author, recipe: merge.recipe, pillars: merge.pillars || {}, sources, note, requested_at: new Date().toISOString() }
  writeT(runDir, t)
  return { phase: `hybrid-${round}`, review_phase: `review-${round}` }
}

// ---------- stage checks ----------

function tOrNull(runDir) {
  return fs.existsSync(path.join(runDir, T_FILE)) ? readT(runDir) : null
}
function summary(t, phase) {
  return Object.entries(t.phases[phase].participants)
    .filter(([, v]) => v.status !== 'ok')
    .map(([k, v]) => `${k} ${v.status}${v.reason ? ` (${v.reason})` : ''}`)
    .join('; ')
}
export function competeProblem(runDir) {
  const t = tOrNull(runDir)
  if (!t || !collected(t, 'compete-r0')) return 'compete-r0 is not collected yet'
  const ok = okIn(t, 'compete-r0')
  if (ok.length < 2) return `only ${ok.length} competitor(s) produced a concept — a tournament needs two (${summary(t, 'compete-r0')})`
  for (const a of ok) if (!fs.existsSync(path.join(conceptDir(runDir, a, 'r0'), 'concept.html.png'))) return `${a} has no rendered concept.html.png`
  return null
}
export function reviewProblem(runDir, phase) {
  const t = tOrNull(runDir)
  if (!t || !collected(t, phase)) return `${phase} is not collected yet`
  for (const { reviewer, author, round } of reviewMatrix(t, phase)) {
    const st = t.phases[phase].participants[reviewer]?.status
    if (st === 'ok' && !fs.existsSync(path.join(runDir, 'reviews', `${reviewer}-on-${author}.${round}.json`))) return `missing review ${reviewer} on ${author} (${round})`
  }
  if (!okIn(t, phase).length) return `no reviewer produced a review in ${phase} (${summary(t, phase)})`
  return null
}
export function refineProblem(runDir) {
  const t = tOrNull(runDir)
  if (!t) return 'no tournament.json'
  const rounds = [1, ...t.extra_rounds.map((r) => r.round)]
  for (const n of rounds) if (!collected(t, `refine-r${n}`)) return `refine-r${n} is not collected yet`
  return null
}

// ---------- read model for the preview and the dashboard ----------

const avg = (xs) => (xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1) : null)
export function tournamentView(runDir) {
  const t = tOrNull(runDir)
  if (!t) return null
  const rel = (f) => path.relative(runDir, f)
  const agents = [...t.competitors, ...(Object.keys(t.hybrids).length ? ['hybrid'] : [])]
  const competitors = agents.map((a) => {
    const root = path.join(runDir, 'competitors', a)
    const rounds = fs.existsSync(root)
      ? fs.readdirSync(root).filter((x) => /^[rh][0-9]+$/.test(x)).sort().map((round) => {
          const d = path.join(root, round)
          const spec = fs.existsSync(path.join(d, 'concept.json')) ? readJson(path.join(d, 'concept.json')) : null
          const pngs = fs.readdirSync(d).filter((f) => /^concept\..*png$/.test(f)).sort()
          return { round, html: rel(path.join(d, 'concept.html')), png: rel(path.join(d, 'concept.html.png')), pngs: pngs.map((f) => rel(path.join(d, f))), model: spec?.model || '', concept: spec?.concept || null, analysis: spec?.analysis || null, response: spec?.response || null }
        })
      : []
    const statuses = Object.fromEntries(Object.entries(t.phases).filter(([, ph]) => ph.participants[a]).map(([phase, ph]) => [phase, { status: ph.participants[a].status, reason: ph.participants[a].reason || null, model: ph.participants[a].model || '', isolation: ph.participants[a].isolation || null, skills: ph.participants[a].skills || null, render_check: ph.participants[a].render_check || null, started_at: ph.participants[a].started_at || null, finished_at: ph.participants[a].finished_at || null }]))
    return { agent: a, letter: LETTER[a] || '', current: t.current[a] || null, rounds, statuses }
  })
  const reviews = fs.existsSync(path.join(runDir, 'reviews'))
    ? fs.readdirSync(path.join(runDir, 'reviews')).filter((f) => f.endsWith('.json')).sort().map((f) => {
        const r = readJson(path.join(runDir, 'reviews', f))
        return { file: `reviews/${f}`, reviewer: r.reviewer, author: r.author, round: r.round, model: r.model, average: avg(Object.values(r.scores)), scores: r.scores, summary: r.summary, strengths: r.strengths, weaknesses: r.weaknesses, improvements: r.improvements, ux_regressions: r.ux_regressions, accessibility: r.accessibility, implementation_risks: r.implementation_risks, confidence: r.confidence, adaptive_issues: r.adaptive_issues || [], travel_evidence: r.travel_evidence || [], travel_average: avg(TRAVEL_SCORES.map((k) => r.scores[k]).filter((v) => typeof v === 'number')) }
      })
    : []
  return { competitors, reviews, phases: Object.fromEntries(Object.entries(t.phases).map(([k, v]) => [k, { collected_at: v.collected_at }])), devices: t.devices, brief_sha256: t.brief_sha256, extra_rounds: t.extra_rounds, hybrids: t.hybrids }
}

// ---------- series: a tournament over many screens ----------

// Measured seconds per (vendor, task) from every finished participant of every tournament in the repo;
// the series estimate uses them once a pilot ran, and says when it falls back to the default guess.
export const DEFAULT_SECONDS = Object.freeze({ claude: 300, codex: 420, gemini: 600 })
export function measuredSeconds(root) {
  const out = {}
  for (const r of vd.listRuns(root)) {
    if (r.state.mode !== 'tournament' || !fs.existsSync(path.join(r.dir, T_FILE))) continue
    const t = readJson(path.join(r.dir, T_FILE))
    for (const [phase, ph] of Object.entries(t.phases)) {
      const task = phase.split('-')[0]
      for (const [a, p] of Object.entries(ph.participants)) {
        if (!p.started_at || !p.finished_at || !['ok', 'sealed'].includes(p.status)) continue
        const k = `${p.vendor || a}/${task}`
        ;(out[k] = out[k] || []).push((Date.parse(p.finished_at) - Date.parse(p.started_at)) / 1000)
      }
    }
  }
  return Object.fromEntries(Object.entries(out).map(([k, xs]) => [k, Math.round(xs.reduce((a, b) => a + b, 0) / xs.length)]))
}

export function planSeries(root, { scope, inventory, batch = 3, competitors = COMPETITORS }) {
  const inv = readJson(inventory)
  const screens = inv.screens.filter((s) => s.states.some((x) => x.capturable !== 'unreachable'))
  let chosen
  if (scope === 'entire-app') chosen = screens
  else {
    const ids = scope.split(',').filter(Boolean)
    const unknown = ids.filter((id) => !inv.screens.some((s) => s.id === id))
    if (unknown.length) throw new vd.VdError(`not in the inventory: ${unknown.join(', ')}`, 64)
    chosen = screens.filter((s) => ids.includes(s.id))
  }
  if (!chosen.length) throw new vd.VdError('no capturable screen in scope', 66)
  const calls = { compete: 1, review: 1, refine: 1 } // per competitor per screen
  const measured = measuredSeconds(root)
  const perVendor = {}
  let seconds = 0
  const assumed = []
  for (const c of competitors) {
    let s = 0
    for (const task of Object.keys(calls)) {
      const m = measured[`${c}/${task}`]
      if (m === undefined) assumed.push(`${c}/${task}`)
      s += m ?? DEFAULT_SECONDS[c] ?? 600
    }
    perVendor[c] = { calls: 3 * chosen.length, seconds: s * chosen.length }
    seconds = Math.max(seconds, s) // competitors of one screen run in parallel
  }
  const batches = []
  for (let i = 0; i < chosen.length; i += batch) batches.push(chosen.slice(i, i + batch).map((s) => s.id))
  const date = new Date().toISOString().slice(0, 10)
  const dir = path.join(root, '.ui-review', 'tournaments')
  fs.mkdirSync(dir, { recursive: true })
  let n = 1
  while (fs.existsSync(path.join(dir, `${date}-${n}.json`))) n++
  const series = {
    id: `${date}-${n}`,
    scope,
    inventory: path.resolve(inventory),
    competitors,
    batch,
    batches,
    screens: Object.fromEntries(chosen.map((s) => [s.id, { run: null, states: s.states.filter((x) => x.capturable !== 'unreachable').map((x) => x.id), manual_states: s.states.filter((x) => x.capturable === 'manual').map((x) => x.id) }])),
    skipped: inv.screens.filter((s) => !chosen.includes(s) && (scope === 'entire-app' || scope.split(',').includes(s.id))).map((s) => ({ id: s.id, reason: 'no capturable state' })),
    estimate: {
      agent_calls: perVendor,
      wall_seconds: seconds * chosen.length,
      assumed_timings: assumed,
      note: 'Per screen each competitor makes 3 calls (compete, review, refine); hybrids and extra rounds are extra. Timings are averages of finished tournament participants on this machine where they exist, otherwise a guess (listed in assumed_timings). Cost in vendor quota is not measured here — check each vendor\'s remaining limit before a batch.'
    },
    created_at: new Date().toISOString(),
    cancelled: null
  }
  writeJsonAtomic(path.join(dir, `${series.id}.json`), series)
  return series
}

export function readSeries(root, id) {
  const f = path.join(root, '.ui-review', 'tournaments', `${id}.json`)
  if (!fs.existsSync(f)) throw new vd.VdError(`no tournament series ${id}`, 66)
  return readJson(f)
}
export const writeSeries = (root, s) => writeJsonAtomic(path.join(root, '.ui-review', 'tournaments', `${s.id}.json`), s)

function runStatus(root, runId) {
  if (!runId) return { run: null, next: 'not started' }
  const dir = path.join(root, '.ui-review', runId)
  if (!fs.existsSync(path.join(dir, 'state.json'))) return { run: runId, next: 'missing' }
  const st = vd.readState(dir)
  if (st.cancelled) return { run: runId, next: 'cancelled' }
  const n = vd.nextStage(st)
  return { run: runId, next: n ? n.id : 'done', status: n ? n.status : 'done' }
}

// The next batch: its screens get tournament runs (created if missing). Nothing is launched — the lead
// drives every run through the skill, after naming the batch's cost.
export function seriesNext(root, id) {
  const s = readSeries(root, id)
  if (s.cancelled) throw new vd.VdError(`series ${id} cancelled: ${s.cancelled.reason}`, 1)
  // A screen counts as finished once its owner decision stage is reached: concepts are shown and wait.
  const open = (sid) => {
    const r = runStatus(root, s.screens[sid].run)
    return !['approval', 'spec', 'implement', 'validate', 'report', 'done', 'cancelled'].includes(r.next)
  }
  const batch = s.batches.find((b) => b.some(open))
  if (!batch) return { series: id, batch: null, runs: [] }
  const runs = []
  for (const sid of batch) {
    if (!s.screens[sid].run) {
      const { dir, runId } = vd.allocateRunDir(root, sid)
      vd.writeState(dir, vd.newState({ runId, screen: sid, mode: 'tournament' }))
      s.screens[sid].run = runId
    }
    runs.push({ screen: sid, ...runStatus(root, s.screens[sid].run) })
  }
  writeSeries(root, s)
  return { series: id, batch: s.batches.indexOf(batch) + 1, of: s.batches.length, runs }
}

export function seriesStatus(root, id) {
  const s = readSeries(root, id)
  return { ...s, progress: Object.fromEntries(Object.keys(s.screens).map((sid) => [sid, runStatus(root, s.screens[sid].run)])) }
}

export function seriesCancel(root, id, reason) {
  const s = readSeries(root, id)
  s.cancelled = { at: new Date().toISOString(), reason }
  for (const sc of Object.values(s.screens)) {
    if (!sc.run) continue
    const dir = path.join(root, '.ui-review', sc.run)
    if (!fs.existsSync(path.join(dir, 'state.json'))) continue
    const st = vd.readState(dir)
    if (st.cancelled || st.stages.implement?.status === 'running' || st.stages.implement?.status === 'done') continue
    st.cancelled = { at: s.cancelled.at, reason: `series ${id}: ${reason}` }
    st.history.push({ at: s.cancelled.at, stage: null, status: 'cancelled', note: st.cancelled.reason })
    vd.writeState(dir, st)
  }
  writeSeries(root, s)
  return s
}

// ---------- the locked entry points (see withLock) ----------

export const buildBrief = (runDir, ...a) => withLock(runDir, () => buildBriefUnlocked(runDir, ...a))
export const stageBegin = (runDir, ...a) => withLock(runDir, () => stageBeginUnlocked(runDir, ...a))
export const stageAbort = (runDir, ...a) => withLock(runDir, () => stageAbortUnlocked(runDir, ...a))
export const markUnavailable = (runDir, ...a) => withLock(runDir, () => markUnavailableUnlocked(runDir, ...a))
export const collect = (runDir, ...a) => withLock(runDir, () => collectUnlocked(runDir, ...a))
export const pickRound = (runDir, ...a) => withLock(runDir, () => pickRoundUnlocked(runDir, ...a))
export const requestRound = (runDir, ...a) => withLock(runDir, () => requestRoundUnlocked(runDir, ...a))
export const hybridRequest = (runDir, ...a) => withLock(runDir, () => hybridRequestUnlocked(runDir, ...a))
