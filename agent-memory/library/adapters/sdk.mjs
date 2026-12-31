import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex')
}

function writeAllStdout(text) {
  const buf = Buffer.from(text, 'utf8')
  let sent = 0
  while (sent < buf.length) {
    sent += fs.writeSync(1, buf, sent, buf.length - sent)
  }
}

function isValidStandardEvent(event) {
  return Boolean(
    event &&
    typeof event === 'object' &&
    !Array.isArray(event) &&
    typeof event.eventType === 'string' &&
    event.eventType.length > 0 &&
    typeof event.sid === 'string' &&
    event.sid.length > 0,
  )
}

export function createAdapter({ name, toStandardEvent, fromCoreResult, emptyOutput = () => ({}), handler = null } = {}) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new TypeError('Adapter name must be a non-empty string')
  }
  if (typeof toStandardEvent !== 'function') {
    throw new TypeError('toStandardEvent must be a function')
  }
  if (typeof fromCoreResult !== 'function') {
    throw new TypeError('fromCoreResult must be a function')
  }
  if (typeof emptyOutput !== 'function') {
    throw new TypeError('emptyOutput must be a function')
  }

  const safeEmpty = () => {
    try {
      return emptyOutput()
    } catch {
      return {}
    }
  }

  async function runPayload(raw, opts = {}) {
    const callOpts = opts && typeof opts === 'object' ? opts : {}
    try {
      const stdEvent = toStandardEvent(raw, callOpts)
      if (!isValidStandardEvent(stdEvent)) return safeEmpty()
      const normalizedEvent = { ...stdEvent, adapter: stdEvent.adapter || name }
      const handleFn = callOpts.handleHookEvent ?? handler ?? (await import('../hook-core.mjs')).handleHookEvent
      const coreResult = await handleFn(normalizedEvent, callOpts)
      const output = fromCoreResult(coreResult, raw, normalizedEvent)
      return output ?? safeEmpty()
    } catch (error) {
      callOpts.onError?.(error)
      return safeEmpty()
    }
  }

  async function runStdioCommand(opts = {}) {
    let rawText = ''
    try {
      rawText = fs.readFileSync(0, 'utf8')
    } catch (error) {
      opts?.onError?.(error)
      const empty = safeEmpty()
      writeAllStdout(JSON.stringify(empty) + '\n')
      return empty
    }
    const trimmed = rawText.trim()
    if (!trimmed) {
      const empty = safeEmpty()
      writeAllStdout(JSON.stringify(empty) + '\n')
      return empty
    }
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch (error) {
      opts?.onError?.(error)
      const empty = safeEmpty()
      writeAllStdout(JSON.stringify(empty) + '\n')
      return empty
    }
    const output = await runPayload(parsed, opts)
    writeAllStdout(JSON.stringify(output ?? safeEmpty()) + '\n')
    return output
  }

  return { name, runPayload, runStdioCommand }
}

export function pendingFilePath(scratchDir, sid) {
  return path.join(scratchDir, `.mem-lib-pending-${sha256(String(sid)).slice(0, 12)}.json`)
}

export function writePendingSlip(scratchDir, { sid, injectText, cards = [], ttlMs = 30000, ts = Date.now() } = {}) {
  if (typeof scratchDir !== 'string' || !scratchDir.trim()) {
    throw new TypeError('scratchDir must be a non-empty string')
  }
  if (sid === undefined || sid === null || String(sid).trim() === '') {
    throw new TypeError('sid must be non-empty')
  }
  fs.mkdirSync(scratchDir, { recursive: true })
  const target = pendingFilePath(scratchDir, sid)
  const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  const payload = {
    sid: String(sid),
    injectText,
    cards: Array.isArray(cards) ? cards : [],
    ts,
    ttlMs,
  }
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8')
    fs.renameSync(tmp, target)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch {}
    throw error
  }
  return target
}

export function popPendingSlip(scratchDir, sid, { now = Date.now() } = {}) {
  if (typeof scratchDir !== 'string' || !scratchDir.trim() || sid === undefined || sid === null || String(sid) === '') {
    return null
  }
  const file = pendingFilePath(scratchDir, sid)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    try { fs.unlinkSync(file) } catch {}
    return null
  }
  try {
    fs.unlinkSync(file)
  } catch {}

  let data
  try {
    data = JSON.parse(raw)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  if (data.sid !== String(sid)) return null
  if (typeof data.injectText !== 'string' || !data.injectText) return null
  const ts = Number(data.ts)
  const ttlMs = typeof data.ttlMs === 'number' && Number.isFinite(data.ttlMs) ? data.ttlMs : 30000
  if (!Number.isFinite(ts) || now - ts > ttlMs) return null
  return {
    sid: data.sid,
    injectText: data.injectText,
    cards: Array.isArray(data.cards) ? data.cards : [],
    ts,
    ttlMs,
  }
}
