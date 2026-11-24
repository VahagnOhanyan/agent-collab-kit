// What an install delivers to a machine that was set up earlier: the composition's briefings and the kit's own
// design skills, which used to stay as they were on the day `collab setup` or `skills-cli.mjs sync` last ran.
//
// Shared world and fakes: tests/helpers/install-world.mjs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setup, lib, makeSource, commitChange, makeWorld } from './helpers/install-world.mjs'

setup()

const BRIEF = 'collab/config/briefings'

test('a briefing the owner never edited follows the release; an edited one is kept and named; a missing one is not created', () => {
  const W = makeWorld('briefings')
  const source = makeSource('briefings')
  const shippedBefore = readFileSync(join(source, BRIEF, 'claude.md'))
  const newClaude = `${shippedBefore}\nA line the kit added after this machine was set up.\n`
  commitChange(source, `${BRIEF}/claude.md`, newClaude)

  const machine = W.kit('collab', 'briefings')
  mkdirSync(machine, { recursive: true })
  writeFileSync(join(machine, 'claude.md'), shippedBefore) // the version `collab setup` copied back then
  const edited = 'The owner rewrote this briefing by hand.\n'
  writeFileSync(join(machine, 'codex.md'), edited)
  const cursor = readFileSync(join(source, BRIEF, 'cursor.md'))
  writeFileSync(join(machine, 'cursor.md'), cursor) // already current

  const dry = W.run(['--source', source, '--skip-kit-tests', '--dry-run'])
  assert.equal(dry.status, 0, dry.all)
  assert.match(dry.stdout, /briefing .*claude\.md <- the release's copy/)
  assert.match(dry.stdout, /briefing .*codex\.md: kept, edited by hand/)
  assert.ok(readFileSync(join(machine, 'claude.md')).equals(shippedBefore), 'a dry run writes nothing')

  const r = W.run(['--source', source, '--skip-kit-tests'])
  assert.equal(r.status, 0, r.all)
  assert.equal(readFileSync(join(machine, 'claude.md'), 'utf8'), newClaude)
  assert.equal(readFileSync(join(machine, 'codex.md'), 'utf8'), edited)
  assert.match(r.stdout, /briefing .*codex\.md: kept, edited by hand/)
  assert.ok(readFileSync(join(machine, 'cursor.md')).equals(cursor))
  assert.equal(existsSync(join(machine, 'gemini.md')), false, 'which agents a machine has is the composition\'s decision')
  assert.doesNotMatch(r.stdout, /briefing .*cursor\.md/)
})

test("the kit's own design skills are synced and installed from the release, and follow a later change", () => {
  const W = makeWorld('kit-design-skills')
  const source = makeSource('kit-design-skills')
  const ids = lib.kitDesignSkillIds(source)
  assert.deepEqual(ids.sort(), ['adaptive-ui', 'travel-design-intelligence'])

  const r = W.run(['--source', source, '--skip-kit-tests'])
  assert.equal(r.status, 0, r.all)
  assert.match(r.stdout, /design skills of the kit:\n/)
  const installed = (id) => join(W.home, '.claude', 'skills', id, 'SKILL.md')
  for (const id of ids) assert.ok(readFileSync(installed(id)).equals(readFileSync(W.kit('current', 'skills', id, 'SKILL.md'))), id)

  const changed = `${readFileSync(join(source, 'skills', 'adaptive-ui', 'SKILL.md'), 'utf8')}\nA paragraph added in the kit.\n`
  commitChange(source, 'skills/adaptive-ui/SKILL.md', changed)
  const dry = W.run(['--source', source, '--skip-kit-tests', '--dry-run'])
  assert.equal(dry.status, 0, dry.all)
  assert.match(dry.stdout, /design skill .*adaptive-ui .*cache stale.*the install syncs it first/)
  const again = W.run(['--source', source, '--skip-kit-tests'])
  assert.equal(again.status, 0, again.all)
  assert.equal(readFileSync(installed('adaptive-ui'), 'utf8'), changed)
  assert.match(again.stdout, /design skill .*adaptive-ui .*updated/)
})
