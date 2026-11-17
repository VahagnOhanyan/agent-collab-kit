// План до правки — проверка ведущей сессии Claude Code (hooks/plan-gate.mjs; codex-guard снят 16.11.2026). Настройка — только из доверенного реестра проекта (`collab project --json` →
// `<registryDir>/<projectId>/project.json`, ключ `plan_gate: {"plans_dir": …, "paths": […]}`), не из
// репозитория. Правка файла под `paths` без плана со строками «Маршрут:» и `ux_impact:` — запрет.
// Текущий план — последний файл `plans_dir/*.md`, упомянутый в транскрипте этой сессии (каталог планов
// общий у параллельных сессий), иначе самый свежий. Правки в самом каталоге планов не проверяются.
//
// Архитектурный гейт (`plan_gate.arch_gate`) снят вместе с движком проектирования 16.11.2026: ключ в реестре
// ничего не включает; порядок проектирования — скилл `development`, проверка — тестами и ревью.
//
// Это ведущая сессия, а не граница безопасности: нет collab, нет проекта, нет настройки — null (проход).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { IS_WINDOWS, collabProject, expandUser, isInside, realpathLoose, relativeSlashed } from './paths.mjs';

const UX_IMPACT_LINE = /^[\s>*`|-]*ux_impact:\s*[*`]*\s*(NONE|LOW|MEDIUM|HIGH)\b/m;

function planGateConfig(info, home) {
  const { projectId, registryDir, codeRoot } = info;
  if (![projectId, registryDir, codeRoot].every((v) => typeof v === 'string')) return null;
  const file = path.join(registryDir, projectId, 'project.json');
  let gate;
  let raw = null;
  try {
    raw = readFileSync(file, 'utf8');
    gate = JSON.parse(raw).plan_gate;
  } catch (error) {
    // Нет файла или он не читается — нет настройки: это порядок ведущей, а не граница безопасности.
    return null;
  }
  if (!gate || typeof gate !== 'object' || typeof gate.plans_dir !== 'string' || !Array.isArray(gate.paths)) return null;
  let plansDir = expandUser(gate.plans_dir, home);
  if (!path.isAbsolute(plansDir)) plansDir = path.join(codeRoot, plansDir);
  return {
    codeRoot: realpathLoose(codeRoot),
    plansDir: realpathLoose(plansDir),
    // Как агент мог написать путь в транскрипте: как настроено или уже разрешённый.
    plansSpellings: [...new Set([path.normalize(plansDir), realpathLoose(plansDir)])],
    paths: gate.paths.filter((p) => typeof p === 'string' && p),
    l0Exclude: Array.isArray(gate.l0_exclude) ? gate.l0_exclude.filter((p) => typeof p === 'string' && p) : [],
  };
}

function underAny(rel, prefixes) {
  return prefixes.some((p) => rel === p.replace(/\/+$/, '') || rel.startsWith(p.endsWith('/') ? p : `${p}/`));
}

// Объявление L0 — вызов оболочки `echo 'L0: <что>'` ведущей сессии после последнего сообщения владельца.
// Текст ответа до вызова инструмента в транскрипт к этому моменту не записан (проверено 13.11.2026),
// а вызов инструмента — записан; владелец видит его в ленте. Вывод инструментов и сообщения субагентов
// объявлением не считаются: иначе чтение файла со строкой «L0:» само открывало бы гейт.
// Форма строгая: одна команда `echo` с непустым описанием в кавычках, без редиректов и продолжений.
const L0_ECHO = /^\s*echo\s+(['"])L0:[^'"\n]*[^\s'"][^'"\n]*\1\s*$/;
const WRITE_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

// Одно объявление — одна правка: любая запись инструментом после объявления его расходует (текущая правка
// в транскрипт ещё не записана). Транскрипт не читается или в нём непустая неразбираемая строка — false.
export function l0Declared(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return false;
  let lines;
  try {
    lines = readFileSync(transcriptPath, 'utf8').split('\n');
  } catch {
    return false;
  }
  let declared = false;
  for (const line of lines) {
    if (line.trim() === '') continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return false; // повреждённая запись могла быть новой просьбой владельца
    }
    if (!entry || typeof entry !== 'object') return false;
    if (entry.isSidechain === true) continue;
    const content = entry.message?.content;
    if (entry.type === 'user' && entry.isMeta !== true) {
      const fromOwner = typeof content === 'string' || (Array.isArray(content) && content.some((b) => b?.type === 'text'));
      if (fromOwner) declared = false; // новая просьба — прежнее объявление не действует
    } else if (entry.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type !== 'tool_use') continue;
        if (b.name === 'Bash' && L0_ECHO.test(String(b.input?.command ?? ''))) declared = true;
        else if (WRITE_TOOLS.has(b.name)) declared = false; // объявление израсходовано
      }
    }
  }
  return declared;
}

