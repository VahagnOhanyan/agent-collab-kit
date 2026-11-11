// A stream is the line of work a task belongs to: a short free label, so one journal can be listed one line of work
// at a time. It is a RECORD and a filter — it starts nothing, gates nothing, and the kit knows no project's streams.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createApi } from '../src/api.mjs'
import { CODES } from '../src/errors.mjs'
import { fixedClock } from '../src/ids.mjs'
import { sandbox } from './helpers.mjs'

function world() {
  const sbx = sandbox()
  const api = createApi({ agentId: 'claude', roots: sbx.roots, configDir: sbx.configDir, clock: fixedClock() })
  return { api, cleanup: sbx.cleanup }
}

const make = (api, title, extra = {}) => api.createTask({ title, action: 'edit a file', ...extra })
const titles = (list) => list.map((t) => t.title).sort()

test('a task without a stream is created and listed exactly as before', async () => {
  const w = world()
  try {
    const task = await make(w.api, 'A task of no stream')
    assert.equal(task.stream, null)
    assert.deepEqual(titles(await w.api.listTasks({})), ['A task of no stream'])
  } finally {
    w.cleanup()
  }
})

test('the list narrows to one stream, and "none" is the tasks outside every stream', async () => {
  const w = world()
  try {
    await make(w.api, 'Old work')
    await make(w.api, 'New app work', { stream: 'new-app' })
    await make(w.api, 'Other line', { stream: 'other' })

    assert.deepEqual(titles(await w.api.listTasks({ stream: 'new-app' })), ['New app work'])
    assert.deepEqual(titles(await w.api.listTasks({ stream: 'none' })), ['Old work'])
    assert.deepEqual(titles(await w.api.listTasks({})), ['New app work', 'Old work', 'Other line'], 'no filter: everything')
    assert.deepEqual(titles(await w.api.listTasks({ stream: 'new-app', open: true })), ['New app work'], 'the stream narrows together with the other filters')
  } finally {
    w.cleanup()
  }
})

test('a task created within another takes its stream unless it names its own', async () => {
  const w = world()
  try {
    const parent = await make(w.api, 'The parent in a stream', { stream: 'new-app' })
    const inherited = await make(w.api, 'A child that says nothing', { parent_task: parent.id })
    const own = await make(w.api, 'A child of another line', { parent_task: parent.id, stream: 'other' })
    assert.equal(inherited.stream, 'new-app')
    assert.equal(own.stream, 'other')

    const loose = await make(w.api, 'The parent outside streams')
    assert.equal((await make(w.api, 'Its child', { parent_task: loose.id })).stream, null)
  } finally {
    w.cleanup()
  }
})

test('a stream is set, changed and removed by update_task', async () => {
  const w = world()
  try {
    const task = await make(w.api, 'Moved between lines')
    assert.equal((await w.api.updateTask({ task_id: task.id, patch: { stream: 'new-app' } })).stream, 'new-app')
    assert.equal((await w.api.updateTask({ task_id: task.id, patch: { title: 'Moved between lines, renamed' } })).stream, 'new-app', 'an unrelated edit keeps it')
    assert.equal((await w.api.updateTask({ task_id: task.id, patch: { stream: '' } })).stream, null, 'an empty string takes the task out of its stream')
  } finally {
    w.cleanup()
  }
})

test('a malformed label is refused on create, on update and as a filter — never stored', async () => {
  const w = world()
  try {
    const invalid = (e) => e.code === CODES.INVALID_INPUT
    for (const bad of ['New App', 'UPPER', 'with_underscore', '-leading', 'x'.repeat(33), 'none', 42]) {
      await assert.rejects(async () => make(w.api, 'A task with a bad stream', { stream: bad }), invalid, `create: ${JSON.stringify(bad)}`)
    }
    const task = await make(w.api, 'A task to patch')
    await assert.rejects(w.api.updateTask({ task_id: task.id, patch: { stream: 'Bad Label' } }), invalid)
    assert.equal((await w.api.getTask({ task_id: task.id })).stream, null, 'the refused patch stored nothing')
    await assert.rejects(async () => w.api.listTasks({ stream: 'Bad Label' }), invalid)
  } finally {
    w.cleanup()
  }
})
