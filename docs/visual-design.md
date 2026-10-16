# Visual Design Studio (`/visual-design`)

Процесс для одного экрана приложения: снимки → независимый аудит несколькими агентами → три отрисованные
концепции → сравнение и **одобрение владельца** → машиночитаемая спецификация → реализация → сверка с
концепцией. Процедура для ведущей сессии — `skills/visual-design/SKILL.md`; этот документ — устройство,
артефакты, расширение и частые проблемы.

## Архитектура — почему так

Второго оркестратора нет. Набор уже даёт всё, на что опирается процесс:

| Нужно | Чем закрыто |
|---|---|
| Кто делает подзадачу | Ведущая сессия по составу (`find_agents`) и реестру моделей (`collab models`); `vd.mjs model <ref>` отдаёт скриптам id модели по ref, имена моделей в скриптах не живут |
| Снимок экрана | `ui-review/capture.sh` — теперь под `apple-lock` (раньше шёл мимо замка), пишет `<снимок>.meta.json` и по `--record` видео |
| Отрисовка и оценка | `codex.sh concepts` (тот же формат, что `explore`, поэтому `evaluate` работает без изменений), `codex.sh evaluate` |
| Аудит | `codex.sh audit` (ступень ревью), `gemini.sh audit` (агент `visual-critic` в agy: только чтение и картинки, без shell, записи и MCP), аудит ведущей сессии |
| Одобрение | `request_user_approval` в collab: ответ только из терминала владельца. `vd.mjs` проверяет, что одобрено **именно** это действие, а артефакты концепции не менялись с запроса |
| Состояние процесса | `state.json` в каталоге запуска (атомарная запись). Отдельного хранилища в collab не заводили: артефакты — картинки и HTML, им место рядом друг с другом, а журнал хранит то, что видят все агенты, — задачу и одобрение |
| Просмотр | Статический `preview.html` в каталоге запуска, открывается `open`. Страница в `collab ui` не делалась: панель со строгим CSP и без картинок, это отдельное решение |
| Реализация | Обычные правила проекта: план, задача collab с `approval_id`, `claim_files`, исполнитель проекта |

## Стадии

`capture → audit → concepts → review → approval → spec → implement → validate → report`.

| Стадия | Нужна | Что должно быть, чтобы `mark … done` прошёл |
|---|---|---|
| capture | — | `baseline-*.png` |
| audit | capture | `audit.json` по `audit-merged.schema.json` (хотя бы один источник `ok`) |
| concepts | audit | `concepts.json` по `concepts.schema.json` |
| review | concepts | `preview.html` |
| approval | review | collab-одобрение `granted`, текст действия совпал, отпечаток артефактов совпал |
| spec | approval | `spec.json` по `spec.schema.json` для одобренной концепции и версии (и гейт ещё открыт) |
| implement | spec | гейт открыт и в момент начала, и в момент завершения |
| validate | implement | `validate.json`; не больше 3 попыток — четвёртую `vd.mjs` отказывает |
| report | validate | `report.md` |

Пропустить (`skipped`) нельзя capture, approval, spec, implement. Повторный запуск стадии переоткрывает все
последующие; повторный запуск чего-либо до `review` включительно снимает одобрение: оно было за другие пиксели.
`vd.mjs next <run>` — где продолжить прерванный запуск; завершённые стадии не повторяются.

## Каталог запуска

`.ui-review/<экран>/<гггг-мм-дд>-<n>/` (в проекте должно быть в `.gitignore` — как у ui-review):

```
state.json                         стадии, попытки, история, одобрение
context.md                         контекст экрана для агентов (ведущая сессия)
baseline-<состояние>.png (+ .meta.json, .mov)
audit-codex.json · audit-gemini.json (или .failed) · audit-claude.json → audit.json
explore.json · variant-A|B|C.png   картинки Codex (Refined / Premium / Cinematic)
concept-<ID>.html · concept-<ID>.html.png   HTML-прототип ведущей сессии и его PNG
concepts-meta.json (необязательно) · merge-H.json (гибрид) · concepts.json
evaluate.json (+ hybrid.png) · claude-critique.md · preview.html · decision.md
spec.json
after-<состояние>.png · pixels-<состояние>.json · diff-*.png · validate-codex.json · validate.json
report.md
```

Опись экранов — `.ui-review/inventory.json` (`inventory.schema.json`): точка входа, путь навигации, тестовые
данные, устройства, состояния с env запуска, шагами, масками динамических областей и `capturable`.

## Одобрение

1. `vd.mjs approval-request <run> <ID>` записывает запрос и печатает текст действия:
   `visual-design: implement concept B@v1 (Premium) of run <id> — artifacts sha256:<16 hex>`.
2. Ведущая сессия зовёт `request_user_approval` с этим текстом **дословно** (журнал снимает отпечаток с текста).
3. `vd.mjs approval-link <run> <apr_id>`; владелец отвечает `collab approve <apr_id>` в своём терминале.
4. `vd.mjs check-approval <run>` открыт, только если запись `granted`, текст совпал, версия и отпечаток
   файлов концепции (картинка Codex, HTML, его PNG, рецепт гибрида) совпали с теми, что были при запросе.

Поменялись файлы концепции → новая версия → нужно новое одобрение. Изменения поведения и навигации, которые
концепция несёт (`behaviour_changes`), показываются в просмотрщике отдельно и одобряются отдельно.

## Команды `vd.mjs`

