import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { pause, withOwnerLock } from './lock.mjs'
import { readIncremental, refOf } from './reader.mjs'

const VALID_OPS = new Set(['create', 'append_evidence', 'supersede', 'status_change', 'feedback_snapshot'])
const COUNT_CHUNK_BYTES = 65536
const PREFIX_BYTES = 4096
const MAX_SCAN_LINE_BYTES = 2 * 1024 * 1024
const MAX_TAIL_HEAL_BYTES = MAX_SCAN_LINE_BYTES - 1
const MAX_INDEXED_FILES = 64
const CURSOR_RENAME_RETRIES = 4
const CARDS_LOCK_NAME = '.cards-log.lock'

// In-process incremental key index: resolvedPathKey -> {
//   fileIdentity, byteOffset, lineCount, prefixSha256,
//   byEventId: Map<string, { line, ref, recordJson }>,
//   byDedupeKey: Map<string, { line, ref, recordJson }>,
// }
const keyIndexCache = new Map()

function normalizePathKey(filePath) {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function cursorPathFor(cardsLogPath) {
  return path.join(path.dirname(cardsLogPath), `.${path.basename(cardsLogPath)}.cursor.json`)
}

function statIdentity(stat) {
  return `${stat.dev}:${stat.ino}:${Math.trunc(stat.birthtimeMs || 0)}`
}

function sha256Buffer(buf) {
  if (!buf || buf.length === 0) return ''
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function readBytesAt(fd, position, length) {
  if (length <= 0) return Buffer.alloc(0)
  const buf = Buffer.allocUnsafe(length)
  let total = 0
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, position + total)
    if (n === 0) break
    total += n
  }
  return buf.subarray(0, total)
}

function parseCardEventBuffer(lineBuf, isFirstLine) {
  let clean =
    lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
      ? lineBuf.subarray(0, lineBuf.length - 1)
      : lineBuf
  if (isFirstLine && clean.length >= 3 && clean[0] === 0xef && clean[1] === 0xbb && clean[2] === 0xbf) {
    clean = clean.subarray(3)
  }
  const text = clean.toString('utf8')
  if (!text.trim()) return null
  try {
    const parsed = JSON.parse(text)
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed.op === 'string' &&
      parsed.op.trim() !== '' &&
      typeof parsed.cardId === 'string' &&
      parsed.cardId.trim() !== ''
    ) {
      return { record: parsed, recordJson: text }
    }
  } catch {
    // Malformed or truncated JSON line
  }
  return null
}

function readCursorSafe(cursorPath) {
  try {
    const raw = fs.readFileSync(cursorPath, 'utf8')
    const parsed = JSON.parse(raw)
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.v === 1 &&
      typeof parsed.fileIdentity === 'string' &&
      Number.isInteger(parsed.byteOffset) &&
      parsed.byteOffset >= 0 &&
      Number.isInteger(parsed.lineCount) &&
      parsed.lineCount >= 0 &&
      typeof parsed.prefixSha256 === 'string'
    ) {
      return parsed
    }
  } catch {
    // Missing or corrupt rebuildable cursor is safely ignored.
  }
  return null
}

