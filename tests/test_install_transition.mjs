// Moving an installed kit to a release that ships less (docs/plans/2026-11-16-kit-slim.md, stage 1):
// retired hooks lose their registrations, retired copies are removed only while they are ours as installed,
// a rollback rebuilds Codex's index for the release it goes to, and the launcher lets a retired hook's call through.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { setup, lib, NODE, KIT, makeSource, commitChange, makeWorld } from './helpers/install-world.mjs'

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
  const manifestFile = W.kit('posix-copies.json')
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
  // Two copies an earlier release shipped: same content as a live skill, so the recorded hash is the live one's.
  for (const name of ['zz-retired', 'zz-retired-changed']) {
    cpSync(join(skills, 'handoff'), join(skills, name), { recursive: true })
    manifest[join(skills, name)] = manifest[join(skills, 'handoff')]
  }
  writeFileSync(join(skills, 'zz-retired-changed', 'SKILL.md'), 'edited by the person\n')
  manifest[join(W.home, '.claude', 'rules', 'zz-gone.md')] = 'deadbeef' // recorded, already deleted by hand
  writeFileSync(manifestFile, JSON.stringify(manifest))

  const dry = W.run(['--source', source, '--skip-kit-tests', '--dry-run'])
  assert.equal(dry.status, 0, dry.all)
  assert.match(dry.stdout, /remove .*zz-retired \(no longer shipped\)/)
  assert.ok(existsSync(join(skills, 'zz-retired')), 'a dry run removes nothing')

  commitChange(source, 'rules/orchestration.md', 'rule v2\n')
  const r = W.run(['--source', source, '--skip-kit-tests'])
  assert.equal(r.status, 0, r.all)
  assert.ok(!existsSync(join(skills, 'zz-retired')), 'ours as installed: removed')
  assert.equal(readFileSync(join(skills, 'zz-retired-changed', 'SKILL.md'), 'utf8'), 'edited by the person\n', 'changed: left')
  assert.match(r.stdout, /left .*zz-retired-changed: no longer shipped, but changed/)
  assert.ok(existsSync(join(skills, 'my-own-skill', 'SKILL.md')), 'a skill the installer never wrote is not looked at')
  assert.ok(existsSync(join(skills, 'handoff', 'SKILL.md')), 'live copies stay')
  const after = JSON.parse(readFileSync(manifestFile, 'utf8'))
  for (const key of Object.keys(after)) assert.doesNotMatch(key, /zz-/, `${key} is out of the manifest`)

  const again = W.run(['--source', source, '--skip-kit-tests'])
  assert.equal(again.status, 0, again.all)
  assert.doesNotMatch(again.stdout, /zz-retired/, 'a second run has nothing to say about them')
})

