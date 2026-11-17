// Быстрая проверка в конце хода ведущей сессии Claude Code (kit-slim, этап 7; решение владельца 2 от 16.11.2026).
// Один модуль на два события:
//   UserPromptSubmit — снимок начала хода: файлы, которые git видит изменёнными, с хешами содержимого;
//   Stop             — если за ход изменились файлы под `plan_gate.paths` (Edit/Write и Bash, включая удаление и
//                      переименование — по git status против снимка), запускается `quick_check` из реестра проекта
//                      (`project.json`: `"quick_check": { "argv": [...], "timeout_s": N }`, предел 30 с).
// Исходы: зелёный — молча; красный — один раз на неизменное состояние дерева возвращает к работе, и только если в выводе
// есть строки, которых не было в прошлой красной проверке этого дерева (прежние и чужие ошибки чинить не требует);
// таймаут и ошибка запуска — «не проверено», не зелёный и не блок. Это порядок ведущей, а не граница безопасности:
// нет проекта, настройки, git или снимка — проход.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CapTimeout, cleanEnv, homeDir, relativeSlashed, runCapped } from './lib/paths.mjs';
import { gitRoot, projectSettingStrict } from './lib/project.mjs';

// Таймаут хоста в settings.json — 45 с на Stop и 25 с на UserPromptSubmit; лаунчер ждёт stdin до 4 с, поиск проекта —
// до 5 с на ключ, git — до 5 с на вызов.
const CHECK_CAP_MS = 30_000;
const BUDGET_MS = 38_000;
const NEW_LINES_SHOWN = 30;

const sha = (text) => createHash('sha256').update(text).digest('hex');

function stateFile(home, root) {
  return path.join(home, '.agent-collab-kit', 'state', 'stop-check', `${sha(root).slice(0, 24)}.json`);
}

function readState(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(file, state) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, file);
}

// Файлы, которые git видит изменёнными (включая неотслеживаемые и обе стороны переименования), с хешем содержимого;
// удалённый файл — 'deleted'. null — не git или git не ответил.
export function dirtyFiles(root, env) {
  const r = spawnSync('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { encoding: 'utf8', env, timeout: 5000 });
  if (r.status !== 0) return null;
  const parts = r.stdout.split('\0').filter(Boolean);
  const paths = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2);
    paths.push(parts[i].slice(3));
    if (code.includes('R') || code.includes('C')) paths.push(parts[++i]); // источник переименования
  }
  const files = {};
  for (const rel of paths) {
    const abs = path.join(root, rel);
    let st = null;
    try {
      st = lstatSync(abs);
    } catch {}
    files[rel] = !st ? 'deleted' : st.isFile() ? sha(readFileSync(abs)) : st.isSymbolicLink() ? 'link' : 'other';
  }
  return files;
}

const underAny = (rel, prefixes) => prefixes.some((p) => rel === p.replace(/\/+$/, '') || rel.startsWith(p.endsWith('/') ? p : `${p}/`));

// Что изменилось за ход: файл, чьё состояние в снимке начала хода другое (или его там нет), под paths.
export function changedThisTurn(snapshot, now, paths) {
  const keys = new Set([...Object.keys(snapshot), ...Object.keys(now)]);
  return [...keys].filter((k) => snapshot[k] !== now[k] && underAny(k, paths)).sort();
}

const lines = (text) => text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim());

function quickCheck(setting) {
  const v = setting?.value;
  if (!v || typeof v !== 'object' || !Array.isArray(v.argv) || !v.argv.length || v.argv.some((a) => typeof a !== 'string' || !a)) return null;
  const timeoutS = Number.isFinite(v.timeout_s) && v.timeout_s > 0 ? v.timeout_s : 30;
  return { argv: v.argv, timeoutMs: Math.min(timeoutS * 1000, CHECK_CAP_MS) };
}

