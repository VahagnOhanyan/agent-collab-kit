// Parallel work: a task's working copy on record, the other half of a claim
// (release_files), shared infrastructure that is requested rather than claimed,
// and findings that must be re-read before a fix starts from a later commit.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { createApi } from '../src/api.mjs'
import { CODES } from '../src/errors.mjs'
import { sandbox, writeJson } from './helpers.mjs'

function world({ sharedInfra = null, worktreesDir = null } = {}) {
  const sbx = sandbox()
  const registryDir = join(sbx.base, 'registry')
  if (sharedInfra || worktreesDir) {
    const entry = { id: 'proj', roots: [sbx.root] }
    if (sharedInfra) entry.shared_infra = sharedInfra
    if (worktreesDir) entry.worktrees_dir = worktreesDir
    writeJson(join(registryDir, 'proj', 'project.json'), entry)
  }
  const make = (agentId) => createApi({ agentId, roots: sbx.roots, configDir: sbx.configDir, registryDir })
  return { sbx, claude: make('claude'), codex: make('codex'), cleanup: sbx.cleanup }
}

const rejects = async (fn, code) => {
  let error = null
  try {
    await fn()
  } catch (e) {
    error = e
  }
  assert.ok(error, 'expected an error')
  assert.equal(error.code, code, error.message)
  return error
}

test('release_files gives back part of a claim, and the other task can take it at once', async () => {
  const w = world()
  try {
    const mine = await w.claude.createTask({ title: 'Audit the album', action: 'edit a file' })
    await w.claude.claimTask({ task_id: mine.id })
    await w.claude.claimFiles({ task_id: mine.id, paths: ['App/Album/AlbumView.swift', 'App/Shared/Theme.swift'] })

    const theirs = await w.codex.createTask({ title: 'Theme pass', action: 'edit a file' })
    await w.codex.claimTask({ task_id: theirs.id })
    await rejects(() => w.codex.claimFiles({ task_id: theirs.id, paths: ['App/Shared/Theme.swift'] }), CODES.PATH_CONFLICT)

    const released = await w.claude.releaseFiles({ task_id: mine.id, paths: ['App/Shared/Theme.swift'] })
    assert.deepEqual(released.files, ['App/Album/AlbumView.swift'])
    const taken = await w.codex.claimFiles({ task_id: theirs.id, paths: ['App/Shared/Theme.swift'] })
    assert.deepEqual(taken.files, ['App/Shared/Theme.swift'])

    // A path that was never claimed is not silently "released".
    const error = await rejects(() => w.claude.releaseFiles({ task_id: mine.id, paths: ['App/Nowhere.swift'] }), CODES.NOT_FOUND)
    assert.deepEqual(error.details.held, ['App/Album/AlbumView.swift'])
    // Somebody else's task cannot have its claim released from under it.
    await rejects(() => w.codex.releaseFiles({ task_id: mine.id, paths: ['App/Album/AlbumView.swift'] }), CODES.NOT_PERMITTED)
  } finally {
    w.cleanup()
  }
})

test('a claim names files: a directory is refused wherever a path enters files, by spelling or by fact', async () => {
  const w = world()
  try {
    mkdirSync(join(w.sbx.root, 'App', 'Map'), { recursive: true })
    const task = await w.claude.createTask({ title: 'Map pass', action: 'edit a file' })
    await w.claude.claimTask({ task_id: task.id })

    const spelled = await rejects(() => w.claude.claimFiles({ task_id: task.id, paths: ['App/Feed/', 'App/Feed/FeedView.swift'] }), CODES.INVALID_INPUT)
    assert.deepEqual(spelled.details.directories, ['App/Feed/'])
    // An existing directory named without the slash is a directory all the same.
    const existing = await rejects(() => w.claude.claimFiles({ task_id: task.id, paths: ['App/Map'] }), CODES.INVALID_INPUT)
    assert.deepEqual(existing.details.directories, ['App/Map'])
    // Nothing was claimed by a refused call.
    assert.deepEqual(w.claude.getTask({ task_id: task.id }).files, [])

    await rejects(() => w.claude.createTask({ title: 'Wide', action: 'edit a file', files: ['App/'] }), CODES.INVALID_INPUT)
    await rejects(() => w.claude.updateTask({ task_id: task.id, patch: { files: ['App/Map'] } }), CODES.INVALID_INPUT)

    // Files are fine, including one that does not exist yet.
    const claimed = await w.claude.claimFiles({ task_id: task.id, paths: ['App/Map/MapView.swift', 'App/Map/NewOverlay.swift'] })
    assert.deepEqual(claimed.files, ['App/Map/MapView.swift', 'App/Map/NewOverlay.swift'])
  } finally {
    w.cleanup()
  }
})

