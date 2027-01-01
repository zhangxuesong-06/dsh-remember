import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex')
}

function writeAllStdout(text) {
  try {
    const buf = Buffer.from(String(text), 'utf8')
    let sent = 0
    while (sent < buf.length) {
      const written = fs.writeSync(1, buf, sent, buf.length - sent)
      if (written <= 0) break
      sent += written
    }
    return true
  } catch {
    return false
  }
}

function notifyError(opts, error) {
  try {
    opts?.onError?.(error)
  } catch {}
}

function safeSerialize(value, fallback, opts) {
  try {
    const json = JSON.stringify(value)
    if (typeof json === 'string') return json
  } catch (error) {
    notifyError(opts, error)
  }
  try {
    const fallbackJson = JSON.stringify(fallback)
    if (typeof fallbackJson === 'string') return fallbackJson
  } catch (error) {
    notifyError(opts, error)
  }
  return '{}'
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
      const value = emptyOutput()
      if (value !== undefined && value !== null && typeof JSON.stringify(value) === 'string') {
        return value
      }
    } catch {}
    return {}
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
      const resolved = output === undefined || output === null ? safeEmpty() : output
      if (typeof JSON.stringify(resolved) !== 'string') {
        throw new TypeError('Adapter output is not JSON-serializable')
      }
      return resolved
    } catch (error) {
      notifyError(callOpts, error)
      return safeEmpty()
    }
  }

  async function runStdioCommand(opts = {}) {
    const callOpts = opts && typeof opts === 'object' ? opts : {}
    const emit = value => {
      const fallback = safeEmpty()
      const resolved = value === undefined || value === null ? fallback : value
      const line = safeSerialize(resolved, fallback, callOpts) + '\n'
      writeAllStdout(line)
      return resolved
    }

    let rawText = ''
    try {
      rawText = fs.readFileSync(0, 'utf8')
    } catch (error) {
      notifyError(callOpts, error)
      return emit(safeEmpty())
    }
    const trimmed = rawText.trim()
    if (!trimmed) {
      return emit(safeEmpty())
    }
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch (error) {
      notifyError(callOpts, error)
      return emit(safeEmpty())
    }
    const output = await runPayload(parsed, callOpts)
    return emit(output)
  }

  return { name, runPayload, runStdioCommand }
}

const NTFS_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY'])
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4))

function renameWithRetry(src, dest, maxRetries = 5) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(src, dest)
      return
    } catch (error) {
      if (attempt >= maxRetries || !NTFS_RETRY_CODES.has(error?.code)) throw error
      Atomics.wait(SLEEP_ARR, 0, 0, 10)
    }
  }
}

export function pendingFilePath(scratchDir, sid) {
  return path.join(scratchDir, `.mem-lib-pending-${sha256(String(sid)).slice(0, 12)}.json`)
}

function acquireClaimLock(lockFile, { timeoutMs = 250 } = {}) {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  for (;;) {
    try {
      return fs.openSync(lockFile, 'wx')
    } catch (error) {
      if (error?.code === 'ENOENT' || NTFS_RETRY_CODES.has(error?.code)) {
        if (Date.now() >= deadline) return null
        Atomics.wait(SLEEP_ARR, 0, 0, 5)
        continue
      }
      if (error?.code !== 'EEXIST') return null
      try {
        const stat = fs.statSync(lockFile)
        if (Date.now() - stat.mtimeMs > 5000) {
          try { fs.unlinkSync(lockFile) } catch {}
          continue
        }
      } catch {}
      if (Date.now() >= deadline) return null
      Atomics.wait(SLEEP_ARR, 0, 0, 5)
    }
  }
}

function readValidSlip(file, sid, now) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  if (data.sid !== String(sid)) return null
  if (typeof data.injectText !== 'string' || !data.injectText) return null
  if (typeof data.ts !== 'number' || !Number.isFinite(data.ts)) return null
  const ts = data.ts
  const ttlMs = typeof data.ttlMs === 'number' && Number.isFinite(data.ttlMs) ? data.ttlMs : 30000
  if (now - ts > ttlMs) return null
  return {
    sid: data.sid,
    injectText: data.injectText,
    cards: Array.isArray(data.cards) ? data.cards : [],
    ts,
    ttlMs,
  }
}

