// Screen-shaped projections stay separate from HTTP so the same contract can
// be tested without a listening socket.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import * as arch from '../architecture/arch-lib.mjs'
import * as spec from '../architecture/arch-spec.mjs'
import * as design from '../architecture/arch-design.mjs'
import { standstillOf } from './standstill.mjs'
import { classifyAction } from '../collab/src/policy.mjs'

const LIVE_DECISIONS = new Set(['open', 'disputed', 'escalated'])

// The stream filter of the five stream tabs (overview, tasks, waiting, architecture, use cases): a stream's name, or
// `none` for what belongs to no stream, or null for everything. Whoever answers a request validates it first (server).
export const NO_STREAM = 'none'
const inStream = (stream, own) => !stream || (stream === NO_STREAM ? !own : own === stream)

// The streams the filter offers: those named by the project's tasks and by its specifications, sorted, no repeats.
// Read from the data — nothing here knows a stream's name.
export async function streamsView(api, root) {
  const names = new Set()
  if (api) for (const task of await api.listTasks({})) if (task.stream) names.add(task.stream)
  try {
    for (const s of spec.readSpecs(arch.open(root))) if (s.data?.stream) names.add(s.data.stream)
  } catch (error) {
    if (!(error instanceof arch.ArchError)) throw error // no pipeline in this project: its specifications name no stream
  }
  return { streams: [...names].sort() }
}

export async function overviewView(api, stream = null) {
  const status = await api.status({ stream })
  const report = api.doctor()
  return {
    initialized: true,
    journal_root: status.journal_root,
    status,
    doctor: {
      problems: report.problems || [],
      agents: report.agents || [],
      unheld_roles: report.unheld_roles || [],
      orphaned_tasks: report.orphaned_tasks || [],
      suspended_roles: report.suspended_roles || [],
      models: report.models || []
    }
  }
}

export async function tasksView(api, filters) {
  const tasks = await api.listTasks(filters)
  const reviews = api.listReviews({})
  const approvals = api.listApprovals({ pending_only: true })
  // A task written before `status_changed_at` existed has no such field. Its last write is the nearest known moment —
  // for a closed task almost always the closing itself — and it is marked approximate rather than passed off as exact.
  // The audit log was not used: review and approval transitions do not record the status they lead to.
  return tasks.map((task) => ({
    ...task,
    ...(task.status_changed_at ? {} : { status_changed_at: task.updated_at || task.created_at || null, status_changed_approx: true }),
    standstill: standstillOf(task, { reviews, approvals })
  }))
}

export async function taskView(api, taskId) {
  const task = api.getTask({ task_id: taskId })
  const reviews = api.listReviews({ task_id: taskId })
  // The tree is read from one field, `parent_task`: the parent is looked up, the children are the tasks that name this
  // one. Nothing about children is stored on the parent, so the two sides cannot disagree.
  const everyTask = await api.listTasks({})
  const brief = ({ id, title, status, owner }) => ({ id, title, status, owner: owner || null })
  const parent = task.parent_task ? everyTask.find((t) => t.id === task.parent_task) : null
  // The cost is read from the agents' own logs on demand (collab/src/usage.mjs); a log that cannot be read is "no
  // data" for that task, never a reason the page does not open.
  const costOf = (id) => {
    try {
      return api.taskUsage({ task_id: id })
    } catch {
      return null
    }
  }
  const usage = costOf(taskId)
  // The branch: this task and everything created within it, however deep (capped, and a task is counted once).
  const branch = { tasks: 0, total: { input: 0, output: 0, cache_creation: 0, cache_read: 0 }, approximate: false }
  const seen = new Set()
  const queue = [taskId]
  while (queue.length && seen.size < 60) {
    const id = queue.shift()
    if (seen.has(id)) continue
    seen.add(id)
    const cost = id === taskId ? usage : costOf(id)
    if (cost && !cost.none) {
      branch.tasks += 1
      branch.approximate ||= cost.approximate
      for (const key of Object.keys(branch.total)) branch.total[key] += cost.total[key] || 0
    }
    for (const child of everyTask) if (child.parent_task === id) queue.push(child.id)
  }
  // The skills the task's role names (roles.json): a hint for whoever takes it, shown so the owner sees what was meant.
  const skills = task.role && Array.isArray(api.config?.roles?.roles?.[task.role]?.skills) ? api.config.roles.roles[task.role].skills : []
  return {
    task,
    skills,
    usage,
    branch: { ...branch, descendants: seen.size - 1, none: branch.tasks === 0 },
    parent: parent ? brief(parent) : null,
    children: everyTask.filter((t) => t.parent_task === taskId).map(brief),
    standstill: standstillOf(task, { reviews, approvals: api.listApprovals({ pending_only: true, task_id: taskId }) }),
    reviews,
    // getMessages() also filters by who a message is addressed to, and the panel
    // reads as the lead: that would hide every message between other agents.
    // The task's page is the whole conversation about it.
    messages: api.store.list('messages', { filter: (message) => message.task_id === taskId, limit: 200 }),
    delegations: task.delegations || []
  }
}

