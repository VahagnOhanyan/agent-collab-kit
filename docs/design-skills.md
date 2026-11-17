# Дизайн-скиллы (SwiftUI и дизайн Apple) для Visual Design Studio

Сторонние скиллы, которые получают Claude, Codex и Gemini — в турнире через бриф, в обычной работе через
родной загрузчик скиллов каждого вендора. Реестр — `design-skills/registry.json`, код — `ui-review/skills-lib.mjs`,
команды — `skills-cli.mjs …`. Подбор сделан 16.10.2026 по аудиту пяти репозиториев (ниже); решение владельца
о наборе и лицензии — там же.

## Что стоит

| Скилл | Источник @ коммит | Лицензия | Домены | Стадии | Изменение при установке |
|---|---|---|---|---|---|
| swiftui-expert-skill | AvdLee/SwiftUI-Agent-Skill @ b24e68a (принят с 25.09) | MIT | база: swiftui, layout, sheets | все | — |
| hig | Prisma-Labs-Dev/apple-skills @ ccc8976 (принят) | MIT | platform | implement, review, validate | — |
| guide-swiftui-performance-audit | Prisma-Labs-Dev/apple-skills @ ccc8976 (принят) | MIT | performance | implement, validate | — |
| ios-accessibility | dpearson2699/swift-ios-skills @ 8d90fd1 (принят) | PolyForm Perimeter 1.0.0 | база: accessibility | все | — |
| swiftui-iphone-duo | FloWritesCode/fwc-swiftui-skills @ c2454e6 (принят) | MIT | foldables | все | — |
| typography | rshankras/claude-code-apple-skills @ 9ffb831 | MIT | база: typography | все | убран `allowed-tools` (Write, Edit) |
| animation-patterns | rshankras @ 9ffb831 | MIT | motion | все | убран `allowed-tools` |
| ui-prototyping | rshankras @ 9ffb831 | MIT | prototyping | implement | убран `allowed-tools` (Bash, Write) |
| swiftui-gestures | dpearson2699 @ 8d90fd1 | PolyForm Perimeter 1.0.0 | gestures | все | — |
| photokit | dpearson2699 @ 8d90fd1 | PolyForm Perimeter 1.0.0 | photography | все | — |
| mapkit | dpearson2699 @ 8d90fd1 | PolyForm Perimeter 1.0.0 | maps | tournament, implement, review | — |
| liquid-glass | heyparsadev/liquid-glass-skill @ 443af09 | MIT | liquid-glass, sheets | все | скрипт-линтер не копируется |

| adaptive-ui | agent-collab-kit (`skills/adaptive-ui`, вид источника `kit`) | кит | база: adaptive | все | — |
| iphone-duo-adaptive-layout | mirzaaghazadeh/iphone-duo-skills @ 42c24f2 | MIT | база: foldables | все | — |
| iphone-duo-dual-pane-patterns | mirzaaghazadeh @ 42c24f2 | MIT | база: foldables | все | — |
| iphone-duo-vertical-bars | mirzaaghazadeh @ 42c24f2 | MIT | база: foldables | все | — |

Добавлено 16.10.2026 по задаче Adaptive UI (`docs/adaptive-ui.md`): база теперь swiftui, typography, accessibility,
**adaptive, foldables** — поддержка Duo обязательна. API Duo из чужих скиллов сверены с SDK 27.1; у них нет
гейтинга под релизный 27.0 — его даёт `adaptive-ui`. Не взяты: ZHUOLIN0928/swiftui-interface-design-skill (процесс и
вкус, ~10 строк про адаптив, путь к скрипту `~/.codex`), остальные 8 скиллов mirzaaghazadeh (камера, игры,
кроссплатформенные; readiness, design-review, hinge-and-scenes перекрываются с swiftui-iphone-duo), dpearson
swiftui-layout-components (уже у AvdLee).

«Принят» — копия, поставленная вручную 25.09 в `~/.claude*/skills`, теперь с записанным digest; её файлы не
меняются, установка лишь узнаёт их («present: identical copy installed earlier») — и только если в каталоге
ровно файлы кэша (без файла лицензии допустимо); лишний файл делает каталог чужим («kept: … not ours: …»).

**Целостность установки** (ревью Codex 16.10.2026, находки 20 и 21):
- каталог с нашим маркером сверяется **побайтно** с кэшем, а не по маркеру и числу файлов: изменённый файл
  переписывается (запись во временный файл + rename), ровно он;
- файл, которого нет в кэше и который мы не ставили раньше (личная заметка, ссылка, лишний скрипт), —
  **отказ** без единой правки: «refused: … not installed by design-skills — move them out»;
- файл, который мы ставили раньше и больше не берём, удаляется поштучно; каталог целиком не удаляется никогда;
- объявленный `license.file` обязателен: нет текста — `skills-cli.mjs sync` падает; его sha256 записан в маркер кэша,
  кэш без него — `stale`. У принятой копии (`adopted`) нет корня репозитория, поэтому текст лицензии лежит в
  ките — `design-skills/licenses/<id>.LICENSE` — и закреплён `license.sha256` в реестре.
