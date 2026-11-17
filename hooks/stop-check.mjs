// Быстрая проверка в конце хода ведущей сессии Claude Code (kit-slim, этап 7; решение владельца 2 от 16.11.2026).
// Один модуль на два события:
//   UserPromptSubmit — снимок начала хода: коммит HEAD и файлы под `plan_gate.paths`, которые git видит изменёнными, —
//                      и было ли это самое состояние уже зелёным у быстрой проверки;
//   Stop             — если ход изменил код под этими путями (правка, удаление, переименование, коммит), запускается
//                      `quick_check` из реестра проекта (`project.json`: `"quick_check": { "argv": [...], "timeout_s": N }`,
//                      предел 30 с).
// Исходы: зелёный — молча (и это состояние запоминается как зелёное). Красный возвращает к работе, только если ход
// начался с заведомо зелёного состояния: тогда ошибку внёс этот ход. Начало было красным или неизвестным — сказать, но
// не возвращать: прежние и чужие ошибки этот ход чинить не обязан. Возврат — один на ход: в продолжении хода
// (`stop_hook_active`) и на том же состоянии второго нет, но исправление проверяется снова. Таймаут, сбой запуска и сбой
// подготовки — «не проверено», никогда не блок. Это порядок ведущей, а не граница безопасности: любая ошибка хука —
// проход.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readlinkSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CapTimeout, cleanEnv, homeDir, runCapped } from './lib/paths.mjs';
import { gitRoot, projectSettingStrict } from './lib/project.mjs';

// Таймауты хоста в settings.json: Stop — 45 с, UserPromptSubmit — 25 с; лаунчер ждёт stdin до 4 с.
const STOP_BUDGET_MS = 38_000;
const SNAPSHOT_BUDGET_MS = 15_000;
const CHECK_CAP_MS = 30_000;
const HASHED_BYTES = 1024 * 1024; // больше — файл узнаётся по размеру и времени изменения
const OUTPUT_KEPT = 64 * 1024;
const REASON_LINES = 20;
const REASON_LINE_CHARS = 300;

const sha = (text) => createHash('sha256').update(text).digest('hex');

class Unknown extends Error {}

function readJson(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, file);
}

// У каждой сессии свой файл; общий для дерева — только отпечаток последнего зелёного состояния.
function files(home, root, session) {
  const dir = path.join(home, '.agent-collab-kit', 'state', 'stop-check', sha(root).slice(0, 24));
  return { session: path.join(dir, `${sha(session).slice(0, 24)}.json`), green: path.join(dir, 'green.json') };
}

function contentId(abs, deadline) {
  if (Date.now() > deadline) throw new Unknown('снимок не уложился в предел');
  let st;
  try {
    st = lstatSync(abs);
  } catch (error) {
    return error?.code === 'ENOENT' ? 'deleted' : `unreadable:${error?.code}`;
  }
  if (st.isSymbolicLink()) {
    try {
      return `link:${readlinkSync(abs)}`;
    } catch (error) {
      return `unreadable:${error?.code}`;
    }
  }
  if (st.isDirectory()) return null; // подмодуль — ниже, по его HEAD
  if (!st.isFile()) return 'other';
  if (st.size > HASHED_BYTES) return `big:${st.size}:${st.mtimeMs}`;
  try {
    const fd = openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(st.size);
      readSync(fd, buf, 0, st.size, 0);
      return sha(buf);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return `unreadable:${error?.code}`;
  }
}

// Состояние кода под paths: HEAD и изменённые файлы с отпечатком содержимого. Unknown — не удалось за предел.
export function snapshot(root, paths, env, deadline) {
  const git = (args) => {
    const left = deadline - Date.now();
    if (left < 200) throw new Unknown('снимок не уложился в предел');
    const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env, timeout: Math.min(5000, left), maxBuffer: 32 * 1024 * 1024 });
    if (r.error || r.status !== 0) throw new Unknown(`git ${args[0]}: ${r.error?.code || (r.stderr || '').trim().slice(0, 120) || `код ${r.status}`}`);
    return r.stdout;
  };
  let head;
  try {
    head = git(['rev-parse', '--verify', '-q', 'HEAD']).trim();
  } catch (error) {
    // Ещё ни одного коммита: rev-parse --verify -q молча выходит с 1.
    if (error instanceof Unknown && /код 1$/.test(error.message)) head = 'none';
    else throw error;
  }
  const parts = git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...paths]).split('\0').filter(Boolean);
  const entries = {};
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2);
    const names = [parts[i].slice(3)];
    if (code.includes('R') || code.includes('C')) names.push(parts[++i]);
    for (const name of names) {
      const abs = path.join(root, name);
      let id = contentId(abs, deadline);
      if (id === null) {
        // Подмодуль: его HEAD; грязное дерево подмодуля видно по коду статуса.
        const sub = spawnSync('git', ['-C', abs, 'rev-parse', 'HEAD'], { encoding: 'utf8', env, timeout: Math.min(3000, Math.max(200, deadline - Date.now())) });
        id = `dir:${(sub.stdout || '').trim() || '?'}`;
      }
      entries[name] = `${code}|${id}`;
    }
  }
  const fingerprint = sha(JSON.stringify([head, Object.entries(entries).sort()]));
  return { head, entries, fingerprint };
}

