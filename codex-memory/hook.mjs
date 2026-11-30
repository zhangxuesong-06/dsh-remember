import fs from 'node:fs'
import { codexRoot } from '../agent-memory/repo.mjs'
import { openJournal, sha256 } from '../tools/mem-journal-write.mjs'
import { caseSource, caseWatermark, startCaseSync } from '../dsh-memory/lib/memory-case-index.mjs'
import { mode } from '../dsh-memory/lib/memory-cards.mjs'
import { buildHint, promptCue, selectCase, verifyCase } from '../dsh-memory/lib/memory-case-prompt.mjs'

function capture() {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'))
  const { hook_event_name: hook, session_id: sid, turn_id: turnID, cwd: ws } = event
  if (!sid || typeof sid !== 'string' || !turnID || typeof turnID !== 'string') return {}
  let additionalContext
  const who = hook === 'UserPromptSubmit' ? 'user' : hook === 'Stop' ? 'assistant' : null
  const text = who === 'user' ? event.prompt : event.last_assistant_message
  if (hook === 'PostToolUse') {
    const { tool_use_id: callID, tool_name: tool, tool_input: input, tool_response: output } = event
    if (!callID || typeof callID !== 'string' || !tool || typeof tool !== 'string' || output === undefined) return {}
    const text = typeof output === 'string' ? output : JSON.stringify(output)
    const payload = Buffer.byteLength(JSON.stringify([input, text])) <= 128 * 1024
      ? { input, text } : { coverage: 'sample', text: 'Tool payload omitted: exceeds 128 KiB.' }
    openJournal(codexRoot()).append('tools.jsonl', {
      type: 'tool/result', phase: 'completed', sid, turnID, ws, callID, tool, ...payload,
      source: { type: 'codex.hook', hook },
    }, { dedupeKey: sha256(JSON.stringify([hook, sid, turnID, callID])) })
    return {}
  }
  if (who && typeof text === 'string' && text.trim()) {
    const eventKey = sha256(JSON.stringify([hook, sid, turnID, text]))
    const root = codexRoot()
    const keys = who === 'user' && mode() === 'auto' ? promptCue(text) : []
    openJournal(root).append('stream.jsonl', {
      who, type: `${who}/message`, sid, turnID, ws, text,
      source: { type: 'codex.hook', hook },
    }, { dedupeKey: eventKey, beforeAppend: keys.length ? rows => {
      if (rows.some(row => row.sid === sid && row.turnID === turnID && row.who === 'user')) return
      try {
        const source = caseSource('codex', root, ws)
        const card = selectCase(source, keys, caseWatermark(source), { sid, turn: turnID })
        if (verifyCase(source, card)) additionalContext = buildHint(card, 512)
      } catch (error) { console.error(`codex-memory: case lookup skipped: ${error.message}`) }
    } : undefined })
    if (hook === 'Stop') startCaseSync('codex', root)
  }
  return additionalContext ? {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext },
  } : {}
}

let output
try {
  output = capture()
} catch (error) {
  console.error(`codex-memory: ${error.message}`)
  output = { systemMessage: 'Codex memory could not save this event. See the hook error.' }
}
process.stdout.write(JSON.stringify(output))
