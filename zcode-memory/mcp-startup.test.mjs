// Regression guard for the MCP startup path. Handshake and discovery must not
// import the ledger implementation, which is only needed for tools/call.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'zcode-mcp-startup-'))
const store = join(root, 'store')
mkdirSync(store, { recursive: true })
writeFileSync(join(store, 'config.json'), JSON.stringify({ enabled: true, exclude: [] }))
const guard = `import { registerHooks } from 'node:module'
registerHooks({ resolve(name, context, next) {
  if (name.includes('mcp-runtime.mjs') || /(?:memory-case-|memory-method-recall|store\\.mjs|assemble\\.mjs)/.test(name)) throw Error(name)
  return next(name, context)
} })`
const input = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
  { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
].map(JSON.stringify).join('\n') + '\n'
const result = spawnSync(process.execPath, [
  '--import', 'data:text/javascript,' + encodeURIComponent(guard), 'zcode-memory/bin/mcp.mjs',
], {
  input,
  env: { ...process.env, ZCODE_MEM_HOME: store, ZCODE_PROJECT_DIR: root },
  encoding: 'utf8',
  timeout: 10000,
})
assert.equal(result.status, 0, result.stderr)
const replies = result.stdout.trim().split('\n').map(JSON.parse)
assert.equal(replies[0].result.serverInfo.name, 'zcode-memory')
assert.equal(replies[1].result.tools.length, 5)
console.log('MCP startup guard: 1 passed')
