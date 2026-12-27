// Synthetic hook startup benchmark. It uses a temporary ledger only.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOOK = join(HERE, '..', 'bin', 'hook.mjs')
const runsArg = Number(process.argv.find((arg) => arg.startsWith('--runs='))?.slice(7) || 12)
const runs = Number.isInteger(runsArg) && runsArg > 0 ? runsArg : 12
const root = mkdtempSync(join(tmpdir(), 'zcode-hook-bench-'))
const store = join(root, 'store')
mkdirSync(store, { recursive: true })
writeFileSync(join(store, 'config.json'), JSON.stringify({ enabled: true, exclude: [] }))
const events = [
  ['permission', { hook_event_name: 'PermissionRequest', tool_name: 'Bash', cwd: root }],
  ['startup', { hook_event_name: 'SessionStart', source: 'startup', cwd: root }],
]
for (const [name, payload] of events) {
  const timings = []
  for (let i = 0; i < runs; i++) {
    const started = performance.now()
    const result = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify(payload),
      env: { ...process.env, ZCODE_MEM_HOME: store, ZCODE_PROJECT_DIR: root, ZCODE_DISABLE_MAINTENANCE: '1' },
      encoding: 'utf8',
      timeout: 30000,
    })
    if (result.status !== 0) throw new Error(result.stderr || `hook exited ${result.status}`)
    timings.push(performance.now() - started)
  }
  timings.sort((a, b) => a - b)
  const percentile = (p) => timings[Math.floor((timings.length - 1) * p)]
  console.log(JSON.stringify({
    event: name,
    runs,
    medianMs: +percentile(0.5).toFixed(1),
    p95Ms: +percentile(0.95).toFixed(1),
    minMs: +percentile(0).toFixed(1),
    maxMs: +percentile(1).toFixed(1),
  }))
}