- Кэш, собранный до этого изменения, в маркере не имеет лицензии и считается `stale`: после установки кита —
  один раз `skills-cli.mjs sync` (сеть для git-источников), затем `skills-cli.mjs install`.

**Не взяты:** twostraws/swiftui-pro (узкий чеклист ревью; правила «view model по умолчанию», «один тип на файл»
спорят с AvdLee и практикой проекта); heyimjames/ios-design-skills (вкусовые догмы с обязательным форматом и
точными значениями — спорят с «Atlas Glass: не переделывать, расширять», до iOS 27); dpearson swiftui-animation
(дубль animation-patterns), swiftui-navigation (нет `presentationDetents` — не ответ про шторки); rshankras
liquid-glass (heyparsadev глубже и свежее); дубли производительности, data-flow, accessibility-audit, ui-review
(последний ещё и совпадает по имени со скиллом кита). Шторок с детентами нет ни в одном репозитории — их
закрывают `swiftui-expert-skill/references/sheet-navigation-patterns.md` и `liquid-glass/patterns/glass-modal-sheet.md`.

## Безопасность

Аудит 16.10.2026 — три разведчика, только чтение, ничего не запускалось. Вредоносного нет. Принятые меры:
скрипты (`scripts/`, линтеры, сборщики, установщики `install.sh`, `npx skills add`), `evals/`, `AGENTS.md`,
`.mcp.json` (бинарь `tessl`) не копируются; ключ фронтматтера `allowed-tools` (выдача инструментов без
вопроса, у typography — Write/Edit, у ui-prototyping — Bash/Write) удаляется — единственная правка чужого текста;
каждый скилл закреплён на коммите и на digest файлов, и `sync` отказывает, если файлы изменились («re-audit
before updating the registry»). Конкуренты турнира читают пакет только для чтения, как и весь бриф.

## Лицензия PolyForm Perimeter (dpearson2699)

Владелец согласился 16.10.2026: использовать для своей работы, передавать фрагменты Codex и Gemini в брифе —
с уведомлением. Рядом с каждой копией лежит `NOTICE.design-skills` (Required Notice + ссылка на лицензию), то же
уведомление — в `brief/skills/INDEX.md`. Не публиковать кит как «набор скиллов» и не продавать скиллы — это
запрещённая лицензией конкуренция.

## Как подгружается — по задаче, а не всё сразу

- **Домены** экрана: `skills-cli.mjs domains <screen>` (слова инвентаря: карта, фото, шторка, плейбэк, жесты,
  стекло, сетки; складной телефон в устройствах) или явно `--domains a,b`. База — swiftui, typography,
  accessibility — всегда.
- **Выбор:** `skills-cli.mjs select --domains … [--stage tournament|implement|review|validate]` — один список
  файлов без дублей. `supersedes` снимает перекрытия: справка AvdLee про стекло уступает liquid-glass,
  про анимацию — animation-patterns, про картинки — photokit, про Duo — swiftui-iphone-duo; снятое видно в
  выводе и в индексе. Бюджет 400 КБ — превышение отказывает, а не обрезает (иначе конкуренты прочли бы разное).
- **Турнир:** `vd.mjs brief … [--domains auto|a,b|none]` кладёт выбранные файлы в `brief/skills/` с `INDEX.md`
  (приоритет «проект > HIG > скилл», лицензии, что снято). Пакет внутри отпечатка брифа — одинаков у всех
  трёх конкурентов, независимость и перекрёстное ревью не меняются. Каждый ответ называет опору в `skills_used`;
  `tournament.json` хранит у участника `skills`: `declared`, `unknown` (названные файлы, которых нет в пакете),
  `read_in_log` (файлы пакета, видимые в логе агента — у Claude это поток его Read, у Codex — команды).
- **Обычная работа:** родная установка (`skills-cli.mjs install`) — Claude Code `~/.claude/skills` и
  `~/.claude-account-*/skills`, Codex `~/.agents/skills`, agy `~/.gemini/config/skills`. Каждый загрузчик
  показывает модели только имена и описания, тело — по необходимости. Для реализации и проверки ведущая
  сессия берёт `skills-cli.mjs select --stage implement --domains …` и активирует названные скиллы.
- **Снятие копий** (полный `install`, без списка ID): копия, которую реестр больше не ставит этому вендору
  (`providers.<вендор>` не `native`) или скилла, ушедшего из реестра, удаляется по файлам, пока каждый файл совпадает
  с хешем маркера; изменённая — остаётся и называется. Маркер помнит реестр (`registry`), поэтому один реестр не
  снимает копии другого; копия со старым маркером без этой метки и без своего скилла в реестре — остаётся и
  называется. `--dry-run` показывает, что было бы снято.

