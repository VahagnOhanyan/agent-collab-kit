// The design panel of one task (the design-first protocol, arch-design.mjs): which competences the task needs, which
// seats that means, and what the seats hand back — positions written without seeing each other, one round of
// cross-critique, and the lead's synthesis that answers every objection. Pure: nothing here reads the disk, starts
// an agent or decides a stage; arch-design.mjs calls it and keeps the state.
//
// What the engine can hold the panel to is coverage and freshness: every needed competence has its seat's text on
// the current requirements, every seat critiqued exactly the current positions, every objection has an answer of
// the right shape, every dispute was settled by the owner. That the seats worked without seeing each other, and
// that an answer is a good answer, it cannot know: the first is the lead's procedure (fresh sessions, briefs without
// the others' text), the second is the final reviewer's to judge.

import crypto from 'node:crypto'

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex')
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v)

export const PANEL_THRESHOLDS = Object.freeze(['off', 'MEDIUM', 'HIGH'])
export const DEFAULT_PANEL = Object.freeze({
  // From which impact a design gets a panel; `off` — only when the facts ask for one (`"panel": true`).
  threshold: 'HIGH',
  // Competences that are not required by a signal but wanted anyway, e.g. { "ux": true }.
  optional: {},
  // The model the lead is advised to start each seat on (a ref of the model registry, e.g. "sonnet", "opus").
  models: { system_architect: 'sonnet', alternative_architect: 'opus', product_owner: 'sonnet', requirements_analyst: 'sonnet', ux_specialist: 'sonnet', security_specialist: 'opus', platform_specialist: 'sonnet', test_strategist: 'sonnet' },
  // Who reads the whole package once at the end (the critic's journal review): the lead's procedure, not routing.
  final_reviewer: 'codex',
  // The estimate `design panel` shows the owner before the seats start: minutes one seat's run takes, and the final review.
  run_minutes: 8,
  final_minutes: 20
})
const MODEL_REF = /^[a-z0-9][a-z0-9.-]{0,40}$/
const ARCHITECTS = ['system_architect', 'alternative_architect']
const SEVERITIES = ['blocker', 'major', 'minor', 'nit']
const VERDICTS = ['accepted', 'rejected', 'disputed']

// What a panel setting may say — the same check for the owner panel, `collab notes install` and the engine.
export function panelProblems(panel, roles, competences, modelRefs = null) {
  const out = []
  if (panel === undefined) return out
  if (!isObject(panel)) return ['"panel" is an object: threshold, optional, models, final_reviewer']
  for (const key of Object.keys(panel)) if (!Object.hasOwn(DEFAULT_PANEL, key)) out.push(`"panel.${key}" is not a setting — the settings are ${Object.keys(DEFAULT_PANEL).join(', ')}`)
  if (panel.threshold !== undefined && !PANEL_THRESHOLDS.includes(panel.threshold)) out.push(`"panel.threshold" is one of ${PANEL_THRESHOLDS.join(', ')}`)
  if (panel.optional !== undefined) {
    if (!isObject(panel.optional)) out.push('"panel.optional" is an object: competence → true | false')
    else for (const [name, on] of Object.entries(panel.optional)) {
      if (!Object.hasOwn(competences, name)) out.push(`"panel.optional.${name}" is not a competence — they are ${Object.keys(competences).join(', ')}`)
      else if (competences[name].required === 'panel') out.push(`"panel.optional.${name}" is not optional: ${name} is in every panel`)
      else if (typeof on !== 'boolean') out.push(`"panel.optional.${name}" is true or false`)
    }
  }
  if (panel.models !== undefined) {
    if (!isObject(panel.models)) out.push('"panel.models" is an object: role → model ref')
    else for (const [role, ref] of Object.entries(panel.models)) {
      if (!Object.hasOwn(roles, role)) out.push(`"panel.models.${role}" is not a role`)
      else if (typeof ref !== 'string' || !MODEL_REF.test(ref)) out.push(`"panel.models.${role}" is a model ref (letters, digits, dot, dash)`)
      else if (modelRefs && !modelRefs.includes(ref)) out.push(`"panel.models.${role}": "${ref}" is not in the model registry (collab models)`)
    }
  }
  for (const key of ['run_minutes', 'final_minutes']) if (panel[key] !== undefined && !(Number.isInteger(panel[key]) && panel[key] >= 1 && panel[key] <= 240)) out.push(`"panel.${key}" is a whole number of minutes, 1–240`)
  if (panel.final_reviewer !== undefined && (typeof panel.final_reviewer !== 'string' || !/^[a-z0-9-]{1,40}$/.test(panel.final_reviewer))) out.push('"panel.final_reviewer" is an agent id from the roster')
  return out
}

