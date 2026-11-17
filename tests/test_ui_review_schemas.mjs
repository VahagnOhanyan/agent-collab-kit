// The output schemas codex.sh passes to `codex exec --output-schema` (explore, evaluate) are strict: every object
// lists all its properties as required and allows no others — Codex refuses a schema that is not, and the shell
// suite runs a fake Codex that would not notice.
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui-review')

function strictProblems(node, where) {
  if (!node || typeof node !== 'object') return []
  const out = []
  if (node.type === 'object' || node.properties) {
    const keys = Object.keys(node.properties || {})
    if (node.additionalProperties !== false) out.push(`${where}: additionalProperties is not false`)
    const required = new Set(node.required || [])
    for (const k of keys) if (!required.has(k)) out.push(`${where}.${k}: not required`)
    for (const k of keys) out.push(...strictProblems(node.properties[k], `${where}.${k}`))
  }
  if (node.items) out.push(...strictProblems(node.items, `${where}[]`))
  for (const key of ['anyOf', 'oneOf', 'allOf']) for (const [i, sub] of (node[key] || []).entries()) out.push(...strictProblems(sub, `${where}.${key}[${i}]`))
  return out
}

test('explore and evaluate schemas are strict, and they are the only schemas ui-review ships', () => {
  const schemas = fs.readdirSync(dir).filter((f) => f.endsWith('.schema.json')).sort()
  assert.deepEqual(schemas, ['evaluate.schema.json', 'explore.schema.json'])
  for (const f of schemas) assert.deepEqual(strictProblems(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), f), [])
})
