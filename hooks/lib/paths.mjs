// Общие кирпичи хуков: пути, дом, чистое окружение, разбор командной строки.
// Один код для macOS и Windows; платформа берётся из process.platform или параметра (для тестов).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const IS_WINDOWS = process.platform === 'win32';

export function homeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || homedir();
}

export function expandUser(p, home) {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2));
  return p;
}

// realpath, который не падает на несуществующем хвосте: разрешает самый глубокий существующий предок.
export function realpathLoose(p) {
  let current = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      // На Windows native-realpath иногда отдаёт `\\?\C:\…`: снимаем префикс, чтобы пути сравнивались.
      const real = realpathSync.native(current).replace(/^\\\\\?\\(?=[A-Za-z]:)/, '');
      return path.join(real, ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(p);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

// `p` лежит в `root` или равен ему. path.win32.relative сравнивает без учёта регистра.
export function isInside(root, p) {
  const rel = path.relative(root, p);
  if (rel === '') return true;
  return !(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel));
}

export function relativeSlashed(root, p) {
  return path.relative(root, p).split(path.sep).join('/');
}

// Где ставится Git for Windows: для всех (Program Files) или для одного пользователя (%LOCALAPPDATA%\Programs).
const WINDOWS_GIT_ENV = ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'];
const windowsGitRoots = (env) =>
  [...new Set([env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Programs')].filter(Boolean))]
    .map((base) => path.win32.join(base, 'Git'));
export const windowsGitCandidates = (env) => windowsGitRoots(env).flatMap((root) => [path.win32.join(root, 'cmd', 'git.exe'), path.win32.join(root, 'bin', 'git.exe')]);

// Каталог из команды Git Bash: `/c/work` там — диск C, а для Node это каталог `c` в корне текущего диска.
export function fromGitBash(p, platform = process.platform) {
  return platform === 'win32' ? p.replace(/^\/([A-Za-z])(?=\/|$)/, (_, drive) => `${drive.toUpperCase()}:`).replace(/^([A-Z]:)$/, '$1/') : p;
}

// Окружение для дочерних процессов хука: без чужого PATH, но с тем же Node, что запустил хук.
export function cleanEnv(home, platform = process.platform) {
  const nodeDir = path.dirname(process.execPath);
  if (platform === 'win32') {
    const root = process.env.SystemRoot || 'C:\\Windows';
    return {
      // Git\bin — раньше System32: там же лежит `bash`, а bash.exe в System32 — это WSL. Git\usr\bin — grep, find и
      // прочее для гейтов на .sh; `find` в System32 — другая программа. Сами переменные нужны
      // `collab`: по ним он ищет git.
      ...Object.fromEntries(WINDOWS_GIT_ENV.filter((name) => process.env[name]).map((name) => [name, process.env[name]])),
      PATH: [nodeDir, ...windowsGitRoots(process.env).flatMap((git) => [path.win32.join(git, 'bin'), path.win32.join(git, 'usr', 'bin')]), path.join(root, 'System32'), root].join(';'),
      HOME: home,
      USERPROFILE: home,
      SystemRoot: root,
    };
  }
  return { PATH: [nodeDir, '/usr/bin', '/bin', '/opt/homebrew/bin'].join(':'), HOME: home };
}

// ── дочерние процессы с потолком времени ─────────────────────────────────────

export class CapTimeout extends Error {}

const ACTIVE_CHILDREN = new Set();

function killTree(child) {
  try {
    if (IS_WINDOWS) {
      if (child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 });
    } else {
      process.kill(-child.pid, 'SIGKILL'); // вся группа, включая внуков, что держат stdout
    }
  } catch {
    // уже завершился
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // уже завершился
  }
}

export function killActiveChildren() {
  for (const child of ACTIVE_CHILDREN) killTree(child);
  ACTIVE_CHILDREN.clear();
}

// Запуск без оболочки; по таймауту убивается всё дерево процессов. Ждёт закрытия stdout/stderr,
// как communicate() в Python: внук, держащий канал, — это таймаут, а не тихий пропуск.
// `maxBytes` — сколько последних байт каждого потока держать в памяти (по умолчанию — всё).
export function runCapped(argv, { cwd, env, timeoutMs, maxBytes = Infinity }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: !IS_WINDOWS, windowsHide: true });
    } catch (error) {
      reject(error);
      return;
    }
    ACTIVE_CHILDREN.add(child);
    const out = [];
    const err = [];
    const sizes = { out: 0, err: 0 };
    const keep = (list, key) => (chunk) => {
      list.push(chunk);
      sizes[key] += chunk.length;
      while (sizes[key] > maxBytes && list.length > 1) sizes[key] -= list.shift().length;
      if (sizes[key] > maxBytes) {
        list[0] = list[0].subarray(list[0].length - maxBytes);
        sizes[key] = list[0].length;
      }
    };
    child.stdout.on('data', keep(out, 'out'));
    child.stderr.on('data', keep(err, 'err'));
    let settled = false;
    const finish = (action) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killTree(child);
      ACTIVE_CHILDREN.delete(child);
      action();
    };
    const timer = setTimeout(() => finish(() => reject(new CapTimeout(`не ответил за ${timeoutMs} мс`))), timeoutMs);
    child.on('error', (error) => finish(() => reject(error)));
    child.on('close', (status) => finish(() => resolve({ status, stdout: Buffer.concat(out), stderr: Buffer.concat(err) })));
  });
}

