#!/usr/bin/env node
// Architecture rehabilitation pipeline — command line of the engine (arch-lib.mjs, skills/architecture/SKILL.md).
//
//   node arch.mjs <command> [args] [--json]
//
// Run from anywhere inside the repository (the main checkout or any of its worktrees). Exit codes: 0 ok,
// 64 bad input, 65 refused by a gate, 66 something is missing, 75 busy or out of budget, 77 owner only.

import fs from 'node:fs'
import tty from 'node:tty'
import path from 'node:path'
import * as arch from './arch-lib.mjs'
import * as spec from './arch-spec.mjs'
import * as design from './arch-design.mjs'
import * as feature from './arch-feature.mjs'

const HELP = `architecture pipeline — node arch.mjs <command>

  init [--config <file>] [--base <branch>]   create the pipeline state for this repository (or re-point its config)
  audit                                      scan sources (only new/changed need reading) and measure the metrics
  findings --file <json>                     record findings {findings:[…], digested_sources:[…]}
  roadmap --file <json>                      record the roadmap {tasks:[…]} (validated; an edit voids its review)
  review-roadmap                             independent review of the roadmap (runs the reviewer)
  run [--mode supervised|autonomous]         open a run: from here \`next\` hands out work (a second run over an open one: OWNER)
  next                                       what to do now (the loop: next → do it → next)
  plan <task> --file <plan.md> --author <vendor>/<model>   record a task's plan and who wrote it
  review <task> --kind plan|code             independent review (runs the reviewer; bound to the plan / the commit)
  approve <task> [--deny --reason <text>]    OWNER, at a terminal: approve the task's current plan
  start <task> --author <vendor>/<model> [--adopt <worktree>]   create (or adopt) the task's worktree; who writes it
  check <task>                               run the task's checks on the worktree's HEAD
  integrate <task>                           rebase, re-check if the base moved, fast-forward the base
  rollback <task> --reason <text>            revert an integrated task with a new commit
  restore <task>                             make a removed worktree of an unfinished task again, from its branch
  cleanup <task>                             remove what is left of a finished task's worktree and branch
  block <task> --reason <text>               stop a task; the pipeline goes on with the others
  defer <task> --reason <text>               take a task out of this roadmap's work
  unblock <task>                             OWNER, at a terminal: return a blocked task, retry limits reset
  continue                                   supervised mode: the owner has seen the report, go on
  pause [--reason <text>] | resume           stop handing out work | hand it out again
  status                                     stages, active work, what waits on the owner
  report                                     verified improvements, remaining work, metrics, assessment (markdown)
  assess --file <json>                       record an assessment {assessor, dimensions:[{name,score,evidence}]}
  dupes <glob>… [--min-tokens N] [--threshold 0.8]   candidate duplicated functions (names erased) — for judgement
  events [--tail N]                          the log of transitions

 what the product does (docs/spec/<feature>.json — rules and use cases, written while its architecture is read)
  spec check [<feature>]                     validate the specifications and render the readable .md beside each
  spec status                                features, their use cases and which are verified
  usecase verify <id>                        run the use case's test; a pass on committed code ticks it
  usecase verify <id> --manual --note <text> OWNER, at a terminal: ticked by hand (what was checked, on what)
  sources --file <json>                      record verdicts on documents {verdicts:[{path, hash, verdict, reason, features}]}
  sources archive --list                     what an archive run would move, and why
  sources archive                            OWNER, at a terminal: move obsolete and superseded documents to the archive
  sources unarchive                          OWNER, at a terminal: move the last archive run back

 one feature's documentation package and lifecycle (arch-feature.mjs, skills/feature-lifecycle) — no roadmap needed
  feature new <id> --title <t> [--size light|full] [--arch-impact LOW|MEDIUM|HIGH] [--ux-impact NONE|LOW|MEDIUM|HIGH] [--paths a,b] [--stage <s> --reason <why>]
  feature status [<id>] | check <id> [--for <stage>]   where each feature stands | the checks of a stage, pass/fail (exit 65 on a fail)
  feature stage <id> <stage> [--reason <text>]  enter a stage (its checks and every earlier one must pass) or go back (reason required)
  feature evidence <id>                      export what verified it (immutable, into the package, with its fingerprints)
  feature synced <id>                        the documents were reconciled with the code: record both fingerprints
  feature sync-check                         every done feature still matches its documents? (exit 65 if not; no packages: ok)
  feature handoff <id> --session <slug>      a new handoff file for this session (never overwritten)
  feature note <id> --text <t> | render <id> append to the history | rewrite README.md from the card

 design first, for ONE task (arch-design.mjs, skills/architecture/references/design.md) — no roadmap needed
  design classify <id> --file <facts.json> [--task <journal id>]   compute the architectural impact (LOW | MEDIUM | HIGH)
  design next <id> | status <id> | list      what to do now | the gate, criterion by criterion | every design here
  design brief <id> --role <role>            the brief a seat is started with (what it is shown, what it hands back)
  design record <id> --role <role> --file <f> --author <vendor>/<model>[#label]   a result the lead brings
  design decide <id> --file <architecture.json> --author <…>      record the architecture contract
  design critique <id>                       take the critic's verdict from the journal (or print the review request to make)
  design gate <id>                           evaluate the architecture gate; passing it admits implementation
  design slices <id> --file <slices.json>    cut the approved architecture into verifiable slices
  design slice-check <id> <slice> --author <…>   compare the slice's change with the contract (drift); HIGH: plus the guardian's journal review
  design amend <id> --file <architecture.json> --author <…> --reason <text>   the architecture must change: back to the critic
  design complete <id>                       the whole change against the contract; QA; then done
  design eligible <id> [<path>…]             may implementation go on (and touch these paths)? exit 0 / 65
  design task-status --task <journal id>     the designs bound to a journal task and what keeps each from done
  design lesson --file <lesson.json> | lessons [<path>…]   record a failure as a check or a question | read them
  design init --config <architecture.json>   which settings (design, checks) this repository uses
  design approve <id> | except <id> --criterion <c> --reason <text> | unblock <id>   OWNER, at a terminal
`

