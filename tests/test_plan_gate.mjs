// Тесты hooks/plan-gate.mjs — план до правки для ведущей сессии Claude Code. Запуск — как у хоста,
// через bin/agent-collab-kit-hook; вход — событие Claude: Edit/Write/MultiEdit → tool_input.file_path,
// NotebookEdit → tool_input.notebook_path.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const LAUNCHER = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-collab-kit-hook');

function run(stdin, home = join(tmpdir(), 'agent-collab-kit-no-such-home')) {
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' };
  const input = typeof stdin === 'string' ? stdin : JSON.stringify(stdin);
  const proc = spawnSync(process.execPath, [LAUNCHER, 'plan-gate'], { input, env, encoding: 'utf8', timeout: 30_000 });
  return { code: proc.status, err: proc.stderr };
}

function world() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'plan-gate-')));
  const root = join(base, 'project');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, '.claude', 'plans'), { recursive: true });
  const registry = join(base, 'registry');
  const writeProject = (gate) => {
    mkdirSync(join(registry, 'demo'), { recursive: true });
    const project = { id: 'demo', roots: [root] };
    if (gate) project.plan_gate = gate;
    writeFileSync(join(registry, 'demo', 'project.json'), JSON.stringify(project));
  };
  writeProject({ plans_dir: '.claude/plans', paths: ['src/', 'web/src/'] });
  const home = join(base, 'home');
  const binDir = join(home, '.agent-collab-kit', 'current', 'bin');
  mkdirSync(binDir, { recursive: true });
  const payload = join(binDir, 'collab.payload.json');
  writeFileSync(payload, JSON.stringify({ projectId: 'demo', registryDir: registry, codeRoot: root }));
  writeFileSync(join(binDir, 'collab'), `process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(payload)}, 'utf8'))\n`);
  const plan = (name, text, ageSeconds = 0) => {
    const file = join(root, '.claude', 'plans', name);
    writeFileSync(file, text);
    const stamp = (Date.now() - ageSeconds * 1000) / 1000;
    utimesSync(file, stamp, stamp);
    return file;
  };
  const edit = (target, { tool = 'Edit', transcript = null, extra = {} } = {}) => run({
    hook_event_name: 'PreToolUse', tool_name: tool,
    tool_input: tool === 'NotebookEdit' ? { notebook_path: target } : { file_path: target, ...extra },
    cwd: root, transcript_path: transcript,
  }, home);
  return { base, root, writeProject, plan, edit, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function scenario(name, body) {
  test(name, () => {
    const w = world();
    try { body(w); } finally { w.cleanup(); }
  });
}

const GOOD = '# p\nМаршрут: всё сам\n\nux_impact: NONE\n';

scenario('правка кода без плана и без нужных строк — блок, с полным планом — проход', (w) => {
  const target = join(w.root, 'src', 'a.js');
  let r = w.edit(target);
  assert.equal(r.code, 2);
  assert.match(r.err, /^plan-gate: .*нет плана/);
  w.plan('p.md', '# p\nux_impact: LOW\n');
  r = w.edit(target);
  assert.equal(r.code, 2);
  assert.match(r.err, /«Маршрут:»/);
  w.plan('p.md', '# p\nМаршрут: я\n');
  r = w.edit(target);
  assert.equal(r.code, 2);
  assert.match(r.err, /ux_impact/);
  w.plan('p.md', GOOD);
  assert.equal(w.edit(target).code, 0);
});

scenario('все инструменты записи Claude проверяются', (w) => {
  for (const tool of ['Edit', 'Write', 'MultiEdit']) assert.equal(w.edit(join(w.root, 'src', 'a.js'), { tool }).code, 2, tool);
  assert.equal(w.edit(join(w.root, 'src', 'a.ipynb'), { tool: 'NotebookEdit' }).code, 2);
  assert.equal(w.edit(join(w.root, 'web', 'src', 'b.ts')).code, 2, 'второй путь из paths');
});

scenario('вне paths, сам каталог планов, граница компонента — проходят', (w) => {
  assert.equal(w.edit(join(w.root, 'README.md')).code, 0);
  assert.equal(w.edit(join(w.root, 'srcx', 'a.js')).code, 0, 'src/ не пускает srcx/');
  assert.equal(w.edit(join(w.root, '.claude', 'plans', 'new.md')).code, 0, 'первый план пишется без плана');
  assert.equal(w.edit(join(w.base, 'elsewhere', 'a.js')).code, 0, 'вне корня кода');
});

scenario('проект без plan_gate проходит', (w) => {
  w.writeProject(null);
  assert.equal(w.edit(join(w.root, 'src', 'a.js')).code, 0);
});

scenario('план этой сессии из транскрипта важнее более свежего чужого', (w) => {
  const mine = w.plan('mine.md', GOOD, 100);
  w.plan('theirs.md', '# чужой, без строк\n', 0);
  const transcript = join(w.base, 'session.jsonl');
  // Claude пишет путь в JSON: в Windows-пути обратный слеш удвоен, здесь — обычный путь.
  writeFileSync(transcript, `${JSON.stringify({ type: 'tool_use', name: 'Write', input: { file_path: mine } })}\n`);
  assert.equal(w.edit(join(w.root, 'src', 'a.js'), { transcript }).code, 0);
  assert.equal(w.edit(join(w.root, 'src', 'a.js')).code, 2, 'без транскрипта решает самый свежий план');
});

// ── архитектурный гейт снят 16.11.2026 (plan_gate.arch_gate больше ничего не включает) ──────────────

scenario('arch_gate в реестре ничего не включает: план без arch_impact и design правит код', (w) => {
  w.writeProject({ plans_dir: '.claude/plans', paths: ['src/'], arch_gate: true });
  w.plan('p.md', GOOD);
  assert.equal(w.edit(join(w.root, 'src', 'a.js')).code, 0);
  rmSync(join(w.root, '.claude', 'plans', 'p.md'));
  w.plan('p.md', '# без строк\n');
  assert.match(w.edit(join(w.root, 'src', 'a.js')).err, /«Маршрут:»/, 'строки «Маршрут:» и ux_impact по-прежнему обязательны');
});

scenario('план не читается — сбой хука работу не останавливает, и с arch_gate тоже', (w) => {
  // «Текущий план», который нельзя прочитать: каталог с именем плана.
  mkdirSync(join(w.root, '.claude', 'plans', 'broken.md'));
  assert.equal(w.edit(join(w.root, 'src', 'a.js')).code, 0);
  w.writeProject({ plans_dir: '.claude/plans', paths: ['src/'], arch_gate: true });
  assert.equal(w.edit(join(w.root, 'src', 'a.js')).code, 0);
});

scenario('реестр проекта не разбирается или его нет — настройки нет, проход', (w) => {
  w.plan('p.md', GOOD);
  const file = join(w.base, 'registry', 'demo', 'project.json');
  writeFileSync(file, '{"id": "demo", "plan_gate": {"paths": ["src/"], "arch_gate": true, ');
  assert.equal(w.edit(join(w.root, 'src', 'a.js')).code, 0);
  rmSync(file);
  assert.equal(w.edit(join(w.root, 'src', 'a.js')).code, 0);
});

// ── L0 без плана: объявление `echo 'L0: …'` после последнего сообщения владельца + маленькая правка ──

const owner = (text) => ({ type: 'user', message: { role: 'user', content: text } });
const toolResult = (text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: text }] } });
const bash = (command, extra = {}) => ({ type: 'assistant', ...extra, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command } }] } });
const said = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const SMALL = { old_string: 'a\nlabel("Save")\nb', new_string: 'a\nlabel("Done")\nb' };
const BIG = { old_string: 'x', new_string: Array.from({ length: 6 }, (_, i) => `line ${i}`).join('\n') };

