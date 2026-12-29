// Тесты hooks/stop-check.mjs — быстрая проверка в конце хода. Запуск — как у хоста, через bin/agent-collab-kit-hook:
// UserPromptSubmit делает снимок начала хода, Stop проверяет. Быстрая проверка — node-скрипт проекта: печатает
// «ERROR <файл>» на каждый файл src/ со словом BAD и выходит с 1; файл со словом SLOW — спит дольше предела; LONG —
// печатает очень длинную строку; каждый запуск дописывает строку в runs.log, чтобы было видно, запускалась ли проверка.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const LAUNCHER = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-collab-kit-hook');
const skip = process.platform === 'win32' ? 'platform: the fake collab and the git fixture are POSIX' : false;

const CHECK = `const fs = require('node:fs'); const path = require('node:path')
fs.appendFileSync(path.join(process.cwd(), '..', 'runs.log'), 'run\\n')
const dir = path.join(process.cwd(), 'src'); let bad = 0
for (const f of fs.readdirSync(dir).sort()) { let t = ''; try { t = fs.readFileSync(path.join(dir, f), 'utf8') } catch {}
  if (t.includes('SLOW')) { const end = Date.now() + 5000; while (Date.now() < end) {} }
  if (t.includes('LONG')) console.log('x'.repeat(100000))
  if (t.includes('BAD')) { console.log('ERROR ' + f); bad++ } }
process.exitCode = bad ? 1 : 0
`;