// Flags are declared: a switch never swallows the argument after it, a flag that takes a value must have one,
// and a flag nobody knows is an error rather than something silently ignored.
const SWITCHES = new Set(['json', 'deny', 'help', 'manual', 'list'])
const VALUED = new Set(['title', 'size', 'paths', 'session', 'text', 'for', 'arch-impact', 'ux-impact', 'config', 'base', 'file', 'kind', 'mode', 'author', 'adopt', 'reason', 'min-tokens', 'threshold', 'tail', 'note', 'role', 'task', 'criterion', 'stage', 'objection', 'outcome', 'inputs'])
function parse(argv) {
  const pos = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) {
      pos.push(a)
      continue
    }
    const key = a.slice(2)
    if (SWITCHES.has(key)) flags[key] = true
    else if (VALUED.has(key)) {
      if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new arch.ArchError(`--${key} needs a value`, 64)
      flags[key] = argv[++i]
    } else throw new arch.ArchError(`unknown flag --${key}`, 64)
  }
  return { pos, flags }
}

const need = (value, what) => (value && value !== true ? value : (() => { throw new arch.ArchError(`${what} is required`, 64) })())
const readFileJson = (file) => {
  if (!fs.existsSync(file)) throw new arch.ArchError(`${file} does not exist`, 66)
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    throw new arch.ArchError(`${file} is not valid JSON: ${e.message}`, 64)
  }
}

function printStatus(s) {
  const out = [`${s.root}`, `mode ${s.mode}${s.paused ? ` · PAUSED since ${s.paused.at}${s.paused.reason ? ` (${s.paused.reason})` : ''}` : ''} · ${s.run ? `run ${s.run.id}, reviews used ${s.run.reviews}` : 'no run open'}`]
  out.push(`roadmap v${s.roadmap.version}: ${s.roadmap.tasks} tasks, ${s.roadmap.reviewed ? 'reviewed' : 'NOT reviewed'} · sources ${s.sources} · findings ${Object.entries(s.findings).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`)
  out.push(`stages: ${Object.entries(s.stages).map(([k, n]) => `${k} ${n}`).join(', ') || '—'}${s.assessment ? ` · assessed ${s.assessment.score}/10 (target ${s.assessment.target})` : ''}`)
  for (const t of s.tasks) {
    const marks = [t.busy ? `running ${t.busy.op}` : null, t.awaiting_approval ? 'WAITS FOR OWNER APPROVAL' : null, t.blocked, t.note, t.repair_cycles ? `repairs ${t.repair_cycles}` : null].filter(Boolean)
    out.push(`  ${t.stage.padEnd(13)} ${t.id.padEnd(28)} ${t.level} ${t.title}${marks.length ? ` — ${marks.join('; ')}` : ''}`)
  }
  if (s.run?.hold) out.push(`held after ${s.run.hold.task}: report to the owner, then \`continue\``)
  return out.join('\n')
}