`init` · `status [RUN]` · `next RUN` · `mark RUN STAGE STATUS [--note]` · `cancel RUN REASON` ·
`merge-audit RUN [--sources …]` · `combine RUN part=ID,…` · `concepts-collect RUN` · `render-html RUN [ID…]` ·
`preview RUN` · `approval-request RUN ID` · `approval-link RUN APR` · `check-approval RUN` · `feedback RUN TEXT` ·
`diff RUN STATE --concept ID [--inventory F]` · `validate-gate RUN` · `check-json FILE SCHEMA` · `model REF`.
Справка — `node vd.mjs` без аргументов. Коды выхода: 0 · 1 гейт закрыт / проверка не прошла · 64 вызов ·
65 данные · 66 нет входа · 69 нет инструмента.

## Зависимости

| Инструмент | Для чего | Без него |
|---|---|---|
| Node 20+ | `vd.mjs` | не работает ничего |
| Xcode + симулятор, `apple-lock` | `capture.sh` | снимки даёт владелец вручную |
| Codex CLI | аудит реализации, картинки концепций, сверка | только HTML-прототипы и аудит Claude/Gemini; сказать владельцу |
| `agy` (Gemini), в составе | визуальный критик | источник `skipped`, аудит без него |
| Headless Chrome/Chromium (`VD_CHROME`) | `render-html` | HTML-прототип смотрят в просмотрщике без PNG |
| ImageMagick 7 (`magick`) | `diff`, `compare.sh` | сверка только семантическая |

## Другой проект

В скиллах и скриптах нет имён проектов. Нужно: `ui-review.json` и `ui-review.md` в реестре проекта (кладёт
владелец: `collab notes install ui-review.json <файл>`), `.ui-review/` в `.gitignore` проекта, опись экранов
(строится разведчиком на шаге 0). Платформа не симулятор iOS — снимки «до» и «после» даёт владелец, остальное
без изменений.

## Складные телефоны (iPhone Duo) — правила Apple

Источник — HIG «Designing for iPhone Duo» (developer.apple.com/design/human-interface-guidelines/designing-for-iphone-duo;
сверено 15.10.2026 через зеркало sosumi.ai, поддержка в SDK iOS 27.1 помечена beta) и скиллы `swiftui-iphone-duo`,
`swiftui-expert-skill` (`references/iphone-duo.md`, `layout-best-practices.md`, `toolbar-patterns.md`). Концепции и
спецификация проверяются по этим пунктам; реализация — по скиллам.

| Правило Apple | Что это значит для концепции и спецификации |
|---|---|
| Внешний дисплей шире и ниже обычного iPhone; система уводит Dynamic Island, статус-бар, toolbar и tab bar вертикально на ведущий край (trailing) | Свои плавающие кнопки и панели держатся safe area и layout margins своего окна, по каждому краю отдельно; вертикально уезжают только **системные** бары (`.toolbar` на `NavigationStack`/`NavigationSplitView`/`TabView`) — самодельная полоса останется на месте |
| Не делать раскладку под каждую позу; использовать size classes: compact width снаружи, regular width внутри | Никаких проверок модели устройства, `UIScreen`, ориентации; раскладка — от места, которое даёт контейнер |
| Зарезервированные области: камера снаружи (всегда), камера внутри (во время съёмки), сгиб (в полураскрытом положении) | Ничего интерактивного и никакого текста на сгибе и под камерой; системные alert, контекстные меню и **sheet** обходят сгиб сами, свои компоненты — через `ReservedRegion` (`GeometryProxy.reservedRegions`) |
| В сетках — чётное число колонок | Адаптивная сетка карточек на внутреннем дисплее: 2/4 колонки, чтобы шов ложился между ними |
| «Avoid extreme layout changes as people fold the device» | При сгибании — мелкие подстройки, не перестройка экрана; одни и те же функции, состояние и элементы в каждой позе |
| Дополнительный уровень иерархии на внутреннем дисплее допустим (пример — Mail: список и письмо рядом) | Боковая панель рядом с картой внутри — допустима, но это изменение поведения → отдельное одобрение; реализация — split view или `ArrangementView(.split)`; навигационные контейнеры — вне `ArrangementView`, сам `ArrangementView` не внутри `List`/`ScrollView` (ограничение beta) |
| Split view раскрывается внутри и сворачивается в одну колонку снаружи | Состояние выбора (какой шаг открыт) переживает переход между дисплеями |
| Вертикальные бары: сначала навигация (Назад/Закрыть), затем главные действия; у каждого не-текстового элемента — и заголовок, и символ; многоточие — только для системного меню переполнения | Порядок и подписи элементов toolbar; своё «…» в системный бар не ставить |
| Сгиб — `onHingeChange` только для эффектов и взаимодействий, не для раскладки | Раскладку угол сгиба не определяет |
| Проверять в Device Hub (Xcode) | Сверка снимает каждый дисплей (`capture.sh --display`); раскрыть симулятор можно только в окне — просить владельца |

## Частые проблемы

- **`capture.sh: apple-lock not found`** — набор не установлен (`bin/agent-collab-kit-install`) или `APPLE_LOCK_BIN` указывает не туда. Мимо замка снимок не делается намеренно.
- **Долго ждёт замок** — кто держит: `/tmp/apple-dev.lock.owner`. Не убивать чужой процесс.
- **`gemini.sh: … registry drift`** — `collab models` называет id, которого `agy models` уже нет. Поправить реестр (и `collab doctor`) или задать `VD_GEMINI_MODEL`.
- **`audit-gemini.failed: no JSON object`** — agy не соблюдает `--json-schema`, ответ разбирается из текста; повторить один раз, иначе источник остаётся `failed`.
- **`approval gate closed: … fingerprint mismatch`** — после запроса меняли файлы концепции; `concepts-collect` → новая версия → новый запрос.
- **`validate already ran 3 times`** — это сигнал остановиться и доложить, а не править дальше.
- **Сверка по пикселям «плохая»** — макет приблизителен, карта и фото динамические; добавьте маски в опись, решает семантическая сверка.
