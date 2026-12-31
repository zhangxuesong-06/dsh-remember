import crypto from 'node:crypto'
import fs from 'node:fs'

import { workspaceInfo } from '../config.mjs'
import { discoverSources } from './sources.mjs'

const PREFIX_BYTES = 4096
const READ_CHUNK_BYTES = 65536
const SOURCE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const POSITIVE_INT_RE = /^[1-9]\d*$/

const STREAM_TYPE_TO_KIND = Object.freeze({
  'user/message': 'message',
  'assistant/message': 'message',
  'tool/call': 'tool',
  'tool/result': 'tool',
  'session/title': 'note',
  artifact: 'artifact',
})

function stripTrailingCr(buf) {
  return buf.length > 0 && buf[buf.length - 1] === 0x0d ? buf.subarray(0, buf.length - 1) : buf
}

function stripUtf8Bom(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3)
  }
  return buf
}

function readBytesAt(fd, position, length) {
  if (length <= 0) return Buffer.alloc(0)
  const buf = Buffer.allocUnsafe(length)
  let total = 0
  while (total < length) {
    const bytesRead = fs.readSync(fd, buf, total, length - total, position + total)
    if (bytesRead === 0) break
    total += bytesRead
  }
  return buf.subarray(0, total)
}

function hashPrefix(fd, length) {
  if (length <= 0) return ''
  const data = readBytesAt(fd, 0, length)
  if (data.length === 0) return ''
  return crypto.createHash('sha256').update(data).digest('hex')
}

function parseJsonObjectLine(lineBuf, isFirstLine) {
  let clean = stripTrailingCr(lineBuf)
  if (isFirstLine) {
    clean = stripUtf8Bom(clean)
  }
  const text = clean.toString('utf8')
  if (!text.trim()) {
    return { blank: true, valid: false, value: null }
  }
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { blank: false, valid: true, value: parsed }
    }
  } catch {
    // Malformed JSON line
  }
  return { blank: false, valid: false, value: null }
}

const INPUT_PATH_KEYS = Object.freeze(['path', 'file_path', 'filePath', 'Path', 'TargetFile'])

function mapSpeaker(raw, descKind = 'stream') {
  const rawWho = typeof raw?.who === 'string' ? raw.who.trim() : ''
  const rawRole = typeof raw?.role === 'string' ? raw.role.trim() : ''
  const who = (rawWho || rawRole).toLowerCase()
  if (who === 'user' || who === 'he') return 'user'
  if (who === 'assistant' || who === 'me') return 'assistant'
  if (who === 'tool' || who === 'act') return 'tool'
  if (!who) {
    const rawKind = typeof raw?.kind === 'string' ? raw.kind.trim().toLowerCase() : ''
    const rawType = typeof raw?.type === 'string' ? raw.type.trim().toLowerCase() : ''
    if (descKind === 'tools' || rawKind === 'tool' || rawType === 'tool/call' || rawType === 'tool/result') {
      return 'tool'
    }
  }
  return 'meta'
}

function derivePathsFromRecord(record) {
  const seen = new Set()
  const addPath = (candidate) => {
    if (typeof candidate !== 'string') return
    const trimmed = candidate.trim()
    if (trimmed) seen.add(trimmed)
  }

  if (Array.isArray(record.files)) {
    for (const entry of record.files) {
      if (typeof entry === 'string') {
        addPath(entry)
      } else if (entry && typeof entry === 'object') {
        addPath(entry.path)
      }
    }
  }

  if (record.input && typeof record.input === 'object' && !Array.isArray(record.input)) {
    for (const key of INPUT_PATH_KEYS) {
      addPath(record.input[key])
    }
  }

  if (typeof record.path === 'string') {
    addPath(record.path)
  }

  return seen.size > 0 ? [...seen] : undefined
}

