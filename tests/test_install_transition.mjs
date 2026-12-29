// Moving an installed kit to a release that ships less (docs/plans/2026-11-16-kit-slim.md, stage 1):
// retired hooks lose their registrations, retired copies are removed only while they are ours as installed,
// a rollback rebuilds Codex's index for the release it goes to, and the launcher lets a retired hook's call through.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { setup, IS_WINDOWS, lib, NODE, KIT, makeSource, commitChange, makeWorld } from './helpers/install-world.mjs'

setup()


const lstatOrNull = (p) => {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

const launcher = (name) => spawnSync(process.execPath, [join(KIT, 'bin', 'agent-collab-kit-hook'), name], { input: '{}', encoding: 'utf8', timeout: 20000 })

test('launcher: a retired hook answers 0 without running; a missing live one still blocks', () => {
  for (const name of lib.RETIRED_HOOKS) {
    const r = launcher(name)
    assert.equal(r.status, 0, `${name}: ${r.stderr}`)
    assert.match(r.stderr, /снят из набора/)
  }
  const missing = launcher('no-such-hook')
  assert.equal(missing.status, 2, 'a hook that is not retired and cannot load is still a block')
})

test('an install over an older one removes every retired hook from both Claude directories and keeps the person\'s', () => {
  const W = makeWorld('transition-hooks')
  const second = join(W.home, '.claude-account-2')
  mkdirSync(second, { recursive: true })
  const source = makeSource('transition-hooks')
  const cur = join(W.home, '.agent-collab-kit', 'current')
  const theirs = { type: 'command', command: 'my-own-hook' }
  const old = (name) => ({ type: 'command', command: lib.claudeHookCommand('/old/node', cur, name), timeout: 10 })
  // What an install of 15.11.2026 left in settings.json.
  for (const dir of [join(W.home, '.claude'), second]) {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ hooks: {
      PreToolUse: [{ matcher: 'Agent', hooks: [old('model-guard')] }],
      PostToolUse: [{ matcher: '.*', hooks: [old('context-watch')] }, { matcher: 'Bash|Agent|Task', hooks: [old('idle-watch'), theirs] }],
      UserPromptSubmit: [{ hooks: [old('context-watch')] }],
      Stop: [{ hooks: [old('idle-watch')] }]
    } }))
  }
  const r = W.run(['--source', source, '--skip-kit-tests', '--claude-config-dir', second])
  assert.equal(r.status, 0, r.all)
  for (const dir of [join(W.home, '.claude'), second]) {
    const commands = Object.values(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).hooks).flat().flatMap((g) => g.hooks.map((h) => h.command))
    for (const name of lib.RETIRED_HOOKS) assert.ok(!commands.some((c) => c.endsWith(` ${name}`)), `${dir}: ${name} is gone`)
    assert.ok(commands.includes('my-own-hook'), `${dir}: the person's hook stays`)
    assert.ok(commands.includes(lib.claudeHookCommand(NODE, cur, 'push-gate')), `${dir}: live hooks are there`)
  }
})

test('a retired copy is removed while it is as installed, left when the person changed it; nothing else is touched', () => {
  const W = makeWorld('transition-copies')
  const source = makeSource('transition-copies')
  assert.equal(W.run(['--source', source, '--skip-kit-tests']).status, 0)
  const skills = join(W.home, '.claude', 'skills')
  const manifestFile = W.kit(IS_WINDOWS ? 'windows-links.json' : 'posix-copies.json')
  // A copy is a skill folder; on Windows skills are junctions and the copies are single files.
  const copies = IS_WINDOWS ? join(W.home, '.claude', 'rules') : skills
  const live = IS_WINDOWS ? 'development.md' : 'handoff'
  const text = (name) => (IS_WINDOWS ? join(copies, name) : join(copies, name, 'SKILL.md'))
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
  // Two copies an earlier release shipped: same content as a live skill, so the recorded hash is the live one's.
  for (const name of ['zz-retired', 'zz-retired-changed']) {
    cpSync(join(copies, live), join(copies, name), { recursive: true })
    manifest[join(copies, name)] = manifest[join(copies, live)]
  }
  writeFileSync(text('zz-retired-changed'), 'edited by the person\n')
  manifest[join(W.home, '.claude', 'rules', 'zz-gone.md')] = 'deadbeef' // recorded, already deleted by hand
  writeFileSync(manifestFile, JSON.stringify(manifest))

  const dry = W.run(['--source', source, '--skip-kit-tests', '--dry-run'])
  assert.equal(dry.status, 0, dry.all)
  assert.match(dry.stdout, /remove .*zz-retired \(no longer shipped\)/)
  assert.ok(existsSync(join(copies, 'zz-retired')), 'a dry run removes nothing')

  commitChange(source, 'rules/orchestration.md', 'rule v2\n')
  const r = W.run(['--source', source, '--skip-kit-tests'])
  assert.equal(r.status, 0, r.all)
  assert.ok(!existsSync(join(copies, 'zz-retired')), 'ours as installed: removed')
  assert.equal(readFileSync(text('zz-retired-changed'), 'utf8'), 'edited by the person\n', 'changed: left')
  assert.match(r.stdout, /left .*zz-retired-changed: no longer shipped, but changed/)
  assert.ok(existsSync(join(skills, 'my-own-skill', 'SKILL.md')), 'a skill the installer never wrote is not looked at')
  assert.ok(existsSync(join(skills, 'handoff', 'SKILL.md')), 'live copies stay')
  const after = JSON.parse(readFileSync(manifestFile, 'utf8'))
  for (const key of Object.keys(after)) assert.doesNotMatch(key, /zz-/, `${key} is out of the manifest`)

  const again = W.run(['--source', source, '--skip-kit-tests'])
  assert.equal(again.status, 0, again.all)
  assert.doesNotMatch(again.stdout, /zz-retired/, 'a second run has nothing to say about them')
})