**Travel Design Intelligence** (16.10.2026, свой, кит): `skills/travel-design-intelligence/SKILL.md` — знания о дизайне travel-приложений (редакционная подача фото, картография и маршруты, путешествие как последовательность, кинематографичные переходы, сохранение воспоминаний, путешествия с компанией, премиальное iOS-взаимодействие, рубрика ревью). Домен `travel`, не базовый: включается профилем проекта (`.ui-review/profile.json` → `domains`), у всех трёх вендоров native.

## Команды

`skills-cli.mjs list` · `skills-cli.mjs sync [--record] [ID…]` (кэш `~/.agent-collab-kit/design-skills/<id>@<коммит>/`) ·
`skills-cli.mjs select --domains … [--stage …]` · `skills-cli.mjs domains <screen>` · `skills-cli.mjs install [--providers …] [--dry-run] [ID…]`.
Путь — `node $HOME/.agent-collab-kit/current/ui-review/skills-cli.mjs`; CLI не загружает модулей студии и турнира.
Env: `VD_SKILLS_REGISTRY`, `VD_SKILLS_CACHE`, `VD_SKILLS_TARGETS` (тесты).

## Официальные скиллы Apple из Xcode (с 26.10.2026)

Xcode 27 сам поставляет скиллы для агентов: `xcrun agent skills export [--output-dir <dir>] [--replace-existing]`
(это `mcpbridge run-agent skills`). Реестр знает для них вид источника `xcode`:
`{"kind": "xcode", "xcode": "main"|"beta", "build": "<сборка Xcode>", "path": "<имя скилла>"}`.

- `sync` экспортирует **в свой приватный временный каталог** (никогда `--replace-existing`, никогда поверх
  каталога пользователя), бета — через `DEVELOPER_DIR` (путь — `VD_XCODE_BETA_DIR`), `xcode-select` не трогается.
- Сборка Xcode ≠ записанной → отказ `stale` (текст мог смениться, нужен новый аудит); скилла нет в этом Xcode →
  `unavailable` — факт про Xcode, не сбой. Старый проверенный кэш при отказе остаётся на диске, но `skills-cli.mjs list`,
  установка и пакет брифа его не используют: `cacheStatus` спрашивает сборку Xcode при каждом вызове. `--record`
  пишет кэш под фактической сборкой и печатает её. `main` — всегда Xcode из `xcode-select`, даже если в окружении
  стоит `DEVELOPER_DIR` беты.
- Экспорт пишет ключи фронтматтера **в случайном порядке** при каждом запуске (замер 26.10: 4 экспорта, тела
  одинаковые, порядок ключей — нет). Перед digest ключи сортируются; это записано в NOTICE как единственное
  изменение.
- Лицензионного файла в экспорте нет: тексты Apple из состава Xcode, используются на этой машине по соглашению
  Xcode и Apple SDKs, наружу не распространяются (`LicenseRef-Apple-Xcode-SLA`).

| Скилл | Xcode | Домены | Стадии | Пересечение |
|---|---|---|---|---|
| app-resizability | **только бета 27.1** (27A9269) | adaptive, foldables | все, включая турнир (адаптивный с 26.10) | выше `adaptive-ui` и сторонних Duo-скиллов |
| swiftui-specialist | 27.0 (27A266a), в бете тот же | swiftui, performance | все | `supersedes` swiftui-expert-skill `references/soft-deprecation.md` |
| swiftui-whats-new-27 | 27.0 (27A266a) | swiftui | implement, review, validate | частично `toolbar-patterns`/`list-patterns` AvdLee — Apple главнее |

Не взяты (в `evaluated_not_taken`): App Intents, bounds-safety, настройки безопасности, document apps, modernize-tests,
`uikit-app-modernization` (UIKit-аналог для 27.0) и `device-interaction` — последнему нужны MCP-инструменты самого
Xcode (`xcrun mcpbridge` при открытом воркспейсе), которых ни у одного вендора здесь нет.

Новая сборка Xcode → `skills-cli.mjs sync <id> --record` → сверить текст (diff с прошлым кэшем) → digest и `build` в реестр.

## Обновление и новый скилл

Новый коммит или скилл: клон в пустой каталог → аудит (что даёт, перекрытие, лицензия, скрипты и инструкции на
сеть/запись/выдачу инструментов) → запись в реестр (источник, `include`/`exclude`, домены, стадии, файлы брифа,
`supersedes`) → `skills-cli.mjs sync <id> --record` → digest в реестр → `skills-cli.mjs sync` → `skills-cli.mjs install`. Без аудита
digest не обновляется.

## Проверено 16.10.2026

- Тесты: `node --test tests/test_design_skills.mjs` (реестр, закрепление, отказ при изменённом файле, коммит,
  а не голова ветки, выбор и снятие дублей, бюджет, индекс и лицензии, установка не поверх чужого, пакет в
  отпечатке брифа, улики использования); мутации «без снятия дублей» и «без сверки digest» пойманы.
- Родной загрузчик: Claude (haiku, `--tools Skill`), Codex (luna) и agy (flash-low) перечислили все восемь
  новых и базовых скиллов по имени.
- Турнир: см. «Живая проверка» в плане `.claude/plans/2026-10-16-design-skills-integration.md` проекта.
