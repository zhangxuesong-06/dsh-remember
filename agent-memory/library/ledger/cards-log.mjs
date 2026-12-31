import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { withOwnerLock } from './lock.mjs'
import { readIncremental, refOf } from './reader.mjs'

const VALID_OPS = new Set(['create', 'append_evidence', 'supersede', 'status_change', 'feedback_snapshot'])
const COUNT_CHUNK_BYTES = 65536
const CARDS_LOCK_NAME = '.cards-log.lock'

function inspectExistingLines(filePath) {
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size === 0) {
      return { lineCount: 0, needsLeadingNewline: false }
    }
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
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { lineCount: 0, needsLeadingNewline: false }
    }
    throw error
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

function findDuplicateCardEvent(cardsLogPath, explicitEventId, dedupeKey) {
  const existing = readCardEvents(cardsLogPath)
  for (const item of existing) {
    if (explicitEventId && item.event.eventId === explicitEventId) {
      return item
    }
    if (dedupeKey && item.event.dedupeKey === dedupeKey) {
      return item
    }
  }
  return null
}

export function appendCardEvent(cardsLogPath, event, opts = {}) {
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

  let explicitEventId = ''
  if (event.eventId !== undefined && event.eventId !== null) {
    if (typeof event.eventId !== 'string' || !event.eventId.trim()) {
      throw new Error('card event eventId must be a non-empty string')
    }
    explicitEventId = event.eventId.trim()
  }

  let dedupeKey = ''
  if (event.dedupeKey !== undefined && event.dedupeKey !== null) {
    if (typeof event.dedupeKey !== 'string' || !event.dedupeKey.trim()) {
      throw new Error('card event dedupeKey must be a non-empty string')
    }
    dedupeKey = event.dedupeKey.trim()
  }

  const eventId = explicitEventId || crypto.randomUUID()
  const ts = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : Date.now()
  const record = {
    v: 1,
    eventId,
    ...(dedupeKey ? { dedupeKey } : {}),
    op: event.op,
    cardId: event.cardId.trim(),
    ts,
    payload: event.payload,
  }

  const options = opts && typeof opts === 'object' ? opts : {}
  const lockTimeoutMs = options.lockTimeoutMs ?? 5000
  const dir = path.dirname(cardsLogPath)
  fs.mkdirSync(dir, { recursive: true })

  return withOwnerLock(
    dir,
    CARDS_LOCK_NAME,
    {
      timeoutMs: lockTimeoutMs,
      busyMessage: 'cards.jsonl write lock busy',
    },
    () => {
      if (explicitEventId || dedupeKey) {
        const duplicate = findDuplicateCardEvent(cardsLogPath, explicitEventId, dedupeKey)
        if (duplicate) {
          return {
            line: duplicate.line,
            ref: duplicate.ref,
            record: duplicate.event,
            deduplicated: true,
          }
        }
      }

      const { lineCount, needsLeadingNewline } = inspectExistingLines(cardsLogPath)
      const line = lineCount + 1
      const serialized = `${needsLeadingNewline ? '\n' : ''}${JSON.stringify(record)}\n`

      fs.appendFileSync(cardsLogPath, serialized, 'utf8')

      return {
        line,
        ref: refOf({ source: 'library', kind: 'cards', line }),
        record,
        deduplicated: false,
      }
    },
  )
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
