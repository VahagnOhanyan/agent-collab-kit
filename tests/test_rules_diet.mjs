// The rules on a diet (kit-slim stage 6, 16.11.2026). What every session loads — rules/*.md — stays short, and
// the acceptance criterion is not the budget but the meanings: each one the owner listed must stay in the
// always-loaded rules, briefly, for a Claude lead and for a Codex lead alike. The procedures went to skills; each
// of them must exist, be installed into every Claude account and be indexed for Codex.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const lib = createRequire(import.meta.url)(join(ROOT, 'bin', 'agent-collab-kit-install'))

const RULES = readdirSync(join(ROOT, 'rules')).filter((f) => f.endsWith('.md')).map((f) => `rules/${f}`)
const BUDGET = 250
const NEW_SKILLS = ['orchestration', 'development', 'modules', 'parallel']

// One line per meaning of the stage-6 table: [meaning, rule file, phrase that carries it].
const MEANINGS = [
  ['project rules win', 'rules/orchestration.md', 'Правила проекта важнее'],
  ['edit the source, not the installed copy', 'rules/orchestration.md', 'Установленную копию руками не править'],
  ['a refusal is a boundary, not to be bypassed', 'rules/orchestration.md', 'Отказ хука или области записи — граница, не сбой'],
  ['trusted configuration is the owner\'s', 'rules/orchestration.md', 'Доверенная конфигурация — только владелец'],
  ['one writer per tree, others\' work untouched', 'rules/orchestration.md', 'Один пишущий агент на рабочее дерево'],
  ['others\' uncommitted code stays out', 'rules/orchestration.md', 'Чужой незакоммиченный код не трогать'],
  ['dangerous actions and spending need permission', 'rules/orchestration.md', 'request_user_approval'],
  ['a plan grants no permission', 'rules/orchestration.md', 'План разрешения не выдаёт'],
  ['external agents never start on their own', 'rules/orchestration.md', 'Внешний агент не запускается автоматически'],
  ['plan before a non-trivial edit', 'rules/orchestration.md', 'Любая задача кроме L0'],
  ['independent check', 'rules/orchestration.md', '«Готово» не объявляет автор'],
  ['the unverified is named', 'rules/orchestration.md', 'Непроверенное называется прямо'],
  ['checks are not weakened or narrowed silently', 'rules/orchestration.md', 'Проверку не ослабляют и не сужают молча'],
  ['ratchet baseline loosened only explicitly', 'rules/modules.md', 'ослабляется только явной командой'],
  ['path checks compared before and after a move', 'rules/modules.md', 'ДО и ПОСЛЕ'],
  ['fix where the rule lives', 'rules/development.md', 'Чинить у владельца правила'],
  ['meaning and scope of the task', 'rules/development.md', 'Рамки задачи'],
  ['when UX guidance and the independent UX review', 'rules/orchestration.md', 'ux_reviewer'],
  ['terms first', 'rules/terminology.md', 'термин → имя в коде → что видит пользователь'],
  ['apple-lock', 'rules/apple-toolchain.md', 'bin/apple-lock'],
  ['others\' processes untouched', 'rules/apple-toolchain.md', 'Ждать, а не отнимать'],
  ['own simulators shut down', 'rules/apple-toolchain.md', 'Загрузил симулятор — выключи сам'],
  ['own temporary artefacts removed', 'rules/orchestration.md', 'Кто создал временный артефакт, тот его и удаляет'],
  ['a decision for the owner carries the price of every option', 'rules/orchestration.md', 'Цена — на каждой стороне'],
  ['what was decided is not rewritten silently', 'rules/orchestration.md', 'Принятое не переписывается молча'],
  ['independent looks go in one step', 'rules/orchestration.md', 'Независимые просмотры'],
  ['a broad search goes to a subagent', 'rules/orchestration.md', 'субагенту-разведчику'],
  ['no gates, only tests', 'rules/orchestration.md', 'Гейтов нет — только тесты'],
]

test(`the always-loaded rules fit in ${BUDGET} lines`, () => {
  const lines = RULES.reduce((sum, rel) => sum + read(rel).split('\n').length - 1, 0)
  assert.ok(lines <= BUDGET, `rules/*.md: ${lines} lines, budget ${BUDGET}`)
})

test('every mandatory meaning stays in the always-loaded rules', () => {
  for (const [meaning, rel, phrase] of MEANINGS) assert.ok(read(rel).includes(phrase), `${meaning}: «${phrase}» not in ${rel}`)
})

test('the plan lines the rules ask for are the ones plan-gate checks', () => {
  const gate = read('hooks/lib/plan-gate.mjs')
  const rule = read('rules/orchestration.md')
  for (const line of ['Маршрут:', 'ux_impact:']) {
    assert.ok(rule.includes(`\`${line}\``), `rule names ${line}`)
    assert.ok(gate.includes(line.replace(':', '')), `plan-gate checks ${line}`)
  }
})

test('the procedures are skills with a trigger, and the rules point at each', () => {
  const rules = RULES.map(read).join('\n')
  for (const name of NEW_SKILLS) {
    const text = read(`skills/${name}/SKILL.md`)
    assert.match(text, new RegExp(`^---\\nname: ${name}\\ndescription: .*Use (before|when|only when)`, 'm'), `${name}: frontmatter with a trigger`)
    assert.ok(rules.includes(`скилл \`${name}\``), `rules name the skill ${name}`)
  }
  assert.ok(existsSync(join(ROOT, 'skills/development/references/plan-examples.md')))
  // The detail did not vanish: the order, the score, the owner-question rule and the review rounds live on.
  const dev = read('skills/development/SKILL.md')
  for (const needle of ['## Полный порядок', '## Оценка — восемь пунктов, порог 9', '## Страница-план']) assert.ok(dev.includes(needle), needle)
  const orch = read('skills/orchestration/SKILL.md')
  for (const needle of ['## Уровни L0–L3', '## Независимые проверки: слоты, а не копии', '## Раунды ревью', 'Потолок мутаций']) assert.ok(orch.includes(needle), needle)
})

test('the new skills reach every Claude account and the Codex index', () => {
  const home = '/tmp/rules-diet-home'
  const ctx = {
    home,
    claudeDirs: [join(home, '.claude'), join(home, '.claude-account-2')],
    bindir: join(home, 'bin'),
    kitDir: join(home, '.agent-collab-kit'),
    kitDirReal: join(home, '.agent-collab-kit'),
    currentPath: ROOT,
    codexPresent: false
  }
  const specs = lib.linkSpecs(ctx)
  for (const name of NEW_SKILLS) {
    for (const dir of ctx.claudeDirs) assert.ok(specs.some((s) => s.dest === join(dir, 'skills', name) && s.rel === `skills/${name}`), `${name} → ${dir}`)
    assert.ok(lib.CODEX_TEAM_SKILLS.includes(name), `${name} is indexed for Codex`)
  }
  const block = lib.codexRulesBlock(ctx)
  for (const rel of lib.CODEX_RULES_SOURCES) assert.ok(block.includes(join(ROOT, rel)), `Codex reads ${rel}`)
  for (const name of NEW_SKILLS) assert.ok(block.includes(join(ROOT, 'skills', name, 'SKILL.md')), `Codex index lists ${name}`)
  // Every rule a Claude lead loads is one a Codex lead is told to read (the adapters aside: they are per vendor).
  for (const rel of RULES.filter((r) => !r.includes('vendor-'))) assert.ok(lib.CODEX_RULES_SOURCES.includes(rel), `${rel} reaches Codex`)
})
