// Visual Design Studio — the app-wide views: the dashboard over every run and series, and the design
// consistency pass over the concepts the owner approved (skills/visual-design/SKILL.md, «Tournament»).
//
// Both read the run directories and write one file; neither calls a model, and neither changes a run.
// The dashboard, like the per-run preview, writes nothing back: a decision leaves it as a command for the
// lead session, and an approval is only ever `collab approve` in the owner's terminal.

import fs from 'node:fs'
import path from 'node:path'
import * as vd from './vd-lib.mjs'
import * as vt from './vd-tournament.mjs'

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'))
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

// ---------- consistency ----------

const CATEGORY = { typography: 'typography', colors: 'color', color: 'color', spacing: 'spacing', radii: 'radius', radius: 'radius', materials: 'material', elevation: 'material', motion: 'motion' }
const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ')

// Tokens of one concept, from the tournament concept spec or, for a studio run, from its spec.json.
function conceptTokens(runDir, concept) {
  const out = []
  const push = (cat, t, src) => {
    const category = CATEGORY[cat]
    if (!category || !t) return
    const value = t.value ?? (t.new ? `new: ${t.token}` : t.token)
    const isNew = t.new === true || /^new\b/i.test(String(t.token || ''))
    out.push({ category, role: norm(t.role), value: String(value ?? ''), token: String(t.token ?? ''), new: isNew, source: src })
  }
  if (concept.spec_file && fs.existsSync(path.join(runDir, concept.spec_file))) {
    const spec = readJson(path.join(runDir, concept.spec_file)).concept
    for (const cat of ['typography', 'colors', 'spacing', 'radii', 'materials', 'motion']) for (const t of spec[cat] || []) push(cat, t, concept.spec_file)
  } else if (fs.existsSync(path.join(runDir, 'spec.json'))) {
    const spec = readJson(path.join(runDir, 'spec.json'))
    for (const [cat, list] of Object.entries(spec.tokens || {})) for (const t of list || []) push(cat, t, 'spec.json')
  }
  return out
}

// Selected concepts per screen: approved (gate open) by default; `pending` adds runs whose owner asked for
// approval of a concept that is not granted yet, so a direction can be checked before every grant arrives.
export function selectedConcepts(root, { approvalsDir, includePending = false } = {}) {
  const sel = []
  const latest = new Map()
  for (const r of vd.listRuns(root)) latest.set(r.state.screen, r) // listRuns is oldest first
  for (const r of latest.values()) {
    const a = r.state.approval
    if (!a) continue
    const check = vd.checkApproval(r.state, r.dir, approvalsDir)
    if (!check.ok && !includePending) continue
    let concept
    try {
      concept = vd.readConcepts(r.dir).concepts.find((c) => c.id === a.concept)
    } catch {
      continue
    }
    if (concept) sel.push({ screen: r.state.screen, run: r.state.run_id, dir: r.dir, concept, approved: check.ok })
  }
  return sel
}

// Where the screens disagree: the same category and role drawn with different values, and new tokens.
// Harmonisation is proposed (the value most screens use), never applied: changing an approved concept
// is a new version and a new approval.
export function consistency(root, opts = {}) {
  const sel = selectedConcepts(root, opts)
  const byKey = new Map()
  const newTokens = []
  for (const s of sel) {
    for (const t of conceptTokens(s.dir, s.concept)) {
      const key = `${t.category}|${t.role}`
      if (!byKey.has(key)) byKey.set(key, [])
      byKey.get(key).push({ screen: s.screen, concept: `${s.concept.id}@v${s.concept.version}`, value: t.value, token: t.token })
      if (t.new) newTokens.push({ screen: s.screen, concept: `${s.concept.id}@v${s.concept.version}`, category: t.category, role: t.role, token: t.token, value: t.value })
    }
  }
  const conflicts = []
  for (const [key, uses] of byKey) {
    const values = [...new Set(uses.map((u) => norm(u.value)))]
    if (values.length < 2) continue
    const count = (v) => uses.filter((u) => norm(u.value) === v).length
    const majority = values.sort((a, b) => count(b) - count(a))[0]
    const [category, role] = key.split('|')
    conflicts.push({
      category,
      role,
      uses,
      proposal: { value: uses.find((u) => norm(u.value) === majority).value, used_by: count(majority), of: uses.length },
      note: 'Proposal only: an approved concept changes only through a new version the owner approves again.'
    })
  }
  const noTokens = sel.filter((s) => !conceptTokens(s.dir, s.concept).length).map((s) => s.screen)
  return {
    generated_at: new Date().toISOString(),
    screens: sel.map((s) => ({ screen: s.screen, run: s.run, concept: `${s.concept.id}@v${s.concept.version}`, approved: s.approved, author: s.concept.authors?.concept || Object.values(s.concept.authors || {}).join(', ') })),
    conflicts,
    new_tokens: newTokens,
    without_tokens: noTokens,
    note: sel.length < 2 ? 'fewer than two selected screens — nothing to compare yet' : ''
  }
}