export async function waitingView(api, stream = null) {
  const openTasks = await api.listTasks({ open: true, stream })
  const live = new Set(openTasks.map((task) => task.id))
  // What belongs to a task belongs to its stream; a question or approval with no task is seen only without a filter.
  const own = stream ? new Set((await api.listTasks({ stream })).map((task) => task.id)) : null
  const mine = (record) => !own || own.has(record.task_id)
  // A question or a review belongs to a task (open or not): the screen names that task and its status beside it.
  const byId = new Map((await api.listTasks({})).map((task) => [task.id, task]))
  const taskOf = (id) => {
    const task = id ? byId.get(id) : null
    return task ? { task_title: task.title, task_status: task.status } : null
  }
  // A task waiting for the owner, with what the owner can do about it now. Its approval may be live (approve or
  // reject it), expired (it can no longer be granted — the agent asks again, or the owner closes the task) or absent
  // (asked without one). Without this list an expired approval leaves the task stuck and the screen says "nothing".
  const waitingTasks = openTasks.filter((task) => task.status === 'waiting_for_user').map((task) => {
    const asked = api.listApprovals({ pending_only: true, task_id: task.id })
    const live = asked.find((approval) => !approval.expired) || null
    const latest = live || asked.at(-1) || null
    // The class the task waits under was fixed when it was created, by the table of that day; the same words read
    // by the table in force now may say something else (an old table missed Russian). Shown beside it, never instead:
    // the stored class is what blocks the task.
    let now = null
    try {
      if (api.config?.policy && task.action) {
        const read = classifyAction(api.config.policy, task.action)
        now = { action_class: read.action_class, reason: read.reason, recognised: read.matched.length > 0, requires_approval: read.requires_approval }
      }
    } catch {
      now = null // a policy that cannot be read is no reason to hide the task
    }
    return {
      id: task.id,
      title: task.title,
      action: task.action?.summary || (typeof task.action === 'string' ? task.action : null),
      action_class: task.action_class || latest?.action_class || null,
      owner: task.owner || task.created_by || null,
      policy_reason: latest?.policy_reason || null,
      reason: latest?.reason || null,
      approval: latest ? { id: latest.id, expired: Boolean(latest.expired), expires_at: latest.expires_at || null } : null,
      now,
      state: live ? 'live' : latest ? 'expired' : 'none'
    }
  })
  return {
    tasks: waitingTasks,
    approvals: api.listApprovals({ pending_only: true }).filter(mine).map((approval) => ({ ...approval, ...taskOf(approval.task_id) })),
    decisions: api.listDecisions({}).filter((decision) => LIVE_DECISIONS.has(decision.status) && mine(decision)).map((decision) => ({ ...decision, ...taskOf(decision.task_id) })),
    reviews: api.listReviews({ pending_only: true }).filter((review) => live.has(review.task_id)).map((review) => ({ ...review, ...taskOf(review.task_id) })),
    commands: {
      approve: 'collab approve <id>',
      reject: 'collab reject <id> --note …'
    }
  }
}

