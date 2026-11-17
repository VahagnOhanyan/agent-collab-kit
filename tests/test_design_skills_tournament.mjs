// Design skills inside a tournament brief — the package is fingerprinted, every competitor gets the same index,
// the evidence of use is recorded, a project profile adds its DNA and domains. Goes with the tournament (stage 4
// of docs/plans/2026-11-16-kit-slim.md); the registry itself is tested in test_design_skills.mjs.
// Run: node --test tests/test_design_skills_tournament.mjs

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { lib, skill, source, world, write } from './helpers/design-skills-world.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
process.env.VD_SKILLS_ADOPT_ROOTS = os.tmpdir()
process.env.VD_STAGING_STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-staging-store-'))
const cli = path.join(here, '..', 'ui-review', 'vd.mjs')

test('a tournament brief carries the package inside its fingerprint, every competitor gets the same index, and the evidence of use is recorded', async () => {
  const { root, regFile } = await world()
  const env = { ...process.env, VD_ROOT: root, VD_SKILLS_REGISTRY: regFile, VD_SKILLS_CACHE: path.join(root, 'cache'), KIT_COLLAB_BIN: '/nonexistent' }
  const vd = (...a) => spawnSync(process.execPath, [cli, ...a], { cwd: root, encoding: 'utf8', env })
  const dir = vd('init', 'trip-detail', '--mode', 'tournament').stdout.trim()
  write(path.join(dir, 'baseline-default.png'), 'png')
  write(path.join(dir, 'context.md'), 'ctx')
  write(path.join(root, 'db.md'), 'brief')
  vd('mark', dir, 'capture', 'done')
  const b = vd('brief', dir, '--design-brief', path.join(root, 'db.md'), '--domains', 'liquid-glass')
  assert.equal(b.status, 0, b.stderr)
  assert.match(b.stdout, /skills \(swiftui, typography, accessibility, liquid-glass\): swift, glass/)
  const brief = JSON.parse(fs.readFileSync(path.join(dir, 'brief', 'brief.json'), 'utf8'))
  assert.ok(brief.files.some((f) => f.name === 'skills/glass/references/chrome.md'), 'package files are fingerprinted')
  fs.appendFileSync(path.join(dir, 'brief', 'skills', 'glass', 'SKILL.md'), 'tampered\n')
  assert.match(vd('stage-begin', dir, 'compete-r0', 'claude', '--vendor', 'claude').stderr, /brief files changed/)
  fs.writeFileSync(path.join(dir, 'brief', 'skills', 'glass', 'SKILL.md'), fs.readFileSync(path.join(root, 'cache', fs.readdirSync(path.join(root, 'cache')).find((d) => d.startsWith('glass@')), 'SKILL.md')))
  const prompts = ['claude', 'codex', 'gemini'].map((a) => {
    const r = vd('stage-begin', dir, 'compete-r0', a, '--vendor', a)
    assert.equal(r.status, 0, r.stderr)
    const begin = JSON.parse(r.stdout)
    return { a, begin, text: fs.readFileSync(begin.prompt, 'utf8') }
  })
  for (const p of prompts) assert.match(p.text, /brief\/skills\/INDEX\.md — the design-skill package for this screen \(domains: swiftui, typography, accessibility, liquid-glass; skills: swift, glass\)/)
  const { skillsEvidence } = await import('../ui-review/vd-tournament.mjs')
  const st = prompts[0].begin.staging
  fs.writeFileSync(path.join(st, 'agent.log'), `{"name":"Read","input":{"file_path":"${dir}/brief/skills/glass/references/chrome.md"}}`)
  const ev = skillsEvidence(dir, st, { skills_used: [{ skill: 'glass', file: 'skills/glass/references/chrome.md', applied: 'no glass on glass' }, { skill: 'x', file: 'skills/x/made-up.md', applied: '?' }] })
  assert.deepEqual(ev, { package: true, declared: ['skills/glass/references/chrome.md', 'skills/x/made-up.md'], unknown: ['skills/x/made-up.md'], read_in_log: ['skills/glass/references/chrome.md'] })
})


test('a project profile (.ui-review/profile.json) adds its design DNA and its domains to every brief of the project', async () => {
  const { root, regFile, reg } = await world()
  // A travel skill in this small world, so the profile's domain has something to select.
  const src = source(path.join(root, 'src'), 'trav')
  const t = skill('trav', { domains: ['travel'], source: { kind: 'adopted', repo: 'r', commit: 'c9', path: 'p', adopted_from: src }, brief: { always: ['SKILL.md'], by_domain: {} } })
  const vs = await lib(path.join(root, 'cache'))
  t.digest = vs.digestOf(src, vs.selectFiles(src, t.include, t.exclude))
  vs.syncSkill(t)
  reg.domains.travel = 'travel'
  reg.skills.push(t)
  fs.writeFileSync(regFile, JSON.stringify(reg))
  write(path.join(root, 'docs', 'dna.md'), '# DNA\n## Confirmed\n')
  write(path.join(root, '.ui-review', 'profile.json'), JSON.stringify({ dna: 'docs/dna.md', domains: ['travel'] }))
  const env = { ...process.env, VD_ROOT: root, VD_SKILLS_REGISTRY: regFile, VD_SKILLS_CACHE: path.join(root, 'cache'), KIT_COLLAB_BIN: '/nonexistent' }
  const vd = (...a) => spawnSync(process.execPath, [cli, ...a], { cwd: root, encoding: 'utf8', env })
  const dir = vd('init', 'trip-detail', '--mode', 'tournament').stdout.trim()
  write(path.join(dir, 'baseline-default.png'), 'png')
  write(path.join(dir, 'context.md'), 'ctx')
  write(path.join(root, 'db.md'), 'brief')
  vd('mark', dir, 'capture', 'done')
  const b = vd('brief', dir, '--design-brief', path.join(root, 'db.md'), '--device', 'p:402x874', '--domains', 'maps')
  assert.equal(b.status, 0, b.stderr)
  assert.match(b.stdout, /skills \([^)]*travel[^)]*\): [^\n]*trav/)
  const brief = JSON.parse(fs.readFileSync(path.join(dir, 'brief', 'brief.json'), 'utf8'))
  assert.equal(brief.travel, true)
  assert.ok(brief.files.some((f) => f.name === 'design-dna.md'))
  // --domains none switches the package off — and with it the travel rubric.
  const dir2 = vd('init', 'feed', '--mode', 'tournament').stdout.trim()
  write(path.join(dir2, 'baseline-default.png'), 'png')
  write(path.join(dir2, 'context.md'), 'ctx')
  vd('mark', dir2, 'capture', 'done')
  assert.equal(vd('brief', dir2, '--design-brief', path.join(root, 'db.md'), '--device', 'p:402x874', '--domains', 'none').status, 0)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir2, 'brief', 'brief.json'), 'utf8')).travel, false)
})

