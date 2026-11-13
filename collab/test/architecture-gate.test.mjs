// Architecture gate: a task whose architectural impact is MEDIUM or HIGH cannot be completed until the design
// bound to it by the design-first protocol (architecture/arch-design.mjs) is done — on both ways into
// `completed`, with needs_review false, and whatever the spec is edited to say afterwards.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { IMPACTS } from '../../architecture/arch-design.mjs'
import { ARCH_IMPACT, archGateProblem } from '../src/domain/architecture.mjs'
import { normaliseSpec } from '../src/domain/spec.mjs'
import { CODES } from '../src/errors.mjs'
import { ARCH_IMPACT as TOOL_ARCH_IMPACT, TOOLS } from '../src/mcp/tools.mjs'
import { apis, homeEnv, sandbox } from './helpers.mjs'

const CONFIG = { models: { levels: { L0: {}, L1: {}, L2: {}, L3: {} } } }
const ENGINE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'architecture', 'arch.mjs')
const refusedByGuard = (e) => e.code === CODES.GUARD_FAILED

test('one vocabulary: the engine, the spec and the MCP schema name the same impacts', () => {
  assert.deepEqual([...ARCH_IMPACT], [...IMPACTS])
  assert.deepEqual(TOOL_ARCH_IMPACT, [...ARCH_IMPACT])
  assert.equal(normaliseSpec(CONFIG, { arch_impact: 'HIGH' }).arch_impact, 'HIGH')
  assert.throws(() => normaliseSpec(CONFIG, { arch_impact: 'SEVERE' }), (e) => e.code === CODES.INVALID_INPUT)
  // The advertised schema accepts the field wherever a spec is taken (create_task; update_task takes no spec over MCP).
  const withSpec = TOOLS.filter((t) => t.inputSchema.properties?.spec)
  assert.ok(withSpec.length >= 1)
  for (const tool of withSpec) assert.deepEqual(tool.inputSchema.properties.spec.properties.arch_impact.enum, TOOL_ARCH_IMPACT, tool.name)
})

test('the gate reads the engine, and the engine outranks the declaration', () => {
  const task = (spec) => ({ id: 'tsk_1', spec })
  const says = (answer) => () => answer
  // Nothing declared and nothing recorded: no gate.
  assert.equal(archGateProblem(task(null), '/x', says({ designs: [] })), null)
  assert.equal(archGateProblem(task({ arch_impact: 'LOW' }), '/x', says({ unavailable: 'not a git checkout' })), null)
  // Declared MEDIUM/HIGH with no design, or with no engine to ask, is refused — not waved through.
  assert.match(archGateProblem(task({ arch_impact: 'HIGH' }), '/x', says({ designs: [] })), /no design of that impact is bound/)
  assert.match(archGateProblem(task({ arch_impact: 'MEDIUM' }), '/x', says({ unavailable: 'boom' })), /could not be read \(boom\)/)
  // A finished LOW design does not answer a HIGH declaration.
  assert.match(archGateProblem(task({ arch_impact: 'HIGH' }), '/x', says({ designs: [{ id: 'd', impact: 'LOW', problem: null }] })), /no design of that impact/)
  // An unfinished design gates its task even when the spec says LOW, or says nothing.
  const open = { designs: [{ id: 'd', impact: 'MEDIUM', problem: 'design d (MEDIUM) is at stage decided' }] }
  assert.match(archGateProblem(task({ arch_impact: 'LOW' }), '/x', says(open)), /not finished: design d/)
  assert.match(archGateProblem(task(null), '/x', says(open)), /not finished/)
  assert.equal(archGateProblem(task({ arch_impact: 'MEDIUM' }), '/x', says({ designs: [{ id: 'd', impact: 'MEDIUM', problem: null }] })), null)
  assert.match(archGateProblem(task({ arch_impact: 'HIGH' }), '/x', says({ designs: [{ id: 'd', impact: 'MEDIUM', problem: null }] })), /no design of that impact/, 'a smaller design does not answer a larger declaration')
  // Where the protocol is in use, "could not ask" is a refusal even for a task that declares nothing.
  assert.match(archGateProblem(task(null), '/x', says({ unavailable: 'corrupt state', in_use: true })), /could not be read \(corrupt state\)/)
})

const text = 'a sentence long enough to count as an answer to this obligation.'
const CONTRACT = {
  responsibilities: text, interfaces: text, dependency_rules: text, data_flow_state: text, concurrency_errors: text, integration: text, tradeoffs_rejected: text, future_changes: text,
  adrs: { not_applicable: 'no recorded decision is touched' },
  fitness: [{ id: 'F1', rule: 'no eval in the backend', kind: 'objective', forbid_import: { from: ['backend/**'], pattern: 'eval\\(' } }]
}