function transcriptOf(w, entries) {
  const file = join(w.base, `t-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
  return file;
}

scenario('L0: объявление + маленькая правка — без плана проходит, и с arch_gate тоже', (w) => {
  const target = join(w.root, 'src', 'a.js');
  const transcript = transcriptOf(w, [owner('поменяй текст кнопки'), bash("echo 'L0: текст кнопки Save → Done'")]);
  assert.equal(w.edit(target, { transcript, extra: SMALL }).code, 0);
  assert.equal(w.edit(target, { tool: 'MultiEdit', transcript, extra: { edits: [SMALL, SMALL] } }).code, 0);
  w.writeProject({ plans_dir: '.claude/plans', paths: ['src/'], arch_gate: true });
  assert.equal(w.edit(target, { transcript, extra: SMALL }).code, 0);
});

scenario('L0: без объявления, объявление до последнего сообщения владельца или не тем путём — отказ', (w) => {
  const target = join(w.root, 'src', 'a.js');
  const cases = {
    'нет объявления': [owner('поменяй'), bash('ls')],
    'объявление до новой просьбы': [owner('раз'), bash("echo 'L0: x'"), owner('два')],
    'только в выводе инструмента': [owner('раз'), bash('cat rules.md'), toolResult("echo 'L0: x'\nL0: y")],
    'только в тексте ответа': [owner('раз'), said('L0: текст кнопки')],
    'у субагента': [owner('раз'), bash("echo 'L0: x'", { isSidechain: true })],
    'пустое объявление': [owner('раз'), bash("echo 'L0: '")],
  };
  for (const [name, entries] of Object.entries(cases)) {
    const r = w.edit(target, { transcript: transcriptOf(w, entries), extra: SMALL });
    assert.equal(r.code, 2, name);
    assert.match(r.err, /нет плана/, name);
  }
  // Ответ инструмента — не новая просьба: объявление продолжает действовать.
  const kept = transcriptOf(w, [owner('раз'), bash("echo 'L0: x'"), toolResult('L0: x')]);
  assert.equal(w.edit(target, { transcript: kept, extra: SMALL }).code, 0);
});

scenario('L0: большая правка, Write, путь из l0_exclude — отказ даже с объявлением', (w) => {
  const target = join(w.root, 'src', 'a.js');
  const transcript = transcriptOf(w, [owner('раз'), bash("echo 'L0: x'")]);
  assert.equal(w.edit(target, { transcript, extra: BIG }).code, 2, 'шесть новых строк');
  assert.equal(w.edit(target, { tool: 'MultiEdit', transcript, extra: { edits: [SMALL, SMALL, SMALL, SMALL, SMALL, SMALL] } }).code, 2, 'шесть маленьких правок в одной');
  assert.equal(w.edit(target, { tool: 'Write', transcript, extra: { content: 'x' } }).code, 2);
  w.writeProject({ plans_dir: '.claude/plans', paths: ['src/', 'web/src/'], l0_exclude: ['web/src/'] });
  assert.equal(w.edit(join(w.root, 'web', 'src', 'b.ts'), { transcript, extra: SMALL }).code, 2);
  assert.equal(w.edit(target, { transcript, extra: SMALL }).code, 0, 'вне l0_exclude — проход');
});

scenario('L0 (ревью Codex 13.11): перестановка, длинная строка, replace_all, вторая правка, битый транскрипт, нестрогое echo — отказ', (w) => {
  const target = join(w.root, 'src', 'a.js');
  const declared = [owner('раз'), bash("echo 'L0: x'")];
  const transcript = transcriptOf(w, declared);
  const hundred = Array.from({ length: 100 }, (_, i) => `line ${i}`);
  const refused = {
    'сто строк в обратном порядке': { extra: { old_string: hundred.join('\n'), new_string: [...hundred].reverse().join('\n') } },
    'одна строка на 100 КиБ': { extra: { old_string: 'a', new_string: 'x'.repeat(100_000) } },
    'replace_all': { extra: { ...SMALL, replace_all: true } },
    'вторая правка после одного объявления': { transcript: transcriptOf(w, [...declared, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'e', name: 'Edit', input: { file_path: target, ...SMALL } }] } }]) },
    'битая строка после объявления': { transcript: (() => { const f = transcriptOf(w, declared); writeFileSync(f, `${readFileSync(f, 'utf8')}{broken json\n`); return f; })() },
    'echo с редиректом': { transcript: transcriptOf(w, [owner('раз'), bash("echo 'L0: x' >/dev/null")]) },
    'echo и другая команда': { transcript: transcriptOf(w, [owner('раз'), bash("echo 'L0: x'; true")]) },
    'echo без кавычек': { transcript: transcriptOf(w, [owner('раз'), bash('echo L0: x')]) },
  };
  for (const [name, c] of Object.entries(refused)) {
    assert.equal(w.edit(target, { transcript: c.transcript ?? transcript, extra: c.extra ?? SMALL }).code, 2, name);
  }
  // Контекст вокруг изменения в old/new не считается: правка строки внутри длинного куска — проход.
  const context = { old_string: [...hundred.slice(0, 20), 'label("Save")', ...hundred.slice(20, 40)].join('\n'), new_string: [...hundred.slice(0, 20), 'label("Done")', ...hundred.slice(20, 40)].join('\n') };
  assert.equal(w.edit(target, { transcript, extra: context }).code, 0, 'контекст');
  assert.equal(w.edit(target, { transcript: transcriptOf(w, [owner('раз'), bash('echo "L0: текст кнопки"')]) , extra: SMALL }).code, 0, 'двойные кавычки');
});

test('нештатный вход и хост без collab — проход, хук не падает', () => {
  for (const stdin of ['not json', '', 'null', '[]', '{"tool_name":"Edit"}', '{"tool_input":{"file_path":42}}']) {
    const r = run(stdin);
    assert.equal(r.code, 0, stdin);
    assert.equal(r.err, '', stdin);
  }
  assert.equal(run({ tool_name: 'Edit', tool_input: { file_path: '/x/src/a.js' }, cwd: tmpdir() }).code, 0);
});
