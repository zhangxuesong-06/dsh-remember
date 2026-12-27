// Regression guard for events that the memory hook intentionally ignores.
// Permission requests must return without loading evidence or ledger modules.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'zcode-hook-startup-'))
const store = join(root, 'store')
mkdirSync(store, { recursive: true })
writeFileSync(join(store, 'config.json'), JSON.stringify({ enabled: true, exclude: [] }))
const guard = `import { registerHooks } from 'node:module'
registerHooks({ resolve(name, context, next) {
  if (/(?:events|journal|sessions|pending|background)\\.mjs$/.test(name)) throw Error(name)
  return next(name, context)
} })`
const result = spawnSync(process.execPath, [
  '--import', 'data:text/javascript,' + encodeURIComponent(guard), 'zcode-memory/bin/hook.mjs',
], {
  input: JSON.stringify({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', cwd: root }),
  env: { ...process.env, ZCODE_MEM_HOME: store, ZCODE_PROJECT_DIR: root },
  encoding: 'utf8',
  timeout: 10000,
})
assert.equal(result.status, 0, result.stderr)
assert.equal(result.stdout, '')
console.log('hook startup guard: 1 passed')
