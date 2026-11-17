// Тесты hooks/stop-check.mjs — быстрая проверка в конце хода. Запуск — как у хоста, через bin/agent-collab-kit-hook:
// UserPromptSubmit делает снимок начала хода, Stop проверяет. Быстрая проверка — node-скрипт проекта: печатает
// «ERROR <файл>» на каждый файл src/ со словом BAD и выходит с 1; файл со словом SLOW — спит дольше предела.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const LAUNCHER = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-collab-kit-hook');
const skip = process.platform === 'win32' ? 'platform: the fake collab and the git fixture are POSIX' : false;

const CHECK = `const fs = require('node:fs'); const path = require('node:path')
const dir = path.join(process.cwd(), 'src'); let bad = 0
for (const f of fs.readdirSync(dir).sort()) { const t = fs.readFileSync(path.join(dir, f), 'utf8')
  if (t.includes('SLOW')) { const end = Date.now() + 5000; while (Date.now() < end) {} }
  if (t.includes('BAD')) { console.log('ERROR ' + f); bad++ } }
process.exit(bad ? 1 : 0)
`;

function world({ quick = { argv: [process.execPath, 'check.js'], timeout_s: 30 } } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'stop-check-')));
  const root = join(base, 'project');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  const git = (...a) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  git('init', '-q');
  writeFileSync(join(root, 'check.js'), CHECK);
  writeFileSync(join(root, 'src', 'a.js'), 'ok\n');
  writeFileSync(join(root, 'docs', 'note.md'), 'doc\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  const registry = join(base, 'registry');
  const writeProject = (extra) => {
    mkdirSync(join(registry, 'demo'), { recursive: true });
    writeFileSync(join(registry, 'demo', 'project.json'), JSON.stringify({ id: 'demo', roots: [root], plan_gate: { plans_dir: 'docs', paths: ['src/'] }, ...extra }));
  };
  writeProject(quick ? { quick_check: quick } : {});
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
  const write = (rel, text) => writeFileSync(join(root, rel), text);
  return { base, root, git, writeProject, hook, write, turn: (session) => hook('UserPromptSubmit', session), stop: (session, opts) => hook('Stop', session, opts), cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function scenario(name, body) {
  test(name, { skip }, () => {
    const w = world();
    try { body(w); } finally { w.cleanup(); }
  });
}

scenario('a turn that changed nothing under plan_gate.paths runs nothing; a doc change neither', (w) => {
  w.write('src/a.js', 'BAD before the turn\n'); // a dirty file from before: not this turn's
  assert.equal(w.turn().code, 0);
  assert.deepEqual(w.stop(), { code: 0, err: '', out: null }, 'nothing changed this turn');
  w.write('docs/note.md', 'BAD doc\n');
  assert.equal(w.stop().out, null, 'outside the paths — not checked');
});

scenario('green after a change: silent', (w) => {
  w.turn();
  w.write('src/b.js', 'fine\n');
  assert.deepEqual(w.stop(), { code: 0, err: '', out: null });
});

scenario('red after a change: back to work once; the same state does not block again; a fix is checked again', (w) => {
  w.turn();
  w.write('src/b.js', 'BAD\n');
  const first = w.stop();
  assert.equal(first.out.decision, 'block');
  assert.match(first.out.reason, /ERROR b\.js/);
  assert.match(first.out.reason, /src\/b\.js/);
  const again = w.stop();
  assert.equal(again.out.decision, undefined, 'the same input does not block twice');
  assert.match(again.out.systemMessage, /второй раз не возвращаю/);
  w.write('src/b.js', 'BAD still, other text\n');
  assert.equal(w.stop().out.decision, 'block', 'the input changed: checked again');
  w.write('src/b.js', 'fixed\n');
  assert.equal(w.stop().out, null, 'green after the fix');
});

scenario('once the host continued the turn after our block (stop_hook_active), no second block — whatever the tree shows', (w) => {
  w.turn();
  w.write('src/b.js', 'BAD\n');
  assert.equal(w.stop().out.decision, 'block');
  w.write('src/b.js', 'BAD again, another state\n');
  const continued = w.stop('s1', { active: true });
  assert.equal(continued.out.decision, undefined);
  assert.match(continued.out.systemMessage, /уже возвращался к работе/);
  assert.equal(w.stop('s1', { active: false }).out.decision, 'block', 'without the flag the changed input is checked again');
});

scenario('deleting or renaming a file under the paths is a change of the turn', (w) => {
  w.write('src/x.js', 'BAD\n');
  w.git('add', '-A'); w.git('commit', '-q', '-m', 'x');
  w.turn();
  w.write('src/x.js', 'fine\n'); w.git('add', '-A'); w.git('commit', '-q', '-m', 'fix x');
  // Not dirty at start, not dirty now, yet nothing changed — no run. A rename now:
  renameSync(join(w.root, 'src', 'a.js'), join(w.root, 'src', 'renamed.js'));
  w.write('src/renamed.js', 'BAD\n');
  assert.equal(w.stop().out.decision, 'block', 'a rename is seen');
  w.turn();
  unlinkSync(join(w.root, 'src', 'renamed.js'));
  assert.equal(w.stop().out, null, 'a deletion is seen and checked: green');
});

scenario('errors that were there before the turn are not this turn\'s to fix; new ones are', (w) => {
  w.write('src/old.js', 'BAD\n');
  w.turn();
  w.write('src/b.js', 'fine\n');
  assert.equal(w.stop().out.decision, 'block', 'no earlier red check of this tree: blocks once');
  w.turn(); // next turn of the person
  w.write('src/c.js', 'fine too\n');
  const same = w.stop();
  assert.equal(same.out.decision, undefined);
  assert.match(same.out.systemMessage, /с теми же ошибками, что и до этого хода/);
  w.write('src/d.js', 'BAD\n');
  const fresh = w.stop();
  assert.equal(fresh.out.decision, 'block');
  assert.match(fresh.out.reason, /ERROR d\.js/);
  assert.doesNotMatch(fresh.out.reason, /ERROR old\.js/, 'only the new lines are shown');
});

scenario('a check that runs out of time or cannot start is "not checked", never green and never a block', (w) => {
  w.writeProject({ quick_check: { argv: [process.execPath, 'check.js'], timeout_s: 2 } });
  w.turn();
  w.write('src/b.js', 'SLOW BAD\n');
  const slow = w.stop();
  assert.equal(slow.out.decision, undefined);
  assert.match(slow.out.systemMessage, /не уложилась в 2 с — не проверено/);
  w.writeProject({ quick_check: { argv: ['/no/such/checker'], timeout_s: 5 } });
  w.write('src/b.js', 'BAD\n');
  const broken = w.stop();
  assert.equal(broken.out.decision, undefined);
  assert.match(broken.out.systemMessage, /не запустилась .* — не проверено/);
});

scenario('state is per session: another session\'s turn has its own snapshot and its own refusal', (w) => {
  w.turn('s1');
  w.write('src/b.js', 'BAD\n');
  assert.equal(w.stop('s1').out.decision, 'block');
  w.turn('s2'); // the change is already there when s2's turn starts
  assert.equal(w.stop('s2').out, null, 's2 changed nothing');
  assert.equal(w.stop('s3').out, null, 'no snapshot (installed mid-turn): nothing known, nothing run');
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
