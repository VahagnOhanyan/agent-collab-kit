# Адаптер вендора: Claude Code

Нужен ведущей сессии другого хоста (например Codex), когда в составе есть Claude Code; ставится, только если есть
`claude`. Роли, модели и лимиты человека — его `rules/personal.md` и состав (`collab setup`).

`claude -p "<промпт>" --model <алиас или id> --permission-mode <режим> --output-format text|json </dev/null`, в фоне.

- `--model` — всегда явно, из `collab models`: умолчание CLI — модель аккаунта, часто самая дорогая.
- **Ревью — только скиллом `claude-review`**, не в открытой сессии (у неё есть право правки). Скилл запускает
  `--setting-sources ""`, `--tools "Read,Grep,Glob"`, `--strict-mcp-config` с одним `collab` (`whoami`,
  `get_messages`, `get_task`, `submit_review`) и `--permission-prompts none` — проверено пробой 02.10.2026; только
  macOS/Linux. `--disallowedTools Edit Write` гарантией не считается: оболочка остаётся.
- Разведка без записи — тот же набор `--tools "Read,Grep,Glob"`; писать — только там, где разрешил владелец.
- `</dev/null` всегда; флаги сверять с `claude --help` установленной версии.
- Журнал `collab` Claude видит как `claude`; ревью по роли находит через `get_messages` / `submit_review`.