test('a link an older release made through current to what is no longer shipped is removed; a link of the person\'s stays and is named', () => {
  const W = makeWorld('transition-links')
  const source = makeSource('transition-links')
  assert.equal(W.run(['--source', source, '--skip-kit-tests']).status, 0)
  const cur = join(W.home, '.agent-collab-kit', 'current')
  const skills = join(W.home, '.claude', 'skills')
  // An installed release from the time skills were links: its own installer says it shipped skills/feature-gone.
  const oldInstaller = W.kit('releases', 'aaaaaaaaaaaa', 'bin', 'agent-collab-kit-install')
  mkdirSync(join(oldInstaller, '..'), { recursive: true })
  writeFileSync(oldInstaller, "const path = require('path')\nmodule.exports = { linkSpecs: (ctx) => ctx.claudeDirs.flatMap((dir) => ['feature-gone', 'feature-repointed'].map((n) => ({ dest: path.join(dir, 'skills', n), rel: 'skills/' + n, kind: 'dir', posixCopy: false, target: path.join(ctx.currentPath, 'skills', n) }))) }\n")
  symlinkSync(join(cur, 'skills', 'feature-gone'), join(skills, 'feature-gone'), 'junction')
  // Under a name that release used, but repointed by the person to another skill of the kit: theirs.
  symlinkSync(join(cur, 'skills', 'handoff'), join(skills, 'feature-repointed'), 'junction')
  // The person's links: one into the kit under a name no release ships, one elsewhere.
  symlinkSync(join(cur, 'skills', 'handoff'), join(skills, 'my-handoff'), 'junction')
  mkdirSync(join(W.home, 'elsewhere'), { recursive: true })
  symlinkSync(join(W.home, 'elsewhere'), join(skills, 'my-link'), 'junction')

  const r = W.run(['--source', source, '--skip-kit-tests'])
  assert.equal(r.status, 0, r.all)
  assert.match(r.stdout, /removed link .*feature-gone -> .*no longer shipped/)
  assert.ok(!lstatOrNull(join(skills, 'feature-gone')), 'the old release\'s link is gone')
  assert.ok(lstatOrNull(join(skills, 'my-handoff')), 'a link into the kit the person made stays')
  assert.match(r.stdout, /left link .*my-handoff .*no installed release made this link/)
  assert.ok(lstatOrNull(join(skills, 'feature-repointed')), 'a link the person repointed under a known name stays')
  assert.match(r.stdout, /left link .*feature-repointed /)
  assert.ok(lstatOrNull(join(skills, 'my-link')), 'a link outside the kit is the person\'s')
})

test('a config directory this run was not given keeps its copies', () => {
  const W = makeWorld('transition-other-dir')
  const second = join(W.home, '.claude-account-2')
  mkdirSync(second, { recursive: true })
  const source = makeSource('transition-other-dir')
  assert.equal(W.run(['--source', source, '--skip-kit-tests', '--claude-config-dir', second]).status, 0)
  const r = W.run(['--source', source, '--skip-kit-tests', '--dry-run'])
  assert.equal(r.status, 0, r.all)
  assert.doesNotMatch(r.stdout, /claude-account-2.*no longer shipped/, 'run without the flag: the second directory is not retired')
})