test('MEDIUM, through the real journal: the critic and the guardian are reviews, and completion waits for the bound design', async () => {
  const sbx = sandbox({ git: true })
  const { claude, codex } = apis(sbx)
  const put = (name, data) => {
    const file = join(sbx.base, name)
    writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data))
    return file
  }
  // The engine reads the journal with the journal's own command; the child must not think it is an agent's shell,
  // and must find no machine composition but the built-in one.
  const env = { ...process.env, ...homeEnv(join(sbx.base, 'home')) }
  for (const key of ['COLLAB_AGENT_ID', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID']) delete env[key]
  const run = (...args) => spawnSync(process.execPath, [ENGINE, 'design', ...args, '--json'], { cwd: sbx.root, encoding: 'utf8', env })
  const design = (...args) => {
    const r = run(...args)
    assert.ok(r.status === 0 || r.status === 65, `design ${args.join(' ')}: ${r.stdout}${r.stderr}`)
    return JSON.parse(r.stdout)
  }
  // The lead makes the request the engine printed; a reviewer answers it in the journal.
  const review = async (request, verdict, findings = []) => {
    const asked = await claude.requestReview({ task_id: request.task_id, reviewer_role: request.reviewer_role, slot: request.slot, blocking: request.blocking, instructions: request.instructions })
    assert.equal(asked.routed_to, 'codex')
    await codex.submitReview({ review_id: asked.review.id, verdict, summary: `${verdict} after reading the brief`, findings })
    return asked.review.id
  }
  try {
    const task = await claude.createTask({ title: 'Cross-module change', action: 'edit a file', needs_review: false, spec: { arch_impact: 'MEDIUM' } })
    await claude.claimTask({ task_id: task.id })
    // No design at all.
    await assert.rejects(claude.completeTask({ task_id: task.id, summary: 'done' }), refusedByGuard)
    await assert.rejects(claude.updateTask({ task_id: task.id, status: 'completed' }), refusedByGuard)

    // The machine's own panel settings must not reach the test.
    design('init', '--config', put('architecture.json', { design: { panel: { threshold: 'off', optional: { ux: false, security: false, platform: false } } } }))
    design('classify', 'd1', '--file', put('facts.json', { title: 'cross-module change', files: ['backend/test/x.mjs'], impact: 'MEDIUM' }), '--task', task.id)
    // A design exists and is not finished: lowering the declaration in the same call does not get past it.
    await assert.rejects(claude.updateTask({ task_id: task.id, status: 'completed', spec: { arch_impact: 'LOW' } }), refusedByGuard)
    await assert.rejects(claude.completeTask({ task_id: task.id, summary: 'done' }), (e) => refusedByGuard(e) && /design d1 \(MEDIUM\)/.test(e.message))

    design('record', 'd1', '--role', 'requirements_analyst', '--file', put('req.md', '# R1\n'), '--author', 'anthropic/opus#lead')
    design('decide', 'd1', '--file', put('arch.json', CONTRACT), '--author', 'anthropic/opus#lead')
    // The critic: no review yet → the request to make; a rejection with a proven major → not approved.
    const asked = design('critique', 'd1')
    assert.deepEqual([asked.status, asked.request.slot, asked.request.reviewer_role], ['none', 'challenger', 'code_reviewer'])
    await review(asked.request, 'changes_requested', [{ severity: 'major', note: 'core is reached around its interface', evidence: 'backend/test/x.mjs:1', file: 'backend/test/x.mjs', line: 1 }])
    const rejected = design('critique', 'd1')
    assert.deepEqual([rejected.verdict, rejected.reviewer, rejected.blocking], ['changes_requested', 'codex', 1])
    assert.equal(run('gate', 'd1').status, 65)
    // The revised contract is another contract: the old review is not about it.
    design('decide', 'd1', '--file', put('arch.json', { ...CONTRACT, integration: `${text} Revised after the review.` }), '--author', 'anthropic/opus#lead')
    const second = design('critique', 'd1')
    assert.equal(second.status, 'none')
    await review(second.request, 'approved')
    assert.equal(design('critique', 'd1').verdict, 'approved')
    assert.equal(design('gate', 'd1').passed, true)

    design('slices', 'd1', '--file', put('slices.json', { slices: [{ id: 's1', title: 'x', files: ['backend/test/x.mjs'], acceptance: ['x exists'] }] }))
    writeFileSync(join(sbx.root, 'backend', 'test', 'x.mjs'), 'export const x = 1\n')
    assert.equal(design('slice-check', 'd1', 's1', '--author', 'anthropic/sonnet#impl').verified, true)
    const implementation = design('brief', 'd1', '--role', 'qa_engineer').implementation
    design('record', 'd1', '--role', 'qa_engineer', '--file', put('qa.json', { implementation, acceptance: [{ criterion: 'x exists', result: 'met', evidence: 'ls: 1 file' }] }), '--author', 'anthropic/sonnet#verifier')
    // Approved, sliced, verified — and still not done until the guardian has read the whole change.
    const waits = design('complete', 'd1')
    assert.deepEqual([waits.done, waits.awaiting.status, waits.awaiting.request.slot], [false, 'none', 'architecture'])
    await assert.rejects(claude.completeTask({ task_id: task.id, summary: 'done' }), refusedByGuard)
    await review(waits.awaiting.request, 'approved')
    assert.equal(design('complete', 'd1').done, true)
    // Done is about content: a change after it reopens the gate.
    writeFileSync(join(sbx.root, 'backend', 'test', 'x.mjs'), 'export const x = 2\n')
    await assert.rejects(claude.completeTask({ task_id: task.id, summary: 'done' }), (e) => refusedByGuard(e) && /not verified on what the tree holds now/.test(e.message))
    writeFileSync(join(sbx.root, 'backend', 'test', 'x.mjs'), 'export const x = 1\n')
    assert.equal((await claude.completeTask({ task_id: task.id, summary: 'done' })).status, 'completed')
  } finally {
    sbx.cleanup()
  }
})

test('a task that declares nothing in a repository that never ran the protocol completes as before', async () => {
  const sbx = sandbox({ git: true })
  const { claude } = apis(sbx)
  try {
    const task = await claude.createTask({ title: 'Local change', action: 'edit a file', needs_review: false })
    await claude.claimTask({ task_id: task.id })
    assert.equal((await claude.completeTask({ task_id: task.id, summary: 'done' })).status, 'completed')
  } finally {
    sbx.cleanup()
  }
})