function writeCursorAtomic(cursorPath, cursorData) {
  const tmpPath = `${cursorPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  const body = `${JSON.stringify(cursorData)}\n`
  try {
    fs.writeFileSync(tmpPath, body, 'utf8')
    for (let attempt = 0; attempt < CURSOR_RENAME_RETRIES; attempt++) {
      try {
        fs.renameSync(tmpPath, cursorPath)
        return
      } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY') && attempt + 1 < CURSOR_RENAME_RETRIES) {
          pause(2)
          continue
        }
        throw err
      }
    }
  } catch {
    // Sidecar cursor is strictly rebuildable; never fail a committed append.
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch {
      // Ignore temp cleanup errors.
    }
  }
}

function setCachedIndex(key, entry) {
  if (keyIndexCache.has(key)) {
    keyIndexCache.delete(key)
  } else if (keyIndexCache.size >= MAX_INDEXED_FILES) {
    const oldestKey = keyIndexCache.keys().next().value
    if (oldestKey !== undefined) {
      keyIndexCache.delete(oldestKey)
    }
  }
  keyIndexCache.set(key, entry)
}

function validateMetaAgainstPrefix(meta, fileIdentity, maxByteOffset, prefixBuf, fullPrefixSha) {
  if (!meta || meta.fileIdentity !== fileIdentity) return false
  if (!Number.isInteger(meta.byteOffset) || meta.byteOffset < 0 || meta.byteOffset > maxByteOffset) return false
  if (!Number.isInteger(meta.lineCount) || meta.lineCount < 0) return false
  if (typeof meta.prefixSha256 !== 'string') return false
  if (meta.byteOffset === 0) {
    return meta.lineCount === 0 && meta.prefixSha256 === ''
  }
  const checkLen = Math.min(meta.byteOffset, PREFIX_BYTES)
  const expectedSha = checkLen === prefixBuf.length ? fullPrefixSha : sha256Buffer(prefixBuf.subarray(0, checkLen))
  return meta.prefixSha256 === expectedSha
}

function findLastNewlineOffset(fd, fileSize, maxLookbackBytes = MAX_TAIL_HEAL_BYTES) {
  let end = fileSize
  let scanned = 0
  const chunk = Buffer.allocUnsafe(COUNT_CHUNK_BYTES)

  while (end > 0 && scanned < maxLookbackBytes) {
    const start = Math.max(0, end - COUNT_CHUNK_BYTES)
    const len = end - start
    const n = fs.readSync(fd, chunk, 0, len, start)
    if (n <= 0) break
    const idx = chunk.subarray(0, n).lastIndexOf(0x0a)
    if (idx !== -1) {
      return { found: true, tailStart: start + idx + 1, exceededLookback: false }
    }
    scanned += n
    end = start
  }

  if (end === 0) {
    return { found: false, tailStart: 0, exceededLookback: false }
  }
  return { found: false, tailStart: -1, exceededLookback: true }
}

function countNewlinesInRange(fd, startOffset, endOffset) {
  if (endOffset <= startOffset) {
    return { nlCount: 0, lastNewlineEndOffset: startOffset }
  }
  const chunk = Buffer.allocUnsafe(COUNT_CHUNK_BYTES)
  let readPos = startOffset
  let nlCount = 0
  let lastNewlineEndOffset = startOffset

  while (readPos < endOffset) {
    const toRead = Math.min(COUNT_CHUNK_BYTES, endOffset - readPos)
    const n = fs.readSync(fd, chunk, 0, toRead, readPos)
    if (n === 0) break
    for (let i = 0; i < n; i++) {
      if (chunk[i] === 0x0a) {
        nlCount += 1
        lastNewlineEndOffset = readPos + i + 1
      }
    }
    readPos += n
  }

  return { nlCount, lastNewlineEndOffset }
}

function indexRecordIntoMaps(byEventId, byDedupeKey, line, record, recordJson) {
  const entry = {
    line,
    ref: refOf({ source: 'library', kind: 'cards', line }),
    recordJson,
  }
  if (typeof record.eventId === 'string' && record.eventId && !byEventId.has(record.eventId)) {
    byEventId.set(record.eventId, entry)
  }
  if (typeof record.dedupeKey === 'string' && record.dedupeKey && !byDedupeKey.has(record.dedupeKey)) {
    byDedupeKey.set(record.dedupeKey, entry)
  }
}

function scanKeysInRange(fd, startOffset, endOffset, startLineCount, byEventId, byDedupeKey) {
  let line = startLineCount
  if (endOffset <= startOffset) {
    return { lineCount: line }
  }

  const chunk = Buffer.allocUnsafe(COUNT_CHUNK_BYTES)
  let readPos = startOffset
  let carryParts = []
  let carryLen = 0
  let discardingOversized = false

  while (readPos < endOffset) {
    const toRead = Math.min(COUNT_CHUNK_BYTES, endOffset - readPos)
    const n = fs.readSync(fd, chunk, 0, toRead, readPos)
    if (n === 0) break
    readPos += n

    const view = chunk.subarray(0, n)
    let pos = 0
    while (pos < view.length) {
      const nlIdx = view.indexOf(0x0a, pos)
      if (nlIdx === -1) {
        const seg = view.subarray(pos)
        const nextCarryLen = carryLen + seg.length
        if (discardingOversized || nextCarryLen >= MAX_SCAN_LINE_BYTES) {
          discardingOversized = true
          carryParts = []
          carryLen = nextCarryLen
        } else {
          carryParts.push(Buffer.from(seg))
          carryLen = nextCarryLen
        }
        break
      }

      const seg = view.subarray(pos, nlIdx)
      const rawLineByteLen = carryLen + seg.length + 1
      const isOversized = discardingOversized || rawLineByteLen > MAX_SCAN_LINE_BYTES
      let lineBuf = null
      if (!isOversized) {
        if (carryParts.length > 0) {
          carryParts.push(seg)
          lineBuf = Buffer.concat(carryParts, carryLen + seg.length)
        } else {
          lineBuf = seg
        }
      }
      carryParts = []
      carryLen = 0
      discardingOversized = false

      line += 1
      pos = nlIdx + 1

      if (!isOversized && lineBuf) {
        const parsed = parseCardEventBuffer(lineBuf, line === 1)
        if (parsed) {
          indexRecordIntoMaps(byEventId, byDedupeKey, line, parsed.record, parsed.recordJson)
        }
      }
    }
  }

  return { lineCount: line }
}

function closeFdQuietly(fd) {
  if (fd === undefined) return
  try {
    fs.closeSync(fd)
  } catch {
    // Ignore close errors.
  }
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
  const recordJson = JSON.stringify(record)

  const options = opts && typeof opts === 'object' ? opts : {}
  const lockTimeoutMs = options.lockTimeoutMs ?? 5000
  const dir = path.dirname(cardsLogPath)
  const cursorPath = cursorPathFor(cardsLogPath)
  const cacheKey = normalizePathKey(cardsLogPath)
  const wantsDedupe = Boolean(explicitEventId || dedupeKey)

  return withOwnerLock(
    dir,
    CARDS_LOCK_NAME,
    {
      timeoutMs: lockTimeoutMs,
      busyMessage: 'cards.jsonl write lock busy',
    },
    () => {
      let fd
      let existed = false
      let fileSize = 0
      let fileIdentity = ''
      let needsLeadingNewline = false
      let terminatedEnd = 0
      let nlCount = 0
      let prefixBuf = Buffer.alloc(0)
      let fullPrefixSha = ''
      let cursorValid = false
      let cursor = null
      let activeIndex = null
      let countedLines = false

      try {
        try {
          fd = fs.openSync(cardsLogPath, 'r')
          existed = true
        } catch (err) {
          if (!err || err.code !== 'ENOENT') throw err
        }

        if (existed) {
          let stat = fs.fstatSync(fd)
          if (!stat.isFile()) {
            throw new Error(`cardsLogPath is not a file: ${cardsLogPath}`)
          }
          fileSize = stat.size

          // 1. Inspect and heal unterminated trailing line BEFORE counting lines or checking duplicates.
          if (fileSize > 0) {
            const tailByteBuf = Buffer.allocUnsafe(1)
            const tailRead = fs.readSync(fd, tailByteBuf, 0, 1, fileSize - 1)
            if (tailRead === 1 && tailByteBuf[0] !== 0x0a) {
              const tailInfo = findLastNewlineOffset(fd, fileSize, MAX_TAIL_HEAL_BYTES)
              if (!tailInfo.exceededLookback) {
                const tailLen = fileSize - tailInfo.tailStart
                const tailBuf = readBytesAt(fd, tailInfo.tailStart, tailLen)
                const validTail = parseCardEventBuffer(tailBuf, tailInfo.tailStart === 0)
                if (validTail) {
                  // Complete valid JSON card event missing final '\n': heal in place inside the lock.
                  closeFdQuietly(fd)
                  fd = undefined
                  fs.appendFileSync(cardsLogPath, '\n', 'utf8')
                  fd = fs.openSync(cardsLogPath, 'r')
                  stat = fs.fstatSync(fd)
                  fileSize = stat.size
                  needsLeadingNewline = false
                  terminatedEnd = fileSize
                } else {
                  // Truncated / corrupt partial JSON tail: preserve bytes untouched, separate next write.
                  needsLeadingNewline = true
                  terminatedEnd = tailInfo.tailStart
                }
              } else {
                needsLeadingNewline = true
                terminatedEnd = -1
              }
            } else {
              needsLeadingNewline = false
              terminatedEnd = fileSize
            }
          }

          fileIdentity = statIdentity(stat)

          if (fileSize > 0) {
            prefixBuf = readBytesAt(fd, 0, Math.min(fileSize, PREFIX_BYTES))
            fullPrefixSha = sha256Buffer(prefixBuf)

            cursor = readCursorSafe(cursorPath)
            const maxCursorOffset = terminatedEnd >= 0 ? terminatedEnd : fileSize
            cursorValid = validateMetaAgainstPrefix(cursor, fileIdentity, maxCursorOffset, prefixBuf, fullPrefixSha)

            // Resolve terminatedEnd if lookback exceeded MAX_TAIL_HEAL_BYTES
            if (terminatedEnd < 0) {
              if (cursorValid) {
                const delta = countNewlinesInRange(fd, cursor.byteOffset, fileSize)
                nlCount = cursor.lineCount + delta.nlCount
                terminatedEnd = delta.lastNewlineEndOffset
              } else {
                const full = countNewlinesInRange(fd, 0, fileSize)
                nlCount = full.nlCount
                terminatedEnd = full.lastNewlineEndOffset
              }
              countedLines = true
            }

            // 2. Dedupe check (when explicitEventId or dedupeKey supplied) using incremental in-process index.
            if (wantsDedupe && terminatedEnd > 0) {
              const cached = keyIndexCache.get(cacheKey)
              const indexValid = validateMetaAgainstPrefix(cached, fileIdentity, terminatedEnd, prefixBuf, fullPrefixSha)

              if (indexValid) {
                activeIndex = cached
                if (activeIndex.byteOffset < terminatedEnd) {
                  const scanned = scanKeysInRange(
                    fd,
                    activeIndex.byteOffset,
                    terminatedEnd,
                    activeIndex.lineCount,
                    activeIndex.byEventId,
                    activeIndex.byDedupeKey,
                  )
                  activeIndex.byteOffset = terminatedEnd
                  activeIndex.lineCount = scanned.lineCount
                  activeIndex.prefixSha256 =
                    terminatedEnd >= prefixBuf.length
                      ? fullPrefixSha
                      : sha256Buffer(prefixBuf.subarray(0, Math.min(terminatedEnd, PREFIX_BYTES)))
                }
              } else {
                const byEventId = new Map()
                const byDedupeKey = new Map()
                const scanned = scanKeysInRange(fd, 0, terminatedEnd, 0, byEventId, byDedupeKey)
                const termPrefixSha =
                  terminatedEnd >= prefixBuf.length
                    ? fullPrefixSha
                    : sha256Buffer(prefixBuf.subarray(0, Math.min(terminatedEnd, PREFIX_BYTES)))
                activeIndex = {
                  fileIdentity,
                  byteOffset: terminatedEnd,
                  lineCount: scanned.lineCount,
                  prefixSha256: termPrefixSha,
                  byEventId,
                  byDedupeKey,
                }
                setCachedIndex(cacheKey, activeIndex)
              }

              nlCount = activeIndex.lineCount

              const byId = explicitEventId ? activeIndex.byEventId.get(explicitEventId) : null
              const byDk = dedupeKey ? activeIndex.byDedupeKey.get(dedupeKey) : null
              let duplicate = null
              if (byId && byDk) {
                duplicate = byId.line <= byDk.line ? byId : byDk
              } else {
                duplicate = byId || byDk || null
              }

              if (duplicate) {
                // Persist healed/refreshed cursor at terminatedEnd before returning duplicate.
                if (!cursorValid || cursor.byteOffset !== terminatedEnd || cursor.lineCount !== nlCount) {
                  writeCursorAtomic(cursorPath, {
                    v: 1,
                    fileIdentity,
                    byteOffset: terminatedEnd,
                    lineCount: nlCount,
                    prefixSha256: activeIndex.prefixSha256,
                  })
                }
                return {
                  line: duplicate.line,
                  ref: duplicate.ref,
                  record: JSON.parse(duplicate.recordJson),
                  deduplicated: true,
                }
              }
            } else if (!countedLines && terminatedEnd > 0) {
              // 3. Un-deduped path: O(1) cursor fast path, delta scan, or full scan fallback.
              if (cursorValid && cursor.byteOffset === terminatedEnd) {
                nlCount = cursor.lineCount
              } else if (cursorValid && cursor.byteOffset < terminatedEnd) {
                const delta = countNewlinesInRange(fd, cursor.byteOffset, terminatedEnd)
                nlCount = cursor.lineCount + delta.nlCount
              } else {
                const full = countNewlinesInRange(fd, 0, terminatedEnd)
                nlCount = full.nlCount
              }
            }
          }
        }
      } finally {
        closeFdQuietly(fd)
        fd = undefined
      }

      // 4. Append new record cleanly on its own '\n'-delimited line.
      const line = needsLeadingNewline ? nlCount + 2 : nlCount + 1
      const serialized = `${needsLeadingNewline ? '\n' : ''}${recordJson}\n`
      const serializedBuf = Buffer.from(serialized, 'utf8')

      fs.appendFileSync(cardsLogPath, serializedBuf)

      const newByteOffset = fileSize + serializedBuf.length
      let newFileIdentity = fileIdentity
      let newPrefixSha256 = ''

      if (!existed) {
        const newStat = fs.statSync(cardsLogPath)
        newFileIdentity = statIdentity(newStat)
        newPrefixSha256 = sha256Buffer(serializedBuf.subarray(0, PREFIX_BYTES))
      } else if (fileSize >= PREFIX_BYTES) {
        newPrefixSha256 = fullPrefixSha
      } else {
        const combinedPrefix = Buffer.concat([prefixBuf, serializedBuf]).subarray(0, PREFIX_BYTES)
        newPrefixSha256 = sha256Buffer(combinedPrefix)
      }

      // 5. Update rebuildable sidecar cursor atomically inside the lock.
      writeCursorAtomic(cursorPath, {
        v: 1,
        fileIdentity: newFileIdentity,
        byteOffset: newByteOffset,
        lineCount: line,
        prefixSha256: newPrefixSha256,
      })

      // 6. Keep in-process key index warm in O(1) when already aligned (or on new/empty file).
      const existingCached = activeIndex || keyIndexCache.get(cacheKey)
      if (!existed || fileSize === 0) {
        const byEventId = new Map()
        const byDedupeKey = new Map()
        indexRecordIntoMaps(byEventId, byDedupeKey, line, record, recordJson)
        setCachedIndex(cacheKey, {
          fileIdentity: newFileIdentity,
          byteOffset: newByteOffset,
          lineCount: line,
          prefixSha256: newPrefixSha256,
          byEventId,
          byDedupeKey,
        })
      } else if (existingCached) {
        const stillValid =
          activeIndex === existingCached ||
          validateMetaAgainstPrefix(existingCached, newFileIdentity, terminatedEnd, prefixBuf, fullPrefixSha)
        if (!stillValid) {
          keyIndexCache.delete(cacheKey)
        } else if (existingCached.byteOffset === terminatedEnd) {
          indexRecordIntoMaps(existingCached.byEventId, existingCached.byDedupeKey, line, record, recordJson)
          existingCached.byteOffset = newByteOffset
          existingCached.lineCount = line
          existingCached.prefixSha256 = newPrefixSha256
        }
      }

      return {
        line,
        ref: refOf({ source: 'library', kind: 'cards', line }),
        record: JSON.parse(recordJson),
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
