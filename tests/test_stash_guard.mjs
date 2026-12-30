// Тесты hooks/stash-guard.mjs. Разбор команды — юнит-тестами чистой функции dangerousGitCalls; решение хука —
// отдельным процессом через bin/agent-collab-kit-hook (важны код выхода: 2 = блок, 0 = пропуск, и сообщение в
// stderr). Журнал не поднимается: хук читает `.collab/worktrees.json`, тест кладёт его сам — в той форме, в какой
// его пишет collab (domain/worktrees.mjs).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WINDOWS_ENV } from './helpers/hook-env.mjs';
import { dangerousGitCalls } from '../hooks/stash-guard.mjs';

const LAUNCHER = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-collab-kit-hook');
const WINDOWS = process.platform === 'win32';
const GIT = ['/usr/bin/git', '/opt/homebrew/bin/git'].find((g) => !WINDOWS && spawnSync(g, ['--version']).status === 0) ?? (WINDOWS ? 'git' : null);
const skipNoGit = GIT ? false : 'git не найден';

const gitEnv = { PATH: process.env.PATH, HOME: '/nonexistent', LC_ALL: 'C', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd, ...args) => {
  const r = spawnSync(GIT, args, { cwd, env: gitEnv, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
};

function runHook(stdin, { home, cwd }) {
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', ...WINDOWS_ENV };
  const proc = spawnSync(process.execPath, [LAUNCHER, 'stash-guard'], { input: typeof stdin === 'string' ? stdin : JSON.stringify(stdin), env, cwd, encoding: 'utf8', timeout: 25_000 });
  return { code: proc.status, err: proc.stderr ?? '' };
}

// Репозиторий с коммитом, копией задачи tsk_1 (привязана в worktrees.json) и снимком для аудита.
function world() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'stash-guard-')));
  const home = join(base, 'home');
  const repo = join(base, 'repo');
  mkdirSync(home);
  mkdirSync(repo);
  git(repo, 'init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  const sha = git(repo, 'rev-parse', 'HEAD');
  const stateDir = join(repo, '.collab');
  mkdirSync(stateDir, { recursive: true });
  const copy = join(repo, '.claude', 'worktrees', 'tsk_1-work');
  mkdirSync(dirname(copy), { recursive: true });
  git(repo, 'worktree', 'add', '-q', copy, '-b', 'agent/tsk_1-work', sha);
  const snapshot = join(repo, '.claude', 'worktrees', 'audit-snap');
  git(repo, 'worktree', 'add', '-q', '--detach', snapshot, sha);
  const w = {
    base,
    home,
    repo,
    copy: realpathSync(copy),
    snapshot: realpathSync(snapshot),
    cleanup: () => rmSync(base, { recursive: true, force: true }),
    bind() {
      writeFileSync(
        join(stateDir, 'worktrees.json'),
        JSON.stringify({ version: 1, worktrees: { [w.copy]: { kind: 'task', task_id: 'tsk_1' }, [w.snapshot]: { kind: 'snapshot', task_id: null } } }),
      );
    },
    bash(command, cwd) {
      return runHook({ tool_name: 'Bash', tool_input: { command }, cwd }, { home, cwd });
    },
  };
  return w;
}

const withWorld = (name, body) =>
  test(name, { skip: skipNoGit }, async () => {
    const w = world();
    try {
      await body(w);
    } finally {
      w.cleanup();
    }
  });

// ── разбор команды ─────────────────────────────────────────────────────────

const HOME = '/home/u';
// Не однобуквенный корень: `/w/…` в Git Bash — это диск W.
const CWD = '/work/copy';
const blocked = (command) => dangerousGitCalls(command, CWD, HOME);

