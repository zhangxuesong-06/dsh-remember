// The Codex MCP bridge must answer protocol discovery without loading the
// capture stack. Capture is loaded only when a real event is dispatched.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

const guard = `import { registerHooks } from 'node:module'
registerHooks({ resolve(name, context, next) {
  if (name.endsWith('/capture.mjs') || name.endsWith('/repo.mjs')) throw Error(name)
  return next(name, context)
} })`
const input = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
  { jsonrpc: '2.0', id: 2, method: 'tools/list' },
].map(JSON.stringify).join('\n') + '\n'
const result = spawnSync(process.execPath, [
  '--import', 'data:text/javascript,' + encodeURIComponent(guard), 'codex-memory/stdio.mjs',
], { input, encoding: 'utf8', timeout: 10000 })
assert.equal(result.status, 0, result.stderr)
const replies = result.stdout.trim().split('\n').map(JSON.parse)
assert.equal(replies[0].result.serverInfo.name, 'codex_memory_events')
assert.deepEqual(replies[1].result.tools, [])
console.log('Codex stdio startup guard: 1 passed')
