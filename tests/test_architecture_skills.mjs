// Architecture skills registry (docs/architecture-skills.md): it is valid for the design-skills mechanism,
// every third-party skill is pinned and licensed, the seats it names exist, and the overrides are in view.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { registryProblems } from '../ui-review/vd-skills.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')
const reg = JSON.parse(read('architecture-skills/registry.json'))
const roles = JSON.parse(read('architecture/design-roles.json')).roles
const overrides = read('skills/architecture/references/skills.md')

test('registry passes the design-skills validator', () => {
  assert.deepEqual(registryProblems(reg), [])
})

test('every skill is a pinned git source with a licence notice and no scripts, evals or plugin files', () => {
  for (const s of reg.skills) {
    assert.equal(s.source.kind, 'git', s.id)
    assert.match(s.source.commit, /^[0-9a-f]{40}$/, s.id)
    assert.ok(s.license.notice, s.id)
    for (const x of ['scripts/*', 'evals/**', 'examples/**', '.claude-plugin/*']) assert.ok(s.exclude.includes(x), `${s.id} excludes ${x}`)
    assert.ok(s.strip_frontmatter.includes('allowed-tools'), s.id)
    assert.ok(!s.stages.includes('tournament'), `${s.id}: not a visual tournament skill`)
  }
})

test('an unlicensed source is marked for own use only', () => {
  for (const s of reg.skills.filter((x) => !x.license.file)) {
    assert.equal(s.license.spdx, 'LicenseRef-no-license', s.id)
    assert.match(s.license.notice, /own work only/, s.id)
  }
})

test('skills whose upstream text writes files or starts agents are brief-only', () => {
  for (const id of ['domain-driven-design', 'codebase-design', 'adr-md', 'backward-compatibility-strategy', 'idempotency-design-for-apis']) {
    const s = reg.skills.find((x) => x.id === id)
    for (const p of ['claude', 'codex', 'gemini']) assert.equal(s.providers[p], 'brief-only', `${id}.${p}`)
  }
})

test('the roles map names real seats and known domains, and every domain has a skill', () => {
  const domains = new Set(Object.keys(reg.domains))
  for (const [role, m] of Object.entries(reg.roles)) {
    if (role === '//') continue
    assert.ok(roles[role], `unknown seat ${role}`)
    for (const d of [...m.always, ...Object.values(m.when).flat()]) assert.ok(domains.has(d), `${role}: ${d}`)
  }
  for (const d of domains) assert.ok(reg.skills.some((s) => s.domains.includes(d)), `domain ${d} has no skill`)
})

test('Aweiro runs the skills in the eleven-step order of ADR-0089: no panel, the eight points of ADR-0088, gates by the five conditions', () => {
  const aw = overrides.slice(overrides.indexOf('## Aweiro — the skills in the order of ADR-0089'))
  for (const needle of ['ADR-0089', 'ADR-0088', 'ADR-0090', 'eleven-step order', 'design protocol is **off**', 'Step 3', 'Step 5', '8. the next feature', 'a gate adds to them', 'five conditions']) assert.ok(aw.includes(needle), needle)
  assert.ok(!/no new gates|held by a test, not a gate/.test(overrides), 'no stale ban on gates')
  assert.ok(!/preflight gates `/.test(overrides), 'no gate names of the project in the overrides — they change')
})

test('the client–server seam and the idempotency correction are in the general part, and Aweiro\'s steps 4 and 5 use them', () => {
  const general = overrides.slice(0, overrides.indexOf('## Aweiro'))
  for (const needle of ['## Client–server seam', 'The write\'s answer is final', 'Retry by key', 'Data for display, not ids', 'does not compensate for the server', 'idempotent in **state**, not in **response**', 'never removed without its replacement']) assert.ok(general.includes(needle), needle)
  const aw = overrides.slice(overrides.indexOf('## Aweiro'))
  assert.ok((aw.match(/client–server seam/g) || []).length >= 2, 'steps 4 and 5 name the seam')
})

test('the owner-question rule and the analyst\'s mechanism rule are in the kit', () => {
  const orch = read('rules/orchestration.md')
  for (const needle of ['## Решение, вынесенное владельцу', 'Вопрос — файлом, дословно', 'Цена — на каждой стороне', '«Желательное» на пути сбоя — не технический выбор', 'Механизм — не требование', 'Комментарий в коде объясняет «почему»']) assert.ok(orch.includes(needle), needle)
  assert.match(roles.requirements_analyst.output, /mechanism .* is not a requirement/)
  for (const r of ['system_architect', 'alternative_architect']) assert.match(roles[r].output, /price each option on the server, the client and the screen/)
})

test('every skill carries the digest recorded at the audited sync', () => {
  for (const s of reg.skills) assert.match(s.digest || '', /^[0-9a-f]{64}$/, s.id)
})

test('the overrides are linked from the design procedure and cover each known conflict', () => {
  assert.match(read('skills/architecture/references/design.md'), /references\/skills\.md/)
  for (const needle of ['GLOSSARY.md', 'docs/architecture/decisions/', 'process-only', 'No own fan-out', 'No test deletion', '409', 'client-version floor', 'One Prisma schema', 'register\'s template wins', 'No documents of a skill\'s own', 'Alternatives', 'Testability', 'Migration', 'Risks']) {
    assert.ok(overrides.includes(needle), `references/skills.md: ${needle}`)
  }
})