export function rosterView(api) {
  const agents = api.listAgents().map((agent) => ({
    id: agent.id,
    name: agent.name,
    provider: agent.provider,
    roles: agent.roles,
    capabilities: agent.capabilities,
    status: agent.runtime?.effective_status || 'offline'
  }))
  return {
    lead: api.config.agents?.lead || null,
    review_mode: api.config.agents?.review_mode || 'cross_vendor',
    agents,
    roles: api.registry.roles(),
    models: api.listModels()
  }
}

export const eventsView = (api, limit) => api.events({ limit })

export const setupCheckView = (api) => api.doctor()

// What the product does, as far as it has been written down (architecture/arch-spec.mjs): features, their rules
// and use cases, which use cases are verified and how, and what was decided about the project's documents.
// Read-only like the screen below it; the tick of a use case is worked out here, on every read, from the record.
// The design-first protocol of the repository: every design, its stage, panel and gate — the engine's own read-only
// view (design.view), which writes nothing. `reviewsOf(task)` gives the journal's answers, so the screen shows what
// the journal holds that the engine has not read yet; without a journal the screen still works.
export async function designsView(root, reviewsOf = null, { machineDir, journalProblem = null } = {}) {
  let ids
  try {
    ids = design.list(root)
  } catch (error) {
    if (!(error instanceof arch.ArchError)) throw error
    return { initialised: false, reason: error.message, root }
  }
  const designs = []
  for (const row of ids) {
    try {
      const ctx = design.open(root, row.id, machineDir ? { machineDir } : {})
      let journal = null
      // A design bound to a task whose journal cannot be read says so: what it shows may be behind the journal.
      let problem = ctx.state.task && !reviewsOf ? journalProblem || 'no journal for this project' : null
      if (ctx.state.task && reviewsOf) {
        try {
          journal = await reviewsOf(ctx.state.task)
        } catch (error) {
          problem = error.message
        }
      }
      designs.push({ ...design.view(ctx, { journal }), journal_problem: problem })
    } catch (error) {
      designs.push({ id: row.id, title: row.title, error: error.message })
    }
  }
  return { initialised: true, root, designs }
}

export function specView(root, stream = null) {
  let ctx
  try {
    ctx = arch.open(root)
  } catch (error) {
    if (!(error instanceof arch.ArchError)) throw error
    return { initialised: false, missing: error.code === 66, reason: error.message, root }
  }
  const status = spec.specStatus(ctx)
  const stamp = `${ctx.state.updated_at}|${status.features.map((f) => `${f.feature}:${f.error ? 'x' : f.usecases.map((u) => u.status[0]).join('')}`).join('|')}`
  // A stream's features are those whose specification names it. The totals are counted over what is left; the
  // documents and the archive are the project's and stay whole.
  if (stream) {
    status.features = status.features.filter((f) => inStream(stream, f.stream))
    for (const key of ['tested', 'manual', 'recheck', 'none']) status.totals[key] = status.features.reduce((n, f) => n + (f.counts?.[key] || 0), 0)
    status.totals.features = status.features.length
    status.totals.usecases = status.features.reduce((n, f) => n + (f.counts?.total || 0), 0)
  }
  const archive = spec.archiveCandidates(ctx)
  return {
    initialised: true,
    root: ctx.root,
    // The spec files are not the pipeline's state: their own change must redraw the screen too.
    stamp,
    ...status,
    archive: { dir: archive.archive_dir, ready: archive.move.length, held: archive.keep.length }
  }
}

