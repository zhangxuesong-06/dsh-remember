// WorkBuddy ignores unsupported events before loading the memory index.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

const guard = `import { registerHooks } from 'node:module'
registerHooks({ resolve(name, context, next) {
  if (/(?:mem-index|mem-recall|mem-evidence|ledger-records)\\.mjs$/.test(name)) throw Error(name)
  return next(name, context)
} })`
const result = spawnSync(process.execPath, [
  '--import', 'data:text/javascript,' + encodeURIComponent(guard), 'workbuddy-memory/bin/mem.mjs', 'hook',
], { input: JSON.stringify({ hook_event_name: 'PermissionRequest' }), encoding: 'utf8', timeout: 10000 })
assert.equal(result.status, 0, result.stderr)
assert.equal(result.stdout, '')
console.log('WorkBuddy hook startup guard: 1 passed')