export async function main({ stdinText, env, cwd: hostCwd, stdout }) {
  const started = Date.now();
  let event = null;
  try {
    event = JSON.parse(stdinText);
  } catch {
    return 0;
  }
  const kind = event?.hook_event_name;
  if (kind !== 'UserPromptSubmit' && kind !== 'Stop') return 0;
  const home = homeDir(env);
  const cwd = typeof event.cwd === 'string' && event.cwd ? event.cwd : hostCwd;
  const check = quickCheck(projectSettingStrict(cwd, home, 'quick_check'));
  if (!check) return 0;
  const gitEnv = cleanEnv(home);
  const root = gitRoot(cwd, gitEnv);
  const session = typeof event.session_id === 'string' && event.session_id ? event.session_id : 'unknown';
  const file = stateFile(home, root);
  const state = readState(file);
  state.sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : {};
  const now = dirtyFiles(root, gitEnv);
  if (!now) return 0;

  if (kind === 'UserPromptSubmit') {
    // Граница хода пользователя: новый снимок, прежний отказ этой сессии больше не действует, а красный вывод
    // последней проверки этого дерева — это ошибки, которые были до хода.
    state.sessions[session] = { snapshot: now, blocked: null, redBefore: Array.isArray(state.red?.lines) ? state.red.lines : [], at: new Date().toISOString() };
    writeState(file, state);
    return 0;
  }

  const mine = state.sessions[session];
  if (!mine?.snapshot) return 0; // хук поставлен посреди хода: что изменил этот ход, неизвестно
  const gate = projectSettingStrict(cwd, home, 'plan_gate');
  const paths = Array.isArray(gate.value?.paths) ? gate.value.paths.filter((p) => typeof p === 'string' && p) : [];
  if (!paths.length) return 0;
  const changed = changedThisTurn(mine.snapshot, now, paths);
  if (!changed.length) return 0;

  // Вход проверки — состояние дерева под paths. Тот же вход уже вернул к работе — второй раз не возвращает.
  const input = sha(JSON.stringify(Object.entries(now).filter(([k]) => underAny(k, paths)).sort()));
  // Хост уже продолжил ход после нашего возврата (stop_hook_active): второй возврат не ставится, что бы ни
  // показало дерево, — первая защита от круга; вторая — тот же вход, ниже.
  if (event.stop_hook_active === true && mine.blocked) {
    stdout(`${JSON.stringify({ systemMessage: 'stop-check: этот ход уже возвращался к работе по быстрой проверке — второй раз не возвращаю.' })}\n`);
    return 0;
  }
  if (mine.blocked === input) {
    stdout(`${JSON.stringify({ systemMessage: 'stop-check: быстрая проверка уже была красной на этом же состоянии — второй раз не возвращаю к работе.' })}\n`);
    return 0;
  }

  const timeoutMs = Math.min(check.timeoutMs, BUDGET_MS - (Date.now() - started));
  if (timeoutMs < 1000) {
    stdout(`${JSON.stringify({ systemMessage: 'stop-check: на быструю проверку не осталось времени — не проверено.' })}\n`);
    return 0;
  }
  let result;
  try {
    result = await runCapped(check.argv, { cwd: root, env: { ...env }, timeoutMs });
  } catch (error) {
    const why = error instanceof CapTimeout ? `не уложилась в ${Math.round(timeoutMs / 1000)} с` : `не запустилась (${error?.code || error?.message || error})`;
    stdout(`${JSON.stringify({ systemMessage: `stop-check: быстрая проверка ${why} — не проверено.` })}\n`);
    return 0;
  }
  const output = lines(`${result.stdout.toString('utf8')}\n${result.stderr.toString('utf8')}`);
  if (result.status === 0) {
    state.red = null;
    writeState(file, state);
    return 0;
  }
  // Прежние ошибки — строки красной проверки этого дерева, какой она была в начале хода: их этот ход не требует чинить.
  const before = new Set(Array.isArray(mine.redBefore) ? mine.redBefore : []);
  const fresh = output.filter((l) => !before.has(l));
  state.red = { lines: output.slice(-500), at: new Date().toISOString() };
  if (before.size && !fresh.length) {
    writeState(file, state);
    stdout(`${JSON.stringify({ systemMessage: 'stop-check: быстрая проверка красная, но с теми же ошибками, что и до этого хода — не возвращаю к работе.' })}\n`);
    return 0;
  }
  mine.blocked = input;
  writeState(file, state);
  const shown = fresh.slice(-NEW_LINES_SHOWN).join('\n');
  const reason = `Быстрая проверка проекта (\`${check.argv.join(' ')}\`, код ${result.status}) красная после правок этого хода (${changed.slice(0, 5).map((p) => relativeSlashed(root, path.join(root, p))).join(', ')}${changed.length > 5 ? ` и ещё ${changed.length - 5}` : ''}). Новые строки вывода:\n${shown}\nПочини или скажи владельцу, почему не чинишь. Второй раз на том же состоянии эта проверка не остановит.`;
  stdout(`${JSON.stringify({ decision: 'block', reason })}\n`);
  return 0;
}