test('разбор: опасные формы git находятся', () => {
  for (const command of [
    'git stash',
    'git stash push -m x',
    'git stash save wip',
    'git stash pop',
    'git stash apply stash@{0}',
    'git stash drop',
    'git stash clear',
    'git stash -u',
    'git reset --hard',
    'git reset --hard HEAD~1',
    'git reset --ha',
    'git checkout -- src/a.js',
    'git checkout HEAD -- src/a.js',
    'git checkout .',
    'git checkout -f',
    'git restore src/a.js',
    'git restore --worktree --staged a.js',
    'git clean -f',
    'git clean -fd',
    'git clean -xdf',
    'git -C /other stash pop',
    'git -c core.editor=true stash',
    'cd /x && git stash pop',
    'echo hi; git reset --hard',
    'bash -c "git stash"',
    'echo "$(git stash pop)"',
    'sudo git reset --hard',
    'env FOO=1 git clean -f',
  ]) {
    assert.ok(blocked(command).length > 0, `должно находиться: ${command}`);
  }
});

test('разбор: безопасные формы и текст, где слова лишь упоминаются, не находятся', () => {
  for (const command of [
    'git stash list',
    'git stash show -p stash@{0}',
    'git restore --staged a.js',
    'git restore -S a.js',
    'git reset --soft HEAD~1',
    'git reset HEAD a.js',
    'git reset --mixed',
    'git checkout main',
    'git checkout -b feature',
    'git clean -n',
    'git clean -nfd',
    'git clean --dry-run -f',
    'git status',
    'git commit -m "git stash pop and git reset --hard are blocked"',
    'echo "git stash"',
    'grep -rn "stash" src',
    'npm run clean',
    "cat <<'EOF'\ngit reset --hard\nEOF",
  ]) {
    assert.deepEqual(blocked(command), [], `не должно находиться: ${command}`);
  }
});

test('разбор: слово, разрезанное кавычками или экранированием, остаётся тем же словом', () => {
  // bash склеивает `re""set` в `reset` раньше, чем git его увидит — быстрый путь по сырому тексту этого не видел
  for (const command of ['git re""set --hard', "git sta''sh", 'git st\\ash pop', "git $'re\\x73et' --hard", 'g""it stash', 'git chec""kout -- a.js', "git cl'ea'n -fd"]) {
    assert.ok(blocked(command).length > 0, `должно находиться: ${command}`);
  }
  for (const command of ['echo "re\\"\\"set"', "grep -rn 'sta''sh' src", 'git commit -m "re\\"\\"set --hard"']) {
    assert.deepEqual(blocked(command), [], `не должно находиться: ${command}`);
  }
});

test('разбор: git за управляющим словом оболочки и в eval находится', () => {
  for (const command of [
    '{ git stash; }',
    'if true; then git reset --hard; fi',
    'if git stash; then echo ok; fi',
    'for f in a b; do git stash; done',
    'while git reset --hard; do :; done',
    '! git stash',
    'f() { git stash; }; f',
    'function f { git reset --hard; }; f',
    'true && { git clean -fd; }',
    "eval 'git reset --hard'",
    'eval git stash',
    'eval "git stash" pop',
    'time git stash',
  ]) {
    assert.ok(blocked(command).length > 0, `должно находиться: ${command}`);
  }
  for (const command of ['if true; then git status; fi', '{ echo git stash; }', "eval 'git status'", 'for f in a; do echo reset; done', '{ git stash list; }']) {
    assert.deepEqual(blocked(command), [], `не должно находиться: ${command}`);
  }
});

test('разбор: подкоманда git, собранная подстановкой, рядом с опасным словом — находится', () => {
  for (const command of ['c=reset; git $c --hard', 'c=reset; git "$c" --hard', 'git $(echo reset) --hard', 'git `echo stash`']) {
    assert.ok(blocked(command).length > 0, `должно находиться: ${command}`);
  }
  assert.deepEqual(blocked('git $SUB status'), [], 'без опасных слов в команде разбор не начинается');
});

