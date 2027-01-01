import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { classifyCodexTool } from '../adapters/codex.mjs'
import {
  buildRealCodexEnv,
  buildRealCodexExecArgs,
  formatRpcMessage,
  hasDeliveredSlip,
  resolveCodexExecutable,
  runLocalCodexPilot,
  runRealCodexCliPilot,
  selectReadProbeCommands,
} from './codex-pilot.mjs'

const execFileAsync = promisify(execFile)
const PILOT_ENTRY = path.join(import.meta.dirname, 'codex-pilot.mjs')

test('hasDeliveredSlip checks one developer block for the exact card and unescaped read instruction', () => {
  const heading = '[记忆索书单 #C-12345678 | playbook | 命中: src/item.mjs]'
  const read = '核验: 调 library_read("C-12345678")。'
  const message = text => ({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] })
  const slip = message(heading + '\n' + read)
  const match = input => hasDeliveredSlip(input, 'C-12345678')
  assert.ok(match(JSON.parse(JSON.stringify([slip]))))
  assert.equal(match([{ ...slip, role: 'user' }, { type: 'function_call_output', output: heading + read }]), false)
  assert.equal(match([message(heading), message(read)]), false)
  assert.equal(match([message(heading + read.replace('78', '79'))]), false)
  assert.equal(match([message(heading.replace('78', '789') + read)]), false)
  assert.equal(match(undefined), false)
})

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

  // Concurrent & long-sync queueing check recorded cleanly without errors
  assert.ok(m.concurrent && typeof m.concurrent === 'object')
  assert.equal(m.concurrent.concurrentErrors, 0)
  assert.equal(m.concurrent.longSyncRecallOk, true)
  assert.equal(m.concurrent.longSyncPingOk, true)
  assert.equal(m.concurrent.longSyncZeroStderr, true)
  assert.ok(m.concurrent.longSyncQueuedT2Ms > 0 && m.concurrent.longSyncQueuedT2Ms < 1500)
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

test('combined pilot counts the shared server once, keeps seven tools, and delivers 100% under concurrent/long-sync queueing', async () => {
  const { stdout } = await execFileAsync(process.execPath, [PILOT_ENTRY, '--small', '--combined'], {
    encoding: 'utf8', timeout: 60_000, windowsHide: true,
  })
  const parsed = JSON.parse(stdout)
  const { metrics, gates } = parsed
  assert.equal(parsed.passed, true, `Expected combined pilot to pass: ${stdout}`)
  assert.equal(gates.longSyncQueueOk, true)
  assert.equal(metrics.transport, 'combined')
  assert.equal(metrics.stdioHookToolListCount, 7)
  assert.equal(metrics.mcpToolCount, 7)
  assert.equal(metrics.rssMb.libraryCodexStdio, 0)
  assert.equal(metrics.rssMb.newLibraryTotal, metrics.rssMb.libraryMcp)
  assert.ok(Math.abs(metrics.rssMb.combinedTotal - metrics.rssMb.libraryMcp - metrics.rssMb.legacyCodexStdio) < 0.2)
  assert.equal(metrics.t2DeliveryRate, 1)
  assert.equal(metrics.recoveryConsistency, 1)
  assert.ok(metrics.stopRoundTripMs > 0)
  assert.equal(metrics.concurrent.concurrentErrors, 0)
  assert.equal(metrics.concurrent.concurrentFirstDeliveryRate, 1)
  assert.equal(metrics.concurrent.longSyncT2Delivered, true)
  assert.equal(metrics.concurrent.longSyncPingOk, true)
  assert.equal(metrics.concurrent.longSyncZeroStderr, true)
  assert.ok(metrics.concurrent.longSyncQueuedT2Ms < 1500)
})