export function consistencyMarkdown(c) {
  const lines = ['# Согласованность дизайна между экранами', '', `Сформировано: ${c.generated_at}`, '']
  lines.push('| Экран | Прогон | Концепция | Одобрено | Автор |', '|---|---|---|---|---|')
  for (const s of c.screens) lines.push(`| ${s.screen} | ${s.run} | ${s.concept} | ${s.approved ? 'да' : 'запрошено'} | ${s.author} |`)
  lines.push('', `## Конфликты (${c.conflicts.length})`, '')
  for (const k of c.conflicts) {
    lines.push(`- **${k.category} / ${k.role}**: ${k.uses.map((u) => `${u.screen} ${u.concept} = ${u.value}`).join('; ')} → предложение: ${k.proposal.value} (${k.proposal.used_by} из ${k.proposal.of})`)
  }
  lines.push('', `## Новые токены (${c.new_tokens.length})`, '')
  for (const t of c.new_tokens) lines.push(`- ${t.screen} ${t.concept}: ${t.category} / ${t.role} — ${t.token} (${t.value})`)
  if (c.without_tokens.length) lines.push('', `Без машиночитаемых токенов (нужен spec.json): ${c.without_tokens.join(', ')}`)
  if (c.note) lines.push('', c.note)
  lines.push('', 'Предложения не применяются сами: изменение одобренной концепции — новая версия и новое одобрение.')
  return lines.join('\n') + '\n'
}

// ---------- dashboard ----------

export function dashboardData(root, { inventory = null, approvalsDir } = {}) {
  const base = path.join(root, '.ui-review')
  const inv = inventory && fs.existsSync(inventory) ? readJson(inventory) : null
  const runs = vd.listRuns(root).map((r) => {
    const st = r.state
    const rel = (f) => (f ? path.relative(base, path.join(r.dir, f)) : '')
    const next = vd.nextStage(st)
    let concepts = []
    try {
      concepts = vd.readConcepts(r.dir).concepts.map((c) => ({ id: c.id, name: c.name, version: c.version, image: rel(c.html_image || c.codex_image), author: c.authors?.concept || Object.values(c.authors || {}).join(', '), source: c.source || null }))
    } catch {}
    const tv = st.mode === 'tournament' ? vt.tournamentView(r.dir) : null
    // Design rationale (the competitor's first reasons) and the reviewers' travel score for each concept.
    for (const k of concepts) {
      try {
        const c = vd.readConcepts(r.dir).concepts.find((x) => x.id === k.id)
        const spec = c && c.spec_file && fs.existsSync(path.join(r.dir, c.spec_file)) ? readJson(path.join(r.dir, c.spec_file)) : null
        k.rationale = spec && spec.concept ? spec.concept.rationale.slice(0, 2) : []
        k.adaptive_risk = c ? c.adaptive_risk || '' : ''
      } catch {
        k.rationale = []
      }
      const agent = k.source && k.source.agent
      const tr = tv && agent ? tv.reviews.filter((x) => x.author === agent && x.travel_average != null).map((x) => x.travel_average) : []
      k.travel_average = tr.length ? +(tr.reduce((a, b) => a + b, 0) / tr.length).toFixed(1) : null
    }
    const gate = st.approval ? vd.checkApproval(st, r.dir, approvalsDir) : null
    return {
      run_id: st.run_id,
      screen: st.screen,
      mode: st.mode || 'studio',
      created_at: st.created_at,
      cancelled: st.cancelled,
      next: next ? `${next.id} (${next.status})` : 'done',
      stages: vd.stageIdsFor(st).map((id) => ({ id, status: st.stages[id].status })),
      baselines: vd.matchOutputs(r.dir, 'baseline-*.png').map((f) => rel(f)),
      concepts,
      preview: fs.existsSync(path.join(r.dir, 'preview.html')) ? rel('preview.html') : '',
      approval: st.approval ? { concept: `${st.approval.concept}@v${st.approval.version}`, id: st.approval.approval_id, open: gate.ok, reason: gate.reason } : null,
      competitors: tv ? tv.competitors.map((c) => ({ agent: c.agent, current: c.current, statuses: c.statuses })) : [],
      adaptive: {
        concepts: concepts.length ? Object.fromEntries((vd.readConcepts(r.dir).concepts || []).filter((c) => c.adaptive_note).map((c) => [c.id, c.adaptive_note])) : {},
        app: ['baseline', 'after'].filter((s) => fs.existsSync(path.join(r.dir, `adaptive-${s}.json`))).map((s) => ({ stage: s, rows: readJson(path.join(r.dir, `adaptive-${s}.json`)).rows.map((x) => ({ config: x.config, status: x.status })) }))
      }
    }
  })
  const seriesDir = path.join(base, 'tournaments')
  const series = fs.existsSync(seriesDir) ? fs.readdirSync(seriesDir).filter((f) => f.endsWith('.json')).sort().map((f) => vt.seriesStatus(root, f.replace(/\.json$/, ''))) : []
  const coverage = inv
    ? inv.screens.map((s) => {
        const latest = runs.filter((r) => r.screen === s.id).at(-1)
        const captured = latest ? latest.baselines.map((b) => b.replace(/^.*baseline-/, '').replace(/\.png$/, '')) : []
        return { screen: s.id, name: s.name, states: s.states.map((x) => ({ id: x.id, capturable: x.capturable, captured: captured.includes(x.id) })), run: latest ? latest.run_id : null }
      })
    : []
  const consistencyFile = path.join(base, 'consistency.json')
  return { generated_at: new Date().toISOString(), runs, series, coverage, consistency: fs.existsSync(consistencyFile) ? readJson(consistencyFile) : null }
}