test('разбор: checkout, который перезаписывает файлы без `--`, и switch, который отбрасывает правки', () => {
  // два слова без дефиса — <ревизия> <путь>: файлы перезаписываются всегда
  for (const command of ['git checkout HEAD src/a.js', 'git checkout main a.txt b.txt', 'git switch -f main', 'git switch --force main', 'git switch --discard-changes main', 'git switch --disc main']) {
    assert.ok(blocked(command).length > 0, `должно находиться: ${command}`);
  }
  // одно слово — ветка или путь: перезапись, только если такой путь есть в каталоге вызова
  const onDisk = { pathExists: (p) => p === resolve('/work/copy/a.txt') || p === resolve('/work/copy/src') };
  assert.ok(dangerousGitCalls('git checkout a.txt', CWD, HOME, onDisk).length > 0);
  assert.ok(dangerousGitCalls('git checkout src', CWD, HOME, onDisk).length > 0);
  assert.ok(dangerousGitCalls('cd /work/copy/src && git checkout ../a.txt', CWD, HOME, onDisk).length > 0);
  assert.deepEqual(dangerousGitCalls('git checkout main', CWD, HOME, onDisk), []);
  assert.deepEqual(dangerousGitCalls('git checkout a.txt', '/work/other', HOME, onDisk), [], 'путь считается от каталога вызова');
  for (const command of ['git checkout main', 'git checkout -b feature', 'git checkout -b feature origin/main', 'git checkout -B feature origin/main', 'git checkout --orphan clean', 'git checkout --detach HEAD~1', 'git switch main', 'git switch -c new', 'git switch -c new origin/main', 'git switch --detach HEAD']) {
    assert.deepEqual(blocked(command), [], `не должно находиться: ${command}`);
  }
});

test('разбор: `$\'\\uXXXX\'`, слитные короткие флаги и операнды, которые раскроет оболочка', () => {
  for (const command of [
    // bash ≥ 4.2 и zsh читают `\u0072` как `r`
    "git $'\\u0072eset' --hard",
    "git $'\\U00000073tash'",
    // git читает `-qf` как `-q -f`
    'git checkout -qf HEAD',
    'git checkout -fq main',
    'git switch -qf main',
    'git switch -fq main',
    // оболочка подставит несколько путей — это уже `<ревизия> <путь>` или список путей
    'git checkout *',
    'git checkout ./*',
    'git checkout src/*.js',
    'git checkout "$f"',
    'git checkout $(git diff --name-only)',
    'git checkout `git ls-files -m`',
  ]) {
    assert.ok(blocked(command).length > 0, `должно находиться: ${command}`);
  }
  // значение `-b`/`-c` слитно — имя ветки, а не флаги: `-bf` создаёт ветку `f`
  for (const command of ['git checkout -bf', 'git checkout -qb fix', 'git switch -cf', 'git switch -qc fix', 'git checkout -q main']) {
    assert.deepEqual(blocked(command), [], `не должно находиться: ${command}`);
  }
});

test('разбор: git за присваиванием, за обёрткой перед оболочкой, в find -exec, под именем из переменной и алиасом', () => {
  for (const command of [
    'LC_ALL=C git stash',
    'GIT_EDITOR=true LC_ALL=C git reset --hard',
    "env bash -c 'git stash'",
    "sudo sh -c 'git reset --hard'",
    "time bash -c 'git stash'",
    'find . -name a.txt -exec git reset --hard ;',
    'g=git; $g reset --hard',
    '"$GIT" stash',
    '${GIT:-git} clean -fd',
    'git -c alias.r=reset r --hard',
    'git -c alias.s=stash s',
  ]) {
    assert.ok(blocked(command).length > 0, `должно находиться: ${command}`);
  }
  for (const command of ['LC_ALL=C git status', "env bash -c 'git status'", '$EDITOR notes.txt # reset', 'git -c core.pager=cat stash list', '"$GIT" stash list']) {
    assert.deepEqual(blocked(command), [], `не должно находиться: ${command}`);
  }
});

test('разбор: `git -C $(…) <подкоманда>` — каталог вычисляется, подкоманда читается как обычно', () => {
  // раньше подкоманда считалась «собранной подстановкой», и обычная смена ветки блокировалась
  for (const command of ['git -C $(git rev-parse --show-toplevel) checkout main', 'git -C $(pwd) switch main', 'git -C `pwd` status', 'git --work-tree $(pwd) stash list']) {
    assert.deepEqual(blocked(command), [], `не должно находиться: ${command}`);
  }
  for (const command of ['git -C $(pwd) reset --hard', 'git -C $(git rev-parse --show-toplevel) stash', 'git -C `pwd` clean -fd', 'git -C $(dirname $(pwd)) reset --hard']) {
    const calls = blocked(command);
    assert.ok(calls.length > 0, `должно находиться: ${command}`);
    assert.equal(calls[0].dir, CWD, 'каталог неизвестен — считается каталогом вызова');
  }
});

