import { readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { digest, mode, SAFE_PATH, TEST_NAME } from './memory-cards.mjs'

export function tapPath(tool, input) {
  if (!/^(?:[\w-]+[._])?(?:shell|bash|powershell|pwsh)$/i.test(tool) || input?.run_in_background) return null
  const match = /^node(?:\.exe)? --test(?: --test-isolation=none)?(?: --test-reporter=tap)? ([\w./-]+)$/.exec(input?.command || '')
  return SAFE_PATH(match?.[1]) ? match[1] : null
}

export function testLocation(tool, input, workspace, cwd) {
  const test = tapPath(tool, input)
  if (!test || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null
  try {
    const directory = realpathSync.native(cwd)
    if (directory !== realpathSync.native(workspace)) return null
    const file = path.join(directory, test)
    return realpathSync.native(file) === file ? file : null
  } catch { return null }
}

function invalidTerminal(meta, exitCode) {
  return meta && (meta.truncated || meta.stdoutTruncated || meta.stderrTruncated ||
    meta.timeout || meta.timedOut || meta.killed || meta.signal || meta.cancelled ||
    meta.interrupted || meta.aborted || meta.stopped ||
    meta.is_error || meta.isError || meta.error ||
    [meta.exit, meta.exitCode, meta.exit_code].some(code => code !== undefined && code !== exitCode) ||
    (meta.status !== undefined && meta.status !== 'completed'))
}

export function testObservation(input, result, beforeHash, afterHash) {
  const file = tapPath('shell', input)
  const { output, metadata } = result || {}
  const content = output ? output.output : result?.content
  const exitCode = output ? output.exitCode : result?.exitCode
  if ([result, metadata, output].some(meta => invalidTerminal(meta, exitCode))) return null
  if (output && (metadata?.status !== 'completed' || metadata.truncated !== false || metadata.exit !== exitCode)) return null
  if (!file || !/^[a-f0-9]{64}$/.test(beforeHash || '') || beforeHash !== afterHash
    || typeof content !== 'string' || content.length > 16000 || ![0, 1].includes(exitCode)) return null
  const lines = content.replaceAll('\r\n', '\n').split('\n')
  const outcomes = lines.filter(line => /^(?:not )?ok\b/.test(line))
  const passed = exitCode === 0
  const prefix = passed ? 'ok 1 - ' : 'not ok 1 - '
  if (outcomes.length !== 1 || !outcomes[0].startsWith(prefix)) return null
  const name = outcomes[0].slice(prefix.length)
  if (!TEST_NAME.test(name) || /\s#\s*(SKIP|TODO)\b/i.test(name)) return null
  const footer = lines.filter(line => /^(?:TAP version |\d+\.\.|# (?:tests|pass|fail|cancelled|skipped|todo)\b)/.test(line))
  const expected = ['TAP version 13', '1..1', '# tests 1', `# pass ${1 - exitCode}`, `# fail ${exitCode}`]
  if (footer.includes('# cancelled 0')) expected.push('# cancelled 0')
  expected.push('# skipped 0', '# todo 0')
  if (lines[0] !== 'TAP version 13' || lines.indexOf(outcomes[0]) > lines.indexOf('1..1')
    || footer.join('\n') !== expected.join('\n')) return null
  if (!passed && !/^\s+code: ['"]?ERR_ASSERTION['"]?\s*$/m.test(content)) return null
  return { path: file, name, passed, sha: beforeHash }
}

function fileHash(file) {
  try {
    const stat = statSync(file)
    if (stat.isFile() && stat.size <= 256 * 1024) return digest(readFileSync(file))
  } catch {}
}

// Independent hook processes carry only the pre-run identity and digest in pending.
export function beginTest({ tool, input, cwd, sid, turn, callId }) {
  if (mode() === 'off' || !sid || turn == null || !callId) return
  const file = testLocation(tool, input, cwd, input?.workdir ?? input?.cwd ?? cwd)
  const sha = file && fileHash(file)
  if (sha) return { tool, command: input.command, file, turn, sha }
}

export function finishTest(before, { tool, input, cwd, turn, response }) {
  if (!before || mode() === 'off' || before.tool !== tool || before.turn !== turn || response?.truncated !== false) return
  const exitCode = response.exitCode ?? response.exit_code
  if (invalidTerminal(response, exitCode) || invalidTerminal(response.metadata, exitCode)) return
  const args = input ?? { command: before.command }
  if (args.command !== before.command || testLocation(tool, args, cwd, args.workdir ?? args.cwd ?? cwd) !== before.file) return
  const result = { content: response.stdout ?? response.content, exitCode }
  return testObservation(args, result, before.sha, fileHash(before.file))
}