test('rollback to a release that has a retired hook registers it again as that release did; the next install removes it again', () => {
  const W = makeWorld('transition-hook-rollback')
  const source = makeSource('transition-hook-rollback')
  assert.equal(W.run(['--source', source, '--skip-kit-tests']).status, 0)
  const cur = join(W.home, '.agent-collab-kit', 'current')
  // Make the installed release look like one from before the hooks were retired: their modules are there.
  for (const name of lib.RETIRED_HOOKS) writeFileSync(join(realpathSync(cur), 'hooks', `${name}.mjs`), '// old\n')
  commitChange(source, 'rules/orchestration.md', 'rule v2\n')
  assert.equal(W.run(['--source', source, '--skip-kit-tests']).status, 0)
  const settings = join(W.home, '.claude', 'settings.json')
  const codexHooks = join(W.home, '.codex', 'hooks.json')
  const groups = (file) => (existsSync(file) ? Object.entries(JSON.parse(readFileSync(file, 'utf8')).hooks || {}) : []).flatMap(([event, gs]) => gs.flatMap((g) => g.hooks.map((h) => ({ event, matcher: g.matcher, command: h.command, timeout: h.timeout }))))
  const named = (file, name) => groups(file).filter((h) => h.command.endsWith(` ${name}`))

  const back = W.run(['--rollback', '--skip-kit-tests'])
  assert.equal(back.status, 0, back.all)
  for (const r of lib.RETIRED.registrations.claude) {
    assert.ok(named(settings, r.name).some((h) => h.event === r.event && h.matcher === r.matcher && h.timeout === r.timeout), `${r.name} on ${r.event} is back`)
  }
  assert.deepEqual(named(codexHooks, 'codex-guard').map((h) => [h.event, h.matcher, h.timeout]), [['PreToolUse', '^(Bash|apply_patch)$', 30]], 'codex-guard is back in Codex')
  assert.ok(named(settings, 'push-gate').length, 'live hooks stay')

  const again = W.run(['--source', source, '--skip-kit-tests'])
  assert.equal(again.status, 0, again.all)
  for (const name of lib.RETIRED_HOOKS) assert.equal(named(settings, name).length + named(codexHooks, name).length, 0, `${name} is gone again`)
})

// The release before stage 1 of kit-slim: it still ships the four retired hooks and lacks the procedure skills of
// stage 6 (orchestration, development, modules, parallel). Installed by its own installer, as on a real machine.
const OLD_COMMIT = '1cd6a0c'

