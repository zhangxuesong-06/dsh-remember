import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { testObservation } from '../../dsh-memory/lib/memory-case-hint.mjs'
import { caseSource, runCaseSync } from '../../dsh-memory/lib/memory-case-index.mjs'
import { openJournal, sha256 } from '../../tools/mem-journal-write.mjs'

export function seedVerifiedCodexCase(ledger, project) {
  const file = 'test/probe.test.mjs'
  const name = 'loopback verification remains isolated'
  const testDir = path.join(project, 'test')
  const condition = path.join(testDir, 'isolated.mjs')
  fs.mkdirSync(testDir, { recursive: true })
  const code = `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { isolated } from './isolated.mjs'\n`
    + `test('${name}', () => assert.equal(isolated, true))\n`
  const testFile = path.join(project, file)
  fs.writeFileSync(testFile, code)
  const hash = sha256(code)
  const old = { ws: project, sid: 'old-session', turnID: 'old-turn' }
  const journal = openJournal(ledger)
  journal.append('stream.jsonl', { ...old, who: 'user', ts: 1, text: 'Check the existing loopback verification' })
  const blobs = path.join(ledger, 'blobs')
  fs.mkdirSync(blobs, { recursive: true })
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  let evidence
  for (const [index, passed] of [false, true].entries()) {
    fs.writeFileSync(condition, `export const isolated = ${passed}\n`)
    // Keep the fixture in one process so nested Windows path handling cannot mask the assertion result.
    const result = spawnSync(process.execPath, ['--test', '--test-isolation=none', '--test-reporter=tap', file],
      { cwd: project, encoding: 'utf8', env })
    const caseTest = testObservation({ command: `node --test --test-reporter=tap ${file}` },
      { content: result.stdout, exitCode: result.status }, hash, hash)
    assert.equal(caseTest?.passed, passed, result.error?.message || result.stdout || result.stderr)
    evidence = result.stdout
    const proof = sha256(evidence)
    fs.writeFileSync(path.join(blobs, proof), evidence)
    journal.append('stream.jsonl', { ...old, ts: index + 2, type: 'tool/result', phase: 'completed',
      source: { type: 'codex.hook', hook: 'PostToolUse' }, output: { sha256: proof }, caseTest })
  }
  const source = caseSource('codex', ledger, project)
  assert.equal(runCaseSync(source).state, 'ready')
  return { file, name, evidence, source }
}