// Маленькая правка: Edit/MultiEdit без replace_all; изменённая часть (без общих начальных и конечных строк
// контекста) — не больше L0_MAX_LINES строк и L0_MAX_BYTES байт с каждой стороны, в сумме по всем правкам.
// Write и NotebookEdit — никогда: размер изменения без файла не измерить.
const L0_MAX_LINES = 5;
const L0_MAX_BYTES = 600;

function changedPart(oldText, newText) {
  const a = String(oldText ?? '').split('\n');
  const b = String(newText ?? '').split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const removed = a.slice(head, a.length - tail);
  const added = b.slice(head, b.length - tail);
  const bytes = (lines) => Buffer.byteLength(lines.join('\n'), 'utf8');
  return { removed: removed.length, added: added.length, removedBytes: bytes(removed), addedBytes: bytes(added) };
}

export function l0SmallEdit(toolName, input) {
  let edits;
  if (toolName === 'Edit') edits = [input];
  else if (toolName === 'MultiEdit' && Array.isArray(input?.edits)) edits = input.edits;
  else return false;
  const total = { removed: 0, added: 0, removedBytes: 0, addedBytes: 0 };
  for (const e of edits) {
    if (!e || typeof e !== 'object' || e.replace_all === true) return false;
    const d = changedPart(e.old_string, e.new_string);
    for (const k of Object.keys(total)) total[k] += d[k];
  }
  return total.removed <= L0_MAX_LINES && total.added <= L0_MAX_LINES
    && total.removedBytes <= L0_MAX_BYTES && total.addedBytes <= L0_MAX_BYTES;
}

// Разделители в написании пути — любые (в JSON-транскрипте обратный слеш удвоен).
function spellingPattern(spelling) {
  return spelling
    .split(/[\\/]+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('(?:\\\\\\\\|\\\\|/)+');
}

function currentPlan(plansDir, transcriptPath, spellings) {
  let names;
  try {
    names = readdirSync(plansDir).filter((n) => n.endsWith('.md'));
  } catch {
    return null;
  }
  if (names.length === 0) return null;
  if (typeof transcriptPath === 'string' && transcriptPath) {
    try {
      const text = readFileSync(transcriptPath, 'utf8');
      const alternatives = (spellings.length ? spellings : [plansDir]).map(spellingPattern).join('|');
      const re = new RegExp(`(?:${alternatives})(?:\\\\\\\\|\\\\|/)+([^"'\\s\\\\/]+\\.md)`, IS_WINDOWS ? 'gi' : 'g');
      const mentioned = [...text.matchAll(re)].map((m) => m[1]);
      for (const name of mentioned.reverse()) {
        const hit = names.find((n) => (IS_WINDOWS ? n.toLowerCase() === name.toLowerCase() : n === name));
        if (hit) return hit;
      }
    } catch {
      // транскрипт недоступен — решает самый свежий план
    }
  }
  return names.reduce((best, n) => (statSync(path.join(plansDir, n)).mtimeMs > statSync(path.join(plansDir, best)).mtimeMs ? n : best));
}

// targets — пути правки как пришли от хоста (абсолютные или от cwd). Возвращает текст запрета или null.
// options.l0 — объявлена ли L0 и мала ли правка (считает вызывающий хук); тогда правка вне l0_exclude проходит без плана.
export function planProblem(targets, cwd, transcriptPath, home, options = {}) {
  if (targets.length === 0 || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  const info = collabProject(cwd, home);
  const gate = info ? planGateConfig(info, home) : null;
  if (!gate) return null;
  const gated = [];
  for (const target of targets) {
    const resolved = realpathLoose(path.isAbsolute(target) ? target : path.join(cwd, target));
    if (isInside(gate.plansDir, resolved)) continue;
    if (!isInside(gate.codeRoot, resolved)) continue;
    const rel = relativeSlashed(gate.codeRoot, resolved);
    if (underAny(rel, gate.paths)) gated.push(rel);
  }
  if (gated.length === 0) return null;
  if (options.l0 === true && !gated.some((rel) => underAny(rel, gate.l0Exclude))) return null;
  const name = currentPlan(gate.plansDir, transcriptPath, gate.plansSpellings);
  if (!name) {
    return `правка ${gated[0]} — код проекта, а в ${gate.plansDir} нет плана. Запиши план (со строками «Маршрут:» и «ux_impact:») до первой правки.`;
  }
  const text = readFileSync(path.join(gate.plansDir, name), 'utf8');
  const missing = [
    ['«Маршрут:»', text.includes('Маршрут:')],
    ['«ux_impact:»', UX_IMPACT_LINE.test(text)],
  ].filter(([, ok]) => !ok).map(([label]) => label);
  if (missing.length > 0) {
    return `правка ${gated[0]} — код проекта, а в текущем плане ${name} нет строк ${missing.join(' и ')}. Допиши их в план до первой правки — в файл, не в реплику.`;
  }
  return null;
}
