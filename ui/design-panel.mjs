// The design panel's machine settings (`~/.agent-collab-kit/collab/design-panel.json`): read and written by the owner
// panel, read by the design-first protocol (architecture/arch-design.mjs). The same guarded write as the wizard's:
// only the fixed settings, only over the file the owner was shown (`expect` — its fingerprint), atomically, with one
// step of undo. A project's own override lives in its registry and is NOT written from here: that is installed at
// the owner's terminal (`collab notes install architecture.json`).

import crypto from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { machinePanelFile, panelSettings, COMPETENCES, MODEL_REFS } from '../architecture/arch-design.mjs'
import { panelProblems, DEFAULT_PANEL } from '../architecture/arch-panel.mjs'

const ABSENT = 'absent'
const ROLES = () => Object.fromEntries(Object.keys(JSON.parse(readFileSync(new URL('../architecture/design-roles.json', import.meta.url), 'utf8')).roles).map((r) => [r, {}]))
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')
const prevFile = (file) => `${file}.prev`
// What the last write from the panel left: the fingerprints of the file it wrote and of the copy it kept. Undo
// holds only while both are still exactly that — a later edit by hand, or a doctored copy, ends it.
const markFile = (file) => `${file}.prev.after`
function mark(file) {
  try {
    const m = JSON.parse(readFileSync(markFile(file), 'utf8'))
    return m && typeof m.file === 'string' && typeof m.prev === 'string' ? m : null
  } catch {
    return null
  }
}
const undoable = (file) => {
  const m = mark(file)
  return Boolean(m) && existsSync(prevFile(file)) && m.file === fingerprint(file) && m.prev === fingerprint(prevFile(file))
}
const linked = (file) => {
  try {
    return lstatSync(file).isSymbolicLink()
  } catch {
    return false
  }
}
// What the owner was shown: the file's bytes, or that there is none.
export function fingerprint(file) {
  return existsSync(file) ? sha(readFileSync(file)) : ABSENT
}
function writeAtomically(file, bytes) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = join(dirname(file), `.${Date.now()}-${process.pid}.design-panel.tmp`)
  try {
    writeFileSync(tmp, bytes, { mode: 0o600 })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

export function readDesignPanel({ machineDir, cwd }) {
  const settings = panelSettings(cwd, { machineDir })
  return { ...settings, expect: fingerprint(settings.file), can_revert: undoable(settings.file) }
}

// Exactly the four settings, each checked by the same validator the engine uses.
export function applyDesignPanel({ machineDir, settings, expect }) {
  const file = machinePanelFile(machineDir)
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return { ok: false, reason: 'settings are an object' }
  const unknown = Object.keys(settings).filter((k) => !Object.hasOwn(DEFAULT_PANEL, k))
  if (unknown.length) return { ok: false, reason: `not a setting: ${unknown.join(', ')}` }
  const problems = panelProblems(settings, ROLES(), COMPETENCES(), MODEL_REFS())
  if (problems.length) return { ok: false, reason: problems.join('; ') }
  if (linked(file) || linked(prevFile(file)) || linked(markFile(file))) return { ok: false, reason: `${file} is a link — the panel does not write through one` }
  if (fingerprint(file) !== expect) return { ok: false, reason: 'The settings changed on disk while you were looking. Reload the page.' }
  const before = existsSync(file) ? readFileSync(file) : null
  // The old undo state is kept until the new settings are in place: a write that fails leaves both as they were.
  const oldPrev = existsSync(prevFile(file)) ? readFileSync(prevFile(file)) : null
  const oldMark = existsSync(markFile(file)) ? readFileSync(markFile(file)) : null
  try {
    writeAtomically(prevFile(file), before === null ? JSON.stringify({ [ABSENT]: true }) : before)
    writeAtomically(file, JSON.stringify(settings, null, 2) + '\n')
    writeAtomically(markFile(file), JSON.stringify({ file: fingerprint(file), prev: fingerprint(prevFile(file)) }))
  } catch (error) {
    if (before === null) rmSync(file, { force: true }); else writeFileSync(file, before)
    if (oldPrev === null) rmSync(prevFile(file), { force: true }); else writeFileSync(prevFile(file), oldPrev)
    if (oldMark === null) rmSync(markFile(file), { force: true }); else writeFileSync(markFile(file), oldMark)
    return { ok: false, reason: `the settings could not be written (${error.code || error.message}); nothing changed` }
  }
  return { ok: true, expect: fingerprint(file) }
}

// One step back: the file as it was before the last write from the panel (or no file, if there was none).
export function revertDesignPanel({ machineDir, expect }) {
  const file = machinePanelFile(machineDir)
  const prev = prevFile(file)
  if (linked(file) || linked(prev) || linked(markFile(file))) return { ok: false, reason: `${file} is a link — the panel does not write through one` }
  if (fingerprint(file) !== expect) return { ok: false, reason: 'The settings changed on disk while you were looking. Reload the page.' }
  if (!undoable(file)) return { ok: false, reason: 'There is nothing to undo: the last write from the panel has been changed since, by hand or otherwise.' }
  let saved
  try {
    saved = JSON.parse(readFileSync(prev, 'utf8'))
  } catch {
    return { ok: false, reason: `${prev} is not readable JSON — restore or remove it by hand` }
  }
  if (saved && saved[ABSENT] === true && Object.keys(saved).length === 1) rmSync(file, { force: true })
  else {
    const problems = panelProblems(saved, ROLES(), COMPETENCES(), MODEL_REFS())
    if (problems.length) return { ok: false, reason: `${prev} holds settings the protocol would refuse (${problems.join('; ')}) — restore or remove it by hand` }
    writeAtomically(file, readFileSync(prev))
  }
  rmSync(prev, { force: true })
  rmSync(markFile(file), { force: true })
  return { ok: true, expect: fingerprint(file) }
}
