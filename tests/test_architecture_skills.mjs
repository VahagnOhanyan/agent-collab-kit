// Architecture skills registry (docs/architecture-skills.md): it is valid for the design-skills mechanism,
// every third-party skill is pinned and licensed, the seats it names exist, and the overrides are in view.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { registryProblems } from '../ui-review/skills-lib.mjs'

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

test('the roles map is the default order: the lead, the blind second shape and the four experts; known domains; every domain has a skill', () => {
  // The experts are the roles of design-roles.json that carry a task of their own for the default order (panel_output).
  const experts = Object.keys(roles).filter((r) => roles[r].panel_output && r !== 'product_owner').sort()
  assert.deepEqual(experts, ['platform_specialist', 'security_specialist', 'test_strategist', 'ux_specialist'])
  assert.deepEqual(Object.keys(reg.roles).filter((r) => r !== '//').sort(), ['lead', 'second_shape', ...experts].sort())
  const domains = new Set(Object.keys(reg.domains))
  for (const [role, m] of Object.entries(reg.roles)) {
    if (role === '//') continue
    for (const d of [...m.always, ...Object.values(m.when).flat()]) assert.ok(domains.has(d), `${role}: ${d}`)
  }
  for (const d of domains) assert.ok(reg.skills.some((s) => s.domains.includes(d)), `domain ${d} has no skill`)
  // The lead and the second shape read the same skills: the second shape is blind to the draft, not to the method.
  assert.deepEqual(reg.roles.second_shape, reg.roles.lead)
})

test('the default order lives in the kit: the development skill and rule, installed everywhere, with the heavy protocol off by default', () => {
  const dev = read('skills/development/SKILL.md')
  for (const needle of ['## Размер задачи', '## Полный порядок', 'Две формы, независимо', 'Эксперты читают обе формы', '## Оценка — восемь пунктов, порог 9', '## Код', '## Дефекты', '## Проверки', '## Ветки, документы, параллельные сессии', '## Решения и ADR', '## Тяжёлый протокол — не по умолчанию', 'Client–server seam']) assert.ok(dev.includes(needle), `skills/development: ${needle}`)
  const inst = read('bin/agent-collab-kit-install')
  assert.ok((inst.match(/rules\/development\.md/g) || []).length >= 3, 'required, linked for Claude and indexed for Codex')
  assert.ok((inst.match(/skills\/development/g) || []).length >= 2, 'the skill is required and linked')
  assert.match(read('rules/development.md'), /Тяжёлый протокол `\/architecture design` не применяется по умолчанию/)
  assert.match(read('skills/orchestration/SKILL.md'), /Тяжёлый протокол `\/architecture design`[^]*не применяется по умолчанию/)
  assert.match(read('skills/architecture/SKILL.md'), /ONLY when the owner asks for it by name/)
  assert.match(read('skills/architecture/references/design.md'), /Not the default/)
})

test('the skills reference is general: the order, the seam, the idempotency correction; no project bindings', () => {
  for (const needle of ['## Where the skills enter the default order', '## Client–server seam', 'The write\'s answer is final', 'Retry by key', 'Data for display, not ids', 'does not compensate for the server', 'idempotent in **state**, not in **response**', 'never removed without its replacement', '8. the next feature']) assert.ok(overrides.includes(needle), needle)
  assert.ok(!/Aweiro|ADR-00\d\d|backend\/prisma|Mapbox/.test(overrides), 'project bindings live in the project')
})

test('the owner-question rule and the analyst\'s mechanism rule are in the kit', () => {
  // The short form is always loaded; the full one (the measured case, the mechanism rule) is the orchestration skill.
  const rule = read('rules/orchestration.md')
  for (const needle of ['## Решение, вынесенное владельцу', 'Вопрос — файлом, дословно', 'Цена — на каждой стороне', 'не «желательное»', 'Комментарий в коде объясняет «почему»']) assert.ok(rule.includes(needle), `rule: ${needle}`)
  const orch = read('skills/orchestration/SKILL.md')
  for (const needle of ['## Решение, вынесенное владельцу', '«Желательное» на пути сбоя — не технический выбор', 'Механизм — не требование']) assert.ok(orch.includes(needle), `skill: ${needle}`)
  assert.match(roles.requirements_analyst.output, /mechanism .* is not a requirement/)
  for (const r of ['system_architect', 'alternative_architect']) assert.match(roles[r].output, /price each option on the server, the client and the screen/)
})

test('every skill carries the digest recorded at the audited sync', () => {
  for (const s of reg.skills) assert.match(s.digest || '', /^[0-9a-f]{64}$/, s.id)
})

test('the overrides are linked from the design procedure and cover each known conflict', () => {
  assert.match(read('skills/architecture/references/design.md'), /references\/skills\.md/)
  for (const needle of ['GLOSSARY.md', 'pick a register by itself', 'No own fan-out', 'No test deletion', '409', 'client-version floor', 'One shared database schema', 'register\'s template wins', 'No documents of a skill\'s own', 'alternatives', 'testability', 'migration', 'risks']) {
    assert.ok(overrides.includes(needle), `references/skills.md: ${needle}`)
  }
})
