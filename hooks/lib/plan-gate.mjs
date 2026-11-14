// План до правки — общая проверка для ведущих сессий (Claude Code: hooks/plan-gate.mjs, Codex:
// hooks/codex-guard.mjs). Настройка — только из доверенного реестра проекта (`collab project --json` →
// `<registryDir>/<projectId>/project.json`, ключ `plan_gate: {"plans_dir": …, "paths": […]}`), не из
// репозитория. Правка файла под `paths` без плана со строками «Маршрут:» и `ux_impact:` — запрет.
// Текущий план — последний файл `plans_dir/*.md`, упомянутый в транскрипте этой сессии (каталог планов
// общий у параллельных сессий), иначе самый свежий. Правки в самом каталоге планов не проверяются.
//
// Архитектурный гейт — тем же ключом реестра: `plan_gate.arch_gate: true`. Тогда план обязан назвать
// `arch_impact:`, а при MEDIUM/HIGH — ещё `design: <id>`, и правка кода проходит только пока движок
// (architecture/arch-design.mjs, предикат eligibility) подтверждает: архитектура прошла гейт, улики
// действительны, путь входит в файлы этого проекта. Одобрение читается у движка, а не из плана: строка
// плана лишь называет, чей это проект. Гейт включён, а состояние не читается — отказ, не проход.
// Граница: хук видит правки инструментами записи; запись через оболочку ловят `design slice-check`
// и `design complete` (изменённые файлы), а не он.
//
// Это ведущая сессия, а не граница безопасности: нет collab, нет проекта, нет настройки — null (проход).
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IS_WINDOWS, collabProject, expandUser, isInside, realpathLoose, relativeSlashed } from './paths.mjs';

const UX_IMPACT_LINE = /^[\s>*`|-]*ux_impact:\s*[*`]*\s*(NONE|LOW|MEDIUM|HIGH)\b/m;
const ARCH_IMPACT_LINE = /^[\s>*`|-]*arch_impact:\s*[*`]*\s*(LOW|MEDIUM|HIGH)\b/m;
const DESIGN_LINE = /^[\s>*`|-]*design:\s*[*`]*\s*([A-Za-z0-9][A-Za-z0-9._-]{0,63})/m;
const ARCH_CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'architecture', 'arch.mjs');

const IMPACT_RANK = { LOW: 0, MEDIUM: 1, HIGH: 2 };

// Что движок говорит о проекте архитектуры и этих путях: null — реализация допущена, иначе причина отказа.
// Уровень проекта у движка должен быть не ниже заявленного в плане: проект поменьше не одобряет задачу побольше.
function designProblem(id, codeRoot, files, planImpact) {
  let r;
  try {
    r = spawnSync(process.execPath, [ARCH_CLI, 'design', 'eligible', id, ...files, '--json'], { cwd: codeRoot, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    return `движок не запустился (${error.message})`;
  }
  try {
    const answer = JSON.parse(r.stdout);
    if (r.status === 0 && answer?.ok === true && answer.impact in IMPACT_RANK) {
      return IMPACT_RANK[answer.impact] >= IMPACT_RANK[planImpact] ? null : `это проект уровня ${answer.impact}, а план объявил ${planImpact}`;
    }
    if (r.status === 65 && typeof answer?.reason === 'string') return answer.reason;
  } catch {
    // не ответ движка — ниже
  }
  return `состояние проекта не читается (${(r.stderr || r.error?.message || `код ${r.status}`).trim().slice(0, 200)})`;
}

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
    // Нет файла — нет настройки, как и раньше. Файл есть, но не читается или не разбирается: если по его тексту
    // нельзя доказать, что архитектурный гейт выключен, — это сбой включённого гейта, а не его отсутствие.
    if (error?.code === 'ENOENT') return null;
    if (raw !== null && !/"arch_gate"\s*:\s*true/.test(raw)) return null;
    return { broken: `реестр проекта ${file} не ${raw === null ? 'читается' : 'разбирается'} (${error?.code || error?.message || error})`, codeRoot: realpathLoose(codeRoot) };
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
    archGate: gate.arch_gate === true,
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
  if (gate.broken) {
    const inside = targets.map((t) => realpathLoose(path.isAbsolute(t) ? t : path.join(cwd, t))).find((p) => isInside(gate.codeRoot, p));
    return inside ? `правка ${relativeSlashed(gate.codeRoot, inside)}: ${gate.broken}; архитектурный гейт может быть включён, без настройки правка не проходит. Почини файл реестра.` : null;
  }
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
  let name;
  try {
    name = currentPlan(gate.plansDir, transcriptPath, gate.plansSpellings);
  } catch (error) {
    // С включённым архитектурным гейтом сбой выбора плана — отказ: обёртка хука приняла бы исключение за проход.
    if (gate.archGate) return `правка ${gated[0]} — код проекта, а текущий план в ${gate.plansDir} определить не удалось (${error.code || error.message}); архитектурный гейт включён, без плана правка не проходит.`;
    throw error;
  }
  if (!name) {
    return `правка ${gated[0]} — код проекта, а в ${gate.plansDir} нет плана. Запиши план (со строками «Маршрут:» и «ux_impact:»${gate.archGate ? ', «arch_impact:»' : ''}) до первой правки.`;
  }
  let text;
  try {
    text = readFileSync(path.join(gate.plansDir, name), 'utf8');
  } catch (error) {
    // С включённым архитектурным гейтом нечитаемый план — отказ: обёртка хука приняла бы исключение за проход.
    if (gate.archGate) return `правка ${gated[0]} — код проекта, а текущий план ${name} не читается (${error.code || error.message}); архитектурный гейт включён, без плана правка не проходит.`;
    throw error;
  }
  const impact = text.match(ARCH_IMPACT_LINE)?.[1];
  const missing = [
    ['«Маршрут:»', text.includes('Маршрут:')],
    ['«ux_impact:»', UX_IMPACT_LINE.test(text)],
    ['«arch_impact:»', !gate.archGate || Boolean(impact)],
  ].filter(([, ok]) => !ok).map(([label]) => label);
  if (missing.length > 0) {
    return `правка ${gated[0]} — код проекта, а в текущем плане ${name} нет строк ${missing.join(' и ')}. Допиши их в план до первой правки — в файл, не в реплику.`;
  }
  if (!gate.archGate) return null;
  const design = text.match(DESIGN_LINE)?.[1];
  // LOW без названного проекта — обычный путь. Названный проект спрашивается всегда: он мог вырасти.
  if (impact === 'LOW' && !design) return null;
  if (!design) {
    return `правка ${gated[0]} — код проекта, план ${name} объявил arch_impact ${impact}, а строки «design: <id>» в нём нет. Сначала архитектура: /architecture design (classify → … → gate), затем id проекта — строкой в план.`;
  }
  let problem;
  try {
    problem = designProblem(design, gate.codeRoot, gated, impact);
  } catch (error) {
    // Гейт включён, а спросить не удалось — это отказ, а не исключение, которое обёртка хука примет за проход.
    problem = `проверка не выполнилась (${error.message})`;
  }
  if (problem) {
    return `правка ${gated[0]} — код проекта, arch_impact ${impact}, а проект архитектуры «${design}» реализацию не допускает: ${problem}`;
  }
  return null;
}
