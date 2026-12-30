// stash-guard — PreToolUse-хук на Bash для ЛЮБОЙ сессии Claude Code машины: в рабочей копии, привязанной к
// задаче журнала (`collab worktree add`), не выполняются команды git, которые стирают или прячут незакоммиченные
// правки: `git stash` (любая форма, кроме list/show), `git reset --hard`, `git checkout`, который перезаписывает
// файлы (`-- <путь>`, `<ref> <путь>`, `.`, `-f`, `<существующий путь>`), `git switch -f` / `--discard-changes`,
// `git restore` (кроме `--staged`), `git clean -f`.
// Вне привязанных копий хук пропускает всё — как claim-guard, он держит границу копии, а не область агента.
//
// Зачем. Копии задач делят один репозиторий, а значит и один `refs/stash`: `git stash pop` в одной копии
// достаёт запись, спрятанную в другой, и правки одной задачи оказываются в дереве другой. `reset --hard` и
// `checkout -- <путь>` стирают незакоммиченную работу без следа в журнале; claim-guard держит правки
// инструментами Edit/Write, но не эти команды. Что делать вместо — в сообщении блока.
//
// Как решает (без запуска `collab`: разбор команды, чтение двух JSON и вызов git, как у claim-guard):
//   1. быстрый путь: в команде нет ни слова stash/reset/checkout/switch/restore/clean — пропуск без единого
//      вызова git. Слово ищется так, как его соберёт bash: без кавычек и `\` (`re""set` — это `reset`);
//   2. разбор команды (hooks/lib/shellparse.mjs): сегменты, `cd`, `git -C <каталог>`, `bash -c '…'`, `eval`,
//      подстановки `$(…)`, git за управляющим словом оболочки (`{`, `if`, `then`, `do`, `!` …); для каждого
//      опасного вызова git — каталог, в котором он исполнится;
//   3. каталог → верхний уровень рабочего дерева → запись в `<корень журнала>/.collab/worktrees.json`
//      (те же функции, что у claim-guard); нет записи — пропуск этого вызова; есть — блок.
//
// Команду, которую не разобрать (незакрытая кавычка), при опасных словах считаем вызовом в текущем каталоге:
// копия привязана — блок. Сбой git при выяснении, привязан ли каталог, — тоже блок (fail-closed, как у claim-guard).
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { Blocked, existingParent, gitRoots, readJsonOrNull, safeRealpath } from './claim-guard.mjs';
import { fromGitBash, killActiveChildren, realpathLoose, shellCommand } from './lib/paths.mjs';
import { parseCommand } from './lib/shellparse.mjs';

export const failClosed = true;