// Изменил ли ход код под paths: другое состояние файлов или новые коммиты, задевшие эти пути.
export function changedSince(start, now, root, paths, env, deadline) {
  if (start.fingerprint === now.fingerprint) return false;
  if (JSON.stringify(Object.entries(start.entries).sort()) !== JSON.stringify(Object.entries(now.entries).sort())) return true;
  if (start.head === now.head) return false;
  if (start.head === 'none' || now.head === 'none') return true;
  const left = deadline - Date.now();
  if (left < 200) throw new Unknown('не уложилось в предел');
  const r = spawnSync('git', ['-C', root, 'diff', '--name-only', start.head, now.head, '--', ...paths], { encoding: 'utf8', env, timeout: Math.min(5000, left), maxBuffer: 8 * 1024 * 1024 });
  if (r.error || r.status !== 0) return true; // история переписана: изменения считаем
  return r.stdout.trim().length > 0;
}

function settings(cwd, home) {
  const quick = projectSettingStrict(cwd, home, 'quick_check').value;
  if (!quick || typeof quick !== 'object' || !Array.isArray(quick.argv) || !quick.argv.length || quick.argv.some((a) => typeof a !== 'string' || !a)) return null;
  const gate = projectSettingStrict(cwd, home, 'plan_gate').value;
  const paths = Array.isArray(gate?.paths) ? gate.paths.filter((p) => typeof p === 'string' && p && !p.startsWith('-')) : [];
  if (!paths.length) return null;
  const timeoutS = Number.isFinite(quick.timeout_s) && quick.timeout_s > 0 ? quick.timeout_s : 30;
  return { argv: quick.argv, timeoutMs: Math.min(timeoutS * 1000, CHECK_CAP_MS), paths };
}

// Что попадает в контекст сессии: хвост вывода, по строкам и по символам; команда не печатается.
export function shortOutput(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim());
  return lines.slice(-REASON_LINES).map((l) => (l.length > REASON_LINE_CHARS ? `${l.slice(0, REASON_LINE_CHARS)}…` : l)).join('\n');
}

const say = (stdout, message) => {
  stdout(`${JSON.stringify({ systemMessage: `stop-check: ${message}` })}\n`);
  return 0;
};

export async function main({ stdinText, env, cwd: hostCwd, stdout }) {
  const started = Date.now();
  let event;
  try {
    event = JSON.parse(stdinText);
  } catch {
    return 0;
  }
  const kind = event?.hook_event_name;
  if (kind !== 'UserPromptSubmit' && kind !== 'Stop') return 0;
  try {
    const home = homeDir(env);
    const cwd = typeof event.cwd === 'string' && event.cwd ? event.cwd : hostCwd;
    const conf = settings(cwd, home);
    if (!conf) return 0;
    const gitEnv = cleanEnv(home);
    const root = gitRoot(cwd, gitEnv);
    const session = typeof event.session_id === 'string' && event.session_id ? event.session_id : 'unknown';
    const where = files(home, root, session);

    if (kind === 'UserPromptSubmit') {
      let start = null;
      try {
        start = snapshot(root, conf.paths, gitEnv, started + SNAPSHOT_BUDGET_MS);
      } catch (error) {
        if (!(error instanceof Unknown)) throw error;
      }
      const green = readJson(where.green);
      writeJson(where.session, { start, startGreen: Boolean(start && green?.fingerprint === start.fingerprint), blocked: null, at: new Date().toISOString() });
      return 0;
    }

    const mine = readJson(where.session);
    if (!mine?.start) return 0; // снимка начала хода нет: хук поставлен посреди хода, или снимок не удался
    const deadline = started + STOP_BUDGET_MS;
    const now = snapshot(root, conf.paths, gitEnv, deadline);
    if (!changedSince(mine.start, now, root, conf.paths, gitEnv, deadline)) return 0;
    if (mine.blocked === now.fingerprint) return say(stdout, 'проверка уже была красной на этом же состоянии — второй раз не возвращаю к работе.');

    const timeoutMs = Math.min(conf.timeoutMs, deadline - Date.now());
    if (timeoutMs < 1000) return say(stdout, 'на быструю проверку не осталось времени — не проверено.');
    let result;
    try {
      result = await runCapped(conf.argv, { cwd: root, env: { ...env }, timeoutMs, maxBytes: OUTPUT_KEPT });
    } catch (error) {
      const why = error instanceof CapTimeout ? `не уложилась в ${Math.round(timeoutMs / 1000)} с` : `не запустилась (${error?.code || 'ошибка запуска'})`;
      return say(stdout, `быстрая проверка ${why} — не проверено.`);
    }
    if (result.status === 0) {
      writeJson(where.green, { fingerprint: now.fingerprint, at: new Date().toISOString() });
      return 0;
    }
    if (event.stop_hook_active === true && mine.blocked) {
      // Продолжение хода после нашего возврата: исправление проверено, второго возврата нет.
      mine.blocked = now.fingerprint;
      writeJson(where.session, mine);
      return say(stdout, 'проверка всё ещё красная после возврата к работе — второй раз не возвращаю; скажи владельцу, что не так.');
    }
    if (!mine.startGreen) {
      return say(stdout, `быстрая проверка красная (код ${result.status}), но в начале хода она не была заведомо зелёной — ошибки могли быть и до этого хода; не возвращаю к работе.`);
    }
    mine.blocked = now.fingerprint;
    writeJson(where.session, mine);
    const reason = `Быстрая проверка проекта красная (код ${result.status}) после правок этого хода, а в начале хода она была зелёной. Последние строки вывода:\n${shortOutput(`${result.stdout.toString('utf8')}\n${result.stderr.toString('utf8')}`)}\nПочини или скажи владельцу, почему не чинишь. Второй раз в этом ходу проверка не остановит.`;
    stdout(`${JSON.stringify({ decision: 'block', reason })}\n`);
    return 0;
  } catch (error) {
    if (kind === 'Stop') say(stdout, `сбой подготовки (${error instanceof Unknown ? error.message : error?.code || 'ошибка'}) — не проверено.`);
    return 0;
  }
}
