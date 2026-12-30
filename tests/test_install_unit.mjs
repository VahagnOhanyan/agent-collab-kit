// Pure functions of bin/agent-collab-kit-install: no install runs here.
//
// Shared world and fakes: tests/helpers/install-world.mjs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { setup, lib } from './helpers/install-world.mjs'

const world = setup()

// ── unit: pure functions ───────────────────────────────────────────────────

test('TAP verdict: requires exit 0, tests > 0, and zero fail/skipped/cancelled', () => {
  const tap = (o) => `TAP version 13\n1..3\n# tests ${o.tests}\n# suites 0\n# pass ${o.pass}\n# fail ${o.fail}\n# cancelled ${o.cancelled}\n# skipped ${o.skipped}\n# todo 0\n`
  const green = { tests: 3, pass: 3, fail: 0, cancelled: 0, skipped: 0 }
  assert.equal(lib.tapVerdict({ status: 0, stdout: tap(green) }).ok, true)
  assert.equal(lib.tapVerdict({ status: 1, stdout: tap(green) }).ok, false)
  assert.match(lib.tapVerdict({ status: 0, stdout: tap({ ...green, pass: 2, skipped: 1 }) }).problems.join(), /# skipped 1/)
  assert.match(lib.tapVerdict({ status: 0, stdout: tap({ ...green, cancelled: 1 }) }).problems.join(), /# cancelled 1/)
  assert.match(lib.tapVerdict({ status: 0, stdout: tap({ ...green, tests: 0, pass: 0 }) }).problems.join(), /nothing ran/)
  assert.equal(lib.tapVerdict({ status: 0, stdout: 'ok 1 - x\n' }).ok, false)
  // indented subtest summaries do not count, only the top-level one
  assert.equal(lib.tapVerdict({ status: 0, stdout: `    # skipped 0\n${tap({ ...green, skipped: 2 })}` }).ok, false)
  // a skip that names its platform is allowed and listed; one without that reason still fails the verdict
  const platformSkip = 'ok 1 - links # SKIP platform: no file symlinks here\n'
  const allowed = lib.tapVerdict({ status: 0, stdout: platformSkip + tap({ ...green, pass: 2, skipped: 1 }) })
  assert.equal(allowed.ok, true, allowed.problems.join())
  assert.deepEqual(allowed.platformSkips, [{ name: 'links', reason: 'platform: no file symlinks here' }])
  const bare = lib.tapVerdict({ status: 0, stdout: 'ok 1 - links # SKIP\n' + tap({ ...green, pass: 2, skipped: 1 }) })
  assert.match(bare.problems.join(), /without a "platform:" reason/)
})

test('Codex TOML rewrite: replaces only the collab section, bytes elsewhere untouched', () => {
  const block = lib.codexBlock('/h/.agent-collab-kit/current/collab/src/mcp/server.mjs', '/opt/homebrew/bin/node')
  assert.equal(block[2], 'command = "/opt/homebrew/bin/node"')
  const head = '# top — comment\r\nmodel = "gpt-5"\r\n\r\n'
  const old = '[mcp_servers.collab]\r\n# old comment\r\ncommand = "node"\r\nargs = [\r\n  "/old/server.mjs",\r\n]\r\n\r\n[mcp_servers.collab.env]\r\nCOLLAB_AGENT_ID = "codex"\r\n'
  const tailText = '\r\n# belongs to the next table\r\n[mcp_servers.other]\r\ndescription = """\r\n[mcp_servers.collab]\r\n"""\r\n\r\n[mcp_servers.collab_extra]\r\ncommand = "x"'
  const r = lib.rewriteCodexToml(head + old + tailText, block)
  assert.equal(r.changed, true)
  assert.equal(r.text, head + block.join('\r\n') + '\r\n' + tailText)
  assert.equal(lib.rewriteCodexToml(r.text, block).changed, false, 'second pass is a no-op')

  // append: keeps a missing trailing newline's line intact and adds one blank line
  assert.equal(lib.rewriteCodexToml('a = 1', block).text, `a = 1\n\n${block.join('\n')}\n`)
  assert.equal(lib.rewriteCodexToml('a = 1\n\n', block).text, `a = 1\n\n${block.join('\n')}\n`)
  assert.equal(lib.rewriteCodexToml('', block).text, `${block.join('\n')}\n`)

  // definitions the scanner will not rewrite
  assert.throws(() => lib.rewriteCodexToml('[mcp_servers]\ncollab = { command = "node" }\n', block), /defined by the key "collab"/)
  assert.throws(() => lib.rewriteCodexToml('mcp_servers.collab.command = "node"\n', block), /defined by the key/)
  assert.throws(() => lib.rewriteCodexToml('[mcp_servers.collab]\n[x]\n[mcp_servers.collab]\n', block), /second/)
  assert.throws(() => lib.rewriteCodexToml('[mcp_servers.collab.env]\nA = "b"\n', block), /not directly under/)
})

test('claude mcp get parser: real Claude Code 2.x text format', () => {
  const text = [
    'collab:',
    '  Scope: User config (available in all your projects)',
    '  Status: [32m✓[39m Connected',
    '  Type: stdio',
    '  Command: node',
    '  Args: /Users/x/.agent-collab-kit/current/collab/src/mcp/server.mjs',
    '  Environment:',
    '    COLLAB_AGENT_ID=claude',
    '',
    'To remove this server, run: claude mcp remove "collab" -s user'
  ].join('\n')
  const reg = lib.parseClaudeGet({ status: 0, stdout: text, stderr: '' })
  assert.deepEqual(
    { scope: reg.scope, type: reg.type, command: reg.command, args: reg.args, env: reg.env },
    { scope: 'user', type: 'stdio', command: 'node', args: '/Users/x/.agent-collab-kit/current/collab/src/mcp/server.mjs', env: { COLLAB_AGENT_ID: 'claude' } }
  )
  assert.deepEqual(lib.parseClaudeGet({ status: 1, stdout: '', stderr: 'No MCP server found with name: collab' }), { found: false })
  assert.throws(() => lib.parseClaudeGet({ status: 1, stdout: 'boom', stderr: '' }), /could not interpret/)
})

test('claude mcp get parser: formats captured from Claude Code 2.1.270; the exit code is never used', () => {
  const demo = [
    'demo:',
    '  Scope: Project config (shared via .mcp.json)',
    '  Status: ✔ Connected',
    '  Type: stdio',
    '  Command: node',
    '  Args: backend/mcp/server.js',
    '  Environment:',
    '    DEMO_API_BASE_URL=${DEMO_API_BASE_URL}',
    '    DEMO_SEED_TOKEN=<value>',
    '    DEMO_AS_USER=${DEMO_AS_USER}',
    '',
    'To remove this server, run: claude mcp remove demo -s project'
  ].join('\n')
  const reg = lib.parseClaudeGet({ status: 0, stdout: demo, stderr: '' }, 'demo')
  assert.equal(reg.found, true)
  assert.equal(reg.scopeLabel, 'Project config (shared via .mcp.json)')
  assert.notEqual(reg.scope, 'user')
  assert.equal(reg.command, 'node')
  assert.equal(reg.args, 'backend/mcp/server.js')
  assert.deepEqual(reg.env, { DEMO_API_BASE_URL: '${DEMO_API_BASE_URL}', DEMO_SEED_TOKEN: '<value>', DEMO_AS_USER: '${DEMO_AS_USER}' })
  assert.deepEqual(lib.parseClaudeGet({ status: 1, stdout: demo, stderr: '' }, 'demo'), reg, 'same text, other exit code: same result')

  const notFound = 'No MCP server named "collab". Configured servers: claude.ai Google Drive\n'
  assert.deepEqual(lib.parseClaudeGet({ status: 0, stdout: notFound, stderr: '' }), { found: false })
  assert.throws(() => lib.parseClaudeGet({ status: 0, stdout: demo, stderr: '' }), /could not interpret/, 'another server is not "not found"')

  const userish = demo.replace('demo:', 'collab:').replace('Project config (shared via .mcp.json)', 'user config (some future wording)')
  assert.equal(lib.parseClaudeGet({ status: 0, stdout: userish, stderr: '' }).scope, 'user')
})

test('a word of a Windows command line: a path with a space stays one word, a quote is refused', () => {
  assert.equal(lib.cmdWord('C:\\Program Files\\nodejs\\node.exe'), '"C:\\Program Files\\nodejs\\node.exe"')
  assert.equal(lib.cmdWord('C:\\Users\\x\\server.mjs'), 'C:\\Users\\x\\server.mjs')
  assert.equal(lib.cmdWord('COLLAB_AGENT_ID=claude'), 'COLLAB_AGENT_ID=claude')
  assert.equal(lib.cmdWord('a&b'), '"a&b"')
  assert.equal(lib.cmdWord('C:\\my dir\\'), '"C:\\my dir\\\\"', 'the closing quote is not escaped by the path')
  assert.throws(() => lib.cmdWord('a" & del x'), /cannot pass/)
  assert.throws(() => lib.cmdWord('C:\\%TEMP%\\x'), /cannot pass/, 'cmd.exe expands it inside quotes too')
  assert.equal(lib.cmdWord('100%'), '"100%"')
})

test('Git for Windows is found for everybody and for one user', () => {
  const found = lib.windowsGitCandidates({ ProgramFiles: 'D:\\Programs', LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' })
  for (const git of ['D:\\Programs\\Git\\bin\\git.exe', 'C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Users\\x\\AppData\\Local\\Programs\\Git\\bin\\git.exe']) assert.ok(found.includes(git), git)
})

test('a CLI gets its arguments whole: a program as they are, a .cmd shim through cmd.exe', () => {
  const windows = process.platform === 'win32'
  const dir = join(mkdtempSync(join(tmpdir(), 'kit-cli-')), 'with space')
  try {
    mkdirSync(dir)
    const script = join(dir, 'argv.cjs')
    writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)))\n')
    const shim = join(dir, windows ? 'tool.cmd' : 'tool')
    writeFileSync(shim, windows ? `@"${process.execPath}" "%~dp0argv.cjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 })
    const words = ['C:\\Program Files\\nodejs\\node.exe', 'a&b', 'KEY=v', 'C:\\my dir\\']
    const url = 'https://example.invalid/mcp%20test%20server'
    const run = (bin, args) => {
      const r = lib.spawnCli(bin, args, { encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr || r.error?.message)
      return JSON.parse(r.stdout)
    }
    assert.deepEqual(run(process.execPath, [script, ...words, url]), [...words, url])
    assert.deepEqual(run(shim, words), words)
  } finally {
    rmSync(dirname(dir), { recursive: true, force: true })
  }
})

test('node for registrations: stable candidate path as-is, else realpath of the PATH node with a warning', () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent-collab-kit-node-')))
  try {
    const cellar = join(dir, 'Cellar', 'node@20', '20.19.6', 'bin')
    mkdirSync(cellar, { recursive: true })
    const name = process.platform === 'win32' ? 'node.exe' : 'node'
    const real = join(cellar, name)
    writeFileSync(real, '#!/bin/sh\n', { mode: 0o755 })
    const brewBin = join(dir, 'brew-bin')
    mkdirSync(brewBin)
    symlinkSync(real, join(brewBin, name))
    const missing = join(dir, 'missing', 'node')

    assert.deepEqual(lib.resolveNode({ candidates: [missing, join(brewBin, name)], pathEnv: '' }), { path: join(brewBin, name), warning: null })
    const viaPath = lib.resolveNode({ candidates: [missing], pathEnv: `relative/dir${delimiter}${join(dir, 'empty')}${delimiter}${brewBin}` })
    assert.equal(viaPath.path, real)
    assert.match(viaPath.warning, /resolved from PATH.*may break when Node is upgraded/)
    assert.throws(() => lib.resolveNode({ candidates: [missing], pathEnv: join(dir, 'empty') }), /no node found/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('tool set comparison is exact: same names, same count', () => {
  assert.deepEqual(lib.compareToolNames(['a', 'b'], ['b', 'a']), [])
  assert.match(lib.compareToolNames(['a', 'b'], ['a']).join('; '), /1 tools listed, tools\.mjs defines 2; missing: b/)
  assert.match(lib.compareToolNames(['a'], ['a', 'c']).join('; '), /not in tools\.mjs: c/)
  assert.match(lib.compareToolNames(['a', 'b'], ['a', 'a']).join('; '), /listed twice: a/)
  assert.notDeepEqual(lib.compareToolNames([], []), [])
})

// The Windows link branch cannot be exercised end to end here, but its
// plan-time/apply-time split can be: planning runs BEFORE `current` is
// switched, so a file entry's source may not exist yet — on a first install
// (no `current`) or on an upgrade from a release older than the entry
// (rules/orchestration.md, 2026-09-17). It used to readFileSync at plan time
// and refuse the whole install with ENOENT.
test('Windows file links: a source missing at plan time defers to apply, and a release without it keeps the installed copy', () => {
  const home = join(world.base, 'winplan-home')
  const release = join(home, '.agent-collab-kit', 'current')
  for (const rel of ['agents/implementer.md', 'agents/verifier.md', 'skills/codex-review/SKILL.md', 'skills/ui-review/SKILL.md', 'bin/collab']) {
    mkdirSync(join(release, dirname(rel)), { recursive: true })
    writeFileSync(join(release, rel), `${rel}\n`)
  }
  const ctx = {
    home,
    bindir: join(home, 'bin'),
    kitDir: join(home, '.agent-collab-kit'),
    kitDirReal: join(home, '.agent-collab-kit'),
    currentPath: release
  }
  mkdirSync(ctx.bindir, { recursive: true })

  // No rules/ in this release: planning must not throw, and must not guess.
  const plan = lib.planLinksWindows(ctx)
  const rule = plan.find((item) => item.rel === 'rules/orchestration.md')
  assert.equal(rule.action, 'create')
  assert.equal(rule.content, null, 'the content read is deferred, not performed at plan time')

  // Apply with the release still missing it: the installed copy (none here) is
  // left alone and the run survives.
  let changes = []
  lib.applyLinksWindows(ctx, plan, new lib.Journal(), changes)
  const dest = join(home, '.claude', 'rules', 'orchestration.md')
  assert.equal(existsSync(dest), false)
  assert.ok(changes.some((c) => /kept .*orchestration\.md as it is/.test(c)), changes.join('\n'))
  assert.equal(readFileSync(join(home, '.claude', 'agents', 'verifier.md'), 'utf8'), 'agents/verifier.md\n')

  // The same plan, once the switched-to release does carry the rule.
  mkdirSync(join(release, 'rules'), { recursive: true })
  writeFileSync(join(release, 'rules', 'orchestration.md'), 'rule v2\n')
  changes = []
  lib.applyLinksWindows(ctx, lib.planLinksWindows(ctx), new lib.Journal(), changes)
  assert.equal(readFileSync(dest, 'utf8'), 'rule v2\n')
  const manifest = JSON.parse(readFileSync(join(ctx.kitDir, 'windows-links.json'), 'utf8'))
  assert.ok(manifest[dest], 'ownership is recorded, so the next run does not call it foreign')

  // The ordinary upgrade, in the order the installer really runs it: the plan
  // is computed while `current` still points at the release being LEFT, the
  // switch happens, and only then is the copy applied. Reading the source at
  // plan time would copy the old release's bytes and leave the destination a
  // release behind.
  const planned = lib.planLinksWindows(ctx)
  writeFileSync(join(release, 'rules', 'orchestration.md'), 'rule v3\n')
  writeFileSync(join(release, 'agents', 'verifier.md'), 'verifier v3\n')
  changes = []
  lib.applyLinksWindows(ctx, planned, new lib.Journal(), changes)
  assert.equal(readFileSync(dest, 'utf8'), 'rule v3\n', 'the copy comes from the release being installed')
  assert.equal(readFileSync(join(home, '.claude', 'agents', 'verifier.md'), 'utf8'), 'verifier v3\n')
})

test('Codex hooks: an earlier install\'s codex-guard is removed (the python one too); the person\'s hooks stay', () => {
  const cur = '/Users/x/.agent-collab-kit/current'
  const theirs = { type: 'command', command: 'my-own-check.sh' }
  const guard = { type: 'command', command: `"/opt/node/bin/node" "${cur}/bin/agent-collab-kit-hook" codex-guard`, timeout: 30 }
  const python = { type: 'command', command: '/usr/bin/python3 "$HOME/.agent-collab-kit/current/hooks/codex-guard.py"' }
  const existing = { other: 1, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [theirs] }, { matcher: '^(Bash|apply_patch)$', hooks: [guard] }, { matcher: 'x', hooks: [python, theirs] }], Stop: [{ hooks: [theirs] }] } }
  const once = lib.mergeCodexHooks(existing, cur)
  assert.deepEqual(lib.mergeCodexHooks(once, cur), once, 'idempotent')
  assert.equal(once.other, 1)
  assert.deepEqual(once.hooks.Stop, existing.hooks.Stop)
  assert.deepEqual(once.hooks.PreToolUse, [{ matcher: 'Bash', hooks: [theirs] }, { matcher: 'x', hooks: [theirs] }])
  assert.ok(!JSON.stringify(once).includes('codex-guard'))
})

test('Claude settings: plan-gate, claim-guard, stash-guard, push-gate, post-edit and session-start added once; retired hooks removed on every event; other hooks stay', () => {
  const node = '/opt/node/bin/node'
  const cur = '/Users/x/.agent-collab-kit/current'
  const gate = lib.claudeHookCommand(node, cur, 'plan-gate')
  const push = lib.claudeHookCommand(node, cur, 'push-gate')
  assert.equal(gate, `"/opt/node/bin/node" "${join(cur, 'bin', 'agent-collab-kit-hook')}" plan-gate`)
  assert.deepEqual([...lib.RETIRED_HOOKS].sort(), ['codex-guard', 'context-watch', 'idle-watch', 'model-guard'])
  const theirs = { type: 'command', command: 'push-gate.py', timeout: 180 }
  const old = (name) => ({ type: 'command', command: lib.claudeHookCommand('/old/node', cur, name), timeout: 10 })
  const existing = {
    permissions: { allow: ['Bash(ls)'] },
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [theirs] },
        { matcher: 'Agent', hooks: [{ type: 'command', command: '/usr/bin/python3 "$HOME/.agent-collab-kit/current/hooks/model-guard.py" || exit 2', timeout: 10 }] },
        { matcher: 'Agent', hooks: [old('model-guard')] }
      ],
      PostToolUse: [{ matcher: '.*', hooks: [old('context-watch')] }, { matcher: 'Bash|Agent|Task', hooks: [old('idle-watch'), theirs] }],
      UserPromptSubmit: [{ hooks: [old('context-watch')] }],
      Stop: [{ hooks: [old('idle-watch')] }, { hooks: [theirs] }],
      SessionStart: [{ hooks: [theirs] }]
    }
  }
  const once = lib.mergeClaudeHooks(existing, node, cur)
  assert.deepEqual(lib.mergeClaudeHooks(once, node, cur), once, 'idempotent')
  assert.deepEqual(once.permissions, existing.permissions)
  for (const name of lib.RETIRED_HOOKS) assert.ok(!JSON.stringify(once).includes(name), `${name} is gone`)
  const post = lib.claudeHookCommand(node, cur, 'post-edit')
  const start = lib.claudeHookCommand(node, cur, 'session-start')
  assert.deepEqual(once.hooks.SessionStart, [...existing.hooks.SessionStart, { hooks: [{ type: 'command', command: start, timeout: 15 }] }], 'no matcher on SessionStart; theirs stay')
  assert.deepEqual(once.hooks.PostToolUse, [
    { matcher: 'Bash|Agent|Task', hooks: [theirs] },
    { matcher: 'Edit|Write|MultiEdit', hooks: [{ type: 'command', command: post, timeout: 60 }] }
  ], 'a person\'s hook sharing a group with a retired one stays')
  assert.deepEqual(once.hooks.Stop, [{ hooks: [theirs] }])
  assert.deepEqual(once.hooks.UserPromptSubmit, [])
  assert.deepEqual(once.hooks.PreToolUse, [
    { matcher: 'Bash', hooks: [theirs] },
    { matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: gate, timeout: 15 }] },
    { matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: lib.claudeHookCommand(node, cur, 'claim-guard'), timeout: 15 }] },
    { matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: lib.claudeHookCommand(node, cur, 'stash-guard'), timeout: 15 }] },
    { matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: push, timeout: 180 }] }
  ])
  assert.doesNotMatch(gate + push, /exit 2/, 'not a boundary: a broken launch must not block every call')
  const project = { type: 'command', command: '"$(git rev-parse --show-toplevel)"/scripts/claude-hooks/plan-gate.py' }
  const wrapper = { type: 'command', command: `my-wrapper "${cur}/bin/agent-collab-kit-hook" idle-watch --extra` }
  const kept = lib.mergeClaudeHooks({ hooks: { PreToolUse: [{ matcher: 'Edit|Write', hooks: [project] }], Stop: [{ hooks: [wrapper] }] } }, node, cur)
  assert.equal(kept.hooks.PreToolUse.length, 5, 'a project\'s own plan-gate script is not taken for ours')
  assert.deepEqual(kept.hooks.Stop, [{ hooks: [wrapper] }], 'a wrapper that merely mentions a retired hook is the person\'s')
})

test('Claude settings: a wrapper that merely mentions the launcher is not ours; our entry is replaced in place, keeping the order', () => {
  const cur = '/Users/x/.agent-collab-kit/current'
  const wrapper = { type: 'command', command: `my-wrapper "${cur}/bin/agent-collab-kit-hook" push-gate --extra` }
  const oldPush = { type: 'command', command: lib.claudeHookCommand('/old/node', cur, 'push-gate'), timeout: 180 }
  const theirs = { type: 'command', command: 'other.sh' }
  const existing = { hooks: { PreToolUse: [
    { matcher: 'Bash', hooks: [oldPush] },
    { matcher: 'Bash', hooks: [theirs] },
    { matcher: 'Bash', hooks: [wrapper] }
  ] } }
  const merged = lib.mergeClaudeHooks(existing, '/new/node', cur)
  const bash = merged.hooks.PreToolUse.filter((g) => /^Bash/.test(g.matcher))
  assert.deepEqual(bash.map((g) => g.hooks[0].command), [
    lib.claudeHookCommand('/new/node', cur, 'push-gate'),
    theirs.command,
    wrapper.command,
    lib.claudeHookCommand('/new/node', cur, 'stash-guard') // not there before: appended as a new Bash group
  ], 'ours stays first where it was; the wrapper survives untouched')
  assert.equal(merged.hooks.PreToolUse.findIndex((g) => g.hooks[0].command === wrapper.command), 2)
})

test('Claude settings: a launcher from another install root is not ours; our entry keeps its place inside a shared group', () => {
  const cur = '/Users/x/.agent-collab-kit/current'
  const foreign = { type: 'command', command: '"/usr/bin/node" "/Users/x/custom/bin/agent-collab-kit-hook" push-gate' }
  const kept = lib.mergeClaudeHooks({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [foreign] }] } }, '/usr/bin/node', cur)
  assert.ok(kept.hooks.PreToolUse.some((g) => g.hooks.some((h) => h.command === foreign.command)), 'foreign launcher survives')

  const oldPush = { type: 'command', command: lib.claudeHookCommand('/old/node', cur, 'push-gate'), timeout: 180 }
  const before = { type: 'command', command: 'before.sh' }
  const after = { type: 'command', command: 'after.sh' }
  const merged = lib.mergeClaudeHooks({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [before, oldPush, after] }] } }, '/new/node', cur)
  const flat = merged.hooks.PreToolUse.filter((g) => /^Bash/.test(g.matcher)).flatMap((g) => g.hooks.map((h) => h.command))
  assert.deepEqual(flat, [before.command, lib.claudeHookCommand('/new/node', cur, 'push-gate'), after.command, lib.claudeHookCommand('/new/node', cur, 'stash-guard')], 'order before, ours, after; the hook that was not there yet is appended')
})

test('the Codex rules block: appended once, replaced in place, never touching the text around it', () => {
  const { replaceManagedBlock, CODEX_RULES_BEGIN: B, CODEX_RULES_END: E } = lib
  const block = (s) => `${B}\n${s}\n${E}\n`
  assert.equal(replaceManagedBlock('', block('v1')), block('v1'))
  const first = replaceManagedBlock('# mine\n', block('v1'))
  assert.equal(first, `# mine\n\n${block('v1')}`)
  const around = `${first}after\n`
  assert.equal(replaceManagedBlock(around, block('v2')), `# mine\n\n${block('v2')}after\n`)
})

// Three layers (28.09.2026): the team layer goes to everyone, a vendor adapter
// only where the vendor is, the personal rule only when its owner wrote one.
test('three layers: the Codex adapter only with Codex, the personal rule only when written', () => {
  const home = join(world.base, 'layers-home')
  const base = {
    home,
    bindir: join(home, 'bin'),
    kitDir: join(home, '.agent-collab-kit'),
    kitDirReal: join(home, '.agent-collab-kit'),
    currentPath: join(home, '.agent-collab-kit', 'current')
  }
  const rels = (ctx) => lib.linkSpecs(ctx).map((s) => s.rel)
  const ADAPTER = ['skills/codex-review', 'skills/ui-review', 'rules/vendor-codex.md']
  const TEAM = ['rules/orchestration.md', 'skills/orchestration', 'skills/development', 'skills/modules', 'skills/parallel', 'skills/ux-guidance', 'skills/ux-critic-review', 'skills/analytics-plan', 'skills/claude-review', 'skills/adversarial-audit', 'skills/handoff', 'skills/vendor-probe', 'skills/verify', 'skills/ui-shot', 'skills/device-run', 'skills/db-migration', 'skills/api-change', 'agents/verifier.md']

  const withoutCodex = rels({ ...base, codexPresent: false })
  for (const rel of ADAPTER) assert.ok(!withoutCodex.includes(rel), `${rel} must not go to a machine without Codex`)
  for (const rel of TEAM) assert.ok(withoutCodex.includes(rel), `${rel} is team layer`)
  const withCodex = rels({ ...base, codexPresent: true })
  for (const rel of ADAPTER) assert.ok(withCodex.includes(rel), `${rel} goes where Codex is`)

  // The Gemini adapter: the review skill and the agy agent without shell or write tools, only where Gemini is.
  const GEMINI = ['skills/gemini-review', 'gemini/agents/readonly-reviewer.md']
  const geminiConfig = join(home, '.gemini', 'config', 'mcp_config.json')
  const withoutGemini = rels({ ...base, geminiConfig, geminiPresent: false })
  for (const rel of GEMINI) assert.ok(!withoutGemini.includes(rel), `${rel} must not go to a machine without Gemini`)
  const geminiSpecs = lib.linkSpecs({ ...base, geminiConfig, geminiPresent: true })
  for (const rel of GEMINI) assert.ok(geminiSpecs.some((s) => s.rel === rel), `${rel} goes where Gemini is`)
  const agent = geminiSpecs.find((s) => s.rel === 'gemini/agents/readonly-reviewer.md')
  assert.equal(agent.dest, join(home, '.gemini', 'config', 'agents', 'readonly-reviewer.md'), 'agy discovers agents in ~/.gemini/config/agents')
  assert.equal(agent.posixCopy, true, 'a copy, like every file a scanner reads')

  const source = join(world.base, 'layers-source')
  mkdirSync(join(source, 'personal', 'rules'), { recursive: true })
  assert.ok(!rels({ ...base, source }).includes('personal/rules/personal.md'), 'no personal file, no personal rule')
  writeFileSync(join(source, 'personal', 'rules', 'personal.md'), 'mine\n')
  const personal = lib.linkSpecs({ ...base, source }).find((s) => s.rel === 'personal/rules/personal.md')
  assert.ok(personal, 'a written personal file is installed')
  assert.equal(personal.dest, join(home, '.claude', 'rules', 'personal.md'))
})