const WATCHDOG_MS = 10_000;
const MAX_DEPTH = 3;
const MAYBE_DANGEROUS = /\b(stash|reset|checkout|switch|restore|clean)\b/;
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
// Программы, которые запускают другую команду из своих аргументов: `sudo git …`, `xargs git …`.
const WRAPPERS = new Set(['env', 'command', 'sudo', 'xargs', 'time', 'nohup', 'exec', 'nice', 'timeout']);
const FIND_RUNS = new Set(['-exec', '-execdir', '-ok', '-okdir']); // после них у find стоит команда
const DANGEROUS_SUBCOMMANDS = new Set(['stash', 'reset', 'checkout', 'switch', 'restore', 'clean']);
// Слова оболочки, после которых в том же сегменте стоит команда: `{ git stash; }`, `then git reset --hard`.
const STRUCTURE = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'coproc']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/; // `LC_ALL=C git stash`: присваивание перед командой — не команда
const STASH_READ_ONLY = new Set(['list', 'show']);
// Флаги `git checkout`, за которыми идёт значение отдельным словом: оно не ревизия и не путь.
const CHECKOUT_TAKES_VALUE = new Set(['-b', '-B', '--orphan', '--conflict', '--pathspec-from-file', '-U', '--unified', '--inter-hunk-context']);
const CHECKOUT_NAMES_REVISION = new Set(['-b', '-B', '--orphan', '--detach', '-d']);
// Глобальные опции git, за которыми идёт значение отдельным словом.
const GIT_GLOBAL_TAKES_VALUE = new Set(['-C', '--work-tree', '-c', '--config-env', '--git-dir', '--namespace', '--exec-path']);
const SHELL_EXPANDS = /[*?[$`]/; // слово, которое оболочка раскроет во что-то другое: глоб, переменная, подстановка

const programName = (word) => path.basename(String(word)).replace(/\.exe$/i, '');
const isAbbrev = (word, full, min) => word.length >= min && full.startsWith(word);

// Короткие флаги git читает слитно: `-qf` — это `-q -f`. Буквы слова до флага со значением (`-b<имя>`: остаток —
// имя ветки, а не флаги) → { has: есть ли `letter`, valueNext: значение флага — следующее слово }.
function shortCluster(word, letter, withValue) {
  if (word.length < 2 || word[0] !== '-' || word[1] === '-') return { has: false, valueNext: false };
  const letters = word.slice(1);
  for (let k = 0; k < letters.length; k += 1) {
    if (letters[k] === letter) return { has: true, valueNext: false };
    if (withValue.includes(letters[k])) return { has: false, valueNext: k === letters.length - 1 };
  }
  return { has: false, valueNext: false };
}

const WIP_ADVICE =
  'Вместо этого: временный WIP-коммит в ветке задачи (`git add -A && git commit -m "WIP: …"`) — правки останутся в истории копии; ' +
  'нужна копия файла до эксперимента — `cp <файл> <файл>.orig`; вернуть файл к коммиту — `git show HEAD:<путь> > <путь>`; откатить сделанное — `git revert`.';

const REASONS = {
  stash:
    '`git stash` в копии задачи: стэш один на весь репозиторий, и `pop`/`apply` в другой копии достанет чужие правки. ',
  hard: '`git reset --hard` в копии задачи необратимо стирает незакоммиченную работу. ',
  checkout: '`git checkout -- <путь>` / `checkout <ревизия> <путь>` / `checkout .` / `checkout -f` в копии задачи необратимо стирает незакоммиченные правки. ',
  checkoutPath: '`git checkout <путь>` в копии задачи необратимо стирает незакоммиченные правки этого пути (если это имя ветки — `git switch <ветка>`). ',
  switch: '`git switch -f` / `--discard-changes` в копии задачи необратимо стирает незакоммиченные правки. ',
  checkoutExpanded: '`git checkout` со словом, которое раскроет оболочка (`*`, `$…`, обратные кавычки): если получится путь, незакоммиченные правки в копии задачи сотрутся (ветку переключай `git switch <ветка>`). ',
  computed: 'Подкоманда git собирается подстановкой (`$…`, обратные кавычки), а в команде есть stash/reset/checkout/switch/restore/clean; в копии задачи такие команды запрещены. ',
  computedProgram: 'Имя программы подставляется из переменной, а дальше стоят слова git, которые стирают незакоммиченную работу; в копии задачи такие команды запрещены. ',
  alias: 'Настройка git задана прямо в команде (`-c alias.…`, `--config-env`), а в ней есть stash/reset/checkout/switch/restore/clean; в копии задачи такие команды запрещены. ',
  expandedArgs: 'Аргументы `git stash/reset/checkout/switch/restore/clean` подставляет оболочка (`$…`, `$(…)`, обратные кавычки): подставится ли флаг, стирающий работу, по команде не видно. В копии задачи запиши команду без подстановки. ',
  restore: '`git restore` (без --staged) в копии задачи необратимо стирает незакоммиченные правки. ',
  clean: '`git clean -f` в копии задачи необратимо удаляет неотслеживаемые файлы. ',
  unparsed: 'Команда не разбирается (незакрытая кавычка), а в ней git stash/reset/checkout/restore/clean; в копии задачи такие команды запрещены. '
};

// Слова `git checkout` без дефиса и без значений флагов (`-b <имя>`): ревизия и пути.
function checkoutOperands(rest) {
  const operands = [];
  for (let k = 0; k < rest.length; k += 1) {
    if (CHECKOUT_TAKES_VALUE.has(rest[k]) || shortCluster(rest[k], '', 'bBU').valueNext) k += 1;
    else if (!rest[k].startsWith('-')) operands[operands.length] = rest[k];
  }
  return operands;
}

// Разбор одного вызова git: слова после `git` → причина или null.
//   pathArg      — слово, которое стирает правки, только если это существующий путь, а не имя ветки
//                  (`git checkout a.txt`): решает тот, кто видит диск;
//   noSubcommand — подкоманды в сегменте нет; dangling — потому что сегмент кончился на опции, ждущей значения
//                  (`git -C $(pwd) …`: значение и подкоманда — после подстановки), иначе её даёт сама подстановка;
//   expandsLater — опасная подкоманда, которой подстановка в следующем сегменте может дать аргументы;
//   dirArgs      — каталоги из `-C` и `--work-tree` по порядку: каждый считается от предыдущего, как у git.
function classify(words) {
  let i = 1;
  const dirArgs = [];
  let dangling = false;
  let alias = false;
  while (i < words.length && words[i].startsWith('-')) {
    const w = words[i];
    if (GIT_GLOBAL_TAKES_VALUE.has(w)) {
      if (i + 1 >= words.length) dangling = true;
      else if (w === '-C' || w === '--work-tree') dirArgs[dirArgs.length] = words[i + 1];
      else if (w === '--config-env' || (w === '-c' && /^alias\./i.test(words[i + 1]))) alias = true;
      i += 2;
    } else {
      if (w.startsWith('--work-tree=')) dirArgs[dirArgs.length] = w.slice('--work-tree='.length);
      else if (w.startsWith('--config-env=')) alias = true; // значение берётся из окружения: чем оно станет, не видно
      i += 1;
    }
  }
  const sub = words[i];
  const rest = words.slice(i + 1);
  let reason = null;
  let pathArg = null;
  // чтение (`stash list`) и создание ветки (`checkout -b`) правок не стирают, что бы оболочка ни подставила
  let harmless = !DANGEROUS_SUBCOMMANDS.has(sub);
  if (sub === undefined) {
    // подкоманды в сегменте нет — решает вызывающий (см. noSubcommand и dangling)
  } else if (alias) {
    reason = REASONS.alias; // подкоманда может быть алиасом на что угодно
  } else if (/[$`]/.test(sub)) {
    reason = REASONS.computed;
  } else if (sub === 'stash') {
    if (STASH_READ_ONLY.has(rest[0])) harmless = true;
    else reason = REASONS.stash;
  } else if (sub === 'reset') {
    if (rest.some((w) => isAbbrev(w, '--hard', 4))) reason = REASONS.hard;
  } else if (sub === 'checkout') {
    const operands = checkoutOperands(rest);
    const force = rest.some((w) => shortCluster(w, 'f', 'bBU').has || isAbbrev(w, '--force', 4));
    // с этими флагами единственное слово без дефиса — стартовая ревизия, а не путь
    const namesRevision = rest.some((w) => CHECKOUT_NAMES_REVISION.has(w) || shortCluster(w, '', 'bB').valueNext || /^-[A-Za-z]*[bB]./.test(w));
    const fromFile = rest.some((w) => isAbbrev(w.split('=')[0], '--pathspec-from-file', 13)); // пути — из файла
    if (rest.includes('--') || rest.includes('.') || force || fromFile) reason = REASONS.checkout;
    else if (operands.length >= 2) reason = REASONS.checkout; // <ревизия> <путь>…
    else if (namesRevision) harmless = true;
    else if (operands.some((w) => SHELL_EXPANDS.test(w))) reason = REASONS.checkoutExpanded;
    else if (operands.length === 1) pathArg = operands[0]; // ветка или путь
  } else if (sub === 'switch') {
    if (rest.some((w) => shortCluster(w, 'f', 'cC').has || isAbbrev(w, '--force', 3) || isAbbrev(w, '--discard-changes', 5))) reason = REASONS.switch;
  } else if (sub === 'restore') {
    const staged = rest.includes('--staged') || rest.includes('-S');
    const worktree = rest.includes('--worktree') || rest.includes('-W');
    if (!staged || worktree) reason = REASONS.restore;
  } else if (sub === 'clean') {
    const force = rest.some((w) => w === '--force' || /^-[A-Za-z]*f/.test(w));
    const dry = rest.some((w) => w === '--dry-run' || (!w.startsWith('--') && /^-[A-Za-z]*n/.test(w)));
    if (force && !dry) reason = REASONS.clean;
  }
  // Опасная подкоманда, которой слова даёт оболочка (`git reset "$mode"`): подставится ли флаг, стирающий
  // работу, или безобидная ревизия — по тексту команды не видно.
  if (!reason && !harmless && rest.some((w) => /[$`]/.test(w))) reason = REASONS.expandedArgs;
  return { reason, dirArgs, pathArg, noSubcommand: sub === undefined, dangling, expandsLater: !reason && !harmless };
}

const opensSubstitution = (segment) => Boolean(segment) && (segment.pre.at(-1) === '$(' || segment.pre.at(-1) === '`');

// Сегмент, которым команда продолжается после подстановки, начатой сразу за сегментом k (`git -C $(pwd) reset`:
// для `git -C` это `reset`), или -1. Скобки и обратные кавычки считаются по операторам между сегментами.
function afterSubstitution(segments, k) {
  let depth = 0;
  let inBackticks = false;
  for (let j = k + 1; j < segments.length; j += 1) {
    for (const op of segments[j].pre) {
      if (op === '$(' || op === '(') depth += 1;
      else if (op === ')') depth -= 1;
      else if (op === '`') {
        depth += inBackticks ? -1 : 1;
        inBackticks = !inBackticks;
      }
    }
    if (depth <= 0) return [')', '`'].includes(segments[j].pre.at(-1)) ? j : -1;
  }
  return -1;
}

// Текст команды без того, что bash снимает, собирая слово: `\`+перевод строки, кавычки, `\`, `$` перед кавычкой
// и escape-последовательности `$'…'`. По нему видно слово, разрезанное кавычками: `re""set`, `sta''sh`, `st\ash`.
function asBashReadsIt(command) {
  const joined = command.replace(/\\\r?\n/g, '').replace(/\$(?=["'])/g, '');
  const decoded = joined
    .replace(/\\x([0-9a-fA-F]{1,2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\0?([0-7]{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8) & 0xff));
  return [joined, decoded].map((text) => text.replace(/["'\\]/g, ''));
}

// Слова команды такими, какими их собрал разбор (он раскрывает и `$'\u0072eset'`), с телами подстановок и heredoc.
function asParsed(command) {
  const parsed = parseCommand(command);
  if (!parsed) return '';
  return parsed.segments.map((s) => [...s.words, ...s.subs, ...s.heredocs, ...s.heredocSubs].join(' ')).join(' ');
}

const mentions = (command, word) => word.test(command) || asBashReadsIt(command).some((text) => word.test(text)) || word.test(asParsed(command));

// Все опасные вызовы git в команде → [{ dir, reason }]. Чистая функция: диск она видит только через `pathExists`
// (абсолютный путь → есть ли он), и только для `git checkout <одно слово>`, где слово — ветка или путь. Без
// `pathExists` такое слово считается веткой.
export function dangerousGitCalls(command, cwd, home, { pathExists = () => false, shell = 'Bash', platform = process.platform } = {}) {
  return scan(command, cwd, home, pathExists, 0, shell, platform);
}

function scan(command, cwd, home, pathExists, depth, shell, platform) {
  if (!mentions(command, MAYBE_DANGEROUS)) return [];
  const parsed = parseCommand(command);
  if (!parsed) return mentions(command, /\bgit\b/) ? [{ dir: cwd, reason: REASONS.unparsed }] : [];
  const found = [];
  const resolveDir = (base, p) => {
    const expanded = p === '~' || p.startsWith('~/') ? `${home}${p.slice(1)}` : shell === 'Bash' ? fromGitBash(p, platform) : p; // в PowerShell `/c/x` — папка `c` на текущем диске
    return path.resolve(base, expanded);
  };
  let dir = cwd;
  // Одна команда — слова сегмента k или то, что запустит `find -exec`.
  const run = (commandWords, k) => {
    const segment = parsed.segments[k];
    let words = commandWords;
    if (words[0] === 'function') words = words.slice(2); // `function f { git stash; }`: имя функции — не команда
    while (words.length > 1 && (STRUCTURE.has(words[0]) || ASSIGNMENT.test(words[0]))) words = words.slice(1);
    if (words.length === 0 || STRUCTURE.has(words[0])) return;
    let name = programName(words[0]);
    if (WRAPPERS.has(name)) {
      // первая программа, которую обёртка запустит: git, оболочка (`env bash -c '…'`) или eval
      const at = words.findIndex((w, n) => n > 0 && (programName(w) === 'git' || SHELLS.has(programName(w)) || w === 'eval'));
      if (at > 0) {
        words = words.slice(at);
        name = programName(words[0]);
      }
    }
    if (name === 'cd') {
      const target = words.slice(1).find((w) => !w.startsWith('-'));
      if (target && target !== '-') dir = resolveDir(dir, target);
    } else if (name === 'find') {
      // find запускает только то, что стоит после -exec, до `;` или `+`; остальные слова — где и что искать
      for (let at = 0; at < words.length; at += 1) {
        if (!FIND_RUNS.has(words[at])) continue;
        let end = at + 1;
        while (end < words.length && words[end] !== ';' && words[end] !== '+') end += 1;
        run(words.slice(at + 1, end), k);
        at = end;
      }
    } else if (SHELLS.has(name) && depth < MAX_DEPTH) {
      // `-c` может стоять в слитной записи с другими флагами (`-ce`): команда — следующее слово
      const c = words.findIndex((w) => /^-[A-Za-z]*c[A-Za-z]*$/.test(w));
      if (c > 0 && words[c + 1]) found.push(...scan(words[c + 1], dir, home, pathExists, depth + 1, 'Bash', platform));
      for (const body of segment.heredocs) found.push(...scan(body, dir, home, pathExists, depth + 1, 'Bash', platform));
    } else if (name === 'eval' && depth < MAX_DEPTH) {
      // eval склеивает свои слова через пробел и исполняет результат как команду
      found.push(...scan(words.slice(1).join(' '), dir, home, pathExists, depth + 1, shell, platform));
    } else if (name === 'git') {
      let call = classify(words);
      let substituted = opensSubstitution(parsed.segments[k + 1]);
      if (call.dangling && substituted) {
        // `git -C $(pwd) reset --hard`: подстановка — значение опции, подкоманда стоит после неё. Каталог из
        // подстановки не узнать — вызов считается сделанным в текущем каталоге.
        const j = afterSubstitution(parsed.segments, k);
        call = j < 0 ? { ...call, noSubcommand: false } : { ...classify(['git', ...parsed.segments[j].words]), dirArgs: [] };
        substituted = j >= 0 && opensSubstitution(parsed.segments[j + 1]);
      }
      const gitDir = call.dirArgs.reduce((base, arg) => resolveDir(base, arg), dir);
      // подстановка сразу за словами git: `git $(echo reset) --hard` — она даёт подкоманду,
      // `git reset $(printf %s --hard)` — аргументы опасной подкоманды
      const reason = call.reason ?? (call.noSubcommand && substituted ? REASONS.computed : null) ?? (call.expandsLater && substituted ? REASONS.expandedArgs : null);
      if (reason) found.push({ dir: gitDir, reason });
      else if (call.pathArg && pathExists(resolveDir(gitDir, call.pathArg))) found.push({ dir: gitDir, reason: REASONS.checkoutPath });
    } else if (words[0].includes('$')) {
      // `$g reset --hard`, `"$GIT" stash`: программа из переменной, а дальше — слова git, которые стирают работу
      if (classify(['git', ...words.slice(1)]).reason) found.push({ dir, reason: REASONS.computedProgram });
    }
  };
  for (let k = 0; k < parsed.segments.length; k += 1) {
    const segment = parsed.segments[k];
    if (depth < MAX_DEPTH) {
      for (const sub of [...segment.subs, ...segment.heredocSubs]) found.push(...scan(sub, dir, home, pathExists, depth + 1, shell, platform));
    }
    run(segment.words, k);
  }
  return found;
}

function loadEvent(stdinBuffer) {
  let event;
  try {
    event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(stdinBuffer));
  } catch {
    throw new Blocked('событие хука не JSON в UTF-8 — блокирую');
  }
  if (event === null || typeof event !== 'object' || Array.isArray(event)) throw new Blocked('событие хука — не объект, блокирую');
  return event;
}

async function decide({ stdinBuffer, env, cwd: hostCwd }) {
  const home = env.HOME || env.USERPROFILE;
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw new Blocked('HOME не задан или не абсолютный — блокирую');
  const event = loadEvent(stdinBuffer);
  if (!['Bash', 'PowerShell'].includes(event.tool_name)) return { pass: true, why: 'не оболочка' };
  const command = shellCommand(event);
  if (typeof command !== 'string') throw new Blocked('в событии нет tool_input.command — блокирую');
  const cwd = typeof event.cwd === 'string' && path.isAbsolute(event.cwd) ? event.cwd : hostCwd;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Blocked('cwd события не абсолютный — блокирую');

  // Путь сквозь файл (`a.txt/x` — ENOTDIR) или слишком длинное имя — не существующий путь, а не сбой хука.
  const pathExists = (p) => {
    try {
      return lstatSync(p, { throwIfNoEntry: false }) !== undefined;
    } catch {
      return false;
    }
  };
  const calls = dangerousGitCalls(command, cwd, home, { pathExists, shell: event.tool_name });
  if (calls.length === 0) return { pass: true, why: 'нет опасных вызовов git' };

  const maps = new Map(); // корень журнала → worktrees.json (читается один раз)
  for (const { dir, reason } of calls) {
    const real = realpathLoose(dir);
    const roots = await gitRoots(existingParent(real), home, env);
    if (!roots) continue;
    if (!maps.has(roots.journalRoot)) maps.set(roots.journalRoot, readJsonOrNull(path.join(roots.journalRoot, '.collab', 'worktrees.json')));
    const map = maps.get(roots.journalRoot);
    const entries = map && typeof map === 'object' && map.worktrees && typeof map.worktrees === 'object' ? map.worktrees : {};
    const key = Object.keys(entries).find((p) => safeRealpath(p) === roots.toplevel);
    if (!key) continue;
    const taskId = entries[key]?.task_id;
    throw new Blocked(`${reason}${taskId ? `Копия привязана к задаче ${taskId}. ` : 'Это снимок для аудита. '}${WIP_ADVICE} Блокирую`);
  }
  return { pass: true, why: 'вызовы вне привязанных копий' };
}

export async function main({ stdinBuffer, env, cwd, stderr }) {
  let timer;
  const watchdog = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Blocked(`сторож ${WATCHDOG_MS / 1000} с — блокирую`)), WATCHDOG_MS);
  });
  try {
    await Promise.race([decide({ stdinBuffer, env, cwd }), watchdog]);
    return 0;
  } catch (error) {
    const message = error instanceof Blocked ? error.message : `stash-guard: ${error?.stack ?? error}`;
    stderr(`stash-guard: ${message}\n`);
    return 2;
  } finally {
    clearTimeout(timer);
    killActiveChildren();
  }
}
