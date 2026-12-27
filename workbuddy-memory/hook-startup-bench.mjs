// Synthetic WorkBuddy hook benchmark for an ignored event.
import { spawnSync } from 'node:child_process'

const runsArg = Number(process.argv.find((arg) => arg.startsWith('--runs='))?.slice(7) || 12)
const runs = Number.isInteger(runsArg) && runsArg > 0 ? runsArg : 12
const input = JSON.stringify({ hook_event_name: 'PermissionRequest' })
const timings = []
for (let i = 0; i < runs; i++) {
  const started = performance.now()
  const result = spawnSync(process.execPath, ['workbuddy-memory/bin/mem.mjs', 'hook'], { input, encoding: 'utf8', timeout: 30000 })
  if (result.status !== 0) throw new Error(result.stderr || `hook exited ${result.status}`)
  timings.push(performance.now() - started)
}
timings.sort((a, b) => a - b)
const percentile = p => timings[Math.floor((timings.length - 1) * p)]
console.log(JSON.stringify({ runs, medianMs: +percentile(.5).toFixed(1), p95Ms: +percentile(.95).toFixed(1), minMs: +percentile(0).toFixed(1), maxMs: +percentile(1).toFixed(1) }))