function writeSlipUnlocked(target, sid, { injectText, cards = [], ttlMs = 30000, ts = Date.now() }) {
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
    renameWithRetry(tmp, target)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch {}
    throw error
  }
  return target
}

export function writePendingSlip(scratchDir, { sid, injectText, cards = [], ttlMs = 30000, ts = Date.now(), timeoutMs = 250 } = {}) {
  if (typeof scratchDir !== 'string' || !scratchDir.trim()) {
    throw new TypeError('scratchDir must be a non-empty string')
  }
  if (sid === undefined || sid === null || String(sid).trim() === '') {
    throw new TypeError('sid must be non-empty')
  }
  fs.mkdirSync(scratchDir, { recursive: true })
  const target = pendingFilePath(scratchDir, sid)
  const lockFile = `${target}.lock`
  const lockFd = acquireClaimLock(lockFile, { timeoutMs })
  if (lockFd === null) {
    const err = new Error('Pending slip lock timeout')
    err.code = 'ELOCKED'
    throw err
  }
  try {
    return writeSlipUnlocked(target, sid, { injectText, cards, ttlMs, ts })
  } finally {
    try { fs.closeSync(lockFd) } catch {}
    try { fs.unlinkSync(lockFile) } catch {}
  }
}

export function mergePendingSlip(scratchDir, sid, mergeFn, { now = Date.now(), timeoutMs = 250 } = {}) {
  if (typeof scratchDir !== 'string' || !scratchDir.trim()) {
    throw new TypeError('scratchDir must be a non-empty string')
  }
  if (sid === undefined || sid === null || String(sid).trim() === '') {
    throw new TypeError('sid must be non-empty')
  }
  if (typeof mergeFn !== 'function') {
    throw new TypeError('mergeFn must be a function')
  }
  fs.mkdirSync(scratchDir, { recursive: true })
  const target = pendingFilePath(scratchDir, sid)
  const lockFile = `${target}.lock`
  const lockFd = acquireClaimLock(lockFile, { timeoutMs })
  if (lockFd === null) {
    const err = new Error('Pending slip lock timeout')
    err.code = 'ELOCKED'
    throw err
  }
  try {
    const existing = fs.existsSync(target) ? readValidSlip(target, sid, now) : null
    const next = mergeFn(existing)
    if (!next || typeof next.injectText !== 'string' || !next.injectText) return null
    return writeSlipUnlocked(target, sid, {
      injectText: next.injectText,
      cards: Array.isArray(next.cards) ? next.cards : [],
      ttlMs: typeof next.ttlMs === 'number' && Number.isFinite(next.ttlMs) ? next.ttlMs : 30000,
      ts: typeof next.ts === 'number' && Number.isFinite(next.ts) ? next.ts : now,
    })
  } finally {
    try { fs.closeSync(lockFd) } catch {}
    try { fs.unlinkSync(lockFile) } catch {}
  }
}

export function popPendingSlip(scratchDir, sid, { now = Date.now(), timeoutMs = 250 } = {}) {
  if (typeof scratchDir !== 'string' || !scratchDir.trim() || sid === undefined || sid === null || String(sid) === '') {
    return null
  }
  const file = pendingFilePath(scratchDir, sid)
  try {
    fs.accessSync(file)
  } catch {
    return null
  }

  // Guard fs.renameSync with an exclusive lock file because Windows MoveFileExW opens
  // the source with FILE_SHARE_DELETE, allowing racing renames on the same inode to both succeed.
  const lockFile = `${file}.lock`
  const lockFd = acquireClaimLock(lockFile, { timeoutMs })
  if (lockFd === null) return null

  const claimed = `${file}.claim-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  let claimedOk = false
  try {
    renameWithRetry(file, claimed)
    claimedOk = true
  } catch {
    claimedOk = false
  } finally {
    try { fs.closeSync(lockFd) } catch {}
    try { fs.unlinkSync(lockFile) } catch {}
  }
  if (!claimedOk) return null

  try {
    return readValidSlip(claimed, sid, now)
  } finally {
    try { fs.unlinkSync(claimed) } catch {}
  }
}