// Defaults ← machine ← project, key by key; `optional` and `models` are merged entry by entry.
export function effectivePanel(machine = {}, project = {}) {
  const pick = (key) => (project?.[key] !== undefined ? project[key] : machine?.[key] !== undefined ? machine[key] : DEFAULT_PANEL[key])
  const source = (key) => (project?.[key] !== undefined ? 'project' : machine?.[key] !== undefined ? 'machine' : 'default')
  return {
    threshold: pick('threshold'),
    optional: { ...(machine?.optional || {}), ...(project?.optional || {}) },
    models: { ...DEFAULT_PANEL.models, ...(machine?.models || {}), ...(project?.models || {}) },
    final_reviewer: pick('final_reviewer'),
    run_minutes: pick('run_minutes'),
    final_minutes: pick('final_minutes'),
    sources: Object.fromEntries(Object.keys(DEFAULT_PANEL).map((k) => [k, source(k)]))
  }
}

// Why a competence is required for this task, or null.
export function requiredBy(rule, facts) {
  if (rule === 'panel') return 'the panel is on'
  if (rule === 'ux_impact') return ['MEDIUM', 'HIGH'].includes(facts.ux_impact) ? `ux_impact ${facts.ux_impact}` : null
  if (rule === 'risk_class') return facts.risk_class && facts.risk_class !== 'none' ? `risk class ${facts.risk_class}` : null
  if (rule === 'platform') return facts.signals?.new_module || facts.signals?.sdk_migration ? [facts.signals.new_module && 'a new module', facts.signals.sdk_migration && 'an SDK migration'].filter(Boolean).join(' and ') : null
  return null
}

// The competence map of one task: the lead's choice (`competences` in the facts) over what the signals require and
// what the settings want. A required competence cannot be declined; an unknown one is refused; a map, once made,
// only grows (`before`). Returns { competences, roles, problems }.
export function resolveCompetences(competences, { declared = {}, facts, settings, before = null }) {
  const problems = []
  if (declared !== undefined && !isObject(declared)) return { competences: {}, roles: [], problems: ['"competences" is an object: name → { "need": true | false, "why": "…" }'] }
  for (const [name, entry] of Object.entries(declared || {})) {
    if (!Object.hasOwn(competences, name)) problems.push(`competence "${name}" is not one of ${Object.keys(competences).join(', ')}`)
    else if (!isObject(entry) || typeof entry.need !== 'boolean') problems.push(`competence "${name}": { "need": true | false, "why": "…" }`)
    else if (entry.need === true && !(typeof entry.why === 'string' && entry.why.trim().length >= 10)) problems.push(`competence "${name}": "why" says what this seat will look at in this task (10+ characters)`)
  }
  const out = {}
  for (const [name, def] of Object.entries(competences)) {
    const lead = Object.hasOwn(declared || {}, name) && isObject(declared[name]) ? declared[name] : null
    const because = requiredBy(def.required, facts)
    const earlier = before?.[name]?.need === true
    if (because && lead?.need === false) problems.push(`competence "${name}" is required (${because}) — the lead cannot decline it`)
    const need = Boolean(because) || earlier || lead?.need === true || settings.optional?.[name] === true
    // The owner decides whether a seat is worth its cost from this: what the seat will look at in THIS task, in the
    // lead's words — for a required seat too (the rule says it must be there, not what it is for here).
    const why = lead?.need === true ? String(lead.why).trim() : earlier ? before[name].why : null
    if (need && !why) problems.push(`competence "${name}" is in the panel (${because ? `required: ${because}` : settings.optional?.[name] === true ? 'wanted by the settings' : 'chosen earlier'}) — say in its "why" what it will look at in this task, so the owner can judge it`)
    out[name] = { need, required: Boolean(because), rule: because ? `required: ${because}` : settings.optional?.[name] === true ? 'wanted by the settings' : null, why: need ? why : String(lead?.why || '') }
  }
  const roles = [...new Set(Object.entries(out).filter(([, c]) => c.need).flatMap(([name]) => competences[name].roles))]
  return { competences: out, roles, problems }
}

// A seat's instructions for one stage: changing them is another seat, whose earlier texts no longer count.
// `sig(role, stage)` is given by the engine (it knows the configured roles).
// The seats that write a position (architects write their proposals), and the seats that critique.
export const positionSeats = (panel) => panel.roles.filter((r) => r !== 'requirements_analyst' && !ARCHITECTS.includes(r))
export const critiqueSeats = (panel) => panel.roles.filter((r) => r !== 'requirements_analyst')