test('разбор: find запускает только то, что стоит после -exec', () => {
  for (const command of [
    // `/bin/bash` здесь — где искать, а не что запустить
    'find /bin/bash -name bash -exec git reset --hard \\;',
    'find . -name a.txt -execdir git stash \\;',
    "find . -maxdepth 1 -exec bash -c 'git reset --hard' \\;",
    'find . -name a.txt -exec git clean -fd {} +',
  ]) {
    assert.ok(blocked(command).length > 0, `должно находиться: ${command}`);
  }
  // слова git и stash как имена для поиска — не команда
  for (const command of ['find . -name git -o -name stash', 'find . -name stash -type d', 'find . -name reset -exec git status \\;', 'find . -name git -exec ls {} \\;']) {
    assert.deepEqual(blocked(command), [], `не должно находиться: ${command}`);
  }
});

test('разбор: --pathspec-from-file, bash -ce и алиас через --config-env', () => {
  for (const command of [
    'git checkout --pathspec-from-file=paths.txt',
    'git checkout --pathspec-from-file paths.txt',
    "bash -ce 'git reset --hard'",
    "sh -ec 'git stash'",
    "bash -o pipefail -c 'git stash'",
    'SUB=reset git --config-env=alias.r=SUB r --hard',
    'SUB=stash git --config-env alias.s=SUB s',
  ]) {
    assert.ok(blocked(command).length > 0, `должно находиться: ${command}`);
  }
  for (const command of ["bash -ce 'git status'", 'bash -e scripts/reset.sh']) {
    assert.deepEqual(blocked(command), [], `не должно находиться: ${command}`);
  }
});

test('разбор: несколько -C подряд — каждый от предыдущего', () => {
  assert.equal(blocked('git -C hooks -C .. reset --hard')[0].dir, resolve(CWD));
  assert.equal(blocked('git -C /abs -C rel stash')[0].dir, resolve('/abs/rel'));
  assert.equal(blocked('git -C rel -C /abs stash')[0].dir, resolve('/abs'));
});

test('разбор: опасная подкоманда, которой аргументы даёт оболочка, — находится; чтение и создание ветки — нет', () => {
  // что подставится, хук знать не может: `--hard`, `-f` или путь
  for (const command of [
    'git reset $(printf %s --hard)',
    'git switch $(printf %s -f) main',
    'git reset "$mode"',
    'git reset `echo --hard`',
    'git restore --staged "$f"',
    'git clean $flags',
    'git switch "$b"',
  ]) {
    assert.ok(blocked(command).length > 0, `должно находиться: ${command}`);
  }
  for (const command of [
    'git stash list $(echo -p)',
    'git stash show "$ref"',
    'git checkout -b feature $(git rev-parse --abbrev-ref HEAD)',
    'git checkout -b feature "$base"',
    'git checkout --detach "$sha"',
    'git status $(echo reset)',
    'git log --grep="$(echo clean)"',
  ]) {
    assert.deepEqual(blocked(command), [], `не должно находиться: ${command}`);
  }
});

test('разбор: стартовая ревизия новой ветки — не путь, даже если такой каталог есть', () => {
  const onDisk = { pathExists: (p) => p === resolve('/work/copy/main') };
  for (const command of ['git checkout -b feature main', 'git checkout -B feature main', 'git checkout -bfeature main', 'git checkout --orphan clean main', 'git checkout --detach main']) {
    assert.deepEqual(dangerousGitCalls(command, CWD, HOME, onDisk), [], `не должно находиться: ${command}`);
  }
  // без флага создания ветки одно слово, совпавшее с путём, — по-прежнему путь
  assert.ok(dangerousGitCalls('git checkout main', CWD, HOME, onDisk).length > 0);
});