test('shared infrastructure is requested, not claimed: a feature task is refused, an infra_request task is not', async () => {
  const w = world({ sharedInfra: ['App/DI/', 'App/Network/APIClient.swift', 'backend/prisma/schema.prisma'] })
  try {
    const feature = await w.claude.createTask({ title: 'Feed audit', action: 'edit a file' })
    await w.claude.claimTask({ task_id: feature.id })
    const error = await rejects(() => w.claude.claimFiles({ task_id: feature.id, paths: ['App/Feed/', 'App/DI/Container.swift'] }), CODES.REQUIRES_COORDINATION)
    assert.deepEqual(error.details.hits, [{ path: 'App/DI/Container.swift', under: 'App/DI/' }])
    assert.match(error.message, /infra_request/)
    // Nothing was claimed by the refused call — not even the allowed half.
    assert.deepEqual(w.claude.getTask({ task_id: feature.id }).files, [])
    // Claiming the parent of a listed file is the same thing as claiming the file.
    await rejects(() => w.claude.claimFiles({ task_id: feature.id, paths: ['App/Network/'] }), CODES.REQUIRES_COORDINATION)
    // The feature's own files are fine.
    await w.claude.claimFiles({ task_id: feature.id, paths: ['App/Feed/FeedView.swift'] })

    const infra = await w.claude.createTask({ title: 'Register the feed service', action: 'edit a file', spec: { infra_request: true } })
    await w.claude.claimTask({ task_id: infra.id })
    const claimed = await w.claude.claimFiles({ task_id: infra.id, paths: ['App/DI/Container.swift'] })
    assert.deepEqual(claimed.files, ['App/DI/Container.swift'])
  } finally {
    w.cleanup()
  }
})

test('without a shared_infra list every path is an ordinary claim', async () => {
  const w = world()
  try {
    const task = await w.claude.createTask({ title: 'Anything', action: 'edit a file' })
    await w.claude.claimTask({ task_id: task.id })
    const claimed = await w.claude.claimFiles({ task_id: task.id, paths: ['App/DI/Container.swift'] })
    assert.deepEqual(claimed.files, ['App/DI/Container.swift'])
    assert.deepEqual(w.claude.projectSettings().shared_infra, [])
  } finally {
    w.cleanup()
  }
})

test('a malformed shared_infra list is a configuration error, not an empty list', async () => {
  const w = world({ sharedInfra: ['/abs/path'] })
  try {
    const task = await w.claude.createTask({ title: 'Anything', action: 'edit a file' })
    await w.claude.claimTask({ task_id: task.id })
    await rejects(() => w.claude.claimFiles({ task_id: task.id, paths: ['App/x.swift'] }), CODES.CONFIG_INVALID)
  } finally {
    w.cleanup()
  }
})

