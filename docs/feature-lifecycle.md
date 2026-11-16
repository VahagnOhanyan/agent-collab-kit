# Жизненный цикл функционала и его документации

Каждый функционал получает пакет документации в репозитории проекта — под git, рядом с кодом — и проходит стадии, которые пропускает движок, а не память агента. Процедура — скилл `feature-lifecycle` (и скиллы стадий), механизм — `architecture/arch-feature.mjs`, вызов — `node $ARCH feature …`, где `ARCH=$HOME/.agent-collab-kit/current/architecture/arch.mjs`.

## Чем владеет что — ничего не записано дважды

| Что | Где | Владелец |
|---|---|---|
| Как работает сейчас, что должно работать | `docs/spec/<id>.json`: правила `observed`/`required`, `state: planned/implemented/deprecated`, сценарии | `arch-spec.mjs` (`spec check`) |
| Проверено ли | отметка сценария (`usecase verify`) — в состоянии пайплайна; копия в git — `docs/features/<id>/evidence/*.json` | движок; руками не пишется |
| Архитектура и решения | проект `design <id>` (контракт, критик, гейт, срезы), `architecture.md`, ADR в `docs/decisions/` | `arch-design.mjs`; изменённое решение — новый ADR |
| UX | `docs/features/<id>/ux.md` | ведущая; ревью `ux_reviewer` при HIGH |
| План и прогресс | `docs/features/<id>/plan.md` (вехи со статусом), стадия карточки | ведущая |
| Вопросы и расхождения | `feature.json`: `questions[]`, `discrepancies[]` с `decided_by` | владелец решает, ведущая записывает |
| История | `history.jsonl` (только дописывается), `handoffs/<дата>-<сессия>.md` (не перезаписываются) | движок |

Размер пакета: `light` — карточка + спека (малые изменения, принятие существующего функционала); `full` — ещё архитектура, UX, план. Размер меняет только набор документов: `arch_impact` MEDIUM/HIGH требует проект `design` при любом размере.

## Стадии

Вход в стадию требует проверок всех стадий до неё включительно (таблица — в `skills/feature-lifecycle/SKILL.md`). `feature check <id> [--for <стадия>]` — список pass/fail с причиной, exit 65 при провале. Назад — всегда, `--reason` обязателен.

«Сверено» — только запись `feature synced`: отпечатки содержимого кода функционала (отслеживаемые, новые, удалённые файлы под `paths` спеки) и его документов. Rebase с теми же байтами сверку не ломает, любое изменение — ломает. `feature sync-check` красный, если функционал на стадии `done`, а код или документы изменились после сверки; его запускает `verify` перед любым «готово». Репозиторий без пакетов — проверка проходит и ничего не пишет.

## Пример — функционал с нуля

```bash
node $ARCH feature new trip-export --title "Экспорт поездки в PDF" --size full --arch-impact MEDIUM --ux-impact MEDIUM --paths 'backend/src/domains/export/**,App/Features/Export/**'
# discovery: вопросы владельцу — в questions[] карточки
node $ARCH spec check trip-export            # после feature-spec: правила required с source, сценарии
node $ARCH feature stage trip-export spec
node $ARCH design classify trip-export --file facts.json   # → designs: ["trip-export"] в карточке; дальше design next …
node $ARCH feature stage trip-export architecture          # full: architecture.md
node $ARCH feature stage trip-export design                # ux.md (ux-design-spec)
node $ARCH feature stage trip-export planning              # design eligible, plan.md (implementation-planner)
node $ARCH feature stage trip-export implementation        # открытых вопросов нет
node $ARCH usecase verify trip-export-UC1                  # verify; ручные — владелец с --manual
node $ARCH feature stage trip-export verification
node $ARCH feature evidence trip-export                    # documentation-sync
node $ARCH feature stage trip-export sync
node $ARCH feature synced trip-export
node $ARCH feature stage trip-export done
node $ARCH feature handoff trip-export --session lead      # в конце сессии
```

## Пример — существующий функционал

```bash
node $ARCH feature new travel-stats --title "Статистика путешествий" --size light --stage spec --reason "спека уже написана аудитом 11.2026"
node $ARCH feature check travel-stats --for done           # что отделяет от «готово»
```

## Параллельные сессии и агенты

- Карточку и историю ведёт ведущая сессия; исполнители и ревьюеры пишут только свои передачи. Запись под блокировкой функционала и целиком, так что два процесса на одном дереве не теряют обновление.
- Команды работают в текущем worktree: пакет в worktree — его собственный.
- Для веток проекту стоит добавить `docs/features/*/history.jsonl merge=union` в `.gitattributes`.
- `status`, `check`, `sync-check` только читают; `README.md` пакета пишут команды записи и `feature render`.

## Агенты и границы

| Стадия | Делает | Проверяет |
|---|---|---|
| discovery, spec | ведущая; разведка — дешёвый read-only разведчик | владелец отвечает на вопросы |
| architecture | ведущая по `design`; MEDIUM/HIGH — критик другой модельной семьи через журнал | гейт `design`; риск-класс — `design approve` владельца |
| design (UX) | ведущая | `ux_reviewer` при HIGH |
| planning | ведущая | ревьюер плана проекта до первой правки |
| implementation | исполнители по плану проекта (субагенты, другой вендор в worktree) | — |
| verification | `verifier` (не автор), раннеры сценариев, владелец — ручные | мутационный контроль по правилам проекта |
| sync, done | ведущая | `feature sync-check` в `verify` |

## Что сознательно не сделано

Отказ `complete_task` журнала по стадии функционала (гейт держит движок и `verify`); запуск в CI (на CI нет машинного набора); автоматическая миграция существующих спек в пакеты.