test('old release (its own installer) → new → install again with other flags and a new account → rollback → install', { skip: IS_WINDOWS && 'platform: the installer of that commit cannot install on Windows' }, () => {
  const W = makeWorld('transition-chain')
  const old = makeSource('transition-chain-old', null, { commit: OLD_COMMIT })
  // The new source has a personal layer, the old release had none.
  const source = makeSource('transition-chain', (dir) => {
    mkdirSync(join(dir, 'personal', 'rules'), { recursive: true })
    writeFileSync(join(dir, 'personal', 'rules', 'personal.md'), '# personal\n')
  })
  const first = join(W.home, '.claude')
  const second = join(W.home, '.claude-account-2')
  const cur = join(W.home, '.agent-collab-kit', 'current')
  const r0 = W.runWith(join(old, 'bin', 'agent-collab-kit-install'), ['--source', old, '--skip-kit-tests'])
  assert.equal(r0.status, 0, r0.all)
  const oldRelease = realpathSync(cur)

  const commands = (dir) => Object.values(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).hooks || {}).flat().flatMap((g) => g.hooks.map((h) => h.command))
  const has = (dir, rel) => existsSync(join(dir, rel))
  const NEW_ONLY = ['skills/parallel/SKILL.md', 'skills/development/SKILL.md', 'skills/orchestration/SKILL.md', 'skills/modules/SKILL.md']
  const dangling = (dirs) => dirs.flatMap((dir) => ['skills', 'agents', 'rules'].flatMap((sub) => {
    const d = join(dir, sub)
    return existsSync(d) ? readdirSync(d).map((n) => join(d, n)).filter((p) => lstatSync(p).isSymbolicLink() && !existsSync(p)) : []
  }))
  assert.ok(commands(first).some((c) => c.endsWith(' model-guard')), 'the old release registered its hooks')
  for (const rel of NEW_ONLY) assert.ok(!has(first, rel), `the old release has no ${rel}`)

  // The person's own hook and skill.
  const settings = JSON.parse(readFileSync(join(first, 'settings.json'), 'utf8'))
  settings.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-hook' }] })
  writeFileSync(join(first, 'settings.json'), JSON.stringify(settings))
  mkdirSync(join(first, 'skills', 'my-own-skill'), { recursive: true })
  writeFileSync(join(first, 'skills', 'my-own-skill', 'SKILL.md'), 'mine\n')
  const person = (label, dirs) => {
    assert.ok(commands(first).includes('my-own-hook'), `${label}: the person's hook stays`)
    assert.equal(readFileSync(join(first, 'skills', 'my-own-skill', 'SKILL.md'), 'utf8'), 'mine\n', `${label}: the person's skill stays`)
    assert.deepEqual(dangling(dirs), [], `${label}: no dangling link`)
  }

  // New release, with the second account added only now.
  mkdirSync(second, { recursive: true })
  const r1 = W.run(['--source', source, '--skip-kit-tests', '--claude-config-dir', second])
  assert.equal(r1.status, 0, r1.all)
  for (const dir of [first, second]) {
    assert.ok(has(dir, 'rules/personal.md'), `new ${dir}: the personal layer is copied`)
    for (const rel of NEW_ONLY) assert.ok(has(dir, rel), `new ${dir}: ${rel}`)
    for (const name of lib.RETIRED_HOOKS) assert.ok(!commands(dir).some((c) => c.endsWith(` ${name}`)), `new ${dir}: ${name} is not registered`)
  }
  person('new', [first, second])

  // The same release again with other flags: what was installed stays.
  const r2 = W.run(['--source', source, '--skip-kit-tests', '--claude-config-dir', second, '--skip-gemini'])
  assert.equal(r2.status, 0, r2.all)
  for (const dir of [first, second]) for (const rel of NEW_ONLY) assert.ok(has(dir, rel), `reinstall ${dir}: ${rel}`)
  person('reinstall', [first, second])

  // The person edits one of our copies the old release lacks: theirs now, a rollback leaves it.
  const edited = join(second, 'skills', 'modules', 'SKILL.md')
  writeFileSync(edited, 'edited by the person\n')

  // Rollback to the old release: what it ships, in both accounts — the second one included, though it came later.
  const back = W.run(['--rollback', '--skip-kit-tests'])
  assert.equal(back.status, 0, back.all)
  assert.equal(realpathSync(cur), oldRelease)
  assert.equal(readFileSync(edited, 'utf8'), 'edited by the person\n', 'rollback: the edited copy stays')
  assert.match(back.stdout, /left .*claude-account-2\/skills\/modules: no longer shipped, but changed/)
  for (const dir of [first, second]) {
    for (const rel of NEW_ONLY) if (join(dir, rel) !== edited) assert.ok(!has(dir, rel), `rollback ${dir}: ${rel} the old release lacks is removed`)
    assert.ok(!has(dir, 'rules/personal.md'), `rollback ${dir}: the old release had no personal layer — its copy goes, whatever the clone has now`)
    for (const rel of ['skills/handoff/SKILL.md', 'agents/verifier.md', 'rules/orchestration.md']) assert.ok(has(dir, rel), `rollback ${dir}: ${rel} of the old release is there`)
    assert.ok(commands(dir).some((c) => c.endsWith(' model-guard')), `rollback ${dir}: the old release's hooks are back`)
  }
  assert.equal(readFileSync(join(second, 'rules', 'orchestration.md'), 'utf8'), readFileSync(join(oldRelease, 'rules', 'orchestration.md'), 'utf8'), 'the rule is the old release\'s text')
  person('rollback', [first, second])

  rmSync(join(second, 'skills', 'modules'), { recursive: true })
  const r3 = W.run(['--source', source, '--skip-kit-tests', '--claude-config-dir', second])
  assert.equal(r3.status, 0, r3.all)
  for (const dir of [first, second]) {
    for (const rel of NEW_ONLY) assert.ok(has(dir, rel), `forward ${dir}: ${rel}`)
    assert.ok(has(dir, 'rules/personal.md'), `forward ${dir}: the personal layer is back`)
    for (const name of lib.RETIRED_HOOKS) assert.ok(!commands(dir).some((c) => c.endsWith(` ${name}`)), `forward ${dir}: ${name} is gone again`)
  }
  person('forward', [first, second])
})

