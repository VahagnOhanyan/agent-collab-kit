#!/usr/bin/env node
// Runs one command for the engine and owns its whole process tree.
//
//   node run-child.mjs <timeout-ms> <engine-pid> -- <command> [args…]
//
// The engine itself is synchronous, and a synchronous spawn can only signal the one process it started: a check
// that goes through a shell, npm or a build tool leaves grandchildren behind on a timeout — still writing files,
// still holding a machine-wide lock — while the engine already calls the attempt dead. So the command runs in
// its own process group, and the group is killed as one on a timeout, when this process is told to stop, and when
// the engine that started it is gone. Exit code: the command's own; 124 on a timeout; 125 if it could not start.

import { spawn, spawnSync } from 'node:child_process'

const sep = process.argv.indexOf('--')
const timeoutMs = Number(process.argv[2])
// The engine says who it is. Reading the parent here instead would be too late if the engine died while this
// process was starting: the "parent" would already be whoever adopted the orphan.
const parent = Number(process.argv[3])
const argv = sep > 0 ? process.argv.slice(sep + 1) : []
if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isInteger(parent) || !argv.length) {
  console.error('usage: run-child.mjs <timeout-ms> <engine-pid> -- <command> [args…]')
  process.exit(125)
}
if (process.ppid !== parent) {
  console.error('[run-child] the engine that started this command is already gone — nothing was run')
  process.exit(125)
}
const windows = process.platform === 'win32'
const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit', detached: !windows })

function killGroup() {
  try {
    // Windows has no process groups: taskkill walks the tree, which it can only do while its root is alive.
    if (windows) {
      if (child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 })
    } else process.kill(-child.pid, 'SIGKILL')
  } catch (error) {
    if (error.code !== 'ESRCH') {
      try {
        child.kill('SIGKILL')
      } catch {}
    }
  }
}
function stop(code, why) {
  killGroup()
  if (why) console.error(`\n[run-child] ${why}`)
  process.exit(code)
}

const timer = setTimeout(() => stop(124, `timed out after ${Math.round(timeoutMs / 1000)} s — the whole process group was killed`), timeoutMs)
// An orphan is re-parented, so a changed parent means the engine died (a SIGKILL gives it no chance to say so).
// Windows does not re-parent: ppid stays the dead engine's, so there the engine itself is looked for.
const engineGone = () => {
  if (!windows) return process.ppid !== parent
  try {
    process.kill(parent, 0)
    return false
  } catch (error) {
    return error.code !== 'EPERM'
  }
}
const watch = setInterval(() => {
  if (engineGone()) stop(125, 'the engine that started this command is gone — the whole process group was killed')
}, 200)
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => stop(125, `${signal} — the whole process group was killed`))

child.on('error', (error) => {
  clearTimeout(timer)
  clearInterval(watch)
  console.error(`[run-child] could not start ${argv[0]}: ${error.message}`)
  process.exit(125)
})
child.on('exit', (code, signal) => {
  clearTimeout(timer)
  clearInterval(watch)
  // The command is done; anything it left running in its group is not allowed to outlive it either (not on Windows:
  // the tree cannot be walked from a root that has exited).
  killGroup()
  process.exit(signal ? 125 : code ?? 125)
})
