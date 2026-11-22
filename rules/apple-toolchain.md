# Xcode, симуляторы и телефон — общий ресурс машины

Источник — `~/agent-collab-kit/rules/apple-toolchain.md`. Для всех сессий, субагентов и внешних агентов; правила
проекта важнее, но замок не отменяет ни одно. Служба симуляторов одна на машину: чужие `simctl` и сборки роняют
тесты соседа (`server died`, `No matching device`, `Channel disconnected`).

## Xcode
- Основной (выбран `xcode-select`) — всё, что собирается, тестируется и уходит в TestFlight. Бета — только
  симуляторы новой iOS и новые устройства: `DEVELOPER_DIR=<бета>/Contents/Developer <команда>` в одной команде.
  Версии и пути — `rules/personal.md`.
- `sudo xcode-select -s` не выполнять: переключает Xcode всем сессиям. Бетой не собирать релиз и не гонять
  приёмочные тесты. Переход на новую версию — отдельная задача владельца.

## Замок — `~/agent-collab-kit/bin/apple-lock <команда…>`
- **Два замка, выбирает сам `apple-lock`** (решение владельца 21.11.2026: сборка чужого проекта не держит твой):
  - **замок машины** (`/tmp/apple-dev.lock`) — всё, что трогает симуляторы и телефон: `xcodebuild test` /
    `test-without-building` и любое действие, кроме сборки, `xcrun simctl boot|shutdown|erase|install|launch|clone|delete`,
    `xcrun devicectl device install|uninstall` и короткий `process launch`, любой скрипт, переданный `apple-lock`;
  - **замок сборки** — один на папку сборки (`-derivedDataPath`, иначе проект): `xcodebuild` только с `build`,
    `build-for-testing`, `clean`, `analyze`, `archive`. Разные проекты собираются одновременно; две сборки в одну
    папку — по очереди.
  - Скрипт, который собирает и тестирует, держит замок своей папки на весь прогон и берёт замок машины только на
    тесты (`APPLE_LOCK_SCOPE=build|machine`, `APPLE_LOCK_KEY=<папка>`); порядок всегда «сборка, потом машина».
    Проектные скрипты берут замки сами; вложенный вызов не ждёт.
- Без замка: чтение (`simctl list`, `devicectl list`, `-showdestinations`, `-version`) и живая консоль телефона
  (`devicectl … process launch --console`).
- **Ждать, а не отнимать**: чужие `xcodebuild`/`simctl`/`devicectl` не убивать, чужие симуляторы не выключать и
  не стирать, клоны в `~/Library/Developer/XCTestDevices` не трогать. Ожидание дольше 20 мин — сказать
  владельцу, кто держит (`/tmp/apple-dev.lock.owner`; замок сборки — `/tmp/apple-build.*.lock.owner`).
- Одна операция — один захват: не держать замок впрок и пока ждёшь ответа.
- `server died` / `Channel disconnected` / `No matching device` — не дефект кода: проверить, кто гонял симулятор
  мимо замка, и повторить.
- Телефон — установка только после слова владельца, под замком.
- **Загрузил симулятор — выключи сам** (`apple-lock xcrun simctl shutdown <udid>`), не позже конца задачи; перед
  отчётом — `xcrun simctl list devices booted` (и с `DEVELOPER_DIR` беты): свой выключить, чужой назвать владельцу.
  В отчёте: «симуляторы: загружено N, выключено N».
