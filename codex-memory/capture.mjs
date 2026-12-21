import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { tailLines } from '../tools/mem-journal-files.mjs'
import { codexRoot } from '../agent-memory/repo.mjs'
import { openJournal, sha256 } from '../tools/mem-journal-write.mjs'
import { mode } from '../dsh-memory/lib/memory-cards.mjs'

const warn = (action, error) => console.error('codex-memory: ' + action + ': ' + error.message)

export async function capture(event, { testEvidence = false, stdio = false } = {}) {
  const { hook_event_name: hook, session_id: sid, turn_id: turnID, cwd: ws } = event
  if (!sid || typeof sid !== 'string' || !turnID || typeof turnID !== 'string') return {}
  let additionalContext
  const who = hook === 'UserPromptSubmit' ? 'user' : hook === 'Stop' ? 'assistant' : null
  const text = who === 'user' ? event.prompt : event.last_assistant_message
  const journal = openJournal(codexRoot())
  const { root } = journal
  const tests = testEvidence && mode() !== 'off' && event.transcript_path
  const before = hook === 'PreToolUse'
  if (before || hook === 'PostToolUse') {
    const { tool_use_id: callID, tool_name: tool, tool_input: input, tool_response: output } = event
    if (!callID || typeof callID !== 'string' || !tool || typeof tool !== 'string' || (!before && output === undefined)) return {}
    const text = typeof output === 'string' ? output : JSON.stringify(output)
    const full = Buffer.byteLength(JSON.stringify([input, text])) <= 128 * 1024
    let test
    if (tests && full && tool === 'Bash' && typeof input?.command === 'string' && input.command.startsWith('node')) {
      try { test = (await import('./regression.mjs')).testRecord(event, root, before) }
      catch (error) { warn('test evidence skipped', error) }
    }
    if (before && !test) return {}
    const payload = full ? test || { input, text } : { coverage: 'sample', text: 'Tool payload omitted: exceeds 128 KiB.' }
    journal.append('tools.jsonl', {
      type: before ? 'tool/call' : 'tool/result', phase: before ? 'call' : 'completed', sid, turnID, ws, callID, tool, ...payload,
      source: { type: 'codex.hook', hook },
    }, { dedupeKey: sha256(JSON.stringify([hook, sid, turnID, callID])) })
    return {}
  }
  if (who && typeof text === 'string' && text.trim()) {
    const eventKey = sha256(JSON.stringify([hook, sid, turnID, text]))
    let beforeAppend
    if (who === 'user' && mode() === 'auto') {
      try {
        const lookup = text.includes('`') && (await import('../dsh-memory/lib/memory-case-prompt.mjs'))
          .promptCaseLookup(text, { adapter: 'codex', root, cwd: ws, sid, turn: turnID })
        const stream = root + '/stream.jsonl'
        // The bundled capture module can live in a shared chunk. Both launched
        // entry points sit next to the installed package's recall directory.
        const guide = process.env.MEMORY_CASE_SOURCES && (!fs.existsSync(stream) ||
          !tailLines(stream, 32, 65536, JSON.stringify(sid)).some(line => JSON.parse(line)?.sid === sid))
          && (await import('../dsh-memory/lib/memory-method-recall.mjs')).methodGuide({ cwd: ws },
            new URL('../agent-memory/recall.mjs', pathToFileURL(process.argv[1])))
        if (lookup || guide) {
          beforeAppend = rows => {
            if (rows.some(row => row.sid === sid && row.turnID === turnID && row.who === 'user')) return
            try { additionalContext = (lookup && lookup()) || guide }
            catch (error) { warn('case lookup skipped', error) }
          }
        }
      } catch (error) { warn('case tools unavailable', error) }
    }
    journal.append('stream.jsonl', {
      who, type: `${who}/message`, sid, turnID, ws, text,
      source: { type: 'codex.hook', hook },
    }, { dedupeKey: eventKey, beforeAppend, historyKey: beforeAppend && turnID })
    if (tests && hook === 'Stop') {
      try { (await import('./regression.mjs')).completeTests(event, journal) }
      catch (error) { warn('test confirmation skipped', error) }
    }
    if (hook === 'Stop' && mode() !== 'off' && process.env.MEMORY_DISABLE_MAINTENANCE !== '1') {
      try {
        const { caseSource, syncCaseIndex, startCaseSync } = await import('../dsh-memory/lib/memory-case-index.mjs')
        // Codex can end the entire stdio process tree immediately after Stop.
        // Commit one bounded batch first. Leave any backlog to the normal worker.
        const batch = stdio && syncCaseIndex(caseSource('codex', root))
        if (!batch || batch.pending || batch.state !== 'ready') startCaseSync('codex', root)
      } catch (error) { warn('case sync skipped', error) }
    }
  }
  return additionalContext ? {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext },
  } : {}
}

export function captureError(error) {
  console.error(`codex-memory: ${error.message}`)
  return { systemMessage: 'Codex memory could not save this event. See the hook error.' }
}
