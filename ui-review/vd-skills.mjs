// Design skills for the Visual Design Studio — registry, pinned copies, task-aware selection, the brief
// package and native installs for each vendor (docs/design-skills.md).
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
import { VdError } from './vd-lib.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
export const MARKER = '.design-skills.json'
export const NOTICE = 'NOTICE.design-skills'
export const DEFAULT_BUDGET_BYTES = 400 * 1024
export const BASELINE_DOMAINS = Object.freeze(['swiftui', 'typography', 'accessibility', 'adaptive', 'foldables'])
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
  if (!fs.existsSync(file)) throw new VdError(`no design-skills registry at ${file}`, 66)
  const reg = readJson(file)
  const problems = registryProblems(reg)
  if (problems.length) throw new VdError(`design-skills registry invalid: ${problems.join('; ')}`, 65)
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
    if (!s.source || !['git', 'adopted', 'kit'].includes(s.source.kind)) out.push(`${w}: source.kind must be git, adopted or kit`)
    if (s.source && s.source.kind === 'git' && !/^[0-9a-f]{40}$/.test(s.source.commit || '')) out.push(`${w}: a git source is pinned to a full 40-hex commit`)
    if (!s.license || !s.license.spdx || !s.license.notice) out.push(`${w}: license.spdx and license.notice are required`)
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
  for (const k of keys) if (new RegExp(`["']?${k}["']?\\s*:|<<\\s*:|&\\w|\\*\\w`).test(head)) throw new VdError(`frontmatter still carries '${k}' (or a YAML alias/merge) after stripping — refused`, 65)
  return out
}

export const cacheDir = (skill) => path.join(cacheRoot(), `${skill.id}@${String(skill.source.commit).slice(0, 12)}`)

// ---------- sync ----------