test('findings made against an older snapshot must be re-read before the task claims anything', async () => {
  const w = world()
  try {
    const task = await w.claude.createTask({ title: 'Playback audit', action: 'edit a file' })
    await w.claude.claimTask({ task_id: task.id, git_base: 'bbbbbbb', audit_base: 'aaaaaaa' })
    const error = await rejects(() => w.claude.claimFiles({ task_id: task.id, paths: ['App/Playback/PlaybackView.swift'] }), CODES.DELTA_REQUIRED)
    assert.deepEqual(error.details, { audit_base: 'aaaaaaa', git_base: 'bbbbbbb' })
    assert.match(error.message, /delta_checked_at/)

    await w.claude.updateTask({ task_id: task.id, patch: { spec: { delta_checked_at: '2026-10-06T12:00:00.000Z' } } })
    const claimed = await w.claude.claimFiles({ task_id: task.id, paths: ['App/Playback/PlaybackView.swift'] })
    assert.deepEqual(claimed.files, ['App/Playback/PlaybackView.swift'])
    assert.equal(claimed.audit_base, 'aaaaaaa')

    // The same snapshot and start commit need no delta.
    const fresh = await w.claude.createTask({ title: 'Fresh', action: 'edit a file' })
    await w.claude.claimTask({ task_id: fresh.id, git_base: 'ccccccc', audit_base: 'ccccccc' })
    await w.claude.claimFiles({ task_id: fresh.id, paths: ['App/Fresh/FreshView.swift'] })

    // A timestamp that is not one is refused where it is written.
    await rejects(() => w.claude.updateTask({ task_id: fresh.id, patch: { spec: { delta_checked_at: 'yesterday' } } }), CODES.INVALID_INPUT)
  } finally {
    w.cleanup()
  }
})

test('a working copy is bound to one task, recorded on the task and in worktrees.json, and removable once the task is closed', async () => {
  const w = world({ worktreesDir: 'copies' })
  try {
    assert.equal(w.claude.projectSettings().worktrees_dir, 'copies')
    const task = await w.claude.createTask({ title: 'Album audit', action: 'edit a file', needs_review: false })
    await w.claude.claimTask({ task_id: task.id })
    const copy = join(w.sbx.root, 'copies', `${task.id}-album`).replaceAll('\\', '/') // the journal keeps paths with /
    const record = await w.claude.registerWorktree({ task_id: task.id, path: copy, branch: `agent/${task.id}-album`, git_base: 'abc1234' })
    assert.equal(record.kind, 'task')
    const bound = w.claude.getTask({ task_id: task.id })
    assert.equal(bound.worktree, copy)
    assert.equal(bound.branch, `agent/${task.id}-album`)
    assert.equal(bound.git_base, 'abc1234')

    const file = join(w.sbx.stateDir, 'worktrees.json')
    assert.ok(existsSync(file))
    const map = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(map.worktrees[copy].task_id, task.id)

    // One copy per task, one task per copy.
    await rejects(() => w.claude.registerWorktree({ task_id: task.id, path: join(w.sbx.root, 'copies', 'other') }), CODES.PATH_CONFLICT)
    const other = await w.codex.createTask({ title: 'Other', action: 'edit a file' })
    await w.codex.claimTask({ task_id: other.id })
    await rejects(() => w.codex.registerWorktree({ task_id: other.id, path: copy }), CODES.PATH_CONFLICT)
    // Only the holder binds a copy to a task.
    await rejects(() => w.codex.registerWorktree({ task_id: task.id, path: join(w.sbx.root, 'copies', 'x') }), CODES.NOT_PERMITTED)

    let listed = w.claude.listWorktrees()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].removable, false, 'a live task keeps its copy')

    await w.claude.completeTask({ task_id: task.id, summary: 'done' })
    listed = w.claude.listWorktrees()
    assert.equal(listed[0].removable, true)
    assert.equal(listed[0].task_status, 'completed')

    const gone = await w.claude.unregisterWorktree({ path: copy })
    assert.equal(gone.task_id, task.id)
    assert.deepEqual(w.claude.listWorktrees(), [])
    assert.equal(w.claude.getTask({ task_id: task.id }).worktree, null)
    await rejects(() => w.claude.unregisterWorktree({ path: copy }), CODES.NOT_FOUND)
  } finally {
    w.cleanup()
  }
})

