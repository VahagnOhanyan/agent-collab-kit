# Вырезать тяжёлый движок проектирования из набора

Статус: включён в `2026-11-16-kit-slim.md` как этап 1а (16.11.2026); опись ниже остаётся в силе

**Просьба владельца** (16.11.2026, дословно): «А ты можешь, если он не нужен, ты можешь его полностью убрать, вообще вырезать?» — и на вопрос о способе: «Отключить сейчас, вырезать отдельной задачей».

**Размер:** решение о форме (меняет журнал `collab`, хук плана, панель, движок жизненного цикла фичи) — `rules/development.md`. Это смена реализации: своя ветка `agent/remove-design-engine`, первым коммитом — удаление целиком.

## Цель

Протокол `/architecture design` (движок `architecture/arch-design.mjs`, панель ролей, критик и страж через журнал, гейт, срезы, стражи) уходит из набора полностью. Порядок проектирования — правило `rules/development.md`. Оздоровление существующей архитектуры (`/architecture init|audit|plan|run`, `arch.mjs`, `arch-lib.mjs`) остаётся.

## Состояние участка (опись)

Движок — `architecture/arch-design.mjs` (1523 строки). Кто от него зависит:

| Место | Что берёт | Решение |
|---|---|---|
| `architecture/arch.mjs:14`, подкоманда `design` | весь движок | удалить импорт и ветку `design` |
| `architecture/arch-panel.mjs` (221) | экран «Проектирование» | удалить |
| `ui/design-panel.mjs` (109), `ui/server.mjs:16, 26, 399-400, 540`, `ui/views.mjs:9, 200-224`, `ui/public/app.js` | экран «Панель проектирования» и его запись `design-panel.json`, список проектов | удалить экраны и маршруты |
| `collab/src/domain/architecture.mjs` | `archGateProblem`, `designsOfTask`, `ARCH_IMPACT` | удалить файл; `tasks.mjs:22, 457, 495` — без проверки движком; `spec.mjs:20, 180-187` и `mcp/tools.mjs:62, 109-111` — поле `spec.arch_impact` удалить (см. «Вопрос владельцу») |
| `collab/src/notes.mjs:10` | `designConfigProblems` для раздела `design` в `architecture.json` | убрать проверку; раздел `design` больше ничего не значит, `notes install` его отклоняет с подсказкой |
| `collab/src/cli.mjs:988` | комментарий о протоколе | убрать |
| `hooks/lib/plan-gate.mjs:8-14, 76, 222, 233, 240, 245` | ветка `arch_gate` (строка `arch_impact:` и допуск движка) | удалить ветку; флаг `arch_gate` в реестре игнорируется с предупреждением |
| `architecture/arch-feature.mjs:26, 154, 161, 244, 300, 337` | `zNames`, `hashFile` (служебные) и `open`, `refresh`, `eligibility`, `completionProblem` (проекты фичи) | служебные — перенести в `arch-lib.mjs`; связь карточки с проектами движка — убрать (см. «Вопрос владельцу») |
| `architecture/design-roles.json` | задания ролей | **оставить задания четырёх экспертов** (UX, данные и безопасность, тесты, платформа) в новом `architecture/expert-roles.json`; остальное удалить; `rules/development.md` и `architecture-skills/registry.json` (`roles`) — на новый файл |
| Тесты | `tests/test_architecture_design.mjs`, `collab/test/architecture-gate.test.mjs`, `ui/test/architecture-panel.test.mjs`, `ui/test/design-panel.test.mjs`, ветки `arch_gate` в `tests/test_plan_gate.mjs`, ссылки в `tests/test_architecture_skills.mjs` | удалить вместе с кодом; оставшиеся — зелёные |
| Документы | `skills/architecture/references/design.md`, раздел «Архитектура до кода» `docs/architecture-pipeline.md`, `skills/architecture/SKILL.md` (строка `design`, описание), `rules/orchestration.md` и `rules/development.md` (разделы о тяжёлом протоколе), `docs/feature-lifecycle.md` | удалить или переписать в том же коммите |
| Установщик | `bin/agent-collab-kit-install` — `REQUIRED_PATHS` | убрать удалённые файлы, добавить `expert-roles.json` |
| Состояние на машине | `<git-common-dir>/architecture-pipeline/design/` в Aweiro и Tripix, `~/.agent-collab-kit/design-panel.json` | не трогать: файлы владельца; после слияния — список для владельца, что можно удалить руками |

Доказательство полноты — поиск по `arch-design`, `design-roles`, `arch_gate`, `archGate`, `design-panel`, `arch-panel`, `designsOfTask`, `archGateProblem`, `eligibility(`, `design brief`, `design classify` по всему набору: пусто, кроме истории (`docs/decisions/`) и этого плана.

## Этапы

1. **Ветка** `agent/remove-design-engine` от `main`.
2. **Коммит 1 — удаление**: всё из описи, служебные функции — в `arch-lib.mjs`, задания экспертов — в `expert-roles.json`; дерево собирается, все оставшиеся тесты зелёные (`tests/regress.sh`, `node --test collab/test ui/test tests`).
3. **Коммит 2 — документы и установщик**: правила, скилл, справки, установщик, `README.md`.
4. **Проверка**: полный набор тестов; установщик `--dry-run` на этой машине (владелец); живой `collab ui` открывается без экранов проектирования; хук плана в Aweiro пропускает правку с планом без `arch_impact:`.
5. **Разбор ревью этапа** другим вендором, слияние в `main` — по слову владельца.

Итог «+N / −M»: ожидается около −3000 строк кода и тестов, +100.

## Нарочные поломки

- Вернуть вызов `archGateProblem` в `tasks.mjs` — тест закрытия задачи должен упасть на отсутствующем модуле.
- Оставить ветку `arch_gate` в хуке — тест «план без `arch_impact:` проходит» должен упасть.

## Вопрос владельцу

**Жизненный цикл фичи** (`feature-lifecycle`, `arch-feature.mjs`, закоммичен другой сессией 16.11.2026 в 08:23): карточка фичи сейчас ссылается на проекты движка и не пускает стадию, пока проект не прошёл гейт. Варианты:
- **A (рекомендую)** — карточка ссылается на страницу-план (`development.md`), стадия архитектуры проверяется наличием плана с оценкой; −~60 строк в `arch-feature.mjs`, +~20; в Aweiro скилл всё равно не применяется.
- **B** — связь просто удаляется, стадия архитектуры у карточки всегда «без проверки»; проще, но карточка перестаёт что-либо проверять об архитектуре.

**Поле `spec.arch_impact` журнала**: удалить (рекомендую — его читал только гейт движка) или оставить как пометку без действия.

## Что не делаем

Не трогаем оздоровление архитектуры (`arch.mjs` без `design`, `arch-lib.mjs`, `arch-spec.mjs`), архитектурные скиллы и их реестр, правило `development.md` (кроме ссылок), файлы состояния на машине владельца.

Документы: перечислены в описи, правятся в коммите 2.
