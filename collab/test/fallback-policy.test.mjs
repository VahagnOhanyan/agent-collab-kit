// fallback_policy — a model pinned with "stop" has no fall-back: the registry refuses a preview model with neither a
// fallback nor that policy, an unknown policy and "stop" beside a fallback; the journal refuses a delegation recorded
// as a fall-back from such a model. No model of the shipped catalog carries the policy today (MiniMax, the one that
// did, left on 16.11.2026), so the rule is held here on a fixture model.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addDelegation, stoppedFallback } from '../src/domain/delegations.mjs'
import { loadConfigFrom, validateRegistry } from '../src/registry.mjs'
import { apis, sandbox } from './helpers.mjs'

// Its own vendor: a registry holds one model per vendor and level.
const VENDOR = { agent: 'codex', catalog_file: null, verified: 'unverified', note: 'A vendor of the test only.' }
const PREVIEW = { ref: 'fixture-preview', id: 'fixture-preview-1', vendor: 'fixture', agent: 'codex', level: 'L1', max_level: 'L1', maturity: 'preview', verified: 'unverified', fallback: null, fallback_policy: 'stop', note: 'A pinned preview route for the test.' }

test('preview requires a real fallback or an explicit stop policy; stop and a fallback do not go together', () => {
  const copy = structuredClone(loadConfigFrom())
  copy.models.vendors.fixture = structuredClone(VENDOR)
  copy.models.models.push(structuredClone(PREVIEW))
  assert.deepEqual(validateRegistry(copy).problems, [], 'a pinned preview with "stop" is valid')
  const model = copy.models.models.find((m) => m.ref === 'fixture-preview')
  delete model.fallback_policy
  assert.ok(validateRegistry(copy).problems.some((p) => p.includes('preview with no fallback')))
  model.fallback_policy = 'automatic'
  assert.ok(validateRegistry(copy).problems.some((p) => p.includes('unsupported fallback_policy')))
  model.fallback_policy = 'stop'
  model.fallback = 'terra'
  assert.ok(validateRegistry(copy).problems.some((p) => p.includes('cannot combine fallback_policy')))
})

test('a fall-back from a "stop" model is refused, from any other it is not', () => {
  const config = structuredClone(loadConfigFrom())
  config.models.vendors.fixture = structuredClone(VENDOR)
  config.models.models.push(structuredClone(PREVIEW))
  assert.equal(stoppedFallback(config, 'fixture-preview'), 'fixture-preview')
  assert.equal(stoppedFallback(config, 'terra'), null)
  assert.equal(stoppedFallback(config, null), null)
})

test('the journal refuses a delegation recorded as a fall-back from a "stop" model, before anything is written', () => {
  const config = structuredClone(loadConfigFrom())
  config.models.vendors.fixture = structuredClone(VENDOR)
  config.models.models.push(structuredClone(PREVIEW))
  // A store that fails on any use: the refusal must come first.
  const tx = new Proxy({}, { get: () => { throw new Error('the store was touched') } })
  assert.throws(
    () => addDelegation({ config, agentId: 'claude', tx }, { task_id: 't1', to: 'implementer', model: 'terra', purpose: 'Bounded implementation after the pinned route failed.', fallback_from: 'fixture-preview' }),
    (e) => e.code === 'INVALID_INPUT' && /fallback_policy "stop"/.test(e.message)
  )
})

// The model registry is machine-level (a copy in a config directory is ignored), so the journal is shown here on the
// shipped catalog: a fall-back between models without the policy is recorded.
test('the journal records a fall-back between models without the policy', async () => {
  const sbx = sandbox()
  const { claude } = apis(sbx)
  try {
    const task = await claude.createTask({ title: 'Bounded work', action: 'edit a file' })
    await claude.claimTask({ task_id: task.id })
    assert.ok(await claude.addDelegation({ task_id: task.id, to: 'implementer', model: 'sol', purpose: 'Bounded implementation on the next model.', fallback_from: 'terra' }))
  } finally {
    sbx.cleanup()
  }
})
