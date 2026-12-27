// Synthetic Codex entrypoint benchmark. Unknown events avoid the capture stack.
import { spawnSync } from 'node:child_process'

const runsArg = Number(process.argv.find((arg) => arg.startsWith('--runs='))?.slice(7) || 12)
const runs = Number.isInteger(runsArg) && runsArg > 0 ? runsArg : 12
for (const [name, file, input] of [
  ['hook', 'codex-memory/hook.mjs', JSON.stringify({ hook_event_name: 'PermissionRequest' })],
  ['stdio', 'codex-memory/stdio.mjs', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n'],
]) {
  const timings = []
  for (let i = 0; i < runs; i++) {
    const started = performance.now()
    const result = spawnSync(process.execPath, [file], { input, encoding: 'utf8', timeout: 30000 })
    if (result.status !== 0) throw new Error(result.stderr || `${name} exited ${result.status}`)
    timings.push(performance.now() - started)
  }
  timings.sort((a, b) => a - b)
  const percentile = p => timings[Math.floor((timings.length - 1) * p)]
  console.log(JSON.stringify({ name, runs, medianMs: +percentile(.5).toFixed(1), p95Ms: +percentile(.95).toFixed(1), minMs: +percentile(0).toFixed(1), maxMs: +percentile(1).toFixed(1) }))
}