function mapKind(sourceDesc, raw) {
  const descKind = sourceDesc?.kind || 'stream'
  if (descKind === 'cards') return 'card_log'
  if (descKind === 'tools') return 'tool'

  if (sourceDesc?.source === 'opencode') {
    return typeof raw?.kind === 'string' && raw.kind.trim() ? raw.kind.trim() : 'message'
  }

  const rawType = typeof raw?.type === 'string' ? raw.type.trim() : ''
  if (rawType && Object.prototype.hasOwnProperty.call(STREAM_TYPE_TO_KIND, rawType)) {
    return STREAM_TYPE_TO_KIND[rawType]
  }
  if (typeof raw?.kind === 'string' && raw.kind.trim()) {
    return raw.kind.trim()
  }
  if (rawType) {
    return rawType
  }
  return 'message'
}

function normalizeTimestamp(rawTs) {
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) return rawTs
  if (typeof rawTs === 'string' && rawTs.trim()) {
    const asNumber = Number(rawTs)
    if (Number.isFinite(asNumber)) return asNumber
    const parsed = Date.parse(rawTs)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function readExactLine(filePath, targetLine) {
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) return null

    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES)
    let readPos = 0
    let currentLine = 0
    let carryParts = []
    let carryLen = 0

    while (true) {
      const bytesRead = fs.readSync(fd, chunk, 0, READ_CHUNK_BYTES, readPos)
      if (bytesRead === 0) break
      readPos += bytesRead

      const view = chunk.subarray(0, bytesRead)
      let pos = 0
      while (pos < view.length) {
        const nlIdx = view.indexOf(0x0a, pos)
        if (nlIdx === -1) {
          if (currentLine + 1 === targetLine) {
            carryParts.push(Buffer.from(view.subarray(pos)))
            carryLen += view.length - pos
          }
          break
        }

        currentLine += 1
        if (currentLine === targetLine) {
          const seg = view.subarray(pos, nlIdx)
          const lineBuf =
            carryParts.length > 0
              ? Buffer.concat([...carryParts, seg], carryLen + seg.length)
              : seg
          const parsed = parseJsonObjectLine(lineBuf, targetLine === 1)
          return parsed.valid ? parsed.value : null
        }

        pos = nlIdx + 1
      }
    }

    if (currentLine + 1 === targetLine && carryLen > 0) {
      const lineBuf = Buffer.concat(carryParts, carryLen)
      const parsed = parseJsonObjectLine(lineBuf, targetLine === 1)
      return parsed.valid ? parsed.value : null
    }
    return null
  } catch {
    return null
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

export function refOf({ source, workspace = '', kind = 'stream', line }) {
  const lineNum = Number(line)
  if (!Number.isInteger(lineNum) || lineNum < 1) {
    throw new RangeError(`Invalid line number for ref: ${String(line)}`)
  }
  const ws = typeof workspace === 'string' ? workspace.trim() : ''

  if (kind === 'cards') {
    return `library:cards:${lineNum}`
  }
  if (kind === 'tools') {
    return ws ? `${source}:${ws}:tools:${lineNum}` : `${source}:tools:${lineNum}`
  }
  return source === 'dsh' && ws ? `dsh:${ws}:${lineNum}` : `${source}:${lineNum}`
}

export function parseRef(ref) {
  if (typeof ref !== 'string') return null
  const trimmed = ref.trim()
  if (!trimmed) return null

  const parts = trimmed.split(':')
  if (parts.length < 2 || parts.length > 4) return null

  const linePart = parts[parts.length - 1]
  if (!POSITIVE_INT_RE.test(linePart)) return null
  const line = Number(linePart)
  if (!Number.isSafeInteger(line) || line < 1) return null

  if (parts.length === 2) {
    const [source] = parts
    if (!SOURCE_ID_RE.test(source)) return null
    return { source, workspace: null, kind: 'stream', line }
  }

  if (parts.length === 3) {
    const [first, second] = parts
    if (first === 'library' && second === 'cards') {
      return { source: 'library', workspace: null, kind: 'cards', line }
    }
    if (second === 'tools' && SOURCE_ID_RE.test(first)) {
      return { source: first, workspace: null, kind: 'tools', line }
    }
    if (first === 'dsh' && second.trim() !== '') {
      return { source: 'dsh', workspace: second, kind: 'stream', line }
    }
    return null
  }

  // parts.length === 4: <source>:<workspace>:tools:<line>
  const [source, workspace, kindToken] = parts
  if (kindToken === 'tools' && SOURCE_ID_RE.test(source) && workspace.trim() !== '') {
    return { source, workspace, kind: 'tools', line }
  }
  return null
}

export function readIncremental(filePath, cursor = null, opts = {}) {
  const missingResult = {
    missing: true,
    reset: false,
    fileIdentity: '',
    byteOffset: 0,
    lineCount: 0,
    prefixSha256: '',
    rows: [],
    skipped: 0,
  }

  if (typeof filePath !== 'string' || !filePath.trim()) {
    return missingResult
  }

  const hasCursor = Boolean(cursor && typeof cursor === 'object')
  const prevOffset = hasCursor && Number.isInteger(cursor.byteOffset) && cursor.byteOffset >= 0 ? cursor.byteOffset : 0
  const prevLineCount = hasCursor && Number.isInteger(cursor.lineCount) && cursor.lineCount >= 0 ? cursor.lineCount : 0
  const prevPrefix = hasCursor && typeof cursor.prefixSha256 === 'string' ? cursor.prefixSha256 : ''
  const maxRows = opts && Number.isInteger(opts.maxRows) && opts.maxRows > 0 ? opts.maxRows : Infinity

  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) return missingResult

    const fileIdentity = `${stat.dev}:${stat.ino}:${Math.trunc(stat.birthtimeMs || 0)}`

    let reset = false
    if (hasCursor && prevOffset > 0) {
      if (stat.size < prevOffset) {
        reset = true
      } else if (typeof cursor.fileIdentity === 'string' && cursor.fileIdentity && cursor.fileIdentity !== fileIdentity) {
        reset = true
      } else if (prevPrefix) {
        const checkLen = Math.min(prevOffset, PREFIX_BYTES)
        const actualPrefix = hashPrefix(fd, checkLen)
        if (actualPrefix !== prevPrefix) {
          reset = true
        }
      }
    }

    let readPos = reset ? 0 : prevOffset
    let byteOffset = readPos
    let lineCount = reset ? 0 : prevLineCount
    const rows = []
    let skipped = 0

    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES)
    let carryParts = []
    let carryLen = 0
    let reachedMax = false

    while (!reachedMax) {
      const bytesRead = fs.readSync(fd, chunk, 0, READ_CHUNK_BYTES, readPos)
      if (bytesRead === 0) break
      readPos += bytesRead

      const view = chunk.subarray(0, bytesRead)
      let pos = 0

      while (pos < view.length) {
        const nlIdx = view.indexOf(0x0a, pos)
        if (nlIdx === -1) {
          carryParts.push(Buffer.from(view.subarray(pos)))
          carryLen += view.length - pos
          break
        }

        const segment = view.subarray(pos, nlIdx)
        const rawLineByteLen = carryLen + segment.length + 1
        let lineBuf
        if (carryParts.length > 0) {
          carryParts.push(segment)
          lineBuf = Buffer.concat(carryParts, carryLen + segment.length)
          carryParts = []
          carryLen = 0
        } else {
          lineBuf = segment
        }

        lineCount += 1
        byteOffset += rawLineByteLen
        pos = nlIdx + 1

        const parsed = parseJsonObjectLine(lineBuf, lineCount === 1)
        if (parsed.valid) {
          rows.push({ line: lineCount, raw: parsed.value })
          if (rows.length >= maxRows) {
            reachedMax = true
            break
          }
        } else if (!parsed.blank) {
          skipped += 1
        }
      }
    }

    const prefixSha256 = byteOffset > 0 ? hashPrefix(fd, Math.min(byteOffset, PREFIX_BYTES)) : ''

    return {
      missing: false,
      reset,
      fileIdentity,
      byteOffset,
      lineCount,
      prefixSha256,
      rows,
      skipped,
    }
  } catch {
    return missingResult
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

export function normalizeRecord(sourceDesc, line, raw) {
  const desc = sourceDesc && typeof sourceDesc === 'object' ? sourceDesc : {}
  const record = raw && typeof raw === 'object' ? raw : {}
  const source = desc.source || ''
  const descKind = desc.kind || 'stream'
  const descWorkspace = desc.workspace || ''

  const ref = refOf({ source, workspace: descWorkspace, kind: descKind, line })
  const rawWorkspace = typeof record.workspace === 'string' ? record.workspace.trim() : ''
  const fallbackDescWorkspace = typeof descWorkspace === 'string' ? descWorkspace.trim() : ''
  const rawWs = typeof record.ws === 'string' ? record.ws.trim() : ''
  const rawWsName = typeof record.wsName === 'string' ? record.wsName.trim() : ''
  const ws = workspaceInfo(rawWorkspace || fallbackDescWorkspace || rawWs || rawWsName)
  const wsName =
    !rawWorkspace && !fallbackDescWorkspace && !ws.wsHash && rawWsName
      ? workspaceInfo(rawWsName).wsName
      : ws.wsName
  const sid = String(record.sid ?? record.sessionId ?? record.session_id ?? '')
  const turnKey = String(record.turnKey ?? record.turn_key ?? record.turnID ?? record.turnId ?? record.turn ?? '')
  const who = mapSpeaker(record, descKind)
  const kind = mapKind(desc, record)
  const ts = normalizeTimestamp(record.ts)
  const text = String(record.text ?? record.summary ?? record.error ?? record.command ?? '')
  const command =
    record.command ??
    record.testCommand ??
    (typeof record.input?.command === 'string' ? record.input.command : undefined)
  const paths = Array.isArray(record.paths) ? record.paths : derivePathsFromRecord(record)

  const meta = {}
  const metaPairs = [
    ['rawType', record.type],
    ['id', record.id],
    ['tool', record.tool],
    ['phase', record.phase],
    ['status', record.status],
    ['callId', record.callId ?? record.callID ?? record.call_id],
    ['command', command],
    ['input', record.input],
    ['paths', paths],
    ['files', Array.isArray(record.files) ? record.files : undefined],
    ['evidence', record.evidence],
    ['exitCode', record.exitCode ?? record.exit_code],
    ['error', record.error],
    ['testPath', record.testPath],
    ['testCommand', record.testCommand],
    ['eventKey', record.eventKey],
    ['messageID', record.messageID ?? record.messageId],
    ['sourceIDs', Array.isArray(record.sourceIDs) ? record.sourceIDs : undefined],
    ['coverage', record.coverage],
    ['completion', record.completion],
    ['ordinal', record.ordinal],
    ['pinned', record.pinned],
    ['starred', record.starred],
    ['sourceMeta', record.sourceMeta ?? record.source],
  ]
  for (const [key, value] of metaPairs) {
    if (value !== undefined) {
      meta[key] = value
    }
  }

  return {
    ref,
    source,
    workspace: ws.workspace,
    wsHash: ws.wsHash,
    wsName,
    sid,
    turnKey,
    who,
    kind,
    ts,
    text,
    meta,
  }
}

export function readByRef(ref, opts = {}) {
  const parsed = parseRef(ref)
  if (!parsed) return null

  const targetStoreKey =
    parsed.kind === 'cards'
      ? 'library:cards'
      : parsed.workspace
        ? `${parsed.source}:${parsed.workspace}:${parsed.kind}`
        : `${parsed.source}:${parsed.kind}`

  const sources = discoverSources(opts)
  const sourceDesc = sources.find((item) => item.storeKey === targetStoreKey)
  if (!sourceDesc) return null

  const raw = readExactLine(sourceDesc.filePath, parsed.line)
  if (!raw) return null

  const normalized = normalizeRecord(sourceDesc, parsed.line, raw)
  return {
    ref: normalized.ref,
    source: normalized.source,
    workspace: normalized.workspace,
    who: normalized.who,
    kind: normalized.kind,
    ts: normalized.ts,
    text: normalized.text,
    raw,
  }
}