// What the current positions are — the proposals and the positions answering the current requirements.
export const positionInputs = (s, role, sig) => sha256(JSON.stringify(['position', s.requirements?.sha256 || null, sig(role, 'position')]))
export const currentPositions = (s, sig) => (s.positions || []).filter((p) => p.inputs === positionInputs(s, p.role, sig))
// The bundle a critique is about: exactly these seats' texts.
export function positionBundle(s, proposals, sig) {
  return sha256(JSON.stringify([s.panel?.roles || [], proposals.map((p) => [p.role, p.sha256]).sort(), currentPositions(s, sig).map((p) => [p.role, p.sha256, p.inputs]).sort()]))
}
export const critiqueInputs = (bundle, role, sig) => sha256(JSON.stringify(['critique', bundle, sig(role, 'critique')]))
export const currentCritiques = (s, bundle, sig) => (s.panel_critiques || []).filter((c) => c.inputs === critiqueInputs(bundle, c.role, sig))
// What a synthesis answers: these critiques, each with what IT answered.
export const critiqueBundle = (critiques) => sha256(JSON.stringify(critiques.map((c) => [c.role, c.sha256, c.inputs]).sort()))
export const synthesisIdentity = (text, cbundle) => sha256(JSON.stringify([sha256(text), cbundle]))
export const currentSynthesis = (s, cbundle) => (s.synthesis && s.synthesis.critique_bundle === cbundle ? s.synthesis : null)
export const objectionsOf = (critiques) => critiques.flatMap((c) => c.objections.map((o) => ({ ...o, key: `${c.role}:${o.id}`, by: c.role })))

// A critique a seat hands back: { "objections": [{ id, about, severity, claim, evidence?, instead? }] }.
export function parseCritique(text, aboutRoles) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { problem: 'a critique is JSON: {"objections": [{"id", "about", "severity", "claim", "evidence", "instead"}]} — an empty list says "no objections"' }
  }
  if (!isObject(parsed) || !Array.isArray(parsed.objections)) return { problem: 'a critique needs "objections": a list, empty if there are none' }
  const ids = new Set()
  for (const o of parsed.objections) {
    if (!isObject(o) || !/^[A-Za-z0-9._-]{1,40}$/.test(o.id || '') || ids.has(o.id)) return { problem: `objection ${JSON.stringify(o?.id)}: a unique id of letters, digits, dot, dash, underscore` }
    ids.add(o.id)
    if (!aboutRoles.includes(o.about) && o.about !== 'requirements') return { problem: `objection ${o.id}: "about" is a seat whose text it answers (${aboutRoles.join(', ')}) or "requirements"` }
    if (!SEVERITIES.includes(o.severity)) return { problem: `objection ${o.id}: "severity" is one of ${SEVERITIES.join(', ')}` }
    if (typeof o.claim !== 'string' || o.claim.trim().length < 10) return { problem: `objection ${o.id}: "claim" says what is wrong (10+ characters)` }
  }
  return { objections: parsed.objections.map((o) => ({ id: o.id, about: o.about, severity: o.severity, claim: o.claim.trim(), evidence: String(o.evidence || '').trim(), instead: String(o.instead || '').trim() })) }
}

// The lead's synthesis: { "answers": [{ objection: "<seat>:<id>", verdict, why, disposition? }] } — exactly one answer
// per current objection. Accepted names where the architecture takes it (a contract section or "requirements");
// rejected carries the reasoning; disputed is the owner's to settle.
export function parseSynthesis(text, objections, sections) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { problem: 'the synthesis is JSON: {"answers": [{"objection": "<seat>:<id>", "verdict": "accepted" | "rejected" | "disputed", "why", "disposition"}]}' }
  }
  if (!isObject(parsed) || !Array.isArray(parsed.answers)) return { problem: 'the synthesis needs "answers": one per objection' }
  const keys = new Set(objections.map((o) => o.key))
  const seen = new Set()
  for (const a of parsed.answers) {
    if (!isObject(a) || !keys.has(a.objection)) return { problem: `answer to ${JSON.stringify(a?.objection)}: no such objection in the current critiques` }
    if (seen.has(a.objection)) return { problem: `objection ${a.objection} is answered twice` }
    seen.add(a.objection)
    if (!VERDICTS.includes(a.verdict)) return { problem: `answer to ${a.objection}: "verdict" is one of ${VERDICTS.join(', ')}` }
    const why = String(a.why || '').trim()
    if (a.verdict === 'accepted' && !(sections.includes(a.disposition) || a.disposition === 'requirements')) return { problem: `answer to ${a.objection}: an accepted objection names where the architecture takes it — "disposition" is one of ${[...sections, 'requirements'].join(', ')}` }
    if (a.verdict === 'rejected' && why.length < 40) return { problem: `answer to ${a.objection}: a rejection carries its reasoning (40+ characters in "why")` }
    if (why.length < 10) return { problem: `answer to ${a.objection}: "why" (10+ characters)` }
  }
  const missing = [...keys].filter((k) => !seen.has(k))
  if (missing.length) return { problem: `not answered: ${missing.join(', ')} — every objection gets an answer` }
  return { answers: parsed.answers.map((a) => ({ objection: a.objection, verdict: a.verdict, why: String(a.why).trim(), ...(a.disposition ? { disposition: a.disposition } : {}) })) }
}

