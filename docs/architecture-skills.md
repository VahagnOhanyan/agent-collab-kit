# Архитектурные скиллы для протокола «архитектура до кода»

Реестр — `architecture-skills/registry.json`, механизм — тот же, что у дизайн-скиллов (`ui-review/vd-skills.mjs`:
закрепление на коммите, digest, лицензия, без скриптов, без выдачи инструментов). Как места проектирования их
читают и что в их тексте переопределено — `skills/architecture/references/skills.md`. Подбор — 15.11.2026, аудит
четырёх коллекций; решения владельца — там же.

## Что стоит

| Скилл | Источник @ коммит | Лицензия | Домен | Установка |
|---|---|---|---|---|
| domain-driven-design | eralmansouri/skills @ a0cad2c | **нет лицензии** — только для своей работы | ddd | только бриф |
| service-boundaries | eralmansouri/skills @ a0cad2c | нет лицензии — только для своей работы | boundaries | native |
| codebase-design | eralmansouri/skills @ a0cad2c | нет лицензии — только для своей работы | codebase | только бриф |
| persistence-design | eralmansouri/skills @ a0cad2c | нет лицензии — только для своей работы | persistence | native |
| backward-compatibility-strategy | anilamar/software-architecture-skills @ e7813b8 | MIT | compatibility | только бриф |
| idempotency-design-for-apis | anilamar/software-architecture-skills @ e7813b8 | MIT | idempotency | только бриф |
| adr-md | cdvel/architecture-skills @ fb1be75 | MIT | decisions | только бриф |

«Только бриф» — скилл не ставится в загрузчики вендоров: его текст сам пишет файлы (`GLOSSARY.md`, `docs/adr`,
выбор реестра ADR, свои документы в `docs/architecture/`) или запускает субагентов, а переопределение этого лежит в `references/skills.md`, которого
в произвольной сессии рядом нет. Такой скилл попадает только в бриф места проектирования вместе с переопределением.

## Aweiro: протокол выключен (ADR-0089, 16.11.2026)

В Aweiro движок архитектуры, панель ролей и стражи срезов не работают; работа идёт по порядку из 11 шагов ADR-0089,
гейты — по его разделу «Гейты». Скиллы там — опора для второго варианта вслепую (шаг 3), страницы-плана (шаг 4) и
разбора плана Codex (шаг 5), с оценкой из 10 по восьми пунктам ADR-0088: какой скилл к какому
пункту — раздел «Aweiro» в `references/skills.md`. Тот же раздел получает единственный разбор плана Codex.
Решение о форме получает второй вариант от Codex вслепую, контракт держат тест и общий образец, гейт их дополняет
(ADR-0090, 16.11.2026). Процесс «архитекторы → рецензенты → ведущий» остаётся у кита для других проектов.

## Решения владельца 15.11.2026

- **eralmansouri без лицензии** — брать для своей работы; наружу не публиковать и не передавать как набор.
  Пометка `LicenseRef-no-license` в реестре и в `NOTICE.design-skills` рядом с каждой копией.
- **Технические ADR Aweiro** — `docs/architecture/decisions/` (свой реестр, своя нумерация с 0001);
  `docs/decisions/` остаётся только о процессе.
- **Artificium** — коллекция не найдена, пропущена.
- Коммит в ките — без push.

## Аудит безопасности

Прочитаны `SKILL.md` выбранных скиллов, дерево файлов и лицензии репозиториев (через GitHub; клон с этой машины
закрыт прокси). Ни у одного выбранного скилла нет `allowed-tools`; скриптов, хуков, MCP в выбранных каталогах
нет. У cdvel в `evals/` лежат `setup.sh` — исключены (`evals/**`), как и `examples/**`, `.claude-plugin/*`.
Инструкции, которые расходятся с китом или проектом (новые глоссарии, свой реестр ADR, свои субагенты,
удаление тестов, неверный код 425 и пробелы в идемпотентности, нет пола версии мобильного клиента), —
переопределены в `references/skills.md`, текст скиллов не правится.

**Окончательный аудит — 16.11.2026.** Владелец сделал `sync --record` (сеть); все десять файлов кэша (62 КБ)
прочитаны целиком. Вредоносного и скрытых указаний нет; команд, сети, выдачи инструментов нет. Новые расхождения,
найденные только в полном тексте и переопределённые в `references/skills.md`: у `adr-md` свой шаблон и формат
индекса (уступают шаблону реестра); `service-boundaries` запрещает читать чужую схему (у бэкенда одна схема Prisma —
владение по тому, чей сервис пишет); скиллы anilamar предлагают свои документы в `docs/architecture/` и ссылаются
на не установленные соседние скиллы — поэтому переведены в «только бриф»; «гейт совместимости в CI» — это
существующие проверки проекта; новый гейт — по пяти условиям `rules/orchestration.md` и решению владельца. Digest записаны в реестр; `cacheStatus` всех семи — `ok`; полный пакет брифа — 52 КБ.

## Не взяты

В реестре — `evaluated_not_taken`: `design-review` (дублирует критика и стража, свой фан-аут мимо журнала),
`vertical-slice-architecture` (CQRS-обработчики против раскладки Features и controller/services/presenters),
event-sourcing и event-driven, `api-versioning-strategy` (неверный RFC для Deprecation), ADR- и fitness-скиллы
anilamar (у adr-md и движка строже), 30+ скиллов распределённых систем, `architecture-md` / `glossary-md` / `brief`
от cdvel (у Aweiro свой `architecture.md` с порождаемой картой зависимостей и гейтом). Для SwiftUI-конкурентности
и Node.js в этих коллекциях нет ничего — iOS остаётся на дизайн-скиллах (AvdLee, Apple из Xcode).

## Команды

```sh
export VD_SKILLS_REGISTRY=$HOME/.agent-collab-kit/current/architecture-skills/registry.json
export VD_SKILLS_CACHE=$HOME/.agent-collab-kit/architecture-skills
VD=$HOME/.agent-collab-kit/current/ui-review/vd.mjs
node $VD skills sync --record      # владелец: сеть; печатает digest каждого скилла
node $VD skills list
node $VD skills install --dry-run  # потом без --dry-run
```

Тесты: `node --test tests/test_architecture_skills.mjs`.
