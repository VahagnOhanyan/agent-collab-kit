// PostToolUse- и Stop-хук ведущей сессии Claude Code: хук занятости. Правило «никто не простаивает»: пока идёт
// фоновая работа, свободные агенты состава заняты независимой работой на чтение либо названа причина.
//
//  • PostToolUse — после фонового запуска (`Bash` с `run_in_background: true`, вызов `Agent` не в переднем плане,
//    команда `codex exec` / `agy`) модель получает напоминание со списком состава. Не чаще раза за ход.
//  • Stop — если в ходе был фоновый запуск, а в последнем ответе (`last_assistant_message`) нет раздела «Занятость»
//    с упоминанием каждого агента состава (кроме ведущего), ход не заканчивается: `decision: "block"` с причиной.
//    Второй раз подряд (`stop_hook_active`) не блокирует — иначе зациклить сессию.
//
// «Был ли запуск в ходе» хост в Stop не сообщает, поэтому его помнит файл состояния сессии
// (`~/.agent-collab-kit/state/idle-watch/<сессия>.json`): пишет PostToolUse, первый же Stop стирает.
// Субагенты (во входе PostToolUse есть `agent_id`) и неведущие сессии — молчание. Хук ничего не запускает сам.
// Не граница: любой сбой — молчание и код 0.
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { collabProject, homeDir } from './lib/paths.mjs';

// Id агента Claude Code в каталоге набора — тот же, с которым ведущая сессия работает в collab (`whoami`).
const HOST_AGENT_ID = 'claude';
const STATE_TTL_MS = 2 * 3600 * 1000; // запуск старше — другой ход, которому Stop так и не пришёл
const SWEEP_TTL_MS = 14 * 24 * 3600 * 1000;
const EXTERNAL_AGENT = /(?:^|[;&|(\n]\s*)(?:\S*\/)?(?:codex\s+exec|agy)(?:\s|$)/;

export async function main({ stdinText, env, stdout }) {
  try {
    let event;
    try {
      event = JSON.parse(stdinText);
    } catch {
      return 0;
    }
    const eventName = event?.hook_event_name;
    if (eventName !== 'PostToolUse' && eventName !== 'Stop') return 0;
    const session = typeof event?.session_id === 'string' ? event.session_id.replace(/[^A-Za-z0-9_-]/g, '') : '';
    if (!session) return 0;
    if (event.agent_id) return 0; // субагент
    const home = homeDir(env);
    const stateDir = path.join(home, '.agent-collab-kit', 'state', 'idle-watch');
    const stateFile = path.join(stateDir, `${session}.json`);

    if (eventName === 'PostToolUse') {
      if (!isBackgroundLaunch(event.tool_name, event.tool_input)) return 0;
      const composition = readComposition(home, event.cwd);
      if (!composition) return 0;
      const state = readState(stateFile);
      writeState(stateDir, stateFile, { at: Date.now() });
      if (state) return 0; // напоминание в этом ходе уже было
      sweepOld(stateDir);
      stdout(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: reminder(composition) },
      }) + '\n');
      return 0;
    }

    // Stop
    const state = readState(stateFile);
    if (!state) return 0;
    try {
      unlinkSync(stateFile);
    } catch {
      // уже стёрт — не наша забота
    }
    if (event.stop_hook_active === true) return 0;
    const text = event.last_assistant_message;
    if (typeof text !== 'string') return 0;
    const composition = readComposition(home, event.cwd);
    if (!composition) return 0;
    const missing = missingFrom(text, composition);
    if (!missing) return 0;
    stdout(JSON.stringify({ decision: 'block', reason: blockReason(missing, composition) }) + '\n');
    return 0;
  } catch {
    return 0;
  }
}

/** Фоновый запуск: `Bash` в фоне, `Agent`/`Task` не в переднем плане, команда запуска внешнего агента. */
export function isBackgroundLaunch(toolName, toolInput) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (toolName === 'Bash') {
    return input.run_in_background === true || (typeof input.command === 'string' && EXTERNAL_AGENT.test(input.command));
  }
  if (toolName === 'Agent' || toolName === 'Task') return input.run_in_background !== false;
  return false;
}

/**
 * Состав: `{ lead, agents: [{ id, name }] }` — состав проекта, если он есть в реестре проекта, иначе машинный
 * (тот же источник, что у `whoami`). Ведущая сессия — только когда ведущий состава — агент Claude Code; иначе null.
 */
export function readComposition(home, cwd) {
  let file = path.join(home, '.agent-collab-kit', 'collab', 'agents.json');
  if (typeof cwd === 'string' && cwd) {
    const info = collabProject(cwd, home);
    if (typeof info?.registryDir === 'string' && typeof info?.projectId === 'string') {
      const own = path.join(info.registryDir, info.projectId, 'collab', 'agents.json');
      if (readJson(own)) file = own;
    }
  }
  const parsed = readJson(file);
  if (!parsed || parsed.lead !== HOST_AGENT_ID || !Array.isArray(parsed.agents)) return null;
  const agents = parsed.agents
    .filter((a) => typeof a?.id === 'string' && a.id)
    .map((a) => ({ id: a.id, name: typeof a.name === 'string' ? a.name : a.id }));
  return agents.length ? { lead: parsed.lead, agents } : null;
}

/** null — всё есть; иначе `{ section, agents }`: нет раздела «Занятость» и/или не названы эти агенты (кроме ведущего). */
export function missingFrom(text, { lead, agents }) {
  const lower = text.toLowerCase();
  const section = lower.includes('занятость');
  const named = agents.filter((a) => a.id !== lead).filter((a) => !mentions(lower, a));
  return section && !named.length ? null : { section, agents: named };
}

function mentions(lowerText, { id, name }) {
  return [id, name, name.split(/\s+/)[0]].some((w) => w && lowerText.includes(w.toLowerCase()));
}

function reminder({ agents }) {
  return '[idle-watch] Запущена фоновая работа. Не жди её молча: в этом же ходе займи свободных независимой работой ' +
    `на чтение (состав: ${agents.map((a) => a.id).join(', ')}) либо назови по каждому причину «не занят, потому что …». ` +
    'Владельца «занять ли» не спрашивай. В конце ответа — раздел «Занятость»: кто чем занят.';
}

function blockReason(missing, { lead, agents }) {
  const names = agents.filter((a) => a.id !== lead).map((a) => a.id).join(', ');
  const what = !missing.section
    ? 'в ответе нет раздела «Занятость»'
    : `в разделе «Занятость» не названы: ${missing.agents.map((a) => a.id).join(', ')}`;
  return `[idle-watch] В этом ходе был фоновый запуск, но ${what}. Добавь раздел «Занятость»: по каждому` +
    `${names ? ` (${names})` : ''} — чем занят либо «не занят, потому что …». Или займи свободных независимой работой на чтение.`;
}

function readJson(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Состояние хода; старше STATE_TTL_MS — как будто его нет. */
function readState(file) {
  const state = readJson(file);
  return state && Number.isFinite(state.at) && Date.now() - state.at < STATE_TTL_MS ? state : null;
}

function writeState(dir, file, value) {
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, file);
}

/** Состояние сессий, которым Stop так и не пришёл, не копится вечно. */
function sweepOld(dir) {
  const now = Date.now();
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    try {
      if (now - statSync(file).mtimeMs > SWEEP_TTL_MS) unlinkSync(file);
    } catch {
      // чужая гонка за тот же файл — не наша забота
    }
  }
}
