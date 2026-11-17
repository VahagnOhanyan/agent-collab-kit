#!/usr/bin/env node
// The skill registries' CLI (docs/design-skills.md, docs/architecture-skills.md). Works without the Visual
// Design Studio: it loads skills-lib.mjs only.
//
//   skills-cli.mjs list                                   every skill, its licence, domains, stages and cache state
//   skills-cli.mjs sync [--record] [ID…]                  copy the pinned files into the cache (network for git sources)
//   skills-cli.mjs select --domains a,b [--stage S]       one deduplicated file list for a brief
//   skills-cli.mjs domains SCREEN [--inventory FILE]      a screen's domains from .ui-review/inventory.json
//   skills-cli.mjs install [--providers claude,codex,gemini] [--dry-run] [ID…]   native installs
//
// Env: VD_SKILLS_REGISTRY (default design-skills/registry.json of the kit), VD_SKILLS_CACHE
//      (default ~/.agent-collab-kit/design-skills), VD_ROOT (default: git top level, for `domains`).
// Exit codes: 0 ok · 1 a sync failed · 64 usage · 65 bad data · 66 missing input · 69 tool unavailable.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as vs from './skills-lib.mjs'

const USAGE = 'usage: skills-cli.mjs list|sync [--record] [ID…]|select --domains a,b [--stage S]|domains SCREEN [--inventory F]|install [--providers …] [--dry-run] [ID…]'
const out = (s) => process.stdout.write(s.endsWith('\n') ? s : s + '\n')

function flag(args, name) {
  const i = args.indexOf(name)
  if (i < 0) return undefined
  const v = args[i + 1]
  if (v === undefined || v.startsWith('--')) throw new vs.CliError(`${name} needs a value`, 64)
  args.splice(i, 2)
  return v
}
function boolFlag(args, name) {
  const i = args.indexOf(name)
  if (i < 0) return false
  args.splice(i, 1)
  return true
}
function repoRoot() {
  if (process.env.VD_ROOT) return path.resolve(process.env.VD_ROOT)
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return process.cwd()
  }
}

function main(argv) {
  const args = [...argv]
  const sub = args.shift()
  if (!['list', 'status', 'sync', 'select', 'domains', 'install'].includes(sub)) {
    process.stderr.write(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 14).map((l) => l.replace(/^\/\/ ?/, '')).join('\n') + '\n')
    return 64
  }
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
        if (!(e instanceof vs.CliError)) throw e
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
    const file = flag(args, '--inventory') || path.join(repoRoot(), '.ui-review', 'inventory.json')
    const screen = args[0]
    if (!screen) throw new vs.CliError(USAGE, 64)
    if (!fs.existsSync(file)) throw new vs.CliError(`no inventory at ${file}`, 66)
    const s = JSON.parse(fs.readFileSync(file, 'utf8')).screens.find((x) => x.id === screen)
    if (!s) throw new vs.CliError(`no screen ${screen} in the inventory`, 64)
    out(vs.domainsForScreen(s).join(','))
    return 0
  }
  // install
  const providers = (flag(args, '--providers') || 'claude,codex,gemini').split(',').filter(Boolean)
  const dryRun = boolFlag(args, '--dry-run')
  for (const r of vs.installNative(reg, { providers, ids: args.length ? args : null, dryRun })) out(`${r.provider.padEnd(7)} ${r.id.padEnd(32)} ${r.result}  (${r.target})`)
  return 0
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (e) {
  if (e instanceof vs.CliError) {
    process.stderr.write(`skills-cli.mjs: ${e.message}\n`)
    process.exitCode = e.code
  } else throw e
}