// The architecture pipeline of the project (architecture/arch-lib.mjs), as the owner follows it: where each task
// stands, what waits for them, the measured numbers against the baseline, what the run has spent, the last
// transitions. Read from the pipeline's own state — which is not the journal, so this view takes a folder, not
// the journal api — and only read: nothing here takes the pipeline's lock or writes a byte. `stamp` changes with
// every recorded transition; the page polls for it and redraws when it moves.
export function architectureView(root, stream = null) {
  let ctx
  try {
    ctx = arch.open(root)
  } catch (error) {
    if (!(error instanceof arch.ArchError)) throw error
    // 66 is "not there" (no repository, no pipeline, no config, no base branch). Anything else is a pipeline
    // that exists and cannot be read, and the owner should see why.
    return { initialised: false, missing: error.code === 66, reason: error.message, root }
  }
  const { state, config } = ctx
  const summary = arch.summary(ctx)
  const eventsFile = join(ctx.stateDir, 'events.jsonl')
  const lines = existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean) : []
  const events = lines.slice(-30).reverse().map((line) => {
    try {
      const e = JSON.parse(line)
      return { at: e.at, command: e.command, event: e.event || null, kind: e.kind || null, task: e.task || null, result: e.result || e.verdict || (e.passed === undefined ? null : e.passed ? 'passed' : 'failed'), model: e.model || null, stand_in: Boolean(e.stand_in), reason: e.reason || e.error || null }
    } catch {
      return null
    }
  }).filter(Boolean)
  let next
  try {
    next = arch.nextActions(ctx)
  } catch (error) {
    next = [{ action: 'unknown', why: error.message }]
  }
  // A stream's roadmap items are those of a feature whose specification names it; an item with no feature (or a feature
  // with no stream) belongs to none. The counters of the items follow; findings, metrics, the assessment, the run's
  // budget, the next actions and the events are the pipeline's own and are not split — the answer says it is a stream's
  // view (`stream`), and the page says what stays whole.
  let items = summary.tasks
  if (stream) {
    const streamOfFeature = new Map(spec.readSpecs(ctx).filter((s) => s.data).map((s) => [s.feature, s.data.stream]))
    const featureOf = new Map(state.roadmap.tasks.map((t) => [t.id, t.feature]))
    items = items.filter((t) => inStream(stream, streamOfFeature.get(featureOf.get(t.id))))
  }
  const done = items.filter((t) => t.stage === 'done').length
  return {
    ...(stream ? { stream } : {}),
    initialised: true,
    root: ctx.root,
    stamp: `${state.updated_at}|${lines.length}`,
    updated_at: state.updated_at,
    mode: summary.mode,
    paused: state.paused,
    run: state.run
      ? { id: state.run.id, mode: state.run.mode, started_at: state.run.started_at, hold: state.run.hold?.task || null, reviews: state.run.reviews, reviews_limit: config.budgets.reviews_per_run, machine_minutes: Math.round((state.run.machine_ms || 0) / 60000), machine_minutes_limit: config.budgets.machine_minutes_per_run }
      : null,
    roadmap: { ...summary.roadmap, ...(stream ? { tasks: items.length } : {}), sent_back: state.roadmap_rejections || 0 },
    progress: { done, total: items.length },
    stages: stream ? items.reduce((n, t) => ({ ...n, [t.stage]: (n[t.stage] || 0) + 1 }), {}) : summary.stages,
    tasks: items.map((t) => {
      const rt = state.tasks[t.id]
      return {
        ...t,
        busy: t.busy ? { op: t.busy.op, since: t.busy.since } : null,
        checks: rt.checks ? { passed: rt.checks.passed, at: rt.checks.at, head: rt.checks.head.slice(0, 10), failed: rt.checks.results.filter((r) => !r.ok).map((r) => r.name) } : null,
        review: rt.review ? { verdict: rt.review.verdict, model: rt.review.model, stand_in: Boolean(rt.review.stand_in), at: rt.review.at } : rt.plan_review ? { verdict: rt.plan_review.verdict, model: rt.plan_review.model, stand_in: Boolean(rt.plan_review.stand_in), at: rt.plan_review.at, of: 'plan' } : null,
        integrated: rt.integration?.post ? rt.integration.post.slice(0, 10) : null,
        rolled_back: Boolean(rt.integration?.rolled_back)
      }
    }),
    findings: summary.findings,
    sources: { total: summary.sources, unread: Object.values(state.sources).filter((s) => s.status === 'new' || s.status === 'changed').length },
    metrics: arch.metricDeltas(state),
    baseline_at: state.baseline?.at || null,
    measured_at: state.metrics?.at || null,
    assessment: state.assessment ? { score: state.assessment.score, target: config.target_score, at: state.assessment.at, assessor: state.assessment.assessor } : { score: null, target: config.target_score },
    next,
    events
  }
}
