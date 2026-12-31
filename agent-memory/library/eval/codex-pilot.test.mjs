import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { runLocalCodexPilot, runRealCodexCliPilot } from './codex-pilot.mjs'

const execFileAsync = promisify(execFile)
const PILOT_ENTRY = path.join(import.meta.dirname, 'codex-pilot.mjs')

function listPilotTempDirs() {
  const dir = fs.realpathSync.native(os.tmpdir())
  return fs.readdirSync(dir).filter(name => name.startsWith('codex-pilot-')).sort()
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

test('runLocalCodexPilot({ small: true }) passes all local gates and metrics', async () => {
  const result = await runLocalCodexPilot({ small: true })

  assert.equal(result.passed, true, `Expected local pilot to pass, got: ${JSON.stringify(result, null, 2)}`)
  assert.ok(result.gates && typeof result.gates === 'object')
  for (const [gate, ok] of Object.entries(result.gates)) {
    assert.equal(ok, true, `Gate ${gate} failed: ${JSON.stringify(result.metrics)}`)
  }

  const m = result.metrics
  assert.ok(m.pluginBytes > 0 && m.pluginBytes < 4096, `Expected pluginBytes < 4096, got ${m.pluginBytes}`)
  assert.equal(m.t2DeliveryRate, 1)
  assert.equal(m.wrongReuse, 0)
  assert.ok(m.maxSlipBytes > 0 && m.maxSlipBytes <= 320, `Expected maxSlipBytes <= 320, got ${m.maxSlipBytes}`)
  assert.equal(m.readOnlyWithErrAssertionClassifiedAsRead, true)
  assert.equal(m.recoveryConsistency, 1)
  assert.equal(m.mcpToolCount, 7)
  assert.equal(m.stdioHookToolListCount, 0)
  assert.equal(m.t1Delivered, true)
  assert.equal(m.t3Delivered, true)
  assert.equal(m.stopOk, true)

  // Warm resident stdio round-trip must meet < 30 ms gate and beat one-shot command spawn substantially
  assert.ok(m.stdioT2P95Ms > 0 && m.stdioT2P95Ms < 30, `Expected stdioT2P95Ms < 30, got ${m.stdioT2P95Ms}`)
  assert.ok(m.commandT2P95Ms > m.stdioT2P95Ms * 2,
    `Expected warm stdio p95 (${m.stdioT2P95Ms}ms) substantially faster than one-shot command p95 (${m.commandT2P95Ms}ms)`)

  // Real coexistence RSS measurements for all 3 resident processes
  assert.ok(m.rssMb && typeof m.rssMb === 'object')
  for (const key of ['legacyCodexStdio', 'libraryMcp', 'libraryCodexStdio', 'newLibraryTotal', 'combinedTotal']) {
    assert.equal(typeof m.rssMb[key], 'number', `Expected numeric rssMb.${key}`)
    assert.ok(Number.isFinite(m.rssMb[key]) && m.rssMb[key] > 0, `Expected rssMb.${key} > 0, got ${m.rssMb[key]}`)
  }
  assert.ok(m.rssMb.combinedTotal >= m.rssMb.newLibraryTotal)
  assert.ok(m.rssMb.newLibraryTotal >= m.rssMb.libraryMcp)
})

test('runLocalCodexPilot leaves zero temp directory leaks and zero lingering child processes', async () => {
  const beforeDirs = new Set(listPilotTempDirs())
  const result = await runLocalCodexPilot({ small: true })
  assert.equal(result.passed, true)

  const afterDirs = listPilotTempDirs()
  const leakedDirs = afterDirs.filter(name => !beforeDirs.has(name))
  assert.deepEqual(leakedDirs, [], `Leaked temp directories: ${leakedDirs.join(', ')}`)

  const pids = result.metrics.spawnedPids
  assert.ok(Array.isArray(pids) && pids.length >= 6, `Expected >= 6 spawned child PIDs, got ${JSON.stringify(pids)}`)
  const lingering = pids.filter(pid => isPidAlive(pid))
  assert.deepEqual(lingering, [], `Lingering child processes still alive: ${lingering.join(', ')}`)
})

test('runRealCodexCliPilot rejects cleanly for nonexistent codexExe without hanging', async () => {
  const started = performance.now()
  await assert.rejects(
    () => runRealCodexCliPilot({ codexExe: '/nonexistent/codex.exe' }),
    error => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /codex/i)
      return true
    },
  )
  assert.ok(performance.now() - started < 2000, 'Expected fast rejection for missing codexExe')
})

test('CLI smoke test: codex-pilot.mjs --small exits 0 and emits valid JSON with passed: true', async () => {
  const { stdout, stderr } = await execFileAsync(process.execPath, [PILOT_ENTRY, '--small'], {
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  })
  assert.equal(stderr.trim(), '', `Expected clean stderr, got: ${stderr}`)
  const parsed = JSON.parse(stdout)
  assert.equal(parsed.passed, true)
  assert.equal(parsed.metrics.t2DeliveryRate, 1)
  assert.equal(parsed.metrics.wrongReuse, 0)
  assert.equal(parsed.metrics.recoveryConsistency, 1)
  assert.equal(parsed.metrics.mcpToolCount, 7)
  assert.equal(parsed.metrics.stdioHookToolListCount, 0)
})
