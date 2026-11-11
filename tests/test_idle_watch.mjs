// Тесты hooks/idle-watch.mjs — хука занятости ведущей сессии. Запуск — как у хоста, через bin/agent-collab-kit-hook;
// вход хука — JSON на stdin, проверяются stdout и код выхода. HOME — временный, состав — настоящий agents.json в нём.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isBackgroundLaunch, missingFrom } from '../hooks/idle-watch.mjs';

const LAUNCHER = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-collab-kit-hook');

const composition = (lead = 'claude', ids = ['claude', 'codex']) => ({
  lead,
  agents: ids.map((id) => ({ id, name: id === 'claude' ? 'Claude Code' : id === 'codex' ? 'Codex CLI' : id })),
});

function world({ comp = composition() } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'idle-watch-')));
  const home = join(base, 'home');
  mkdirSync(join(home, '.agent-collab-kit', 'collab'), { recursive: true });
  if (comp) writeFileSync(join(home, '.agent-collab-kit', 'collab', 'agents.json'), JSON.stringify(comp));
  const run = (event, extra = {}, { raw } = {}) => {
    const input = raw ?? JSON.stringify({ hook_event_name: event, session_id: 'session-1', cwd: base, ...extra });
    const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' };
    const proc = spawnSync(process.execPath, [LAUNCHER, 'idle-watch'], { input, env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(proc.status, 0, proc.stderr);
    return proc.stdout.trim() ? JSON.parse(proc.stdout) : null;
  };
  const launch = (extra = {}) =>
    run('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'sleep 1', run_in_background: true }, ...extra });
  const stop = (text, extra = {}) => run('Stop', { last_assistant_message: text, stop_hook_active: false, ...extra });
  const stateFiles = () => {
    const dir = join(home, '.agent-collab-kit', 'state', 'idle-watch');
    return existsSync(dir) ? readdirSync(dir) : [];
  };
  return { base, home, run, launch, stop, stateFiles, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function scenario(name, body, opts) {
  test(name, async () => {
    const w = world(opts);
    try {
      await body(w);
    } finally {
      w.cleanup();
    }
  });
}

const FULL = 'Готово. Занятость: claude — ревью; codex — не занят, потому что очередь пуста.';

// ── критерий 1: напоминание после фонового запуска ─────────────────────────────

scenario('фоновый Bash — напоминание со списком состава', (w) => {
  const out = w.launch();
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(out.hookSpecificOutput.additionalContext, /idle-watch/);
  assert.match(out.hookSpecificOutput.additionalContext, /claude, codex/);
  assert.match(out.hookSpecificOutput.additionalContext, /Занятость/);
});

scenario('обычная команда и чтение — молчит, состояния нет', (w) => {
  assert.equal(w.run('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'ls', run_in_background: false } }), null);
  assert.equal(w.run('PostToolUse', { tool_name: 'Read', tool_input: { file_path: '/x' } }), null);
  assert.equal(w.run('PostToolUse', { tool_name: 'Agent', tool_input: { prompt: 'x', run_in_background: false } }), null);
  assert.deepEqual(w.stateFiles(), []);
});

scenario('Agent без явного переднего плана и запуск внешнего агента — напоминание', (w) => {
  assert.ok(w.run('PostToolUse', { tool_name: 'Agent', tool_input: { prompt: 'x', model: 'haiku' } }));
});

scenario('команда codex exec в Bash без фона — тоже запуск', (w) => {
  assert.ok(w.run('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'cd /x && codex exec -m m "$(cat p)" </dev/null' } }));
});

scenario('повторный запуск в том же ходе — без второго напоминания; после Stop — снова', (w) => {
  assert.ok(w.launch());
  assert.equal(w.launch(), null);
  w.stop(FULL);
  assert.ok(w.launch(), 'новый ход — новое напоминание');
});

test('isBackgroundLaunch: границы распознавания', () => {
  assert.equal(isBackgroundLaunch('Bash', { command: 'echo codex exec' }), false);
  assert.equal(isBackgroundLaunch('Bash', { command: 'git status; agy -p x' }), true);
  assert.equal(isBackgroundLaunch('Bash', { command: 'ls', run_in_background: true }), true);
  assert.equal(isBackgroundLaunch('Bash', null), false);
  assert.equal(isBackgroundLaunch('Edit', { run_in_background: true }), false);
});

// ── критерий 2: Stop ───────────────────────────────────────────────────────────

scenario('конец хода с запуском без строки занятости — блок один раз, причина понятна', (w) => {
  w.launch();
  const out = w.stop('Запустил ревью, жду.');
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /нет раздела «Занятость»/);
  assert.match(out.reason, /codex/);
  // модель продолжила; второй Stop подряд — пропуск, даже без строки занятости
  w.launch();
  assert.equal(w.stop('Всё ещё жду.', { stop_hook_active: true }), null);
  assert.deepEqual(w.stateFiles(), [], 'состояние стёрто');
});

scenario('со строкой занятости — проходит; состояние стёрто', (w) => {
  w.launch();
  assert.equal(w.stop(FULL), null);
  assert.deepEqual(w.stateFiles(), []);
});

scenario('раздел «Занятость» есть, но агент состава не назван — блок с его именем', (w) => {
  w.launch();
  const out = w.stop('Занятость: я занят ревью.');
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /не названы: codex/);
});

scenario('агент назван, но раздела «Занятость» нет — блок (слово обязательно)', (w) => {
  w.launch();
  const out = w.stop('Запустил ревью; codex свободен, потому что очередь пуста.');
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /нет раздела «Занятость»/);
});

scenario('агента можно назвать по имени из состава', (w) => {
  w.launch();
  assert.equal(w.stop('Занятость: Codex CLI — свободен, потому что очередь пуста.'), null);
});

scenario('без фонового запуска в ходе — проходит; следующий Stop после стёртого состояния тоже', (w) => {
  assert.equal(w.stop('Просто ответ.'), null);
  w.launch();
  w.stop('Жду.');
  assert.equal(w.stop('Просто ответ.'), null);
});

test('missingFrom: ведущий не обязан быть назван; регистр не важен', () => {
  const comp = composition('claude', ['claude', 'codex', 'gem']);
  assert.equal(missingFrom('ЗАНЯТОСТЬ: CODEX и gem свободны', comp), null);
  assert.deepEqual(missingFrom('Занятость: codex', comp), { section: true, agents: [{ id: 'gem', name: 'gem' }] });
});

// ── критерий 3: субагенты и неведущие сессии ────────────────────────────────────

scenario('субагент (agent_id во входе) — молчит и состояния не пишет', (w) => {
  assert.equal(w.launch({ agent_id: 'a1', agent_type: 'Explore' }), null);
  assert.deepEqual(w.stateFiles(), []);
});

scenario('неведущая сессия (ведущий состава — другой агент) — молчит на обоих событиях', (w) => {
  assert.equal(w.launch(), null);
  assert.equal(w.stop('Жду.'), null);
  assert.deepEqual(w.stateFiles(), []);
}, { comp: composition('codex') });

test('состав проекта главнее машинного: ведущий в нём не Claude Code — молчит', () => {
  const w = world();
  try {
    // Заглушка `collab project --json`: ровно то, что хук читает (registryDir, projectId).
    const bin = join(w.home, '.agent-collab-kit', 'current', 'bin');
    mkdirSync(bin, { recursive: true });
    const registry = join(w.home, 'registry');
    writeFileSync(join(bin, 'collab'), `console.log(JSON.stringify({ projectId: 'p', registryDir: ${JSON.stringify(registry)}, codeRoot: ${JSON.stringify(w.base)} }))\n`);
    chmodSync(join(bin, 'collab'), 0o755);
    mkdirSync(join(registry, 'p', 'collab'), { recursive: true });
    writeFileSync(join(registry, 'p', 'collab', 'agents.json'), JSON.stringify(composition('codex')));
    assert.equal(w.launch(), null, 'машинный состав подошёл бы, проектный — нет');
    rmSync(join(registry, 'p', 'collab', 'agents.json'));
    assert.ok(w.launch(), 'без проектного — машинный');
  } finally {
    w.cleanup();
  }
});

// ── критерий 4: сбой хука не мешает работе ──────────────────────────────────────

scenario('нет состава — молчит, код 0', (w) => {
  assert.equal(w.launch(), null);
  assert.equal(w.stop('Жду.'), null);
}, { comp: null });

scenario('битый agents.json — молчит', (w) => {
  writeFileSync(join(w.home, '.agent-collab-kit', 'collab', 'agents.json'), '{ не json');
  assert.equal(w.launch(), null);
});

scenario('неожиданный вход — молчит, код 0', (w) => {
  for (const raw of ['', 'не json', '[]', 'null', '{"hook_event_name":"Stop"}', '{"hook_event_name":"UserPromptSubmit","session_id":"s"}']) {
    assert.equal(w.run('x', {}, { raw }), null, raw);
  }
  // Stop без last_assistant_message и с нечитаемым составом при живом состоянии
  w.launch();
  assert.equal(w.run('Stop'), null);
  assert.deepEqual(w.stateFiles(), [], 'состояние стёрто и без текста');
});

scenario('состав без агентов и состав с чужим типом полей — молчит', (w) => {
  writeFileSync(join(w.home, '.agent-collab-kit', 'collab', 'agents.json'), JSON.stringify({ lead: 'claude', agents: [{ id: 5 }, null] }));
  assert.equal(w.launch(), null);
});
