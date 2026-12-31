import fs from 'node:fs'
import path from 'node:path'

import { readIncremental, refOf } from './reader.mjs'

const VALID_OPS = new Set(['create', 'append_evidence', 'supersede', 'status_change'])
const COUNT_CHUNK_BYTES = 65536

function inspectExistingLines(filePath) {
  let fd
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile() || stat.size === 0) {
      return { lineCount: 0, needsLeadingNewline: false }
    }
    fd = fs.openSync(filePath, 'r')
    const chunk = Buffer.allocUnsafe(COUNT_CHUNK_BYTES)
    let readPos = 0
    let nlCount = 0
    let lastByte = 0x0a

    while (true) {
      const bytesRead = fs.readSync(fd, chunk, 0, COUNT_CHUNK_BYTES, readPos)
      if (bytesRead === 0) break
      readPos += bytesRead
      for (let i = 0; i < bytesRead; i++) {
        if (chunk[i] === 0x0a) nlCount += 1
      }
      lastByte = chunk[bytesRead - 1]
    }

    if (lastByte === 0x0a) {
      return { lineCount: nlCount, needsLeadingNewline: false }
    }
    return { lineCount: nlCount + 1, needsLeadingNewline: true }
  } catch {
    return { lineCount: 0, needsLeadingNewline: false }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function appendCardEvent(cardsLogPath, event) {
  if (typeof cardsLogPath !== 'string' || !cardsLogPath.trim()) {
    throw new Error('cardsLogPath must be a non-empty string')
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new Error('card event must be an object')
  }
  if (typeof event.op !== 'string' || !VALID_OPS.has(event.op)) {
    throw new Error(`Invalid card event op: ${String(event.op)}`)
  }
  if (typeof event.cardId !== 'string' || !event.cardId.trim()) {
    throw new Error('card event cardId must be a non-empty string')
  }
  if (!event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) {
    throw new Error('card event payload must be a plain object')
  }

  const ts = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : Date.now()
  const record = {
    v: 1,
    op: event.op,
    cardId: event.cardId.trim(),
    ts,
    payload: event.payload,
  }

  fs.mkdirSync(path.dirname(cardsLogPath), { recursive: true })
  const { lineCount, needsLeadingNewline } = inspectExistingLines(cardsLogPath)
  const line = lineCount + 1
  const serialized = `${needsLeadingNewline ? '\n' : ''}${JSON.stringify(record)}\n`

  fs.appendFileSync(cardsLogPath, serialized, 'utf8')

  return {
    line,
    ref: refOf({ source: 'library', kind: 'cards', line }),
    record,
  }
}

export function readCardEvents(cardsLogPath) {
  if (typeof cardsLogPath !== 'string' || !cardsLogPath.trim()) {
    return []
  }

  const result = readIncremental(cardsLogPath)
  if (result.missing) {
    return []
  }

  const events = []
  for (const row of result.rows) {
    if (!row.raw || typeof row.raw.op !== 'string' || typeof row.raw.cardId !== 'string') {
      continue
    }
    events.push({
      line: row.line,
      ref: refOf({ source: 'library', kind: 'cards', line: row.line }),
      event: row.raw,
    })
  }
  return events
}
