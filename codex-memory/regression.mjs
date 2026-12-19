import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beginTest, testObservation } from '../dsh-memory/lib/memory-regression.mjs'
import { putBlob, sha256, tailLines } from '../tools/mem-journal-files.mjs'

// Codex sends raw stdout without an exit code. Pin the test at both boundaries.
// Keep stdout once, shared by the original tool record and any later confirmation.
export function testRecord(event, root, before) {
  const { tool_name: tool, tool_input: input, cwd, session_id: sid, turn_id: turn, tool_use_id: callId, tool_response: text } = event
  if (!before && (typeof text !== 'string' || text.length > 16000 || !text.startsWith('TAP version 13'))) return
  const test = beginTest({ tool, input, cwd, sid, turn, callId })
  if (test) return { input, testHash: test.sha, ...(before ? { text: input.command } : { output: putBlob(root, text) }) }
}

// Only the final response item carries the terminal status. Never infer it from TAP.
const terminal = /^Chunk ID: [a-f0-9]+\nWall time: [\d.]+ seconds\nProcess exited with code ([01])\nOriginal token count: \d+\nOutput:\n([\s\S]*)$/
export function completeTests({ transcript_path: file, session_id: sid, turn_id: turnID, cwd: ws }, journal) {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
  const relative = path.relative(path.join(home, 'sessions'), file).replaceAll('\\', '/')
  if (!/^\d{4}\/\d{2}\/\d{2}\/rollout-[\dT-]+-[\da-f-]{36}\.jsonl$/.test(relative)
    || sid.length !== 36 || !relative.endsWith('-' + sid + '.jsonl') || fs.realpathSync.native(file) !== file) return
  const tools = path.join(journal.root, 'tools.jsonl')
  if (!fs.existsSync(tools)) return
  const rows = tailLines(tools, 200, 1024 * 1024, JSON.stringify(turnID)).map(JSON.parse)
    .filter(row => row?.testHash && row.sid === sid && row.turnID === turnID && row.ws === ws && row.tool === 'Bash')
  if (rows.length < 2) return
  const trace = tailLines(file, 200, 1024 * 1024).map(JSON.parse)
    .filter(row => row?.type === 'response_item').map(row => row.payload)
  for (const row of rows) {
    if (row.type !== 'tool/result') continue
    const { callID, ts, input, output: evidence } = row
    const pair = rows.filter(r => r.callID === callID)
    const [before] = pair
    if (pair.length !== 2 || before.type !== 'tool/call' || before.input.command !== input.command) continue
    const items = trace.filter(r => r?.call_id === callID)
    const [call, result] = items
    if (items.length !== 2 || items.some(r => r.internal_chat_message_metadata_passthrough?.turn_id !== turnID)
      || call.type !== 'function_call' || call.name !== 'exec_command' || call.status !== 'completed'
      || result.type !== 'function_call_output' || typeof result.output !== 'string') continue
    const args = JSON.parse(call.arguments)
    if (args.cmd !== input.command || ![ws, path.toNamespacedPath(ws)].includes(args.workdir)) continue
    const match = terminal.exec(result.output)
    if (!match || sha256(match[2]) !== evidence?.sha256) continue
    const exitCode = Number(match[1])
    const caseTest = testObservation(input, { content: match[2], exitCode }, before.testHash, row.testHash)
    if (caseTest) journal.append('tools.jsonl', {
      type: 'test/observation', status: 'completed', sid, turnID, ws, ts, callID, evidence, caseTest,
      source: { type: 'codex.hook', hook: 'Stop', exitCode, terminalHash: sha256(result.output) },
    }, { dedupeKey: sha256(JSON.stringify(['test', sid, turnID, callID])) })
  }
}
