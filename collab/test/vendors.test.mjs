// Known vendor CLIs found on the machine without an adapter: a PATH lookup against the catalog, with the sentence to
// give that agent. A registered vendor is never named; a missing skill is nothing to report, not a failure.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadBuiltinAgents } from '../src/registry.mjs'
import { unadaptedVendors } from '../src/vendors.mjs'
import { tempDir } from './helpers.mjs'

// The fake vendor CLIs these tests put on PATH are POSIX shell scripts. The reason starts with "platform:" — the
// installer accepts a skipped kit test only when it says so (bin/agent-collab-kit-install, tapVerdict).
const skipWindows = process.platform === 'win32' ? 'platform: the fake vendor CLIs are POSIX shell scripts' : false

// The kit's probe with a candidates list of the test's own: agy (the installer's Gemini client) and an ordinary
// vendor CLI the kit has no adapter for, so the scenarios do not depend on which vendors the kit lists today.
const PROBE_SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'vendor-probe', 'probe.mjs')
function machine() {
  const base = tempDir('collab-vendors-')
  const bin = join(base, 'bin')
  mkdirSync(bin)
  for (const name of ['agy', 'fixture-cli']) {
    writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n')
    chmodSync(join(bin, name), 0o755)
  }
  const skill = join(base, 'vendor-probe')
  mkdirSync(skill)
  copyFileSync(PROBE_SRC, join(skill, 'probe.mjs'))
  writeFileSync(join(skill, 'SKILL.md'), '# probe\n')
  writeFileSync(join(skill, 'candidates.json'), JSON.stringify({ candidates: [{ binary: 'fixture-cli', vendor: 'example' }, { binary: 'agy', vendor: 'google', installer_client: 'gemini' }] }))
  return { base, bin, probeFile: join(skill, 'probe.mjs'), cleanup: () => rmSync(base, { recursive: true, force: true }) }
}

test('a known CLI on PATH that the catalog lacks is named, with the sentence for that agent; a registered one is not', { skip: skipWindows }, async () => {
  const m = machine()
  try {
    const agentsFile = join(m.base, 'agents.json')
    const none = join(m.base, 'no-adapters')
    writeFileSync(agentsFile, JSON.stringify({ agents: [{ id: 'fixture-agent', adapter: { binary: 'fixture-cli' } }] }))
    const found = await unadaptedVendors({ probeFile: m.probeFile, agentsFile, adaptersDir: none, env: { PATH: m.bin } })
    assert.deepEqual(found.map((v) => [v.binary, v.vendor, v.path]), [['agy', 'google', join(m.bin, 'agy')]])
    // fixture-cli unregistered: an ordinary vendor without an adapter gets the reconnaissance sentence.
    writeFileSync(agentsFile, JSON.stringify({ agents: [] }))
    const cli = (await unadaptedVendors({ probeFile: m.probeFile, agentsFile, adaptersDir: none, env: { PATH: m.bin } })).find((v) => v.binary === 'fixture-cli')
    assert.match(cli.phrase, /vendor-probe\/SKILL\.md/)
    assert.match(cli.phrase, /для fixture-cli/)
    assert.match(cli.phrase, /только после моего «да»/)
    assert.equal(cli.advice, null)
  } finally {
    m.cleanup()
  }
})

// agy's MCP settings are the installer's own Gemini client: a machine adapter for it is refused, so the kit must not
// send the owner to reconnaissance that leads nowhere — it says what does work instead.
test('a vendor the installer already connects gets advice, not a reconnaissance sentence', { skip: skipWindows }, async () => {
  const m = machine()
  try {
    const agentsFile = join(m.base, 'agents.json')
    writeFileSync(agentsFile, JSON.stringify({ agents: [] }))
    const agy = (await unadaptedVendors({ probeFile: m.probeFile, agentsFile, adaptersDir: join(m.base, 'no-adapters'), env: { PATH: m.bin } })).find((v) => v.binary === 'agy')
    assert.equal(agy.installer_client, 'gemini')
    assert.equal(agy.phrase, null)
    assert.match(agy.advice, /клиент gemini/)
    assert.match(agy.advice, /встроенный каталог/)
  } finally {
    m.cleanup()
  }
})

test('nothing on PATH, nothing named; no skill in the install, nothing named and no failure', async () => {
  const m = machine()
  try {
    const agentsFile = join(m.base, 'agents.json')
    writeFileSync(agentsFile, JSON.stringify({ agents: [] }))
    assert.deepEqual(await unadaptedVendors({ probeFile: m.probeFile, agentsFile, env: { PATH: join(m.base, 'empty') } }), [])
    assert.deepEqual(await unadaptedVendors({ agentsFile, probeFile: join(m.base, 'no-such', 'probe.mjs'), env: { PATH: m.bin } }), [])
  } finally {
    m.cleanup()
  }
})

test('an adopted vendor joins the catalog the wizard offers and is no longer named as without an adapter', { skip: skipWindows }, async () => {
  const m = machine()
  try {
    rmSync(join(m.bin, 'fixture-cli'))
    writeFileSync(join(m.bin, 'fixture-vendor'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(m.bin, 'fixture-vendor'), 0o755)
    const machineDir = join(m.base, 'machine')
    mkdirSync(join(machineDir, 'adapters'), { recursive: true })
    const adapter = { id: 'fixture-vendor', provider: 'example', binary: 'fixture-vendor', registration: { kind: 'json-file' } }
    // As agent-collab-kit-install --adopt-profile writes it: the file and the owner's approval mark beside it.
    const approved = (name, value) => {
      const file = join(machineDir, 'adapters', name)
      writeFileSync(file, JSON.stringify(value))
      writeFileSync(`${file}.approved`, `${createHash('sha256').update(readFileSync(file)).digest('hex')}\n`)
    }
    approved('fixture-vendor.json', adapter)
    // A built-in id, a file whose name does not match its id, and an adapter without approval are not taken.
    approved('claude.json', { ...adapter, id: 'claude', binary: 'claude' })
    approved('other.json', { ...adapter, id: 'mismatch' })
    writeFileSync(join(machineDir, 'adapters', 'unapproved.json'), JSON.stringify({ ...adapter, id: 'unapproved', binary: 'unapproved' }))
    writeFileSync(join(machineDir, 'adapters', 'broken.json'), '{ not json')
    const catalog = loadBuiltinAgents(machineDir).agents
    const adopted = catalog.find((a) => a.id === 'fixture-vendor')
    assert.ok(adopted, 'fixture-vendor is in the catalog')
    assert.deepEqual([adopted.provider, adopted.detect, adopted.adapter.kind, adopted.machine_adapter], ['example', 'fixture-vendor', 'manual', true])
    assert.ok(adopted.roles.length && adopted.capabilities.length, 'it gets roles and capabilities like any catalog agent, to be cut by facts')
    assert.equal(catalog.filter((a) => a.id === 'claude').length, 1, 'the built-in claude wins')
    assert.equal(catalog.some((a) => a.id === 'mismatch'), false)
    assert.equal(catalog.some((a) => a.id === 'unapproved'), false, 'an adapter nobody approved is not offered')
    const agentsFile = join(m.base, 'agents.json')
    writeFileSync(agentsFile, JSON.stringify({ agents: [] }))
    const named = await unadaptedVendors({ probeFile: m.probeFile, agentsFile, adaptersDir: join(machineDir, 'adapters'), env: { PATH: m.bin } })
    assert.deepEqual(named.map((v) => v.binary), ['agy'], 'fixture-vendor has an adapter now; agy still has none')
  } finally {
    m.cleanup()
  }
})
