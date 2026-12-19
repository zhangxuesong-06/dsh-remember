import { sha256 } from './artifact-files.mjs'
import { scanJournal, tailLines, writeDurably } from './mem-journal-files.mjs'

export const INDEX_CHARS = 1600
export { tailLines }
export const appendLedgerLine = (file, line) => writeDurably(file, line, 'a+')

// Most hooks carry a unique event key. Parse only potential matches, including
// alternate legal JSON encodings from older writers. A text hit alone is not an ID.
export function tailHasEvent(file, eventKey, maxBytes) {
  return tailEventKeys(file, [eventKey], maxBytes).has(eventKey)
}

export function tailEventKeys(file, keys, maxBytes) {
  const seen = new Set()
  const quoted = keys.map(key => JSON.stringify(key))
  for (const line of tailLines(file, 2000, maxBytes, quoted)) {
    if (!quoted.some(key => line.includes(key)) && !line.includes('\\u') && !line.includes('\\/')) continue
    try {
      const key = JSON.parse(line)?.eventKey
      if (keys.includes(key)) seen.add(key)
    } catch {}
  }
  return seen
}

// Preserve physical record slots and byte offsets. An unfinished tail stays unread.
export function eachLedgerLine(buffer, visit) {
  let offset = 0
  for (let i = 0; offset < buffer.length; i++) {
    const end = buffer.indexOf(10, offset)
    if (end === -1) break
    const line = buffer.toString('utf8', offset, end)
    let record
    if (line.trim()) try { record = JSON.parse(line) } catch {}
    visit(record, i, offset, end + 1 - offset)
    offset = end + 1
  }
  return offset
}

const recordKeys = ['id', 'eventKey', 'messageID', 'turnID', 'source', 'evidence', 'versions', 'files',
  'status', 'artifact', 'completion', 'callId', 'path', 'caseTest']
const workspaceKeys = [...recordKeys, 'ws', 'wsName']
const hookKeys = [...recordKeys.slice(0, 7), 'workspace', ...recordKeys.slice(7)]
const workBuddyKeys = [...recordKeys.slice(1), 'agent', 'expert', 'linked', 'durationMs']
export const recentWindow = 10 * 60 * 1000

export function isSpeech(who) {
  return who === 'he' || who === 'me'
}

export function speechFingerprint(who, sid, text) {
  return `${who}|${sid || ''}|${text.length}|${text.slice(0, 48)}|${text.slice(-24)}`
}

export function speechWindow(text) {
  return text.length >= 12 ? recentWindow : 60 * 1000
}

export function encodeRecord(rec, text, { workspace = false, hook = false, workBuddy } = {}) {
  const ts = rec.ts || Date.now()
  const row = {
    ts, who: workBuddy ? rec.who : rec.who || null,
    ...(hook && { ws: rec.ws || null, wsName: rec.wsName || null }),
    ...workBuddy,
    sid: rec.sid || null, turn: rec.turn ?? null, text,
    tool: rec.tool || null, type: rec.type || null,
    ...(workBuddy && text !== String(rec.text || '') && { coverage: 'sample' }),
    hash: sha256(text),
  }
  if (workBuddy) row.id = rec.id || sha256(ts + '|' + rec.who + '|' + text).slice(0, 16)
  const keys = workBuddy ? workBuddyKeys : hook ? hookKeys : workspace ? workspaceKeys : recordKeys
  for (const key of keys) {
    if (rec[key] !== undefined && rec[key] !== null) row[key] = rec[key]
  }
  return row
}

export function encodeMark(key, text, weight, workspace) {
  return { ts: Date.now(), ...(workspace === undefined ? {} : { ws: workspace }), key: key || null, text,
    ...(weight === undefined ? {} : { weight }),
    id: sha256(Date.now() + '|' + (key || '') + '|' + text).slice(0, 16), hash: sha256(text) }
}

export function readMarks(file) {
  try { return scanJournal(file, true).rows } catch { return [] }
}
