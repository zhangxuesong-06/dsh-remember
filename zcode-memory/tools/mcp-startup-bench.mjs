// Synthetic MCP startup benchmark. It never reads the user's ledger.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const MCP = join(HERE, '..', 'bin', 'mcp.mjs')
const runsArg = Number(process.argv.find((arg) => arg.startsWith('--runs='))?.slice(7) || 12)
const runs = Number.isInteger(runsArg) && runsArg > 0 ? runsArg : 12
const root = mkdtempSync(join(tmpdir(), 'zcode-mcp-bench-'))
const store = join(root, 'store')
mkdirSync(store, { recursive: true })
writeFileSync(join(store, 'config.json'), JSON.stringify({ enabled: true, exclude: [] }))
const input = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
  { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
].map(JSON.stringify).join('\n') + '\n'

const timings = []
for (let i = 0; i < runs; i++) {
  const started = performance.now()
  const result = spawnSync(process.execPath, [MCP], {
    input,
    env: { ...process.env, ZCODE_MEM_HOME: store, ZCODE_PROJECT_DIR: root, ZCODE_DISABLE_MAINTENANCE: '1' },
    encoding: 'utf8',
    timeout: 30000,
  })
  if (result.status !== 0) throw new Error(result.stderr || `MCP exited ${result.status}`)
  const replies = result.stdout.trim().split('\n').map(JSON.parse)
  if (replies[1]?.result?.tools?.length !== 5) throw new Error('tools/list did not return five tools')
  timings.push(performance.now() - started)
}
timings.sort((a, b) => a - b)
const percentile = (p) => timings[Math.floor((timings.length - 1) * p)]
console.log(JSON.stringify({
  runs,
  medianMs: +percentile(0.5).toFixed(1),
  p95Ms: +percentile(0.95).toFixed(1),
  minMs: +percentile(0).toFixed(1),
  maxMs: +percentile(1).toFixed(1),
}))
