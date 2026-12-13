import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { sha256 } from './artifact-files.mjs'
import { readBytes } from './mem-journal-files.mjs'

export const INDEX_CHARS = 1600

// Decode only from a line boundary to preserve UTF-8 split across file reads.
export function tailLines(file, limit, maxBytes = Infinity) {
  const fd = openSync(file, 'r')
  try {
    let end = fstatSync(fd).size
    const floor = Math.max(0, end - maxBytes)
    let lines = 0, hasBytes = false
    const chunks = []
    scan: while (end > floor) {
      const start = Math.max(floor, end - 64 * 1024)
      const chunk = readBytes(fd, start, end - start)
      let cursor = chunk.length
      while (cursor > 0) {
        const newline = chunk.lastIndexOf(10, cursor - 1)
        hasBytes ||= cursor - newline > 1
        if (newline < 0) break
        if (hasBytes && ++lines === limit) {
          chunks.push(chunk.subarray(newline + 1))
          break scan
        }
        hasBytes = false
        cursor = newline
      }
      chunks.push(chunk)
      end = start
    }
    const text = Buffer.concat(chunks.reverse()).toString('utf8').split('\n')
    if (floor && end === floor) text.shift()
    return text.filter(Boolean)
  } finally { closeSync(fd) }
}

// Most hooks carry a unique event key. Parse only potential matches, including
// alternate legal JSON encodings from older writers. A text hit alone is not an ID.
export function tailHasEvent(file, eventKey, maxBytes) {
  const quoted = JSON.stringify(eventKey)
  for (const line of tailLines(file, 2000, maxBytes)) {
    if (!line.includes(quoted) && !line.includes('\\u') && !line.includes('\\/')) continue
    try { if (JSON.parse(line)?.eventKey === eventKey) return true } catch {}
  }
  return false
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
  const marks = []
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try { marks.push(JSON.parse(line)) } catch {}
    }
  } catch {}
  return marks
}