// `collab project --json` в каталоге cwd: { state: 'absent' } — набор не установлен; { state: 'failed', reason } —
// collab есть, но не ответил, ответил не JSON или с `error`; { state: 'ok', info }.
export function collabProjectAnswer(cwd, home, timeoutMs = 5000) {
  if (!path.isAbsolute(home)) return { state: 'absent' };
  const script = path.join(home, '.agent-collab-kit', 'current', 'bin', 'collab');
  if (!existsSync(script)) return { state: 'absent' };
  try {
    const out = spawnSync(process.execPath, [script, 'project', '--json'], {
      cwd,
      env: cleanEnv(home),
      encoding: 'utf8',
      timeout: timeoutMs,
    });
    if (out.error || out.status === null) return { state: 'failed', reason: `collab project не ответил (${out.error?.code ?? 'таймаут'})` };
    if (out.status !== 0) return { state: 'failed', reason: `collab project завершился с кодом ${out.status}` };
    const info = JSON.parse(out.stdout);
    if (!info || typeof info !== 'object' || Array.isArray(info)) return { state: 'failed', reason: 'collab project ответил не объектом' };
    if (info.error) return { state: 'failed', reason: `collab project: ${info.error.message ?? info.error.code ?? 'ошибка'}`, info };
    return { state: 'ok', info };
  } catch (error) {
    return { state: 'failed', reason: `collab project: ${error?.message ?? error}` };
  }
}

// То же без подробностей: null, если набор не установлен или collab не ответил.
export function collabProject(cwd, home, timeoutMs = 5000) {
  const answer = collabProjectAnswer(cwd, home, timeoutMs);
  return answer.state === 'ok' ? answer.info : null;
}

// ── командная строка ──────────────────────────────────────────────────────────

// Команда из события хука для POSIX-разбора. В PowerShell `\` — часть пути, а не экранирование: без замены
// `git -C C:\copies\t1` читалась бы как `C:copiest1`, и хук проверял бы не тот каталог. Git понимает `/` и там.
export function shellCommand(event) {
  const command = event?.tool_input?.command;
  return event?.tool_name === 'PowerShell' && typeof command === 'string' ? command.replaceAll('\\', '/') : command;
}

export const SEGMENT_SPLIT = /\|\||&&|&|;|\||\r?\n/;

// Слова одного сегмента. POSIX: кавычки и обратный слеш-экранирование. Windows: обратный слеш — часть
// пути, кавычки '…' и "…" снимаются. Незакрытая кавычка → null (команда не понята, вызывающий решает).
export function shellWords(segment, windows = IS_WINDOWS) {
  const words = [];
  let word = null;
  let quote = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (!windows && quote === '"' && ch === '\\' && '"\\$`'.includes(segment[i + 1] ?? '')) word += segment[++i];
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= '';
    } else if (!windows && ch === '\\' && i + 1 < segment.length) {
      word = (word ?? '') + segment[++i];
    } else if (/\s/.test(ch)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word = (word ?? '') + ch;
    }
  }
  if (quote) return null;
  if (word !== null) words.push(word);
  return words;
}

// Имя программы из первого слова: без каталога, на Windows — без .exe/.cmd/.bat/.ps1 и в нижнем регистре.
export function toolName(word, windows = IS_WINDOWS) {
  if (windows) return path.win32.basename(word).replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
  return path.posix.basename(word);
}