export function buildDashboard(root, opts = {}) {
  const data = dashboardData(root, opts)
  const json = JSON.stringify(data).replace(/</g, '\\u003c')
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file: data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Visual Design — панель</title>
<style>
:root{color-scheme:dark light;--bg:#111;--fg:#eee;--mut:#999;--card:#1c1c1e;--line:#333;--acc:#0a84ff;--ok:#30d158;--bad:#ff453a;--warn:#ff9f0a}
@media (prefers-color-scheme: light){:root{--bg:#f5f5f7;--fg:#111;--mut:#666;--card:#fff;--line:#ddd}}
body{margin:0;font:14px -apple-system,system-ui,sans-serif;background:var(--bg);color:var(--fg)}
header{position:sticky;top:0;background:var(--bg);border-bottom:1px solid var(--line);padding:10px 16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap;z-index:2}
h1{font-size:17px;margin:0 12px 0 0} h2{font-size:15px;margin:20px 0 8px}
main{padding:0 16px 40px}
input,select,button{font:inherit;background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:5px 9px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px}
.card h3{margin:0 0 4px;font-size:15px}
.mut{color:var(--mut);font-size:12px}
.thumbs{display:flex;gap:6px;overflow-x:auto;margin:8px 0}
.thumbs figure{margin:0;flex:0 0 auto;text-align:center;font-size:11px;color:var(--mut)}
.thumbs img{height:170px;border-radius:8px;display:block;background:#000}
.st{display:inline-block;font-size:11px;border-radius:6px;padding:1px 6px;margin:2px 2px 0 0;border:1px solid var(--line)}
.st.done,.st.ok{color:var(--ok);border-color:var(--ok)} .st.failed,.st.unavailable{color:var(--bad);border-color:var(--bad)} .st.running,.st.sealed{color:var(--warn);border-color:var(--warn)}
table{border-collapse:collapse;width:100%;font-size:12px} td,th{border-bottom:1px solid var(--line);padding:4px 6px;text-align:left;vertical-align:top}
pre{white-space:pre-wrap;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px;font-size:12px}
a{color:var(--acc)}
</style></head><body>
<header><h1>Visual Design — всё приложение</h1>
<label>Экран <input id="q" placeholder="фильтр"></label>
<label>Режим <select id="mode"><option value="">все</option><option>tournament</option><option>studio</option></select></label>
<label><input type="checkbox" id="latest" checked> только последний прогон экрана</label>
<span class="mut" id="gen"></span></header>
<main>
<section><h2>Серии турниров</h2><div id="series"></div></section>
<section><h2>Покрытие экранов (инвентарь)</h2><div id="coverage"></div></section>
<section><h2>Прогоны</h2><div class="grid" id="runs"></div></section>
<section><h2>Согласованность одобренных экранов</h2><div id="cons"></div></section>
<section><h2>Команда</h2><p class="mut">Панель ничего не записывает. Кнопки собирают команду для ведущей сессии; одобрение — только <code>collab approve</code> в терминале.</p><pre id="cmd"></pre></section>
</main>
<script type="application/json" id="data">${json}</script>
<script>
const D = JSON.parse(document.getElementById('data').textContent)
const $ = (s) => document.querySelector(s)
const el = (t, a = {}, ...kids) => { const e = document.createElement(t); for (const [k, v] of Object.entries(a)) { if (k === 'text') e.textContent = v; else e.setAttribute(k, v) } for (const k of kids) if (k) e.append(k); return e }
const badge = (text, cls) => el('span', { class: 'st ' + (cls || ''), text })
$('#gen').textContent = 'обновлено ' + D.generated_at + ' · vd.mjs dashboard пересобирает'
const cmd = (c) => { $('#cmd').textContent = c + '\\n\\nСкопируйте это в чат ведущей сессии.' }
function series() {
  const box = $('#series'); box.replaceChildren()
  if (!D.series.length) { box.textContent = 'нет серий (/visual-design tournament --scope entire-app)'; return }
  for (const s of D.series) {
    const c = el('div', { class: 'card' }, el('h3', { text: s.id + ' · ' + s.scope + (s.cancelled ? ' · ОТМЕНЕНА' : '') }))
    const est = s.estimate
    c.append(el('p', { class: 'mut', text: 'Экранов: ' + Object.keys(s.screens).length + ' · партий: ' + s.batches.length + ' · вызовов: ' + Object.entries(est.agent_calls).map(([k, v]) => k + ' ' + v.calls).join(', ') + ' · ≈' + Math.round(est.wall_seconds / 60) + ' мин' + (est.assumed_timings.length ? ' (часть времени — оценка)' : '') }))
    const t = el('table'); t.append(el('tr', {}, ...['Экран', 'Прогон', 'Дальше'].map((h) => el('th', { text: h }))))
    for (const [sid, p] of Object.entries(s.progress)) t.append(el('tr', {}, el('td', { text: sid }), el('td', { text: p.run || '—' }), el('td', {}, badge(p.next, p.next === 'done' ? 'done' : ''))))
    c.append(t)
    const b1 = el('button', { text: 'следующая партия' }); b1.addEventListener('click', () => cmd('/visual-design tournament-next ' + s.id))
    const b2 = el('button', { text: 'статус' }); b2.addEventListener('click', () => cmd('/visual-design status ' + s.id))
    c.append(b1, ' ', b2); box.append(c)
  }
}
function coverage() {
  const box = $('#coverage'); box.replaceChildren()
  if (!D.coverage.length) { box.textContent = 'нет инвентаря (.ui-review/inventory.json)'; return }
  const t = el('table'); t.append(el('tr', {}, ...['Экран', 'Состояния', 'Снято', 'Прогон'].map((h) => el('th', { text: h }))))
  for (const s of D.coverage) {
    const cell = el('td'); for (const x of s.states) cell.append(badge(x.id + (x.capturable !== 'auto' ? ' (' + x.capturable + ')' : ''), x.captured ? 'ok' : x.capturable === 'unreachable' ? 'failed' : ''))
    t.append(el('tr', {}, el('td', { text: s.name + ' (' + s.screen + ')' }), cell, el('td', { text: s.states.filter((x) => x.captured).length + '/' + s.states.length }), el('td', { text: s.run || '—' })))
  }
  box.append(t)
}
function runs() {
  const q = $('#q').value.trim().toLowerCase(), mode = $('#mode').value, latest = $('#latest').checked
  let list = D.runs.filter((r) => (!q || r.screen.includes(q)) && (!mode || r.mode === mode))
  if (latest) { const m = new Map(); for (const r of list) m.set(r.screen, r); list = [...m.values()] }
  const box = $('#runs'); box.replaceChildren()
  for (const r of list.slice().reverse()) {
    const c = el('div', { class: 'card' }, el('h3', { text: r.screen + ' · ' + r.run_id.split('/')[1] + ' · ' + r.mode }))
    c.append(el('p', { class: 'mut', text: r.cancelled ? 'отменён: ' + r.cancelled.reason : 'дальше: ' + r.next }))
    const st = el('div'); for (const s of r.stages) st.append(badge(s.id, s.status)); c.append(st)
    if (r.competitors.length) {
      const t = el('table'); t.append(el('tr', {}, el('th', { text: 'Конкурент' }), el('th', { text: 'Фазы' }), el('th', { text: 'Текущий' })))
      for (const k of r.competitors) {
        const cell = el('td'); for (const [ph, v] of Object.entries(k.statuses)) { const b = badge(ph + ' ' + v.status, v.status); if (v.reason) b.title = v.reason; if (v.isolation && v.isolation.hits.length) b.append(' ⚠'); cell.append(b) }
        t.append(el('tr', {}, el('td', { text: k.agent }), cell, el('td', { text: k.current || '—' })))
      }
      c.append(t)
    }
    const th = el('div', { class: 'thumbs' })
    for (const b of r.baselines.slice(0, 2)) th.append(el('figure', {}, el('img', { src: b, alt: '' }), el('figcaption', { text: 'сейчас' })))
    for (const k of r.concepts) if (k.image) th.append(el('figure', {}, el('img', { src: k.image, alt: '' }), el('figcaption', { text: k.id + '@v' + k.version + ' ' + k.name + (k.travel_average != null ? ' · путешествия ' + k.travel_average : '') }), ...(k.rationale || []).map((x) => el('p', { class: 'mut', text: x })), ...(k.adaptive_risk ? [el('p', { class: 'mut', text: 'риск адаптивности: ' + k.adaptive_risk })] : [])))
    c.append(th)
    const an = Object.entries(r.adaptive.concepts)
    if (an.length || r.adaptive.app.length) {
      const box = el('div', { class: 'mut' }, el('b', { text: 'Адаптив: ' }))
      for (const [id, note] of an) box.append(badge(id + ' ' + note.replace('adaptive: ', ''), /FAIL/.test(note) ? 'failed' : 'ok'))
      for (const a of r.adaptive.app) for (const x of a.rows) box.append(badge('приложение ' + a.stage + ' ' + x.config + ': ' + x.status, /pass/.test(x.status) ? 'ok' : /fail|missing/.test(x.status) ? 'failed' : ''))
      c.append(box)
    }
    if (r.approval) c.append(el('p', { class: 'mut', text: 'Одобрение (концепция + спецификация): ' + r.approval.concept + ' ' + (r.approval.id || '(не связано)') + ' — ' + (r.approval.open ? 'открыто' : 'закрыто: ' + r.approval.reason) }))
    if (r.preview) c.append(el('a', { href: r.preview, text: 'сравнение экрана →' }))
    const b = el('button', { text: 'продолжить' }); b.addEventListener('click', () => cmd('/visual-design resume ' + r.run_id))
    c.append(' ', b); box.append(c)
  }
}
function cons() {
  const box = $('#cons'); box.replaceChildren()
  if (!D.consistency) { box.textContent = 'не считалась (/visual-design consistency)'; return }
  const c = D.consistency
  box.append(el('p', { text: 'Экранов: ' + c.screens.length + ' · конфликтов: ' + c.conflicts.length + ' · новых токенов: ' + c.new_tokens.length + (c.note ? ' · ' + c.note : '') }))
  const t = el('table'); t.append(el('tr', {}, ...['Категория', 'Роль', 'Где как', 'Предложение'].map((h) => el('th', { text: h }))))
  for (const k of c.conflicts) t.append(el('tr', {}, el('td', { text: k.category }), el('td', { text: k.role }), el('td', { text: k.uses.map((u) => u.screen + ' ' + u.concept + ': ' + u.value).join('; ') }), el('td', { text: k.proposal.value + ' (' + k.proposal.used_by + '/' + k.proposal.of + ')' })))
  box.append(t)
}
for (const id of ['#q', '#mode', '#latest']) $(id).addEventListener('input', runs)
series(); coverage(); runs(); cons()
</script></body></html>
`
}
