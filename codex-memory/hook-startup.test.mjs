// Unknown hook events are ignored before the capture stack is loaded.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

const guard = `import { registerHooks } from 'node:module'
registerHooks({ resolve(name, context, next) {
  if (name.endsWith('/capture.mjs')) throw Error(name)
  return next(name, context)
} })`
const result = spawnSync(process.execPath, [
  '--import', 'data:text/javascript,' + encodeURIComponent(guard), 'codex-memory/hook.mjs',
], { input: JSON.stringify({ hook_event_name: 'PermissionRequest' }), encoding: 'utf8', timeout: 10000 })
assert.equal(result.status, 0, result.stderr)
assert.equal(result.stdout, '{}')
console.log('Codex hook startup guard: 1 passed')