function world({ quick = { argv: [process.execPath, 'check.js'], timeout_s: 30 } } = {}) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'stop-check-')));
  const root = join(base, 'project');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...a) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf8', env: gitEnv });
  git('init', '-q');
  writeFileSync(join(root, 'check.js'), CHECK);
  writeFileSync(join(root, 'src', 'a.js'), 'ok\n');
  writeFileSync(join(root, 'docs', 'note.md'), 'doc\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  const registry = join(base, 'registry');
  const writeProject = (q) => {
    mkdirSync(join(registry, 'demo'), { recursive: true });
    writeFileSync(join(registry, 'demo', 'project.json'), JSON.stringify({ id: 'demo', roots: [root], plan_gate: { plans_dir: 'docs', paths: ['src/'] }, ...(q ? { quick_check: q } : {}) }));
  };
  writeProject(quick);
  const home = join(base, 'home');
  const binDir = join(home, '.agent-collab-kit', 'current', 'bin');
  mkdirSync(binDir, { recursive: true });
  const payload = join(binDir, 'collab.payload.json');
  writeFileSync(payload, JSON.stringify({ projectId: 'demo', registryDir: registry, codeRoot: root }));
  writeFileSync(join(binDir, 'collab'), `process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(payload)}, 'utf8'))\n`);
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? '' };
  const hook = (event, session = 's1', { active = false } = {}) => {
    const proc = spawnSync(process.execPath, [LAUNCHER, 'stop-check'], { input: JSON.stringify({ hook_event_name: event, session_id: session, cwd: root, stop_hook_active: active }), env, encoding: 'utf8', timeout: 60_000 });
    const text = proc.stdout.trim();
    return { code: proc.status, err: proc.stderr, out: text ? JSON.parse(text) : null };
  };
  const runs = () => (existsSync(join(base, 'runs.log')) ? readFileSync(join(base, 'runs.log'), 'utf8').split('\n').filter(Boolean).length : 0);
  const write = (rel, text) => writeFileSync(join(root, rel), text);
  // A green baseline: one turn whose change the check passed, so the next turn starts from a known green state.
  const greenStart = (session = 's1') => {
    hook('UserPromptSubmit', session);
    write('src/base.js', 'fine\n');
    assert.equal(hook('Stop', session).out, null, 'green baseline');
    hook('UserPromptSubmit', session);
  };
  return { base, root, git, writeProject, hook, write, runs, greenStart, turn: (s) => hook('UserPromptSubmit', s), stop: (s, o) => hook('Stop', s, o), cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function scenario(name, body) {
  test(name, { skip }, () => {
    const w = world();
    try { body(w); } finally { w.cleanup(); }
  });
}

scenario('a turn that changed nothing under plan_gate.paths runs nothing; a doc change neither', (w) => {
  w.write('src/a.js', 'BAD before the turn\n');
  assert.equal(w.turn().code, 0);
  assert.deepEqual(w.stop(), { code: 0, err: '', out: null });
  w.write('docs/note.md', 'BAD doc\n');
  assert.equal(w.stop().out, null);
  assert.equal(w.runs(), 0, 'the check never ran');
});

scenario('from a known green start, a red change sends back to work once; the same state not again; a fix is checked', (w) => {
  w.greenStart();
  w.write('src/b.js', 'BAD\n');
  const first = w.stop();
  assert.equal(first.out.decision, 'block');
  assert.match(first.out.reason, /ERROR b\.js/);
  assert.match(w.stop().out.systemMessage, /второй раз не возвращаю/);
  w.write('src/b.js', 'fixed\n');
  const before = w.runs();
  assert.equal(w.stop('s1', { active: true }).out, null, 'the fix is green');
  assert.equal(w.runs(), before + 1, 'after the fix, in the continuation of the turn, the check ran again');
});

scenario('a red check that does not start from a known green state says so and does not send back to work', (w) => {
  w.turn(); // nothing has been green yet: the start is unknown
  w.write('src/b.js', 'BAD\n');
  const r = w.stop();
  assert.equal(r.out.decision, undefined);
  assert.match(r.out.systemMessage, /не была заведомо зелёной/);
  w.turn(); // the start is red now
  w.write('src/c.js', 'fine\n');
  assert.match(w.stop().out.systemMessage, /не была заведомо зелёной/, 'an earlier error is not this turn\'s to fix');
});

scenario('in the continuation of the turn a still-red check does not send back again', (w) => {
  w.greenStart();
  w.write('src/b.js', 'BAD\n');
  assert.equal(w.stop().out.decision, 'block');
  w.write('src/b.js', 'BAD again, another state\n');
  const r = w.stop('s1', { active: true });
  assert.equal(r.out.decision, undefined);
  assert.match(r.out.systemMessage, /всё ещё красная после возврата/);
});

scenario('a change committed during the turn is a change of the turn', (w) => {
  w.greenStart();
  w.write('src/b.js', 'BAD\n');
  w.git('add', 'src/b.js'); w.git('commit', '-q', '-m', 'b');
  assert.equal(w.stop().out.decision, 'block', 'the dirty files are as they were at the start, but HEAD moved over src/');
});

scenario('a commit outside the paths does not run the check; deleting and renaming under them does', (w) => {
  w.greenStart();
  w.write('docs/note.md', 'more\n'); w.git('add', 'docs'); w.git('commit', '-q', '-m', 'docs');
  const before = w.runs();
  assert.equal(w.stop().out, null);
  assert.equal(w.runs(), before, 'HEAD moved, but not over src/');
  renameSync(join(w.root, 'src', 'a.js'), join(w.root, 'src', 'renamed.js'));
  w.write('src/renamed.js', 'BAD\n');
  assert.equal(w.stop().out.decision, 'block', 'a rename is seen');
  w.turn();
  unlinkSync(join(w.root, 'src', 'renamed.js'));
  const r = w.runs();
  w.stop();
  assert.equal(w.runs(), r + 1, 'a deletion is seen and checked');
});

scenario('a check that runs out of time or cannot start is "not checked", never green and never a block', (w) => {
  w.writeProject({ argv: [process.execPath, 'check.js'], timeout_s: 2 });
  w.greenStart();
  w.write('src/b.js', 'SLOW BAD\n');
  const slow = w.stop();
  assert.equal(slow.out.decision, undefined);
  assert.match(slow.out.systemMessage, /не уложилась в 2 с — не проверено/);
  w.writeProject({ argv: ['/no/such/checker'], timeout_s: 5 });
  w.write('src/b.js', 'BAD\n');
  const broken = w.stop();
  assert.equal(broken.out.decision, undefined);
  assert.match(broken.out.systemMessage, /не запустилась .* — не проверено/);
});

scenario('the reason carries no command line and a bounded tail of the output', (w) => {
  w.writeProject({ argv: [process.execPath, 'check.js', '--token=SECRET-ARG'], timeout_s: 30 });
  w.greenStart();
  w.write('src/b.js', 'LONG BAD\n');
  const r = w.stop();
  assert.equal(r.out.decision, 'block');
  assert.doesNotMatch(r.out.reason, /SECRET-ARG/);
  assert.ok(r.out.reason.length < 8000, `reason is ${r.out.reason.length} characters`);
  assert.match(r.out.reason, /ERROR b\.js/);
});

scenario('an unreadable file anywhere does not make the hook fail; the person\'s prompt is never blocked', (w) => {
  w.write('docs/secret.md', 'x\n');
  chmodSync(join(w.root, 'docs', 'secret.md'), 0o000);
  w.write('src/locked.js', 'x\n');
  chmodSync(join(w.root, 'src', 'locked.js'), 0o000);
  try {
    assert.deepEqual(w.turn(), { code: 0, err: '', out: null });
    assert.equal(w.stop().code, 0);
  } finally {
    chmodSync(join(w.root, 'docs', 'secret.md'), 0o644);
    chmodSync(join(w.root, 'src', 'locked.js'), 0o644);
  }
});

scenario('sessions keep their own state: one session\'s turn does not undo another\'s refusal', (w) => {
  w.greenStart('s1');
  w.write('src/b.js', 'BAD\n');
  assert.equal(w.stop('s1').out.decision, 'block');
  w.turn('s2'); // another session starts its turn in between
  assert.match(w.stop('s1').out.systemMessage, /второй раз не возвращаю/, 's1 keeps its refusal');
  assert.equal(w.stop('s2').out, null, 's2 changed nothing');
  assert.equal(w.stop('s3').out, null, 'no snapshot: nothing known, nothing run');
});

test('no quick_check in the registry: silent on both events', { skip }, () => {
  const w = world({ quick: null });
  try {
    w.turn();
    w.write('src/b.js', 'BAD\n');
    assert.deepEqual(w.stop(), { code: 0, err: '', out: null });
  } finally {
    w.cleanup();
  }
});