test('a snapshot is recorded without a task and is never removable by gc', async () => {
  const w = world()
  try {
    const snap = join(w.sbx.root, '.claude', 'worktrees', 'audit-20261006-abc1234')
    const record = await w.claude.registerWorktree({ path: snap, git_base: 'abc1234', kind: 'snapshot' })
    assert.equal(record.kind, 'snapshot')
    const [listed] = w.claude.listWorktrees()
    assert.equal(listed.task_id, null)
    assert.equal(listed.removable, false)
    await rejects(() => w.claude.registerWorktree({ path: join(w.sbx.root, 'x'), kind: 'snapshot', task_id: 'tsk_x' }), CODES.INVALID_INPUT)
    await rejects(() => w.claude.registerWorktree({ path: 'relative/path', kind: 'snapshot' }), CODES.INVALID_INPUT)
  } finally {
    w.cleanup()
  }
})

// update_task carries a `files` list too. It is the same claim by another door, so it answers the same way.

test('update_task files: a path added through an update passes the same checks as claim_files', async () => {
  const w = world({ sharedInfra: ['App/DI/'] })
  try {
    const mine = await w.claude.createTask({ title: 'Edit the map', action: 'edit a file' })
    await w.claude.claimTask({ task_id: mine.id })
    await w.claude.claimFiles({ task_id: mine.id, paths: ['App/Map/MapView.swift'] })

    const theirs = await w.codex.createTask({ title: 'Also the map', action: 'edit a file' })
    await w.codex.claimTask({ task_id: theirs.id })
    // the file another live task holds
    const conflict = await rejects(() => w.codex.updateTask({ task_id: theirs.id, patch: { files: ['App/Map/MapView.swift'] } }), CODES.PATH_CONFLICT)
    assert.equal(conflict.details.conflicts[0].task_id, mine.id)
    // shared infrastructure
    await rejects(() => w.codex.updateTask({ task_id: theirs.id, patch: { files: ['App/DI/Container.swift'] } }), CODES.REQUIRES_COORDINATION)
    assert.deepEqual(w.codex.getTask({ task_id: theirs.id }).files, [], 'a refused update stores nothing')
    // an ordinary file of its own goes through
    const ok = await w.codex.updateTask({ task_id: theirs.id, patch: { files: ['App/Feed/FeedView.swift'] } })
    assert.deepEqual(ok.files, ['App/Feed/FeedView.swift'])

    // findings made against another commit: the diff is read first
    const aged = await w.claude.createTask({ title: 'Fix the audit findings', action: 'edit a file' })
    await w.claude.claimTask({ task_id: aged.id, git_base: 'bbbbbbb', audit_base: 'aaaaaaa' })
    await rejects(() => w.claude.updateTask({ task_id: aged.id, patch: { files: ['App/Album/AlbumView.swift'] } }), CODES.DELTA_REQUIRED)
  } finally {
    w.cleanup()
  }
})

test("update_task files: only the task's holder changes its files; taking a path out is a release", async () => {
  const w = world()
  try {
    const theirs = await w.codex.createTask({ title: 'Theme pass', action: 'edit a file' })
    await w.codex.claimTask({ task_id: theirs.id })
    await w.codex.claimFiles({ task_id: theirs.id, paths: ['App/Shared/Theme.swift', 'App/Shared/Fonts.swift'] })

    // somebody else can neither rewrite nor erase the claim of a task it does not hold
    await rejects(() => w.claude.updateTask({ task_id: theirs.id, patch: { files: ['App/Other.swift'] } }), CODES.NOT_PERMITTED)
    await rejects(() => w.claude.updateTask({ task_id: theirs.id, patch: { files: [] } }), CODES.NOT_PERMITTED)
    assert.deepEqual(w.codex.getTask({ task_id: theirs.id }).files, ['App/Shared/Theme.swift', 'App/Shared/Fonts.swift'])
    // an update that sends the list back unchanged changes nothing and is not a claim
    const same = await w.claude.updateTask({ task_id: theirs.id, patch: { description: 'noted', files: ['App/Shared/Fonts.swift', 'App/Shared/Theme.swift'] } })
    assert.equal(same.description, 'noted')

    // the holder narrows its own claim, and the freed file can be claimed at once
    const narrowed = await w.codex.updateTask({ task_id: theirs.id, patch: { files: ['App/Shared/Theme.swift'] } })
    assert.deepEqual(narrowed.files, ['App/Shared/Theme.swift'])
    const mine = await w.claude.createTask({ title: 'Fonts', action: 'edit a file' })
    await w.claude.claimTask({ task_id: mine.id })
    const claimed = await w.claude.claimFiles({ task_id: mine.id, paths: ['App/Shared/Fonts.swift'] })
    assert.deepEqual(claimed.files, ['App/Shared/Fonts.swift'])
  } finally {
    w.cleanup()
  }
})

