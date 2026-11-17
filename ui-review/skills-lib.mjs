// Skill registries (design-skills/registry.json, architecture-skills/registry.json) — pinned copies,
// task-aware selection, the brief package and native installs for each vendor (docs/design-skills.md).
// Imports nothing of the Visual Design Studio, so both registries work without the tournament modules;
// the CLI is skills-cli.mjs.
//
// The registry (design-skills/registry.json in the kit) names every skill, where it came from (a git commit,
// or a copy already installed and adopted), its licence, which files are taken, its domains and the stages it
// serves. `sync` copies the declared files into a cache outside every repository and refuses when their
// digest is not the one recorded at audit time: what agents read is what was reviewed. `select` turns a
// task's domains into one deduplicated file list within a size budget; `buildPackage` puts that list into a
// tournament brief (identical for every competitor and covered by the brief's fingerprint); `installNative`
// puts whole skills where each vendor's own skill loader looks, never over a directory it did not create.
//
// Nothing here runs a third-party script, and the only change to third-party text is removing frontmatter
// keys named in `strip_frontmatter` (tool grants such as `allowed-tools`).

import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The error every CLI of ui-review reports by its exit code (64 usage · 65 bad data · 66 missing input ·
// 69 tool unavailable). vd-lib.mjs re-exports it as VdError, so the studio catches the registry's errors too.
export class CliError extends Error {
  constructor(message, code = 65) {
    super(message)
    this.code = code
  }
}

const here = path.dirname(fileURLToPath(import.meta.url))
export const MARKER = '.design-skills.json'
export const NOTICE = 'NOTICE.design-skills'
export const DEFAULT_BUDGET_BYTES = 400 * 1024
export const BASELINE_DOMAINS = Object.freeze(['swiftui', 'typography', 'accessibility', 'adaptive', 'foldables'])
export const ADAPTATION_DOMAINS = Object.freeze(['adaptive', 'foldables'])
export const STAGES = Object.freeze(['tournament', 'implement', 'review', 'validate'])
const PROVIDERS = Object.freeze(['claude', 'codex', 'gemini'])

const expandHome = (p) => (p && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p)
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'))

export function registryFile() {
  return process.env.VD_SKILLS_REGISTRY || path.join(here, '..', 'design-skills', 'registry.json')
}
export function cacheRoot() {
  return process.env.VD_SKILLS_CACHE || path.join(os.homedir(), '.agent-collab-kit', 'design-skills')
}

// Where each vendor's own loader looks for user skills. Claude Code: every account's config dir that exists.
export function nativeTargets() {
  if (process.env.VD_SKILLS_TARGETS) return JSON.parse(process.env.VD_SKILLS_TARGETS)
  const h = os.homedir()
  const claude = [path.join(h, '.claude', 'skills'), ...fs.readdirSync(h).filter((d) => /^\.claude-account-\d+$/.test(d)).map((d) => path.join(h, d, 'skills'))]
  return { claude, codex: [path.join(h, '.agents', 'skills')], gemini: [path.join(h, '.gemini', 'config', 'skills')] }
}

// ---------- registry ----------

export function loadRegistry(file = registryFile()) {
  if (!fs.existsSync(file)) throw new CliError(`no design-skills registry at ${file}`, 66)
  const reg = readJson(file)
  const problems = registryProblems(reg)
  if (problems.length) throw new CliError(`design-skills registry invalid: ${problems.join('; ')}`, 65)
  // Which registry a native copy came from: both registries install into the same skill directories, so a copy
  // is retired by the registry that installed it, never by another one (see installNative).
  reg.registry = path.basename(path.dirname(path.resolve(file)))
  return reg
}

export function registryProblems(reg) {
  const out = []
  if (reg.schema_version !== 1) out.push('schema_version must be 1')
  const domains = new Set(Object.keys(reg.domains || {}))
  const ids = new Set()
  for (const s of reg.skills || []) {
    const w = `skill ${s.id}`
    if (!/^[a-z0-9][a-z0-9-]*$/.test(s.id || '')) out.push(`${w}: id`)
    if (ids.has(s.id)) out.push(`${w}: duplicate id`)
    ids.add(s.id)
    if (!s.source || !['git', 'adopted', 'kit', 'xcode'].includes(s.source.kind)) out.push(`${w}: source.kind must be git, adopted, kit or xcode`)
    if (s.source && s.source.kind === 'git' && !/^[0-9a-f]{40}$/.test(s.source.commit || '')) out.push(`${w}: a git source is pinned to a full 40-hex commit`)
    // An Xcode source is pinned to the Xcode build that exported it — the skills ship inside Xcode and change with it.
    if (s.source && s.source.kind === 'xcode' && (!['main', 'beta'].includes(s.source.xcode) || !/^[0-9]{2}[A-Z][0-9]+[a-z]?$/.test(s.source.build || ''))) out.push(`${w}: an xcode source names xcode main|beta and the build it was audited on`)
    if (!s.license || !s.license.spdx || !s.license.notice) out.push(`${w}: license.spdx and license.notice are required`)
    // A declared licence file is part of what is copied (Codex review 16.10.2026, finding 21). An adopted copy
    // has no repository around it, so its licence text is vendored in the kit and pinned by its digest.
    const lf = s.license && s.license.file
    if (lf && (path.isAbsolute(lf) || lf.split(/[\\/]/).includes('..'))) out.push(`${w}: license.file must be relative and inside the source`)
    if (s.license && s.license.vendored !== undefined && !/^licenses\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s.license.vendored)) out.push(`${w}: license.vendored must be licenses/<file> inside design-skills/`)
    if (lf && s.source && s.source.kind === 'adopted' && (!s.license.vendored || !/^[0-9a-f]{64}$/.test(s.license.sha256 || ''))) out.push(`${w}: an adopted skill with a licence file needs license.vendored and license.sha256`)
    if (!Array.isArray(s.include) || !s.include.length) out.push(`${w}: include`)
    for (const d of s.domains || []) if (!domains.has(d)) out.push(`${w}: unknown domain ${d}`)
    for (const st of s.stages || []) if (!STAGES.includes(st)) out.push(`${w}: unknown stage ${st}`)
    for (const d of Object.keys((s.brief && s.brief.by_domain) || {})) if (!domains.has(d)) out.push(`${w}: brief.by_domain unknown domain ${d}`)
    for (const p of PROVIDERS) if (!['native', 'brief-only', 'none'].includes((s.providers || {})[p])) out.push(`${w}: providers.${p}`)
  }
  for (const s of reg.skills || []) for (const sup of s.supersedes || []) if (!ids.has(sup.skill)) out.push(`skill ${s.id}: supersedes unknown ${sup.skill}`)
  return out
}

