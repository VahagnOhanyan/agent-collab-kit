// gemini-parse.mjs RAW OUT FAIL — turn agy's `--output-format json` envelope into audit-gemini.json.
//
// agy's --json-schema does not force the reply into JSON (probe 15.10.2026: the response was prose), so
// the first balanced {...} in the reply is taken and validated against audit.schema.json. Anything else
// writes FAIL with the reason and exits 65: a failed source must be visible as failed, not as "no findings".

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadSchema, validateSchema } from './vd-lib.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const [raw, outFile, failFile] = process.argv.slice(2)

function fail(why) {
  fs.writeFileSync(failFile, why + '\n')
  process.stderr.write(`gemini.sh: ${why}\n`)
  process.exit(65)
}

export function firstJsonObject(text) {
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    let depth = 0
    let inStr = false
    let esc = false
    for (let i = start; i < text.length; i++) {
      const ch = text[i]
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') inStr = true
      else if (ch === '{') depth++
      else if (ch === '}' && --depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1))
        } catch {
          break
        }
      }
    }
  }
  return null
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let envelope
  try {
    envelope = JSON.parse(fs.readFileSync(raw, 'utf8'))
  } catch (e) {
    fail(`agy output is not JSON: ${e.message}`)
  }
  if (envelope.status && envelope.status !== 'SUCCESS') fail(`agy status ${envelope.status}`)
  const data = firstJsonObject(typeof envelope.response === 'string' ? envelope.response : '')
  if (!data) fail('no JSON object in the Gemini reply')
  const errors = validateSchema(data, loadSchema(here, 'audit.schema.json'))
  if (errors.length) fail(`Gemini reply does not match audit.schema.json: ${errors.slice(0, 5).join('; ')}`)
  fs.writeFileSync(outFile, JSON.stringify(data, null, 2) + '\n')
  process.stdout.write(`gemini audit: ${data.findings.length} finding(s) → ${outFile}\n`)
}