test('Git Bash на Windows: /c/… — это диск C, на других системах путь не меняется', async () => {
  const { fromGitBash } = await import('../hooks/lib/paths.mjs');
  assert.equal(fromGitBash('/c/work/copy', 'win32'), 'C:/work/copy');
  assert.equal(fromGitBash('/d', 'win32'), 'D:/');
  assert.equal(fromGitBash('/work/copy', 'win32'), '/work/copy');
  assert.equal(fromGitBash('/c/work/copy', 'darwin'), '/c/work/copy');
  const dirIn = (shell, command = 'git -C /c/work/copy reset --hard') => dangerousGitCalls(command, CWD, HOME, { shell, platform: 'win32' })[0].dir;
  assert.equal(dirIn('Bash'), resolve(CWD, 'C:/work/copy'));
  assert.equal(dirIn('PowerShell'), resolve('/c/work/copy'), 'в PowerShell это папка `c` на текущем диске');
  assert.equal(dirIn('PowerShell', "bash -c 'git -C /c/work/copy reset --hard'"), resolve(CWD, 'C:/work/copy'), 'bash внутри PowerShell — снова Bash');
});

test('окружение хука на Windows: git и его bash находятся раньше System32, а collab получает переменные, по которым ищет git', async () => {
  const { cleanEnv, windowsGitCandidates } = await import('../hooks/lib/paths.mjs');
  const before = process.env.ProgramFiles;
  process.env.ProgramFiles = 'C:\\Program Files';
  try {
    const env = cleanEnv('C:\\Users\\u', 'win32');
    assert.equal(env.ProgramFiles, 'C:\\Program Files');
    const parts = env.PATH.split(';');
    const git = parts.indexOf('C:\\Program Files\\Git\\bin');
    assert.ok(git > 0 && git < parts.findIndex((p) => /System32$/i.test(p)), env.PATH);
  } finally {
    if (before === undefined) delete process.env.ProgramFiles;
    else process.env.ProgramFiles = before;
  }
  assert.ok(windowsGitCandidates({ LOCALAPPDATA: 'C:\\L' }).includes('C:\\L\\Programs\\Git\\cmd\\git.exe'));
});

test('разбор: каталог вызова учитывает cd и git -C', () => {
  assert.equal(dangerousGitCalls('git stash', '/work/copy', HOME)[0].dir, '/work/copy');
  assert.equal(dangerousGitCalls('cd ../other && git stash', '/work/copy', HOME)[0].dir, resolve('/work/other'));
  assert.equal(dangerousGitCalls('git -C /abs/dir stash pop', '/work/copy', HOME)[0].dir, resolve('/abs/dir'));
  assert.equal(dangerousGitCalls('git -C rel stash pop', '/work/copy', HOME)[0].dir, resolve('/work/copy/rel'));
  assert.equal(dangerousGitCalls('cd ~/x && git reset --hard', '/work/copy', HOME)[0].dir, resolve('/home/u/x'));
});

test('разбор: команда с незакрытой кавычкой и опасным словом считается вызовом в текущем каталоге', () => {
  const calls = blocked('git stash "oops');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].dir, CWD);
  assert.deepEqual(blocked('echo "oops'), []);
});

// ── решение хука ───────────────────────────────────────────────────────────

withWorld('в привязанной копии stash push/pop/голый stash, reset --hard, checkout --, restore, clean -f — блок с советом', (w) => {
  w.bind();
  for (const command of ['git stash', 'git stash push -m x', 'git stash pop', 'git reset --hard', 'git checkout -- a.txt', 'git checkout HEAD -- a.txt', 'git restore a.txt', 'git clean -fd']) {
    const r = w.bash(command, w.copy);
    assert.equal(r.code, 2, `${command}: ${r.err}`);
    assert.match(r.err, /tsk_1/);
    assert.match(r.err, /WIP-коммит/);
    assert.match(r.err, /cp <файл>/);
  }
});

withWorld('в привязанной копии git stash list/show, restore --staged и обычная работа с git проходят', (w) => {
  w.bind();
  for (const command of ['git stash list', 'git stash show', 'git restore --staged a.txt', 'git status', 'git commit -m wip --allow-empty', 'git checkout -b other', 'ls -la']) {
    const r = w.bash(command, w.copy);
    assert.equal(r.code, 0, `${command}: ${r.err}`);
  }
});

