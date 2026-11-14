// PreToolUse-хук ведущей сессии Claude Code (Edit|Write|MultiEdit|NotebookEdit): правка кода проекта —
// только когда в текущем плане есть строки «Маршрут:» и `ux_impact:`. Что считается кодом проекта и где
// лежат планы — `plan_gate` в доверенном реестре проекта; логика — hooks/lib/plan-gate.mjs, общая с
// codex-guard. Установщик вписывает хук в settings.json каждого конфига Claude.
// L0 без плана (только здесь, не у codex-guard): `echo 'L0: <что>'` после последнего сообщения владельца
// + Edit/MultiEdit не больше 5 строк вне `plan_gate.l0_exclude` (lib: l0Declared, l0SmallEdit).
//
// Ведущая сессия, не граница: непонятный вход, нет collab, нет настройки — правка проходит.
import { homeDir } from './lib/paths.mjs';
import { l0Declared, l0SmallEdit, planProblem } from './lib/plan-gate.mjs';

export async function main({ stdinText, env, cwd: hostCwd, stderr }) {
  try {
    let event;
    try {
      event = JSON.parse(stdinText);
    } catch {
      return 0;
    }
    const input = event?.tool_input;
    if (!input || typeof input !== 'object') return 0;
    const target = input.file_path ?? input.notebook_path;
    if (typeof target !== 'string' || !target) return 0;
    const cwd = typeof event.cwd === 'string' ? event.cwd : hostCwd;
    // L0: маленькая правка, объявленная ведущей сессией после последнего сообщения владельца, — без плана.
    const l0 = l0SmallEdit(event.tool_name, input) && l0Declared(event.transcript_path);
    const problem = planProblem([target], cwd, event.transcript_path, homeDir(env), { l0 });
    if (!problem) return 0;
    stderr(`plan-gate: ${problem}\n`);
    return 2;
  } catch {
    return 0;
  }
}
