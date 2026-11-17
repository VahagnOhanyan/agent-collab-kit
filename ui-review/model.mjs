#!/usr/bin/env node
// model.mjs REF — the model id the registry (`collab models`) gives a ref, for the shell scripts of ui-review,
// so a renamed model id follows the registry instead of a script.
//
// Env: KIT_MODELS_JSON (default ~/.agent-collab-kit/current/collab/config/models.json).
// Exit codes: 0 ok · 64 usage · 65 no such ref · 69 no registry.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const fail = (msg, code) => {
  process.stderr.write(`model.mjs: ${msg}\n`)
  process.exit(code)
}
const ref = process.argv[2]
if (!ref) fail('usage: model.mjs REF', 64)
const file = process.env.KIT_MODELS_JSON || path.join(os.homedir(), '.agent-collab-kit', 'current', 'collab', 'config', 'models.json')
if (!fs.existsSync(file)) fail(`model registry not found at ${file}`, 69)
const m = JSON.parse(fs.readFileSync(file, 'utf8')).models.find((x) => x.ref === ref)
if (!m) fail(`no model with ref '${ref}' in ${file}`, 65)
process.stdout.write(`${m.id}\n`)