// Fetch (git) or read (adopted) the declared files, check them against the recorded digest, and write the
// cache copy: files with `strip_frontmatter` applied, the upstream LICENSE when named, a NOTICE with the
// licence notice and provenance, and a marker. `record` prints digests instead of enforcing them (used once,
// when a skill is audited and added).
export function syncSkill(skill, { record = false, gitBin = 'git', sourceOverride = null } = {}) {
  let srcDir
  let tmp = null
  // Source paths stay inside their roots: no absolute path, no `..`, an adopted copy only from a skills
  // directory of a vendor config (Codex review finding 19).
  const rel = String(skill.source.path || '')
  if (skill.source.kind !== 'adopted' && (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..'))) throw new VdError(`${skill.id}: source.path '${rel}' must be relative and inside the source`, 65)
  if (skill.source.kind === 'adopted' && !sourceOverride) {
    const a = path.resolve(expandHome(skill.source.adopted_from || ''))
    const home = os.homedir()
    const allowed = [path.join(home, '.claude', 'skills'), path.join(home, '.agents', 'skills'), path.join(home, '.gemini', 'config', 'skills'), ...fs.readdirSync(home).filter((d) => /^\.claude-account-\d+$/.test(d)).map((d) => path.join(home, d, 'skills')), ...(process.env.VD_SKILLS_ADOPT_ROOTS || '').split(path.delimiter).filter(Boolean).map((r) => path.resolve(r))]
    if (!allowed.some((r) => a.startsWith(r + path.sep))) throw new VdError(`${skill.id}: adopted_from '${skill.source.adopted_from}' is not inside a vendor skills directory`, 65)
  }
  for (const g of [...(skill.include || []), ...(skill.exclude || [])]) if (g.split('/').includes('..') || path.isAbsolute(g)) throw new VdError(`${skill.id}: glob '${g}' leaves the skill directory`, 65)
  if (sourceOverride) srcDir = sourceOverride
  else if (skill.source.kind === 'adopted') srcDir = expandHome(skill.source.adopted_from)
  else if (skill.source.kind === 'kit') srcDir = path.join(here, '..', skill.source.path)
  else {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-skill-src-'))
    const run = (args) => spawnSync(gitBin, args, { cwd: tmp, encoding: 'utf8', timeout: 180000 })
    let r = run(['init', '-q'])
    if (r.status === 0) r = run(['fetch', '-q', '--depth', '1', skill.source.repo, skill.source.commit])
    if (r.status === 0) r = run(['checkout', '-q', 'FETCH_HEAD'])
    if (r.status !== 0) {
      fs.rmSync(tmp, { recursive: true, force: true })
      throw new VdError(`${skill.id}: cannot fetch ${skill.source.repo}@${skill.source.commit}: ${(r.stderr || '').slice(-300)}`, 69)
    }
    srcDir = path.join(tmp, skill.source.path)
  }
  try {
    if (!fs.existsSync(srcDir)) throw new VdError(`${skill.id}: source ${srcDir} missing`, 66)
    const files = selectFiles(srcDir, skill.include, skill.exclude)
    if (!files.length) throw new VdError(`${skill.id}: include matched no file in ${srcDir}`, 65)
    const digest = digestOf(srcDir, files)
    if (!record && skill.source.kind !== 'kit' && skill.digest !== digest) throw new VdError(`${skill.id}: files differ from the audited digest (have ${digest.slice(0, 16)}, registry ${String(skill.digest).slice(0, 16)}) — re-audit before updating the registry`, 65)
    const out = cacheDir(skill)
    fs.rmSync(out, { recursive: true, force: true })
    for (const f of files) {
      const dst = path.join(out, f)
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      let buf = fs.readFileSync(path.join(srcDir, f))
      if (f === 'SKILL.md' && skill.strip_frontmatter) buf = Buffer.from(stripFrontmatter(buf.toString('utf8'), skill.strip_frontmatter))
      fs.writeFileSync(dst, buf)
    }
    if (skill.license.file && skill.source.kind === 'git') {
      const lic = path.join(tmp || srcDir, skill.license.file)
      if (fs.existsSync(lic)) fs.copyFileSync(lic, path.join(out, 'LICENSE'))
    }
    fs.writeFileSync(path.join(out, NOTICE), `${skill.title}\nSource: ${skill.source.repo} @ ${skill.source.commit} (${skill.source.path})\nLicence: ${skill.license.spdx}\n${skill.license.notice}\nCopied by agent-collab-kit design-skills; changes: ${skill.strip_frontmatter ? `frontmatter keys removed: ${skill.strip_frontmatter.join(', ')}` : 'none'}.\n`)
    const marker = { id: skill.id, source: skill.source, digest, files, synced_at: new Date().toISOString() }
    fs.writeFileSync(path.join(out, MARKER), JSON.stringify(marker, null, 2) + '\n')
    return { id: skill.id, dir: out, files: files.length, digest }
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
  }
}

function kitDigest(skill) {
  const dir = path.join(here, '..', skill.source.path)
  return fs.existsSync(dir) ? digestOf(dir, selectFiles(dir, skill.include, skill.exclude)) : null
}

export function cacheStatus(skill) {
  const dir = cacheDir(skill)
  if (!fs.existsSync(path.join(dir, MARKER))) return { id: skill.id, status: 'missing' }
  const m = readJson(path.join(dir, MARKER))
  // A kit skill is reviewed through the kit's own git; its cache is fresh while it matches the kit's files.
  const want = skill.source.kind === 'kit' ? kitDigest(skill) : skill.digest
  if (m.digest !== want) return { id: skill.id, status: 'stale', reason: skill.source.kind === 'kit' ? 'the kit skill changed since the last sync' : 'cache digest differs from the registry' }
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
  if (unknown.length) throw new VdError(`unknown domain(s): ${unknown.join(', ')} (known: ${Object.keys(reg.domains).join(', ')})`, 64)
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
  if (bytes > budget) throw new VdError(`selected skill files are ${Math.round(bytes / 1024)} KB, over the ${Math.round(budget / 1024)} KB budget — narrow the domains`, 65)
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
    if (st.status !== 'ok') throw new VdError(`${it.id}: cached copy ${st.status}${st.reason ? ` (${st.reason})` : ''} — run vd.mjs skills sync`, 66)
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

// Copy whole cached skills into each vendor's skill directory. A directory that exists without our marker is
// left alone unless its files are byte-identical to the cached ones (the skills installed by hand on
// 25.09.2026 are such copies: they are recognised, not overwritten). Returns one row per (provider, target).
export function installNative(reg, { providers = PROVIDERS, ids = null, targets = nativeTargets(), dryRun = false } = {}) {
  const rows = []
  for (const s of reg.skills) {
    if (ids && !ids.includes(s.id)) continue
    const st = cacheStatus(s)
    for (const p of providers) {
      if (s.providers[p] !== 'native') continue
      for (const t of targets[p] || []) {
        const dst = path.join(t, s.id)
        if (st.status !== 'ok') {
          rows.push({ id: s.id, provider: p, target: dst, result: `skipped: cache ${st.status}` })
          continue
        }
        const src = cacheDir(s)
        const srcFiles = walk(src)
        if (fs.existsSync(dst)) {
          const ours = fs.existsSync(path.join(dst, MARKER))
          // Identical: every skill file we would install is already there, byte for byte (extra files in the
          // existing copy — scripts we chose not to take — do not matter).
          const same = !ours && srcFiles.filter((f) => f !== 'LICENSE').every((f) => fs.existsSync(path.join(dst, f)) && sha(fs.readFileSync(path.join(dst, f))) === sha(fs.readFileSync(path.join(src, f))))
          if (!ours && !same) {
            rows.push({ id: s.id, provider: p, target: dst, result: 'kept: an existing directory not made by design-skills' })
            continue
          }
          if (!ours && same) {
            rows.push({ id: s.id, provider: p, target: dst, result: 'present: identical copy installed earlier' })
            continue
          }
          const m = readJson(path.join(dst, MARKER))
          if (m.digest === s.digest && walk(dst).length === srcFiles.length) {
            rows.push({ id: s.id, provider: p, target: dst, result: 'up to date' })
            continue
          }
        }
        if (!dryRun) {
          fs.mkdirSync(t, { recursive: true })
          fs.rmSync(dst, { recursive: true, force: true })
          for (const f of [...srcFiles, MARKER, NOTICE]) {
            const from = path.join(src, f)
            if (!fs.existsSync(from)) continue
            fs.mkdirSync(path.dirname(path.join(dst, f)), { recursive: true })
            fs.copyFileSync(from, path.join(dst, f))
          }
        }
        rows.push({ id: s.id, provider: p, target: dst, result: dryRun ? 'would install' : 'installed' })
      }
    }
  }
  return rows
}