withWorld('вне копий — основное дерево и каталог без репозитория — всё проходит', (w) => {
  w.bind();
  assert.equal(w.bash('git stash', w.repo).code, 0);
  assert.equal(w.bash('git reset --hard', w.repo).code, 0);
  const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'stash-guard-out-')));
  try {
    assert.equal(w.bash('git stash pop', outside).code, 0);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

withWorld('нет worktrees.json — копии не привязаны, пропуск', (w) => {
  assert.equal(w.bash('git stash', w.copy).code, 0);
});

withWorld('вызов из основного дерева в копию (git -C, cd) тоже блокируется', (w) => {
  w.bind();
  const copy = w.copy.replaceAll('\\', '/'); // в Bash `\` без кавычек — экранирование, не путь
  assert.equal(w.bash(`git -C ${copy} stash pop`, w.repo).code, 2);
  assert.equal(w.bash(`cd ${copy} && git reset --hard`, w.repo).code, 2);
  assert.equal(w.bash(`bash -c 'git stash'`, w.copy).code, 2);
  // и наоборот: git -C в основное дерево из копии не блокируется — граница держит копию, а не сессию
  assert.equal(w.bash(`git -C ${w.repo.replaceAll('\\', '/')} stash`, w.copy).code, 0);
});

withWorld('снимок для аудита — тоже под запретом', (w) => {
  w.bind();
  const r = w.bash('git reset --hard', w.snapshot);
  assert.equal(r.code, 2);
  assert.match(r.err, /снимок/);
});

// Формы, которые хук раньше не видел. Каждая проверяется дважды: настоящий bash с настоящим git на деле стирает
// незакоммиченную правку (значит, форма опасна, а не выглядит опасной), и хук в привязанной копии её блокирует.
const BASH = ['/bin/bash', '/usr/bin/bash'].find((b) => !WINDOWS && spawnSync(b, ['-c', 'true']).status === 0) ?? null;
const ERASING_FORMS = [
  'git re""set --hard',
  "git re's'et --hard",
  '{ git reset --hard; }',
  'if true; then git reset --hard; fi',
  'for f in a; do git reset --hard; done',
  '! git reset --hard',
  'f() { git reset --hard; }; f',
  "eval 'git reset --hard'",
  'eval git reset --hard',
  'c=reset; git $c --hard',
  'git checkout a.txt',
  'git checkout HEAD a.txt',
  'git switch -f agent/tsk_1-work',
  'git switch --discard-changes agent/tsk_1-work',
  'git checkout -qf HEAD',
  'git switch -qf agent/tsk_1-work',
  'git checkout ./*',
  'git checkout $(git ls-files -m)',
  'LC_ALL=C git reset --hard',
  "env bash -c 'git reset --hard'",
  'find . -name a.txt -exec git reset --hard \\;',
  'g=git; $g reset --hard',
  'git -c alias.r=reset r --hard',
  'git -C $(pwd) reset --hard',
  'find /bin/bash . -maxdepth 1 -name a.txt -exec git reset --hard \\;',
  'git reset $(printf %s --hard)',
  'git switch $(printf %s -f) agent/tsk_1-work',
  "bash -ce 'git reset --hard'",
  'git checkout --pathspec-from-file=.paths.txt',
  'git -C .sub -C .. reset --hard',
  'SUB=reset git --config-env=alias.r=SUB r --hard',
];

test('настоящий bash нужен тесту стирающих форм', { skip: WINDOWS ? 'POSIX-оболочка' : false }, () => {
  assert.ok(BASH, 'bash не найден: тест ниже ничего бы не проверил');
});

withWorld('настоящий bash: каждая из новых форм стирает незакоммиченную правку, и хук в копии её блокирует', (w) => {
  if (!BASH) return;
  w.bind();
  const file = join(w.copy, 'a.txt');
  const bashEnv = { ...gitEnv, PATH: `${dirname(GIT)}:${process.env.PATH}` };
  writeFileSync(join(w.copy, '.paths.txt'), 'a.txt\n'); // для --pathspec-from-file; с точки — чтобы `./*` его не брал
  mkdirSync(join(w.copy, '.sub')); // для `-C .sub -C ..`
  for (const command of ERASING_FORMS) {
    writeFileSync(file, 'несохранённая работа\n');
    const ran = spawnSync(BASH, ['-c', command], { cwd: w.copy, env: bashEnv, encoding: 'utf8' });
    assert.equal(readFileSync(file, 'utf8'), 'a\n', `bash должен был стереть правку командой ${command}: ${ran.stderr}`);
    const r = w.bash(command, w.copy);
    assert.equal(r.code, 2, `${command}: хук должен блокировать, stderr=${r.err}`);
    assert.match(r.err, /tsk_1/);
  }
});

withWorld('в привязанной копии новая ветка от ревизии, совпавшей с каталогом, и find по именам git и stash проходят', (w) => {
  w.bind();
  // каталог с именем существующей ветки: стартовая ревизия `checkout -b` не должна читаться как путь
  mkdirSync(join(w.copy, 'agent', 'tsk_1-work'), { recursive: true });
  for (const command of ['git checkout -b feature3 agent/tsk_1-work', 'find . -name git -o -name stash', 'git stash list', 'git checkout -b feature4 $(git rev-parse --abbrev-ref HEAD)']) {
    const r = w.bash(command, w.copy);
    assert.equal(r.code, 0, `${command}: ${r.err}`);
  }
  // а то же слово без флага создания ветки — и ветка, и путь: хук считает его путём
  assert.equal(w.bash('git checkout agent/tsk_1-work', w.copy).code, 2);
});

withWorld('в привязанной копии смена и создание ветки, чтение и git в безобидных блоках проходят', (w) => {
  w.bind();
  for (const command of ['git checkout -b other2', 'git switch -c other3', 'git switch agent/tsk_1-work', 'git checkout agent/tsk_1-work', 'if true; then git status; fi', '{ git stash list; }', "eval 'git status'", 'git checkout nosuchname',
    // путь сквозь файл (`a.txt/…`) — не существующий путь, а имя ветки: проверка на диске не должна ронять хук
    'git checkout a.txt/x', `git checkout ${'n'.repeat(300)}`, 'git -C $(pwd) switch agent/tsk_1-work', 'LC_ALL=C git status']) {
    const r = w.bash(command, w.copy);
    assert.equal(r.code, 0, `${command}: ${r.err}`);
  }
});

withWorld('вне копий проверка «это путь?» не превращается в блок', (w) => {
  w.bind();
  // в основном дереве a.txt — файл; `a.txt/x` даёт ENOTDIR, а не «нет такого пути»
  for (const command of ['git checkout a.txt/x', `git checkout ${'n'.repeat(300)}`]) {
    const r = w.bash(command, w.repo);
    assert.equal(r.code, 0, `${command}: ${r.err}`);
  }
});

withWorld('не Bash пропускается, не JSON и не объект — блок', (w) => {
  w.bind();
  assert.equal(runHook({ tool_name: 'Read', tool_input: {}, cwd: w.copy }, { home: w.home, cwd: w.copy }).code, 0);
  const powershell = (command) => runHook({ tool_name: 'PowerShell', tool_input: { command }, cwd: w.copy }, { home: w.home, cwd: w.copy }).code;
  assert.equal(powershell('git reset --hard'), 2, 'PowerShell — такая же оболочка');
  assert.equal(powershell('git status'), 0);
  const fromRepo = { tool_name: 'PowerShell', tool_input: { command: `git -C ${w.copy.replaceAll('/', '\\')} reset --hard` }, cwd: w.repo };
  assert.equal(runHook(fromRepo, { home: w.home, cwd: w.repo }).code, 2, 'обратный слеш в PowerShell — часть пути');
  assert.equal(runHook('not json', { home: w.home, cwd: w.copy }).code, 2);
  assert.equal(runHook('[]', { home: w.home, cwd: w.copy }).code, 2);
  assert.equal(runHook({ tool_name: 'Bash', tool_input: {}, cwd: w.copy }, { home: w.home, cwd: w.copy }).code, 2);
});