// ---------- files ----------

function globRe(pattern) {
  const re = pattern
    .split('**')
    .map((part) => part.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*'))
    .join('.*')
  return new RegExp(`^${re}$`)
}
function walk(dir, base = dir) {
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === MARKER || e.name === NOTICE) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...walk(p, base))
    else if (e.isFile()) out.push(path.relative(base, p).split(path.sep).join('/'))
  }
  return out.sort()
}
export function selectFiles(dir, include, exclude = []) {
  const inc = include.map(globRe)
  const exc = exclude.map(globRe)
  return walk(dir).filter((f) => inc.some((r) => r.test(f)) && !exc.some((r) => r.test(f)))
}
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
export function digestOf(dir, files) {
  return sha(JSON.stringify(files.map((f) => [f, sha(fs.readFileSync(path.join(dir, f)))])))
}

// Remove top-level frontmatter keys (and their indented/list continuation lines) from a SKILL.md.
export function stripFrontmatter(text, keys) {
  if (!keys || !keys.length || !text.startsWith('---\n')) return text
  const end = text.indexOf('\n---', 4)
  if (end < 0) return text
  const lines = text.slice(4, end).split('\n')
  const kept = []
  let dropping = false
  // A key in any spelling YAML allows — bare, quoted, indented (Codex review finding 18).
  const keyOf = (l) => {
    const m = /^\s*["']?([A-Za-z0-9_-]+)["']?\s*:/.exec(l)
    return m ? m[1] : null
  }
  for (const l of lines) {
    const k = /^\S/.test(l) || /^\s*["']/.test(l) ? keyOf(l) : null
    if (k) dropping = keys.includes(k)
    else if (!/^\s/.test(l) && l.trim()) dropping = false
    if (!dropping) kept.push(l)
  }
  const out = `---\n${kept.join('\n')}${text.slice(end)}`
  // Re-check what is left: anything that still names a stripped key (an alias, a merge, a flow mapping) is refused.
  const head = out.slice(4, out.indexOf('\n---', 4))
  // An anchor or alias is YAML only where a value starts (after `key:`, a list dash, `[`, `{` or `,`); the same
  // characters inside prose ("multiple *divergent* directions") are plain text and must not refuse the skill.
  const anchorOrAlias = /(?:^\s*-|[:[{,])\s*[&*][A-Za-z0-9_-]/m
  for (const k of keys) if (new RegExp(`["']?${k}["']?\\s*:|<<\\s*:`).test(head) || anchorOrAlias.test(head)) throw new CliError(`frontmatter still carries '${k}' (or a YAML alias/merge) after stripping — refused`, 65)
  return out
}

const sourceTag = (src) => (src.kind === 'xcode' ? `xcode-${src.build}` : String(src.commit).slice(0, 12))
export const cacheDir = (skill) => path.join(cacheRoot(), `${skill.id}@${sourceTag(skill.source)}`)

// The Developer directory of the Xcode a source names: `main` is the one xcode-select chose, `beta` the beta
// Xcode (VD_XCODE_BETA_DIR overrides the default path). Never switches xcode-select.
export function xcodeEnv(which) {
  // An inherited DEVELOPER_DIR (a shell pointed at the beta) must not turn `main` into the beta (Codex review
  // 26.10.2026, XCODE-SELECTION).
  if (which === 'main') {
    const { DEVELOPER_DIR, ...env } = process.env
    return env
  }
  return { ...process.env, DEVELOPER_DIR: process.env.VD_XCODE_BETA_DIR || '/Applications/Xcode-beta.app/Contents/Developer' }
}

// The build of the Xcode a source names, or null when that Xcode cannot be asked.
export function xcodeBuild(which, xcrunBin = process.env.VD_XCRUN || 'xcrun') {
  const v = spawnSync(xcrunBin, ['xcodebuild', '-version'], { env: xcodeEnv(which), encoding: 'utf8', timeout: 60000 })
  return (v.status === 0 && /Build version\s+(\S+)/.exec(v.stdout || '')?.[1]) || null
}

// Export the skills an Xcode ships into a fresh private directory and return it with the Xcode build. A build
// other than the audited one refuses (its text may have changed); a skill that Xcode does not ship is
// `unavailable`, which is a fact about that Xcode, not a failure to retry.
function exportXcodeSkills(skill, { xcrunBin, record }) {
  const env = xcodeEnv(skill.source.xcode)
  const build = xcodeBuild(skill.source.xcode, xcrunBin)
  if (!build) throw new CliError(`${skill.id}: unavailable — cannot read the ${skill.source.xcode} Xcode build`, 69)
  if (!record && build !== skill.source.build) throw new CliError(`${skill.id}: stale — the ${skill.source.xcode} Xcode is build ${build}, the skill was audited on ${skill.source.build}; re-audit before updating the registry`, 65)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-xcode-skills-'))
  fs.chmodSync(tmp, 0o700)
  const out = path.join(tmp, 'export')
  const r = spawnSync(xcrunBin, ['agent', 'skills', 'export', '--output-dir', out], { env, encoding: 'utf8', timeout: 180000 })
  if (r.status !== 0) {
    fs.rmSync(tmp, { recursive: true, force: true })
    throw new CliError(`${skill.id}: xcrun agent skills export failed: ${(r.stderr || r.stdout || '').slice(-300)}`, 69)
  }
  if (!fs.existsSync(path.join(out, skill.source.path, 'SKILL.md'))) {
    fs.rmSync(tmp, { recursive: true, force: true })
    throw new CliError(`${skill.id}: unavailable — Xcode ${build} (${skill.source.xcode}) does not ship the skill '${skill.source.path}'`, 69)
  }
  // The export writes the frontmatter keys in a different order on every run (measured 26.10.2026: four runs,
  // bodies identical, key order not) — without a canonical order the digest pin would fail at random.
  const md = path.join(out, skill.source.path, 'SKILL.md')
  const text = fs.readFileSync(md, 'utf8')
  fs.chmodSync(md, 0o600)
  fs.writeFileSync(md, sortFrontmatterKeys(text))
  return { tmp, srcDir: path.join(out, skill.source.path), build }
}

// Top-level frontmatter keys in alphabetical order, each with its continuation lines; the body is untouched.
export function sortFrontmatterKeys(text) {
  if (!text.startsWith('---\n')) return text
  const end = text.indexOf('\n---', 4)
  if (end < 0) return text
  const blocks = []
  for (const l of text.slice(4, end).split('\n')) {
    const k = /^([A-Za-z0-9_-]+)\s*:/.exec(l)
    if (k || !blocks.length) blocks.push({ key: k ? k[1] : '', lines: [l] })
    else blocks[blocks.length - 1].lines.push(l)
  }
  blocks.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  return `---\n${blocks.map((b) => b.lines.join('\n')).join('\n')}${text.slice(end)}`
}

// ---------- sync ----------

// Fetch (git) or read (adopted) the declared files, check them against the recorded digest, and write the
// cache copy: files with `strip_frontmatter` applied, the upstream LICENSE when named, a NOTICE with the
// licence notice and provenance, and a marker. `record` prints digests instead of enforcing them (used once,
// when a skill is audited and added).
export function syncSkill(skill, { record = false, gitBin = 'git', xcrunBin = process.env.VD_XCRUN || 'xcrun', sourceOverride = null } = {}) {
  let srcDir
  let tmp = null
  // What was actually read: for an Xcode source the build found at export (on --record it may differ from the
  // registry; the cache, NOTICE and marker name the real one — Codex review 26.10.2026, XCODE-PROVENANCE).
  let source = skill.source
  // Source paths stay inside their roots: no absolute path, no `..`, an adopted copy only from a skills
  // directory of a vendor config (Codex review finding 19).
  const rel = String(skill.source.path || '')
  if (skill.source.kind !== 'adopted' && (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..'))) throw new CliError(`${skill.id}: source.path '${rel}' must be relative and inside the source`, 65)
  if (skill.source.kind === 'adopted' && !sourceOverride) {
    const a = path.resolve(expandHome(skill.source.adopted_from || ''))
    const home = os.homedir()
    const allowed = [path.join(home, '.claude', 'skills'), path.join(home, '.agents', 'skills'), path.join(home, '.gemini', 'config', 'skills'), ...fs.readdirSync(home).filter((d) => /^\.claude-account-\d+$/.test(d)).map((d) => path.join(home, d, 'skills')), ...(process.env.VD_SKILLS_ADOPT_ROOTS || '').split(path.delimiter).filter(Boolean).map((r) => path.resolve(r))]
    if (!allowed.some((r) => a.startsWith(r + path.sep))) throw new CliError(`${skill.id}: adopted_from '${skill.source.adopted_from}' is not inside a vendor skills directory`, 65)
    // The same check on the real path: a symlink inside a skills directory may point anywhere (round 2, finding 11).
    const real = (p) => {
      try {
        return fs.realpathSync(p)
      } catch {
        return null
      }
    }
    const ra = real(a)
    if (ra && !allowed.map(real).filter(Boolean).some((r) => ra.startsWith(r + path.sep))) throw new CliError(`${skill.id}: adopted_from '${skill.source.adopted_from}' resolves outside every vendor skills directory`, 65)
  }
  for (const g of [...(skill.include || []), ...(skill.exclude || [])]) if (g.split('/').includes('..') || path.isAbsolute(g)) throw new CliError(`${skill.id}: glob '${g}' leaves the skill directory`, 65)
  if (sourceOverride) srcDir = sourceOverride
  else if (skill.source.kind === 'adopted') srcDir = expandHome(skill.source.adopted_from)
  else if (skill.source.kind === 'kit') srcDir = path.join(here, '..', skill.source.path)
  else if (skill.source.kind === 'xcode') {
    let build
    ;({ tmp, srcDir, build } = exportXcodeSkills(skill, { xcrunBin, record }))
    source = { ...skill.source, build }
  }
  else {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-skill-src-'))
    const run = (args) => spawnSync(gitBin, args, { cwd: tmp, encoding: 'utf8', timeout: 180000 })
    let r = run(['init', '-q'])
    if (r.status === 0) r = run(['fetch', '-q', '--depth', '1', skill.source.repo, skill.source.commit])
    if (r.status === 0) r = run(['checkout', '-q', 'FETCH_HEAD'])
    if (r.status !== 0) {
      fs.rmSync(tmp, { recursive: true, force: true })
      throw new CliError(`${skill.id}: cannot fetch ${skill.source.repo}@${skill.source.commit}: ${(r.stderr || '').slice(-300)}`, 69)
    }
    srcDir = path.join(tmp, skill.source.path)
  }
  try {
    if (!fs.existsSync(srcDir)) throw new CliError(`${skill.id}: source ${srcDir} missing`, 66)
    const files = selectFiles(srcDir, skill.include, skill.exclude)
    if (!files.length) throw new CliError(`${skill.id}: include matched no file in ${srcDir}`, 65)
    const digest = digestOf(srcDir, files)
    if (!record && skill.source.kind !== 'kit' && skill.digest !== digest) throw new CliError(`${skill.id}: files differ from the audited digest (have ${digest.slice(0, 16)}, registry ${String(skill.digest).slice(0, 16)}) — re-audit before updating the registry`, 65)
    const out = cacheDir({ ...skill, source })
    fs.rmSync(out, { recursive: true, force: true })
    for (const f of files) {
      const dst = path.join(out, f)
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      let buf = fs.readFileSync(path.join(srcDir, f))
      if (f === 'SKILL.md' && skill.strip_frontmatter) buf = Buffer.from(stripFrontmatter(buf.toString('utf8'), skill.strip_frontmatter))
      fs.writeFileSync(dst, buf)
    }
    // A declared licence is never optional: missing text fails the sync, and its digest goes into the marker.
    let license = null
    if (skill.license.file) {
      const lic = skill.license.vendored ? path.join(here, '..', 'design-skills', skill.license.vendored) : path.join(skill.source.kind === 'git' ? tmp || srcDir : srcDir, skill.license.file)
      if (!fs.existsSync(lic) || !fs.statSync(lic).isFile()) throw new CliError(`${skill.id}: the declared licence file ${skill.license.vendored || skill.license.file} is missing from the source — not syncing a skill without its licence`, 65)
      const buf = fs.readFileSync(lic)
      if (skill.license.sha256 && sha(buf) !== skill.license.sha256) throw new CliError(`${skill.id}: the licence text differs from the pinned license.sha256`, 65)
      fs.writeFileSync(path.join(out, 'LICENSE'), buf)
      license = { file: skill.license.vendored ? `design-skills/${skill.license.vendored}` : skill.license.file, sha256: sha(buf) }
    }
    const provenance = skill.source.kind === 'xcode' ? `Xcode ${skill.source.xcode} build ${source.build}, \`xcrun agent skills export\` (${skill.source.path})` : `${skill.source.repo} @ ${skill.source.commit} (${skill.source.path})`
    fs.writeFileSync(path.join(out, NOTICE), `${skill.title}\nSource: ${provenance}\nLicence: ${skill.license.spdx}\n${skill.license.notice}\nCopied by agent-collab-kit design-skills; changes: ${[skill.strip_frontmatter ? `frontmatter keys removed: ${skill.strip_frontmatter.join(', ')}` : '', skill.source.kind === 'xcode' ? 'frontmatter keys sorted (the export orders them at random)' : ''].filter(Boolean).join('; ') || 'none'}.\n`)
    // The hash of every file as it lies in the cache (after stripping): the cache is checked against these,
    // not only against the source digest, and installs carry them (Codex review 16.10.2026, round 2, finding 9).
    const cache_files = Object.fromEntries(walk(out).map((f) => [f, sha(fs.readFileSync(path.join(out, f)))]))
    const marker = { id: skill.id, source, digest, files, license, cache_files, synced_at: new Date().toISOString() }
    fs.writeFileSync(path.join(out, MARKER), JSON.stringify(marker, null, 2) + '\n')
    return { id: skill.id, dir: out, files: files.length, digest, ...(source.kind === 'xcode' ? { build: source.build } : {}) }
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
  }
}

function kitDigest(skill) {
  const dir = path.join(here, '..', skill.source.path)
  return fs.existsSync(dir) ? digestOf(dir, selectFiles(dir, skill.include, skill.exclude)) : null
}

export function cacheStatus(skill) {
  // An Xcode source is current only while that Xcode is the audited build: status, install and the brief
  // package all go through here, not only sync (Codex review 26.10.2026, XCODE-FRESHNESS). The old cache stays
  // on disk for comparison; it is just not used.
  if (skill.source.kind === 'xcode') {
    const build = xcodeBuild(skill.source.xcode)
    if (!build) return { id: skill.id, status: 'unavailable', reason: `the ${skill.source.xcode} Xcode cannot be asked for its build` }
    if (build !== skill.source.build) return { id: skill.id, status: 'stale', reason: `the ${skill.source.xcode} Xcode is build ${build}, the skill was audited on ${skill.source.build} — re-audit` }
  }
  const dir = cacheDir(skill)
  if (!fs.existsSync(path.join(dir, MARKER))) return { id: skill.id, status: 'missing' }
  const m = readJson(path.join(dir, MARKER))
  // A kit skill is reviewed through the kit's own git; its cache is fresh while it matches the kit's files.
  const want = skill.source.kind === 'kit' ? kitDigest(skill) : skill.digest
  if (m.digest !== want) return { id: skill.id, status: 'stale', reason: skill.source.kind === 'kit' ? 'the kit skill changed since the last sync' : 'cache digest differs from the registry' }
  const have = entries(dir)
  const cf = m.cache_files || null
  if (!cf || have.length !== Object.keys(cf).length || have.some((x) => !x.file || cf[x.rel] !== sha(fs.readFileSync(path.join(dir, x.rel))))) {
    return { id: skill.id, status: 'stale', reason: 'the cached files differ from what the last sync wrote — sync again' }
  }
  if (skill.license.file) {
    const lic = path.join(dir, 'LICENSE')
    if (!m.license || !fs.existsSync(lic) || sha(fs.readFileSync(lic)) !== m.license.sha256) return { id: skill.id, status: 'stale', reason: 'the declared licence is missing from the cache or changed — sync again' }
  }
  return { id: skill.id, status: 'ok', dir, files: m.files.length }
}

// ---------- selection ----------

// Domains of a screen from the inventory's words (dependencies, components, states). A guess the lead can
// override with --domains; the baseline domains are always in.
const DOMAIN_WORDS = [
  ['maps', /\bmap|mapbox|mapkit|camera|route|marker|annotation/i],
  ['photography', /photo|image|album|media|gallery|viewer|thumbnail/i],
  ['sheets', /sheet|detent|drawer|modal/i],
  ['motion', /playback|animation|transition|motion|story|cinematic|carousel/i],
  ['gestures', /gesture|drag|swipe|pinch|zoom|scrub/i],
  ['liquid-glass', /glass|material|blur|overlay|chrome/i],
  ['layout', /grid|list|scroll|feed|stack|layout/i]
]
export function domainsForScreen(screen) {
  const text = JSON.stringify([screen.name, screen.dependencies, screen.components, (screen.states || []).map((s) => s.description)])
  const found = DOMAIN_WORDS.filter(([, re]) => re.test(text)).map(([d]) => d)
  if ((screen.devices || []).some((d) => /duo|fold/i.test(d))) found.push('foldables')
  return [...new Set(found)]
}

// One deduplicated list of files for the domains and the stage. A file another selected skill supersedes is
// dropped and the reason recorded; the total must fit the budget (otherwise narrow the domains — silently
// truncating guidance would make competitors read different halves of a skill).
export function select(reg, { domains = [], stage = 'tournament', budget = DEFAULT_BUDGET_BYTES, sizeOf = null } = {}) {
  // Baseline domains a registry does not declare are skipped; a domain the caller asks for must exist.
  const want = [...new Set([...BASELINE_DOMAINS.filter((d) => d in reg.domains), ...domains])]
  const unknown = want.filter((d) => !(d in reg.domains))
  if (unknown.length) throw new CliError(`unknown domain(s): ${unknown.join(', ')} (known: ${Object.keys(reg.domains).join(', ')})`, 64)
  // The tournament package carries the adaptation domains (adaptive, foldables) again: every competitor designs
  // for the whole device matrix (owner, 26.10.2026, reverses 16.10.2026 — they were left out in between).
  const chosen = []
  for (const s of reg.skills) {
    if (!s.stages.includes(stage)) continue
    const files = new Set(s.brief.always)
    for (const d of want) for (const f of s.brief.by_domain[d] || []) files.add(f)
    const relevant = s.baseline || s.domains.some((d) => want.includes(d))
    // Outside a tournament the skills are used natively: a relevant skill with no brief files is named by its
    // SKILL.md, so the selection says which installed skill to activate.
    if (relevant && !files.size && stage !== 'tournament') files.add('SKILL.md')
    if (relevant && files.size) chosen.push({ skill: s, files: [...files] })
  }
  const dropped = []
  for (const c of chosen) {
    for (const sup of c.skill.supersedes || []) {
      const target = chosen.find((x) => x.skill.id === sup.skill)
      if (!target) continue
      for (const f of sup.files) {
        if (target.files.includes(f)) {
          target.files = target.files.filter((x) => x !== f)
          dropped.push({ skill: sup.skill, file: f, because: c.skill.id })
        }
      }
    }
  }
  const items = chosen.filter((c) => c.files.length)
  const size = sizeOf || ((s, f) => {
    const p = path.join(cacheDir(s), f)
    return fs.existsSync(p) ? fs.statSync(p).size : 0
  })
  const bytes = items.reduce((n, c) => n + c.files.reduce((m, f) => m + size(c.skill, f), 0), 0)
  if (bytes > budget) throw new CliError(`selected skill files are ${Math.round(bytes / 1024)} KB, over the ${Math.round(budget / 1024)} KB budget — narrow the domains`, 65)
  return { domains: want, stage, items: items.map((c) => ({ id: c.skill.id, title: c.skill.title, files: c.files, license: c.skill.license, notes: c.skill.notes || '' })), dropped, bytes }
}

// ---------- brief package ----------

// Relative file paths the packaged markdown links to or names in backticks that are not in the package.
export function mentionedButAbsent(skillDir, files) {
  const have = new Set(files)
  const out = new Set()
  for (const f of files.filter((x) => x.endsWith('.md'))) {
    const p = path.join(skillDir, f)
    if (!fs.existsSync(p)) continue
    const text = fs.readFileSync(p, 'utf8')
    for (const m of text.matchAll(/\]\(([^)#\s]+\.(?:md|swift))\)|`((?:references|patterns|examples|checklists)\/[A-Za-z0-9_.-]+\.(?:md|swift))`/g)) {
      const ref = path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1] || m[2]))
      if (/^(https?:|\.\.)/.test(m[1] || '') || ref.startsWith('..')) continue
      if (!have.has(ref)) out.add(ref)
    }
  }
  return [...out].sort()
}

export function buildPackage(reg, selection, destDir) {
  fs.rmSync(destDir, { recursive: true, force: true })
  fs.mkdirSync(destDir, { recursive: true })
  const lines = [
    '# Design knowledge for this brief',
    '',
    `Selected for domains: ${selection.domains.join(', ')}. Read this index first; open a file when its topic matters for your decision — you do not have to read everything.`,
    '',
    `**Precedence:** ${reg.precedence}`,
    '',
    'When you rely on a file, name it in `skills_used` (skill, file, what you applied) — the owner sees which guidance shaped each concept.',
    ''
  ]
  const manifest = []
  for (const it of selection.items) {
    const skill = reg.skills.find((s) => s.id === it.id)
    const st = cacheStatus(skill)
    if (st.status !== 'ok') throw new CliError(`${it.id}: cached copy ${st.status}${st.reason ? ` (${st.reason})` : ''} — run skills-cli.mjs sync`, 66)
    const src = cacheDir(skill)
    for (const f of [...it.files, NOTICE, ...(fs.existsSync(path.join(src, 'LICENSE')) ? ['LICENSE'] : [])]) {
      const dst = path.join(destDir, it.id, f)
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(path.join(src, f), dst)
    }
    lines.push(`## ${it.title} — \`skills/${it.id}/\``, '')
    for (const f of it.files) lines.push(`- \`skills/${it.id}/${f}\``)
    const absent = mentionedButAbsent(src, it.files)
    // A SKILL.md that points at a file this package left out would send an agent looking for it (seen
    // 16.10.2026: Codex tried to open swiftui-iphone-duo/reference.md). Say so instead of letting it search.
    if (absent.length) lines.push('', `Mentioned inside these files but not in this package (left out for this task — do not look for them): ${absent.map((f) => `\`${f}\``).join(', ')}.`)
    if (it.notes) lines.push('', it.notes)
    lines.push('', `Licence: ${it.license.spdx}. ${it.license.notice}`, '')
    manifest.push({ id: it.id, files: it.files, digest: skill.digest })
  }
  if (selection.dropped.length) {
    lines.push('## Left out to avoid duplicate guidance', '')
    for (const d of selection.dropped) lines.push(`- ${d.skill}/${d.file} — covered by ${d.because}`)
    lines.push('')
  }
  fs.writeFileSync(path.join(destDir, 'INDEX.md'), lines.join('\n'))
  return { domains: selection.domains, skills: manifest, dropped: selection.dropped, bytes: selection.bytes }
}

// ---------- native install ----------

// Every entry under a directory — regular files, symlinks and anything else — relative, '/'-separated. Unlike
// walk() it hides nothing but our own marker and notice at the top: an installed skill directory is judged
// by everything in it (Codex review 16.10.2026, finding 20).
function entries(dir, base = dir) {
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    const rel = path.relative(base, p).split(path.sep).join('/')
    if (dir === base && (e.name === MARKER || e.name === NOTICE)) continue
    if (e.isDirectory()) out.push(...entries(p, base))
    else out.push({ rel, file: e.isFile() })
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel))
}
function writeAtomic(dst, buf) {
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  const tmp = `${dst}.design-skills-${process.pid}.tmp`
  fs.writeFileSync(tmp, buf)
  fs.renameSync(tmp, dst)
}

// Copy cached skills into each vendor's skill directory. Returns one row per (provider, target).
//   - absent: installed;
//   - ours (has our marker): every managed file is compared byte for byte with the cache; a file that is not
//     ours — not in the cache and not one we installed before — refuses the update and nothing is touched;
//     otherwise drifted or missing files are rewritten one by one (write + rename) and files we installed
//     before but no longer manage are removed one by one. A directory is never removed recursively;
//   - not ours: recognised as an identical copy only when its files are exactly the cached ones (the copies
//     installed by hand on 25.09.2026 may lack the licence file, nothing else); otherwise left alone.
export function installNative(reg, { providers = PROVIDERS, ids = null, targets = nativeTargets(), dryRun = false } = {}) {
  const rows = []
  for (const s of reg.skills) {
    if (ids && !ids.includes(s.id)) continue
    const st = cacheStatus(s)
    for (const p of providers) {
      if (s.providers[p] !== 'native') continue
      for (const t of targets[p] || []) {
        const dst = path.join(t, s.id)
        const row = (result) => rows.push({ id: s.id, provider: p, target: dst, result })
        if (st.status !== 'ok') {
          row(`skipped: cache ${st.status}`)
          continue
        }
        const src = cacheDir(s)
        const managed = walk(src)
        const want = Object.fromEntries(managed.map((f) => [f, sha(fs.readFileSync(path.join(src, f)))]))
        if (fs.existsSync(dst) && !fs.lstatSync(dst).isDirectory()) {
          row('kept: not a directory')
          continue
        }
        // Another registry's copy (both registries install into the same directories): not this registry's to
        // update, whatever its id.
        const owner = (() => {
          try {
            return readJson(path.join(dst, MARKER)).registry
          } catch {
            return undefined
          }
        })()
        if (owner && reg.registry && owner !== reg.registry) {
          row(`kept: installed by the ${owner} registry`)
          continue
        }
        if (fs.existsSync(dst)) {
          const have = entries(dst)
          const drift = managed.filter((f) => {
            const x = path.join(dst, f)
            return !fs.existsSync(x) || !fs.lstatSync(x).isFile() || sha(fs.readFileSync(x)) !== want[f]
          })
          const ours = fs.existsSync(path.join(dst, MARKER))
          if (!ours) {
            const extra = have.filter((x) => !(x.rel in want) || !x.file).map((x) => x.rel)
            const differ = drift.filter((f) => !(f === 'LICENSE' && !fs.existsSync(path.join(dst, f))))
            if (!extra.length && !differ.length) row(`present: identical copy installed earlier${drift.includes('LICENSE') ? ' (without the licence file)' : ''}`)
            else row(`kept: an existing directory not made by design-skills (${[extra.length ? `not ours: ${extra.slice(0, 5).join(', ')}` : '', differ.length ? `differs: ${differ.slice(0, 5).join(', ')}` : ''].filter(Boolean).join('; ')})`)
            continue
          }
          // A file we no longer take is ours to retire only if it still has the bytes we installed: the earlier
          // marker names each installed file with its hash. A name alone is not ownership — the marker is a file
          // anyone can edit, and a file the owner changed is theirs now (Codex review 16.10.2026, round 2, finding 10).
          let installed = {}
          try {
            installed = readJson(path.join(dst, MARKER)).cache_files || {}
          } catch {}
          const ownedBefore = (x) => x.file && typeof installed[x.rel] === 'string' && installed[x.rel] === sha(fs.readFileSync(path.join(dst, x.rel)))
          const foreign = have.filter((x) => !(x.rel in want) && !ownedBefore(x)).map((x) => x.rel)
          if (foreign.length) {
            row(`refused: ${foreign.slice(0, 5).join(', ')}${foreign.length > 5 ? ` and ${foreign.length - 5} more` : ''} not installed by design-skills — move them out; nothing was changed`)
            continue
          }
          const retired = have.filter((x) => !(x.rel in want)).map((x) => x.rel)
          const markerSame = (() => {
            try {
              return readJson(path.join(dst, MARKER)).digest === readJson(path.join(src, MARKER)).digest
            } catch {
              return false
            }
          })()
          const markerTagged = (() => {
            try {
              return !reg.registry || readJson(path.join(dst, MARKER)).registry === reg.registry
            } catch {
              return false
            }
          })()
          if (!drift.length && !retired.length && markerSame && markerTagged) {
            row('up to date')
            continue
          }
          if (!dryRun) {
            for (const f of drift) writeAtomic(path.join(dst, f), fs.readFileSync(path.join(src, f)))
            for (const f of retired) fs.unlinkSync(path.join(dst, f))
            writeAtomic(path.join(dst, NOTICE), fs.readFileSync(path.join(src, NOTICE)))
            writeAtomic(path.join(dst, MARKER), markerFor(reg, src))
          }
          row(`${dryRun ? 'would update' : 'updated'}: ${drift.length} file(s) rewritten, ${retired.length} retired`)
          continue
        }
        if (!dryRun) {
          for (const f of [...managed, NOTICE]) writeAtomic(path.join(dst, f), fs.readFileSync(path.join(src, f)))
          writeAtomic(path.join(dst, MARKER), markerFor(reg, src))
        }
        row(dryRun ? 'would install' : 'installed')
      }
    }
  }
  if (!ids) rows.push(...retireNative(reg, { providers, targets, dryRun }))
  return rows
}

// The cache's marker, plus the name of the registry that installs it.
const markerFor = (reg, src) => Buffer.from(JSON.stringify({ ...readJson(path.join(src, MARKER)), ...(reg.registry ? { registry: reg.registry } : {}) }, null, 2) + '\n')

// A copy this registry installed and no longer installs for that vendor — the skill left the registry (marker
// tagged with this registry), or the vendor is no longer `native` for it — is removed file by file while every
// file still has the bytes the marker recorded; a copy the owner changed is theirs and is left and named. A copy
// with an untagged marker (installed before the tag existed) whose skill is not in this registry may be another
// registry's: left and named. Only on a full run (no IDs), so installing one skill never removes another.
function retireNative(reg, { providers, targets, dryRun }) {
  const rows = []
  const byId = new Map(reg.skills.map((s) => [s.id, s]))
  for (const p of providers) {
    for (const t of targets[p] || []) {
      if (!fs.existsSync(t)) continue
      for (const name of fs.readdirSync(t).sort()) {
        const dst = path.join(t, name)
        if (!fs.lstatSync(dst).isDirectory() || !fs.existsSync(path.join(dst, MARKER))) continue
        let marker
        try {
          marker = readJson(path.join(dst, MARKER))
        } catch {
          continue
        }
        const skill = byId.get(name)
        if (skill && skill.providers[p] === 'native') continue
        const row = (result) => rows.push({ id: name, provider: p, target: dst, result })
        // Another registry's copy is never this registry's to remove, even under an id this registry also has.
        if (marker.registry && marker.registry !== reg.registry) continue
        if (!skill && marker.registry !== reg.registry) {
          if (!marker.registry) row('kept: no longer in this registry, but the copy does not say which registry installed it — delete it yourself if unneeded')
          continue
        }
        const recorded = marker.cache_files || {}
        const have = entries(dst)
        const changed = have.filter((x) => !x.file || recorded[x.rel] !== sha(fs.readFileSync(path.join(dst, x.rel)))).map((x) => x.rel)
        const why = skill ? `no longer installed for ${p}` : 'no longer in the registry'
        if (changed.length) {
          row(`kept: ${why}, but changed since installed (${changed.slice(0, 5).join(', ')}) — yours now`)
          continue
        }
        if (!dryRun) {
          for (const x of have) fs.unlinkSync(path.join(dst, x.rel))
          for (const f of [NOTICE, MARKER]) fs.rmSync(path.join(dst, f), { force: true })
          removeEmptyDirs(dst)
        }
        row(`${dryRun ? 'would remove' : 'removed'}: ${why}`)
      }
    }
  }
  return rows
}

// Removes `dir` and the empty directories under it, bottom up; a directory that still holds anything stays.
function removeEmptyDirs(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) removeEmptyDirs(path.join(dir, e.name))
  if (!fs.readdirSync(dir).length) fs.rmdirSync(dir)
}