test('update_task files: taking the task and naming its files in one call is one claim', async () => {
  const w = world()
  try {
    const held = await w.codex.createTask({ title: 'Theme pass', action: 'edit a file' })
    await w.codex.claimTask({ task_id: held.id })
    await w.codex.claimFiles({ task_id: held.id, paths: ['App/Shared/Theme.swift'] })

    // nobody holds this one yet: the caller becomes its holder by the same call
    const free = await w.codex.createTask({ title: 'Fonts', action: 'edit a file' })
    const taken = await w.claude.updateTask({ task_id: free.id, status: 'in_progress', patch: { files: ['App/Shared/Fonts.swift'] } })
    assert.deepEqual([taken.status, taken.owner, taken.files], ['in_progress', 'claude', ['App/Shared/Fonts.swift']])

    // the rules of a claim hold in that call too, and a refusal takes nothing
    const other = await w.codex.createTask({ title: 'Theme again', action: 'edit a file' })
    await rejects(() => w.claude.updateTask({ task_id: other.id, status: 'in_progress', patch: { files: ['App/Shared/Theme.swift'] } }), CODES.PATH_CONFLICT)
    const untouched = w.claude.getTask({ task_id: other.id })
    assert.deepEqual([untouched.status, untouched.owner, untouched.files], ['created', null, []])
  } finally {
    w.cleanup()
  }
})

test('update_task files: the claim rules read the task as the same call leaves it', async () => {
  const w = world()
  try {
    // bases moved apart and files claimed in one call: the findings are aged by this very call
    const fresh = await w.claude.createTask({ title: 'Fix the audit findings', action: 'edit a file' })
    await w.claude.claimTask({ task_id: fresh.id })
    await rejects(() => w.claude.updateTask({ task_id: fresh.id, patch: { files: ['App/A.swift'], audit_base: 'aaaaaaa', git_base: 'bbbbbbb' } }), CODES.DELTA_REQUIRED)
    const untouched = w.claude.getTask({ task_id: fresh.id })
    assert.deepEqual([untouched.files, untouched.audit_base ?? null], [[], null], 'a refused update stores nothing')

    // the delta mark and the files in one call: the diff was read, the claim goes through
    const aged = await w.claude.createTask({ title: 'Fix more findings', action: 'edit a file' })
    await w.claude.claimTask({ task_id: aged.id, git_base: 'bbbbbbb', audit_base: 'aaaaaaa' })
    const ok = await w.claude.updateTask({ task_id: aged.id, patch: { files: ['App/B.swift'], spec: { delta_checked_at: '2026-11-24T10:00:00.000Z' } } })
    assert.deepEqual(ok.files, ['App/B.swift'])
  } finally {
    w.cleanup()
  }
})

test("update_task files: a contributor of the task may change its files, like its owner", async () => {
  const w = world()
  try {
    const task = await w.claude.createTask({ title: 'Shared work', action: 'edit a file' })
    await w.claude.claimTask({ task_id: task.id })
    await w.claude.releaseTask({ task_id: task.id })
    await w.codex.claimTask({ task_id: task.id })
    const now = w.codex.getTask({ task_id: task.id })
    assert.equal(now.owner, 'codex')
    assert.ok(now.contributors.includes('claude'), 'claude worked on it and stays a contributor')
    const changed = await w.claude.updateTask({ task_id: task.id, patch: { files: ['App/C.swift'] } })
    assert.deepEqual(changed.files, ['App/C.swift'])
  } finally {
    w.cleanup()
  }
})