// What the owner approves: the seats and why each one is there.
export const rosterIdentity = (s) => sha256(JSON.stringify([s.panel?.roles || [], Object.entries(s.panel?.competences || {}).map(([k, c]) => [k, c.need, c.why]).sort()]))
export const rosterApproved = (s) => Boolean(s.panel?.approved) && s.panel.approved.identity === rosterIdentity(s)

// The panel's own gate criteria, as { criterion, pass, evidence, missing } — added to the gate when the design has a
// panel. `proposals` stays the gate's own criterion. `waived` — the criteria the owner excepted: the next criterion
// then stands on what there is, not on what was waived.
export function panelCriteria(s, proposals, sig, waived = new Set()) {
  const out = []
  out.push({ criterion: 'roster', pass: rosterApproved(s), evidence: rosterApproved(s) ? `the owner approved ${s.panel.roles.length} seat(s) ${s.panel.approved.at}` : s.panel.approved ? 'the seats or their reasons changed since the owner approved them' : 'the owner has not approved the seats yet (`design panel-approve`)' })
  const positions = currentPositions(s, sig)
  const missingPositions = positionSeats(s.panel).filter((r) => !positions.some((p) => p.role === r))
  const missingProposals = ARCHITECTS.filter((r) => s.panel.roles.includes(r) && !proposals.some((p) => p.role === r))
  out.push({ criterion: 'panel', pass: Boolean(s.requirements) && !missingPositions.length && !missingProposals.length, missing: [...missingProposals, ...missingPositions], evidence: !s.requirements ? 'no requirements yet: positions answer them' : missingPositions.length || missingProposals.length ? `no text on the current requirements from: ${[...missingProposals, ...missingPositions].join(', ')}` : `${positions.length} position(s) and ${proposals.length} proposal(s) on the current requirements — independence declared by the lead, not certified` })
  const bundle = positionBundle(s, proposals, sig)
  const critiques = currentCritiques(s, bundle, sig)
  const missingCritiques = critiqueSeats(s.panel).filter((r) => !critiques.some((c) => c.role === r))
  const named = (n) => out.find((c) => c.criterion === n)
  const positionsIn = named('panel').pass || waived.has('panel')
  out.push({ criterion: 'cross_critique', pass: positionsIn && !missingCritiques.length, missing: missingCritiques, evidence: !positionsIn ? 'the positions are not all in' : missingCritiques.length ? `no critique of the current positions from: ${missingCritiques.join(', ')}` : `${critiques.length} critique(s), ${objectionsOf(critiques).length} objection(s)` })
  const critiquesIn = named('cross_critique').pass || (waived.has('cross_critique') && positionsIn)
  const synthesis = critiquesIn ? currentSynthesis(s, critiqueBundle(critiques)) : null
  out.push({ criterion: 'answers', pass: Boolean(synthesis), evidence: !critiquesIn ? 'the critiques are not all in' : synthesis ? `${synthesis.answers.length} answer(s) by ${synthesis.author}: ${['accepted', 'rejected', 'disputed'].map((v) => `${synthesis.answers.filter((a) => a.verdict === v).length} ${v}`).join(', ')}` : 'no synthesis of the current critiques (`design synthesize`)' })
  const disputed = synthesis ? synthesis.answers.filter((a) => a.verdict === 'disputed') : []
  const open = disputed.filter((a) => !(s.resolutions || []).some((r) => r.objection === a.objection && r.synthesis === synthesis.identity))
  out.push({ criterion: 'disputes', pass: Boolean(synthesis) && !open.length, missing: open.map((a) => a.objection), evidence: !synthesis ? 'no synthesis yet' : open.length ? `the owner has not settled: ${open.map((a) => a.objection).join(', ')}` : disputed.length ? `${disputed.length} settled by the owner` : 'no disputes' })
  return out
}

// Everything the panel produced that the final review and the gate stand on.
export function panelIdentity(s, proposals, sig) {
  if (!s.panel) return null
  const bundle = positionBundle(s, proposals, sig)
  const critiques = currentCritiques(s, bundle, sig)
  const synthesis = currentSynthesis(s, critiqueBundle(critiques))
  return [s.panel.roles, Object.entries(s.panel.competences).map(([k, c]) => [k, c.need]), bundle, critiqueBundle(critiques), synthesis?.identity || null, (s.resolutions || []).filter((r) => r.synthesis === synthesis?.identity).map((r) => [r.objection, r.outcome]).sort()]
}