// One line typed at the terminal, read synchronously. The terminal is opened afresh (its own blocking descriptor)
// rather than read through fd 0, which another part of the process may have switched to non-blocking; EAGAIN is
// waited out instead of being taken for an answer.
function readTerminalLine() {
  let fd = 0
  let own = false
  try {
    fd = fs.openSync('/dev/tty', 'r')
    own = true
  } catch { /* no controlling terminal to open: fall back to standard input */ }
  const buf = Buffer.alloc(256)
  try {
    for (;;) {
      try {
        return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, 256)).trim()
      } catch (e) {
        if (e.code !== 'EAGAIN') throw e
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
      }
    }
  } finally {
    if (own) fs.closeSync(fd)
  }
}

function main() {
  const [command, ...rest] = process.argv.slice(2)
  const { pos, flags } = parse(rest)
  // How many names a command takes. `check a b` checking only `a`, or `run supervised` quietly running the
  // config's mode, is worse than an error.
  const ARITY = { init: 0, audit: 0, findings: 0, roadmap: 0, 'review-roadmap': 0, run: 0, next: 0, continue: 0, pause: 0, resume: 0, status: 0, report: 0, assess: 0, events: 0, plan: 1, review: 1, approve: 1, start: 1, check: 1, integrate: 1, rollback: 1, block: 1, defer: 1, unblock: 1, cleanup: 1, restore: 1 }
  if (command in ARITY && pos.length !== ARITY[command]) throw new arch.ArchError(`${command} takes ${ARITY[command] ? 'exactly one task' : 'no arguments besides its flags'}; got: ${pos.join(' ') || 'nothing'}`, 64)
  const cwd = process.cwd()
  const emit = (data, text) => console.log(flags.json || text === undefined ? JSON.stringify(data, null, 2) : text)
  if (!command || command === 'help' || flags.help) return console.log(HELP)
  // The owner's gate, the same three barriers the journal's approvals have: not an agent's shell, a real
  // terminal, and a word typed back after reading what is being decided.
  const ownerGate = (what, token, shown) => {
    const agent = ['COLLAB_AGENT_ID', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID'].find((k) => process.env[k])
    if (agent) throw new arch.ArchError(`refusing: ${agent} is set, so this is an agent's shell. ${what} is answered by the owner, at their own terminal.`, 77)
    // `tty.isatty`, not `process.stdin.isTTY`: touching `process.stdin` makes Node open the terminal non-blocking,
    // and the synchronous read below then fails with EAGAIN before a key is pressed (seen on macOS, 09.11.2026).
    if (!tty.isatty(0) || !tty.isatty(1)) throw new arch.ArchError(`refusing: ${what} needs an interactive terminal — it is the owner's decision, not a script's.`, 77)
    fs.writeSync(1, `\n${what}\n${shown}\n\nType "${token}" to confirm: `)
    if (readTerminalLine() !== token) throw new arch.ArchError('not confirmed: what was typed does not match', 77)
    return true
  }
  // A feature's package lives in the repository; the pipeline, if there is one, only lends its ticks and config.
  if (command === 'feature') {
    const [sub, id, ...more] = pos
    const ctx = feature.open(cwd)
    const one = (n = 1) => {
      if (pos.length !== n + 1) throw new arch.ArchError(`feature ${sub} takes ${n === 1 ? 'one feature id' : `${n} names`}`, 64)
      return id
    }
    const author = flags.author === true ? undefined : flags.author
    const gated = (result) => {
      emit(result)
      if (!result.ok) process.exitCode = 65
    }
    switch (sub) {
      case 'new': one(); return emit(feature.create(ctx, id, { title: flags.title, size: flags.size, stage: flags.stage, paths: flags.paths, archImpact: flags['arch-impact'], uxImpact: flags['ux-impact'], author, reason: flags.reason }))
      case 'status': if (pos.length > 2) throw new arch.ArchError('feature status [<id>]', 64); return emit(feature.status(ctx, id))
      case 'check': one(); return gated(feature.check(ctx, id, { target: flags.for }))
      case 'stage': one(2); return emit(feature.setStage(ctx, id, more[0], { reason: flags.reason, author }))
      case 'evidence': one(); return emit(feature.exportEvidence(ctx, id, { author }))
      case 'synced': one(); return emit(feature.reconcile(ctx, id, { author }))
      case 'sync-check': if (pos.length !== 1) throw new arch.ArchError('feature sync-check takes no names', 64); return gated(feature.syncCheck(ctx))
      case 'handoff': one(); return emit(feature.handoff(ctx, id, { session: flags.session, author }))
      case 'note': one(); return emit(feature.note(ctx, id, { text: flags.text, author }))
      case 'render': one(); return emit(feature.render(ctx, id))
      default: throw new arch.ArchError('usage: feature new|status|check|stage|evidence|synced|sync-check|handoff|note|render — see `arch.mjs help`', 64)
    }
  }
  // The design-first protocol of one task keeps its own state and needs no roadmap pipeline in the repository.
  if (command === 'design') {
    const [sub, id, ...more] = pos
    const at = (name = id) => design.open(cwd, need(name, 'a design id'))
    const file = () => path.resolve(need(flags.file, '--file'))
    const ownerOf = (what, ctx, shown) => ownerGate(`${what}: design ${ctx.id} — ${ctx.state?.title || '?'}`, ctx.id, `  impact ${ctx.state?.impact} · stage ${ctx.state ? design.assess(ctx).stage : '—'}\n  contract ${ctx.state?.architecture ? `${ctx.state.architecture.file} (sha256 ${ctx.state.architecture.sha256.slice(0, 12)})` : '—'}\n${shown || ''}`)
    switch (sub) {
      case 'init': return emit(design.init(cwd, { configPath: flags.config === true ? undefined : flags.config, confirmOwner: (from, to) => ownerGate('Pointing the design protocol at another config', 'config', `  now  ${from}\n  new  ${to}\n  The config decides which checks run and who may review.`) }))
      case 'list': return emit(design.list(cwd))
      case 'classify': return emit(design.classify(at(), readFileJson(file()), { task: flags.task === true ? undefined : flags.task }))
      case 'next': return emit(design.nextActions(design.refresh(at())))
      case 'status': return emit(design.status(design.refresh(at())))
      case 'brief': return emit(design.brief(at(), need(flags.role, '--role'), { stage: flags.stage === undefined ? null : flags.stage }))
      case 'record': return emit(design.record(at(), need(flags.role, '--role'), file(), flags.author, { stage: flags.stage === undefined ? null : flags.stage, inputs: flags.inputs === undefined ? null : flags.inputs }))
      case 'panel': return emit(design.panelPlan(at()))
      case 'panel-approve': {
        const ctx = at()
        const plan = design.panelPlan(ctx)
        const table = (plan.seats || []).map((x) => `  ${x.title} (${x.model || 'default'}) — ${x.why_here || '?'}${x.rule ? ` [${x.rule}]` : ''}`).join('\n')
        const est = plan.estimate ? `\n  runs ${plan.estimate.seat_runs} + final review by ${plan.estimate.final_review.by}; about ${plan.estimate.minutes_in_parallel} min in parallel, ${plan.estimate.minutes_one_after_another} min one after another` : ''
        return emit(design.panelApprove(ctx, { owner: ownerOf("Approval of the design panel's seats", ctx, `${table}${est}`) }))
      }
      case 'view': return emit(design.view(at()))
      case 'synthesize': return emit(design.synthesize(at(), file(), flags.author))
      case 'resolve': {
        const ctx = at()
        const objection = need(flags.objection, '--objection')
        return emit(design.resolve(ctx, objection, flags.outcome, { owner: ownerOf(`Settling the dispute "${objection}" of the design panel`, ctx, `  outcome: ${flags.outcome}`) }))
      }
      case 'decide': return emit(design.decide(at(), file(), flags.author))
      case 'amend': return emit(design.decide(at(), file(), flags.author, { amend: true, reason: flags.reason }))
      case 'critique': return emit(design.critique(at()))
      case 'gate': {
        const r = design.gate(at())
        if (!r.passed) process.exitCode = 65
        return emit(r)
      }
      case 'slices': return emit(design.setSlices(at(), readFileJson(file())))
      case 'slice-check': {
        const r = design.sliceCheck(at(), need(more[0], 'a slice id'), flags.author)
        if (!r.verified) process.exitCode = 65
        return emit(r)
      }
      case 'complete': {
        const r = design.complete(at())
        if (!r.done) process.exitCode = 65
        return emit(r)
      }
      case 'eligible': {
        const r = design.eligibility(at(), more)
        if (!r.ok) process.exitCode = 65
        return emit(r)
      }
      case 'task-status': return emit(design.taskStatus(cwd, need(flags.task, '--task')))
      case 'lesson': return emit(design.addLesson(design.open(cwd), readFileJson(file())))
      case 'lessons': return emit(pos.length > 1 ? design.lessonsFor(design.open(cwd), pos.slice(1)) : design.readLessons(design.open(cwd)))
      case 'approve': {
        const ctx = at()
        return emit(design.approve(ctx, { owner: ownerOf('Approval of the architecture', ctx) }))
      }
      case 'except': {
        const ctx = at()
        const criterion = need(flags.criterion, '--criterion')
        return emit(design.except(ctx, criterion, flags.reason, { owner: ownerOf(`An exception to the gate criterion "${criterion}"`, ctx, `  reason: ${flags.reason}`) }))
      }
      case 'unblock': {
        const ctx = at()
        return emit(design.unblock(ctx, { owner: ownerOf('Unblocking (the limits start again)', ctx, `  blocked: ${ctx.state?.blocked?.reason || '—'}`) }))
      }
      default: throw new arch.ArchError(`unknown design command '${sub || ''}'\n\n${HELP}`, 64)
    }
  }
  if (command === 'init') {
    const confirmOwner = (from, to) => ownerGate('Pointing the pipeline at another config', 'config', `  now  ${from}\n  new  ${to}\n  The config decides which checks run, who reviews and what needs your approval.`)
    return emit(arch.init(cwd, { configPath: flags.config === true ? undefined : flags.config, base: flags.base === true ? undefined : flags.base, confirmOwner }))
  }
  if (command === 'dupes') {
    const where = arch.locate(cwd)
    return emit(arch.findDuplicates(where.root, pos.length ? pos : ['**/*'], { minTokens: Number(flags['min-tokens']) || 40, threshold: Number(flags.threshold) || 0.8 }))
  }
  const ctx = arch.open(cwd)
  const owner = (what, id) => {
    if (id === 'roadmap') return ownerGate(`${what}: the roadmap, sent back ${ctx.state.roadmap_rejections || 0} times`, 'roadmap', `  last review: ${ctx.state.roadmap.last_review?.output || '—'}`)
    const t = arch.taskDef(ctx.state, id)
    const rt = ctx.state.tasks[id]
    return ownerGate(`${what}: ${t.id} — ${t.title}`, id, `  kind ${t.kind} · level ${t.level} · risk ${t.risk_class}\n  files ${t.files.join(', ')}\n  plan  ${rt.plan ? `${rt.plan.copy} (sha256 ${rt.plan.sha256.slice(0, 12)})` : '—'}${rt.blocked ? `\n  blocked: ${rt.blocked.reason}` : ''}`)
  }
  // The specification and its tests are files of the tree this was called from (a worktree, too); the ticks stay in
  // the shared state.
  if (command === 'spec' || command === 'usecase') ctx.root = arch.git(cwd, ['rev-parse', '--show-toplevel']).out
  switch (command) {
    case 'audit': return emit(arch.audit(ctx))
    case 'findings': return emit(arch.setFindings(ctx, readFileJson(need(flags.file, '--file'))))
    case 'roadmap': return emit(arch.setRoadmap(ctx, readFileJson(need(flags.file, '--file'))))
    case 'review-roadmap': return emit(arch.reviewRoadmap(ctx))
    case 'run': return emit(arch.startRun(ctx, { mode: flags.mode, confirmOwner: (run) => ownerGate('Opening a new run: a new budget of reviews and machine time; any hold or pause is lifted', 'run', `  open now  ${run.id} (${run.mode}), reviews used ${run.reviews}, machine time ${Math.round((run.machine_ms || 0) / 60000)} min\n  new mode  ${flags.mode || ctx.config.mode}`) }))
    case 'next': return emit(arch.nextActions(ctx))
    case 'plan': return emit(arch.recordPlan(ctx, need(pos[0], 'task'), path.resolve(need(flags.file, '--file')), { author: flags.author }))
    case 'review': return emit(arch.review(ctx, need(pos[0], 'task'), need(flags.kind, '--kind')))
    case 'approve': {
      const id = need(pos[0], 'task')
      arch.taskDef(ctx.state, id)
      // What was on the screen when the owner typed the id is what gets approved — or nothing does.
      const shown = arch.approvalKey(ctx.state, id)
      return emit(arch.approve(ctx, id, { owner: owner(flags.deny ? 'Denial' : 'Approval of the plan', id), shown, deny: Boolean(flags.deny), reason: flags.reason || null }))
    }
    case 'start': return emit(arch.start(ctx, need(pos[0], 'task'), { adopt: flags.adopt === true ? undefined : flags.adopt, author: flags.author === true ? undefined : flags.author }))
    case 'check': return emit(arch.check(ctx, need(pos[0], 'task')))
    case 'integrate': return emit(arch.integrate(ctx, need(pos[0], 'task')))
    case 'rollback': return emit(arch.rollback(ctx, need(pos[0], 'task'), { reason: need(flags.reason, '--reason') }))
    case 'cleanup': return emit(arch.cleanup(ctx, need(pos[0], 'task')))
    case 'spec': {
      if (pos[0] === 'check' && pos.length <= 2) return emit(spec.specCheck(ctx, pos[1]))
      if (pos[0] === 'status' && pos.length === 1) return emit(spec.specStatus(ctx))
      throw new arch.ArchError('usage: spec check [<feature>] | spec status', 64)
    }
    case 'usecase': {
      if (pos[0] !== 'verify' || pos.length !== 2) throw new arch.ArchError('usage: usecase verify <id> [--manual --note <text>]', 64)
      const id = pos[1]
      if (!flags.manual) return emit(spec.verifyUsecase(ctx, id))
      const note = need(flags.note, '--note')
      return emit(spec.verifyUsecase(ctx, id, { manual: true, note, owner: ownerGate(`Use case ${id} — verified by hand`, id, `  what was checked: ${note}`) }))
    }
    case 'sources': {
      if (!pos.length) return emit(spec.setSourceVerdicts(ctx, readFileJson(need(flags.file, '--file'))))
      if (pos[0] === 'unarchive' && pos.length === 1) return emit(spec.unarchiveSources(ctx, { owner: ownerGate('Moving the documents of the last archive run back to where they were', 'unarchive', `  archive: ${ctx.config.spec.archive_dir}/`) }))
      if (pos[0] !== 'archive' || pos.length !== 1) throw new arch.ArchError('usage: sources --file <json> | sources archive [--list] | sources unarchive', 64)
      const plan = spec.archiveCandidates(ctx)
      if (flags.list) return emit(plan)
      if (!plan.move.length) return emit({ moved: [], kept: plan.keep })
      const shown = plan.move.map((d) => `  ${d.verdict.padEnd(10)} ${d.path}\n             ${d.reason}${d.replaced_by ? ` → ${d.replaced_by}` : ''}`).join('\n')
      return emit(spec.archiveSources(ctx, { owner: ownerGate(`Moving ${plan.move.length} document(s) to ${plan.archive_dir}/ (nothing is deleted; a manifest there says where each came from)`, 'archive', shown) }))
    }
    case 'restore': return emit(arch.restore(ctx, need(pos[0], 'task')))
    case 'block': return emit(arch.setBlocked(ctx, need(pos[0], 'task'), { reason: need(flags.reason, '--reason') }))
    case 'defer': return emit(arch.setBlocked(ctx, need(pos[0], 'task'), { reason: need(flags.reason, '--reason'), defer: true }))
    case 'unblock': return emit(arch.unblock(ctx, need(pos[0], 'task'), { owner: owner('Unblocking (the retry limits start again)', need(pos[0], 'task')) }))
    case 'continue': return emit(arch.releaseHold(ctx))
    case 'pause': return emit(arch.setPaused(ctx, true, flags.reason === true ? null : flags.reason))
    case 'resume': return emit({ ...arch.setPaused(ctx, false), next: arch.nextActions(ctx) })
    case 'status': {
      const s = arch.summary(ctx)
      return emit({ ...s, next: arch.nextActions(ctx) }, `${printStatus(s)}\nnext: ${arch.nextActions(ctx).map((a) => `${a.action}${a.task ? ` ${a.task}` : ''}`).join(', ')}`)
    }
    case 'report': return flags.json ? emit({ summary: arch.summary(ctx), metrics: arch.metricDeltas(ctx.state), assessment: ctx.state.assessment }) : process.stdout.write(arch.report(ctx))
    case 'assess': return emit(arch.assess(ctx, readFileJson(need(flags.file, '--file'))))
    case 'events': {
      const file = path.join(ctx.stateDir, 'events.jsonl')
      const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : []
      return console.log(lines.slice(-(Number(flags.tail) || 40)).join('\n'))
    }
    default:
      throw new arch.ArchError(`unknown command '${command}'\n\n${HELP}`, 64)
  }
}

try {
  main()
} catch (e) {
  if (e instanceof arch.ArchError) {
    console.error(`arch: ${e.message}`)
    process.exit(e.code)
  }
  throw e
}