test('a link an older install made through current to something no longer shipped is removed; a link elsewhere stays', () => {
  const W = makeWorld('transition-links')
  const source = makeSource('transition-links')
  assert.equal(W.run(['--source', source, '--skip-kit-tests']).status, 0)
  const cur = join(W.home, '.agent-collab-kit', 'current')
  const skills = join(W.home, '.claude', 'skills')
  // Before skills became copies, an install linked them; this one names a skill the kit no longer ships.
  symlinkSync(join(cur, 'skills', 'feature-gone'), join(skills, 'feature-gone'))
  symlinkSync(join(cur, 'skills', 'handoff'), join(W.home, '.claude', 'agents', 'zz-old-agent.md'))
  mkdirSync(join(W.home, 'elsewhere'), { recursive: true })
  symlinkSync(join(W.home, 'elsewhere'), join(skills, 'my-link'))

  const r = W.run(['--source', source, '--skip-kit-tests'])
  assert.equal(r.status, 0, r.all)
  assert.match(r.stdout, /removed link .*feature-gone -> .*no longer shipped/)
  for (const p of [join(skills, 'feature-gone'), join(W.home, '.claude', 'agents', 'zz-old-agent.md')]) assert.ok(!lstatOrNull(p), `${p} is gone`)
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

test('old release → new → install again → rollback → install: copies, hooks and the person\'s files follow the release each time', () => {
  const W = makeWorld('transition-chain')
  const second = join(W.home, '.claude-account-2')
  mkdirSync(second, { recursive: true })
  const source = makeSource('transition-chain')
  const flags = ['--source', source, '--skip-kit-tests', '--claude-config-dir', second]
  assert.equal(W.run(flags).status, 0)
  const cur = join(W.home, '.agent-collab-kit', 'current')
  const oldRelease = realpathSync(cur)
  const oldSha = oldRelease.split('/').pop()
  const dirs = [join(W.home, '.claude'), second]
  const manifestFile = W.kit('posix-copies.json')

  // Make the installed release the "old" one: it shipped zz-old (and its install copied it everywhere), it did not
  // ship parallel, it had the retired hooks' modules. The person has a hook and a skill of their own.
  cpSync(join(oldRelease, 'skills', 'handoff'), join(oldRelease, 'skills', 'zz-old'), { recursive: true })
  for (const name of lib.RETIRED_HOOKS) writeFileSync(join(oldRelease, 'hooks', `${name}.mjs`), '// old\n')
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
  const record = JSON.parse(readFileSync(W.kit('release-copies', `${oldSha}.json`), 'utf8')).filter((x) => x.rel !== 'skills/parallel')
  for (const dir of dirs) {
    cpSync(join(dir, 'skills', 'handoff'), join(dir, 'skills', 'zz-old'), { recursive: true })
    manifest[join(dir, 'skills', 'zz-old')] = manifest[join(dir, 'skills', 'handoff')]
    record.push({ dest: join(dir, 'skills', 'zz-old'), rel: 'skills/zz-old', kind: 'dir' })
    rmSync(join(dir, 'skills', 'parallel'), { recursive: true })
    delete manifest[join(dir, 'skills', 'parallel')]
    const settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
    settings.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-hook' }] })
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings))
    mkdirSync(join(dir, 'skills', 'my-own-skill'), { recursive: true })
    writeFileSync(join(dir, 'skills', 'my-own-skill', 'SKILL.md'), 'mine\n')
  }
  writeFileSync(manifestFile, JSON.stringify(manifest))
  writeFileSync(W.kit('release-copies', `${oldSha}.json`), JSON.stringify(record))

  const commands = (dir) => Object.values(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).hooks).flat().flatMap((g) => g.hooks.map((h) => h.command))
  const has = (dir, skill) => existsSync(join(dir, 'skills', skill, 'SKILL.md'))
  const checkNew = (label) => {
    for (const dir of dirs) {
      assert.ok(!has(dir, 'zz-old'), `${label} ${dir}: zz-old is gone`)
      assert.ok(has(dir, 'parallel'), `${label} ${dir}: parallel is there`)
      for (const name of lib.RETIRED_HOOKS) assert.ok(!commands(dir).some((c) => c.endsWith(` ${name}`)), `${label} ${dir}: ${name} is not registered`)
    }
  }
  const checkPerson = (label) => {
    for (const dir of dirs) {
      assert.ok(commands(dir).includes('my-own-hook'), `${label} ${dir}: the person's hook stays`)
      assert.equal(readFileSync(join(dir, 'skills', 'my-own-skill', 'SKILL.md'), 'utf8'), 'mine\n', `${label} ${dir}: the person's skill stays`)
    }
    assert.deepEqual(brokenLinks(), [], `${label}: no dangling link`)
  }
  const brokenLinks = () => {
    const out = []
    for (const dir of dirs) for (const sub of ['skills', 'agents', 'rules']) {
      const d = join(dir, sub)
      if (!existsSync(d)) continue
      for (const name of readdirSync(d)) {
        const p = join(d, name)
        if (lstatSync(p).isSymbolicLink() && !existsSync(p)) out.push(p)
      }
    }
    return out
  }

  commitChange(source, 'rules/orchestration.md', 'rule v2\n')
  const up = W.run(flags)
  assert.equal(up.status, 0, up.all)
  checkNew('new')
  checkPerson('new')

  const same = W.run(flags)
  assert.equal(same.status, 0, same.all)
  checkNew('reinstall')
  checkPerson('reinstall')

  const back = W.run(['--rollback', '--skip-kit-tests'])
  assert.equal(back.status, 0, back.all)
  assert.equal(realpathSync(cur), oldRelease)
  for (const dir of dirs) {
    assert.ok(has(dir, 'zz-old'), `rollback ${dir}: the old release's skill is back`)
    assert.ok(!has(dir, 'parallel'), `rollback ${dir}: the newer skill the old release lacks is removed`)
    assert.ok(commands(dir).some((c) => c.endsWith(' model-guard')), `rollback ${dir}: the old release's hooks are back`)
  }
  checkPerson('rollback')

  const forward = W.run(flags)
  assert.equal(forward.status, 0, forward.all)
  checkNew('install after rollback')
  checkPerson('install after rollback')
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
