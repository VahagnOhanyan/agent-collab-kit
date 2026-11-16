# Решения набора — почему порядок разработки устроен так

Здесь — история причин: что решено, когда и почему. **Действующие правила — в `rules/`** (`development.md`,
`orchestration.md`, `modules.md`, `terminology.md`, `apple-toolchain.md`); правило ссылается сюда, а этот текст не
правится. Передумали — новое решение, которое заменяет старое, и правка правила.

16.11.2026 владелец решил: всё общее о подходе к архитектуре и порядке разработки живёт в наборе, а проект держит
только своё. Поэтому общие решения проекта Aweiro перенесены сюда как есть (имя файла `aweiro-<номер>-…`, первая
строка — откуда и когда). В Aweiro их файлы остались с пометкой «перенесено в набор».

Ещё три общих правила пришли не из ADR, а из правил Aweiro (`.claude/rules/orchestration.md`), как решения владельца:
«Никто не простаивает» и «Ревьюер предлагает решение» (10.11.2026), «Механизмы с состоянием и асинхронностью —
владельцы и таблица до кода» (12.11.2026, цена — около двенадцати ревью окна конфликта за день). Их текст — в
`rules/development.md`, разделы «Ветки, документы, параллельные сессии», «Проверки», «Код».

16.11.2026 сюда же записано: протокол `/architecture design` с панелью ролей по умолчанию не применяется (на
статусной модели Aweiro — два дня и 7/10), эксперты остаются коротким разбором плана; вопрос владельцу хранится
дословно и с ценой на каждой стороне (аудит статусной модели, перепроверка Fable 5.2).

| Решение | О чём |
|---|---|
| [ADR-0014](aweiro-0014-device-defects-close-on-the-device-before-review.md) | Дефект, наблюдаемый на устройстве, закрывается на устройстве до ревью |
| [ADR-0034](aweiro-0034-an-unconfirmed-defect-is-first-reproduced-by-a-test.md) | Неподтверждённый дефект сначала воспроизводится тестом, потом чинится |
| [ADR-0044](aweiro-0044-the-needed-result-with-the-least-code.md) | Нужный результат — минимальным кодом |
| [ADR-0049](aweiro-0049-a-feature-spread-over-many-files-is-a-signal-to-tidy-the-code.md) | Логика одного аспекта, расползшаяся по многим файлам, — сигнал навести порядок |
| [ADR-0053](aweiro-0053-every-change-starts-with-a-look-at-the-whole-area.md) | Любая правка начинается с обзора всего участка, а не только строки, которую чиним |
| [ADR-0054](aweiro-0054-a-replaced-implementation-is-removed-first-in-its-own-branch.md) | Смена реализации: своя ветка и worktree, сначала старая удаляется целиком, потом пишется новая |
| [ADR-0062](aweiro-0062-every-plan-is-challenged-by-codex-before-the-first-edit.md) | Каждый план до первой правки разбирает агент другой модельной семьи |
| [ADR-0073](aweiro-0073-a-command-for-the-owner-is-given-whole-with-its-arguments-and-answers.md) | Команда для владельца даётся целиком: с обязательными аргументами и ответами на её вопросы |
| [ADR-0081](aweiro-0081-the-project-documents-are-kept-current-with-every-change.md) | Документы проекта живые: каждая правка обновляет их в том же коммите, и их видно на одной странице |
| [ADR-0082](aweiro-0082-plans-live-in-git-and-are-listed-on-the-documentation-page.md) | Планы задач живут в git и видны списком на странице документации |
| [ADR-0086](aweiro-0086-every-large-stage-gets-one-codex-review-when-it-is-done.md) | Каждый крупный этап получает одно ревью Codex, когда он готов |
| [ADR-0087](aweiro-0087-the-author-keeps-working-while-the-reviewer-reads-a-frozen-copy.md) | Пока ревьюер читает замороженную копию, автор продолжает работу |
| [ADR-0088](aweiro-0088-architecture-is-scored-after-every-stage-and-below-nine-the-approach-changes.md) | Архитектура оценивается после каждого этапа; ниже 9 из 10 — меняется подход |
| [ADR-0089](aweiro-0089-the-owners-architecture-is-the-design-and-the-work-goes-straight-to-code.md) | Архитектура владельца и есть проект; работа идёт сразу к коду |
| [ADR-0090](aweiro-0090-a-shape-decision-gets-a-blind-second-shape-and-a-contract-is-held-by-a-test.md) | У решения о форме — второй вариант вслепую; контракт держат тест и общий образец, гейт их дополняет |