test('a release that ships less → one that ships more → rollback → install: the difference is removed and comes back in both directories', () => {
  const W = makeWorld('transition-less')
  // Today's kit without one skill and one rule, installed by its own installer.
  const less = makeSource('transition-less', (dir) => {
    const installer = join(dir, 'bin', 'agent-collab-kit-install')
    const before = readFileSync(installer, 'utf8')
    const after = before.split('\n').filter((line) => !/rel: '(skills\/parallel|rules\/terminology\.md)'/.test(line)).join('\n')
    assert.equal(before.split('\n').length - after.split('\n').length, 2, 'linkSpecs changed shape; update this test')
    writeFileSync(installer, after)
  })
  const more = makeSource('transition-more')
  const second = join(W.home, '.claude-account-2')
  mkdirSync(second, { recursive: true })
  const dirs = [join(W.home, '.claude'), second]
  const flags = ['--skip-kit-tests', '--claude-config-dir', second]
  const shipped = (label, expected) => {
    for (const dir of dirs) {
      for (const rel of ['skills/parallel', 'rules/terminology.md']) assert.equal(Boolean(lstatOrNull(join(dir, rel))), expected, `${label} ${dir}: ${rel}`)
      for (const rel of ['skills/handoff/SKILL.md', 'agents/verifier.md', 'rules/orchestration.md']) assert.ok(existsSync(join(dir, rel)), `${label} ${dir}: ${rel} stays`)
    }
  }
  const run = (label, r) => assert.equal(r.status, 0, `${label}: ${r.all}`)
  run('less', W.runWith(join(less, 'bin', 'agent-collab-kit-install'), ['--source', less, ...flags]))
  shipped('less', false)
  run('more', W.run(['--source', more, ...flags]))
  shipped('more', true)
  run('rollback', W.run(['--rollback', '--skip-kit-tests']))
  shipped('rollback', false)
  run('forward', W.run(['--source', more, ...flags]))
  shipped('forward', true)
})

test('rollback writes Codex\'s index with the target release\'s own builder: a procedure only that release ships is listed again', () => {
  const W = makeWorld('transition-codex-index')
  const source = makeSource('transition-codex-index')
  assert.equal(W.run(['--source', source, '--skip-kit-tests']).status, 0)
  const cur = join(W.home, '.agent-collab-kit', 'current')
  const old = realpathSync(cur)
  // The installed release shipped one more procedure for Codex than the next one will.
  mkdirSync(join(old, 'skills', 'zz-old-procedure'), { recursive: true })
  writeFileSync(join(old, 'skills', 'zz-old-procedure', 'SKILL.md'), '---\nname: zz-old-procedure\ndescription: Use when testing.\n---\n')
  const installer = join(old, 'bin', 'agent-collab-kit-install')
  writeFileSync(installer, readFileSync(installer, 'utf8').replace("const CODEX_TEAM_SKILLS = ['orchestration',", "const CODEX_TEAM_SKILLS = ['zz-old-procedure', 'orchestration',"))
  commitChange(source, 'rules/orchestration.md', 'rule v2\n')
  assert.equal(W.run(['--source', source, '--skip-kit-tests']).status, 0)
  const agents = join(W.home, '.codex', 'AGENTS.md')
  assert.doesNotMatch(readFileSync(agents, 'utf8'), /zz-old-procedure/, 'the new release does not list it')
  const back = W.run(['--rollback', '--skip-kit-tests'])
  assert.equal(back.status, 0, back.all)
  assert.match(readFileSync(agents, 'utf8'), /skills[\\/]zz-old-procedure[\\/]SKILL\.md/, 'after the rollback the old release\'s procedure is listed again')
})

test('rollback rebuilds Codex\'s index for the release it goes to', () => {
  const W = makeWorld('transition-codex-rollback')
  const source = makeSource('transition-codex-rollback')
  assert.equal(W.run(['--source', source, '--skip-kit-tests']).status, 0)
  const cur = join(W.home, '.agent-collab-kit', 'current')
  const rule = join(cur, 'rules', 'development.md')
  // Make the installed release look like one from before rules/development.md existed.
  rmSync(join(realpathSync(cur), 'rules', 'development.md'))
  commitChange(source, 'rules/orchestration.md', 'rule v2\n')
  assert.equal(W.run(['--source', source, '--skip-kit-tests']).status, 0)
  const agents = join(W.home, '.codex', 'AGENTS.md')
  assert.ok(readFileSync(agents, 'utf8').includes(rule), 'the new release lists it')
  const back = W.run(['--rollback', '--skip-kit-tests'])
  assert.equal(back.status, 0, back.all)
  assert.ok(!readFileSync(agents, 'utf8').includes(rule), 'after the rollback the index no longer names a file the release lacks')
})
