import fs from 'node:fs'
import { codexRoot } from '../agent-memory/repo.mjs'
import { openJournal, sha256 } from '../tools/mem-journal-write.mjs'
import { caseSource, caseWatermark, startCaseSync } from '../dsh-memory/lib/memory-case-index.mjs'
import { mode } from '../dsh-memory/lib/memory-cards.mjs'
import { buildHint, promptCue, selectCase, verifyCase } from '../dsh-memory/lib/memory-case-prompt.mjs'

function capture() {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'))
  const { hook_event_name: hook, session_id: sid, turn_id: turnID, cwd: ws } = event
  let additionalContext
  const who = hook === 'UserPromptSubmit' ? 'user' : hook === 'Stop' ? 'assistant' : null
  const text = who === 'user' ? event.prompt : event.last_assistant_message
  if (who && typeof sid === 'string' && sid && typeof turnID === 'string' && turnID
      && typeof text === 'string' && text.trim()) {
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