test('buildRealCodexEnv isolates profile/temp dirs, strips secrets/legacy vars, and pins Git/recall flags', () => {
  const tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'codex-env-test-')))
  try {
    const codexHome = path.join(tempRoot, 'codex-home')
    const libraryHome = path.join(tempRoot, 'library-home')
    const pollutedBaseEnv = {
      PATH: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      HOME: 'C:\\Users\\real-user',
      USERPROFILE: 'C:\\Users\\real-user',
      APPDATA: 'C:\\Users\\real-user\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\real-user\\AppData\\Local',
      TEMP: 'C:\\Users\\real-user\\Temp',
      TMP: 'C:\\Users\\real-user\\Temp',
      MEMORY_CASE_SOURCES: 'codex,opencode',
      MEMORY_CASE_RECALL: 'auto',
      MEMORY_CASE_RESTORE: '1',
      OPENAI_API_KEY: 'sk-should-not-leak',
      OPENAI_BASE_URL: 'https://api.example.invalid/v1',
      CODEX_API_KEY: 'ck-should-not-leak',
      OPENCODE_MEM_HOME: 'C:\\Users\\real-user\\.opencode-mem',
      DSH_MEMORY_HOME: 'C:\\Users\\real-user\\.dsh\\dsh-memory',
      WORKBUDDY_MEM_HOME: 'C:\\Users\\real-user\\.workbuddy\\mem',
      ZCODE_MEM_HOME: 'C:\\Users\\real-user\\.zcode\\memory',
      AGENT_MEMORY_ONNX_MODEL_DIR: 'C:\\models',
    }

    const env = buildRealCodexEnv({ codexHome, libraryHome, baseEnv: pollutedBaseEnv })

    // Minimal OS allowlist preserved
    assert.equal(env.PATH, 'C:\\Windows\\System32')
    assert.equal(env.SystemRoot, 'C:\\Windows')

    // All profile and temp dirs isolated under codexHome (inside tempRoot)
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) {
      assert.equal(typeof env[key], 'string', `Expected env.${key}`)
      assert.ok(env[key].startsWith(codexHome), `Expected env.${key} (${env[key]}) inside ${codexHome}`)
      assert.ok(fs.existsSync(env[key]), `Expected isolated dir env.${key} to exist`)
    }
    assert.equal(env.TEMP, env.TMP)

    // Sensitive API and legacy memory env vars stripped
    for (const key of [
      'MEMORY_CASE_SOURCES',
      'MEMORY_CASE_RESTORE',
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'CODEX_API_KEY',
      'OPENCODE_MEM_HOME',
      'DSH_MEMORY_HOME',
      'WORKBUDDY_MEM_HOME',
      'ZCODE_MEM_HOME',
      'AGENT_MEMORY_ONNX_MODEL_DIR',
    ]) {
      assert.equal(env[key], undefined, `Expected env.${key} to be stripped`)
    }

    // Explicit isolation & Git/recall flags
    assert.equal(env.CODEX_HOME, codexHome)
    assert.equal(env.AGENT_MEMORY_HOME, libraryHome)
    assert.equal(env.AGENT_MEMORY_INJECT_MODE, 'auto')
    assert.equal(env.MEMORY_CASE_RECALL, 'manual')
    assert.equal(env.MEMORY_DISABLE_MAINTENANCE, '1')
    assert.equal(env.GIT_ALLOW_PROTOCOL, 'file')
    assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('buildRealCodexExecArgs includes approval_policy=never and win32 windows.sandbox=unelevated', () => {
  const endpoint = 'http://127.0.0.1:43210/v1'
  const winArgs = buildRealCodexExecArgs({ endpoint, sandboxMode: 'read-only', platform: 'win32' })
  assert.ok(winArgs.includes('approval_policy="never"'), `Missing approval_policy in ${JSON.stringify(winArgs)}`)
  assert.ok(winArgs.includes('windows.sandbox="unelevated"'), `Missing win32 sandbox in ${JSON.stringify(winArgs)}`)
  assert.ok(winArgs.includes(`model_providers.probe.base_url="${endpoint}"`))

  const linuxArgs = buildRealCodexExecArgs({ endpoint, sandboxMode: 'read-only', platform: 'linux' })
  assert.ok(linuxArgs.includes('approval_policy="never"'))
  assert.equal(linuxArgs.includes('windows.sandbox="unelevated"'), false)
})

test('selectReadProbeCommands falls back to Select-String on win32 without rg and classifies as tool_read', () => {
  const winNoRg = selectReadProbeCommands({ platform: 'win32', hasRg: false })
  assert.equal(winNoRg.length, 2)
  assert.equal(winNoRg[0], 'Select-String -Pattern "PILOT_MARKER" -Path src/pilot-target-a.mjs')
  assert.equal(winNoRg[1], 'Get-Content src/pilot-target-b.mjs')

  const classifiedA = classifyCodexTool(
    'Bash',
    { command: winNoRg[0] },
    'src/pilot-target-a.mjs:1:export const PILOT_MARKER = "alpha"',
    'E:/synthetic/pilot',
  )
  assert.equal(classifiedA.eventType, 'tool_read')
  assert.deepEqual(classifiedA.tool.paths, ['src/pilot-target-a.mjs'])
  assert.equal(classifiedA.tool.query, 'PILOT_MARKER')

  const classifiedB = classifyCodexTool(
    'Bash',
    { command: winNoRg[1] },
    'export const PILOT_MARKER = "beta"',
    'E:/synthetic/pilot',
  )
  assert.equal(classifiedB.eventType, 'tool_read')
  assert.deepEqual(classifiedB.tool.paths, ['src/pilot-target-b.mjs'])

  const winWithRg = selectReadProbeCommands({ platform: 'win32', hasRg: true })
  assert.equal(winWithRg[0], 'rg -n "PILOT_MARKER" src/pilot-target-a.mjs')
  assert.equal(winWithRg[1], 'Get-Content src/pilot-target-b.mjs')

  const linuxNoRg = selectReadProbeCommands({ platform: 'linux', hasRg: false })
  assert.equal(linuxNoRg[0], 'grep -n "PILOT_MARKER" src/pilot-target-a.mjs')
  assert.equal(linuxNoRg[1], 'cat src/pilot-target-b.mjs')
})

test('formatRpcMessage supports omitJsonRpc for codex app-server and resolveCodexExecutable normalizes relative paths', () => {
  const appInit = formatRpcMessage('initialize', { clientInfo: { name: 'pilot' } }, 1, { omitJsonRpc: true })
  assert.equal('jsonrpc' in appInit, false)
  assert.deepEqual(appInit, { id: 1, method: 'initialize', params: { clientInfo: { name: 'pilot' } } })

  const appNotif = formatRpcMessage('initialized', undefined, undefined, { omitJsonRpc: true })
  assert.equal('jsonrpc' in appNotif, false)
  assert.deepEqual(appNotif, { method: 'initialized' })

  const mcpReq = formatRpcMessage('ping', {}, 2)
  assert.deepEqual(mcpReq, { jsonrpc: '2.0', id: 2, method: 'ping', params: {} })

  const relMissing = './relative/missing.exe'
  const expectedResolved = path.resolve(relMissing)
  assert.throws(
    () => resolveCodexExecutable(relMissing),
    error => {
      assert.ok(error instanceof Error)
      assert.ok(error.message.includes(expectedResolved), `Expected resolved path ${expectedResolved} in: ${error.message}`)
      return true
    },
  )

  const relExisting = path.relative(process.cwd(), PILOT_ENTRY)
  assert.equal(resolveCodexExecutable(relExisting), path.resolve(PILOT_ENTRY))
})
