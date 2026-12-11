import fs from 'node:fs'
import path from 'node:path'
import * as crypto from 'node:crypto'

const { createHash, hash, randomUUID } = crypto
export const RESTORE_ORIGIN_FILE = 'restore-origin.json'

export function restoreSegments(origin, streams) {
  const segments = origin.segments ?? [origin]
  if (!Array.isArray(segments) || !segments.length || !segments.every((segment, i) =>
    typeof segment?.originalRoot === 'string' && path.isAbsolute(segment.originalRoot) &&
    streams.every(stream => {
      const size = segment.streamBytes?.[stream]
      return Number.isSafeInteger(size) && size >= (i ? segments[i - 1].streamBytes[stream] : 0)
    }))) throw new Error('Invalid restore segments')
  return segments
}

export const sha256 = hash
  ? value => hash('sha256', value)
  : value => createHash('sha256').update(value).digest('hex')

export function readBytes(fd, offset, size) {
  const buffer = Buffer.allocUnsafe(size)
  return buffer.subarray(0, fs.readSync(fd, buffer, 0, size, offset))
}

export function writeDurably(file, bytes, flags, stat = false) {
  const fd = fs.openSync(file, flags, 0o600)
  try {
    fs.writeFileSync(fd, bytes)
    fs.fsyncSync(fd)
    if (stat) return fs.fstatSync(fd)
  } finally { fs.closeSync(fd) }
}

export function scanJournal(file, includePartialLine = false) {
  const bytes = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0)
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '')
  const partial = text.length > 0 && !text.endsWith('\n')
  const complete = partial && !includePartialLine ? text.slice(0, text.lastIndexOf('\n') + 1) : text
  const rows = [], errors = []
  const lineNumbers = includePartialLine ? [] : null
  complete.split('\n').forEach((line, index) => {
    if (!line.trim()) return
    try {
      const row = JSON.parse(line)
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('not a record')
      rows.push(row)
      if (lineNumbers) lineNumbers.push(index + 1)
    } catch { errors.push({ line: index + 1, reason: 'invalid JSON record' }) }
  })
  return { bytes, rows, errors, ...(lineNumbers ? { lineNumbers } : { partial }) }
}

export function readCheckpoint(file) {
  if (!fs.existsSync(file)) return { version: 1, files: {} }
  const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  if (data.version !== 1 || !data.files || typeof data.files !== 'object') throw new Error('Invalid integrity checkpoint')
  return data
}

export function writeCheckpoint(file, text) {
  const tmp = file + '.tmp-' + randomUUID()
  try {
    writeDurably(tmp, text, 'wx')
    fs.renameSync(tmp, file)
  } catch (error) {
    fs.rmSync(tmp, { force: true })
    throw error
  }
}

export function withOwnerLock(root, name, { timeout, interval, busy, cleanup }, run) {
  const dir = path.join(root, name)
  const ownerFile = path.join(dir, 'owner.json')
  fs.mkdirSync(root, { recursive: true })
  const started = Date.now()
  for (;;) {
    try {
      fs.mkdirSync(dir)
      fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid }))
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      let owner
      try { owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8')) } catch {}
      let stale = !Number.isInteger(owner?.pid) || owner.pid <= 0
      if (!stale) {
        try { process.kill(owner.pid, 0) } catch (probe) {
          if (probe.code === 'ESRCH') {
            try { fs.rmSync(dir, { recursive: true, force: true }); continue }
            catch (removeError) {
              if (cleanup === 'owner') throw removeError
              stale = true
            }
          }
        }
      }
      if (stale) {
        try {
          if (Date.now() - fs.statSync(dir).mtimeMs > 30000) {
            fs.rmSync(dir, { recursive: true, force: true })
            continue
          }
        } catch {}
      }
      if (Date.now() - started > timeout) throw new Error(busy)
      pause(interval)
    }
  }
  try { return run() } finally {
    if (cleanup === 'owner') {
      fs.rmSync(ownerFile, { force: true })
      fs.rmdirSync(dir)
    } else fs.rmSync(dir, { recursive: true, force: true })
  }
}

export function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function checkJournalPrefix({ bytes }, saved, problems, digest) {
  if (!saved) return
  if (bytes.length < saved.bytes) problems.push({ reason: 'truncated or missing file' })
  else {
    const actual = digest && saved.bytes === bytes.length
      ? digest.copy().digest('hex') : sha256(bytes.subarray(0, saved.bytes))
    if (actual !== saved.sha256) problems.push({ reason: 'checkpointed bytes changed, deleted or reordered' })
  }
}

export function checkRecordHashes(rows, problems) {
  for (const row of rows) {
    if (!row.hash || typeof row.text !== 'string') continue
    const actual = sha256(row.text)
    if (actual !== row.hash && actual.slice(0, 16) !== row.hash) problems.push({ id: row.id || row.seq, reason: 'text hash mismatch' })
  }
}

export function inspectJournal(file, saved, { includePartialLine = false, forAppend = false } = {}) {
  const data = scanJournal(file, includePartialLine)
  const problems = [...data.errors]
  const digest = forAppend ? createHash('sha256').update(data.bytes) : null
  checkJournalPrefix(data, saved, problems, digest)
  const verified = forAppend && saved?.textChecked === true && !problems.length && saved.bytes === data.bytes.length
  if (!verified) checkRecordHashes(data.rows, problems)
  return { ...data, problems, digest, pending: data.bytes.length > (saved ? saved.bytes : 0) }
}

export function checkpointEntry(previous, bytes, sha256, records, metadata) {
  return { bytes, sha256, records, ...metadata, baselineAt: previous?.baselineAt || new Date().toISOString() }
}

export function reportIntegrity(names, read, inspect) {
  let state
  try { state = read() } catch (error) { return { ok: false, status: 'BAD', problems: [{ reason: error.message }], files: {} } }
  const files = {}, problems = []
  let pending = 0, untracked = 0
  for (const name of names) {
    const saved = state.files[name]
    const d = inspect(name, saved)
    files[name] = { records: d.rows.length, bytes: d.bytes.length, checkpointed: !!saved, baselineAt: saved?.baselineAt, pending: d.pending }
    problems.push(...d.problems.map((p) => ({ file: name, ...p })))
    if (d.pending) pending++
    if (!saved && d.bytes.length) untracked++
  }
  const status = problems.length ? 'BAD' : pending ? (untracked ? 'UNTRACKED' : 'PENDING') : 'OK'
  return { ok: status === 'OK', status, pending, untracked, files, problems }
}
