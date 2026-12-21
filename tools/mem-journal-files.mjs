import fs from 'node:fs'
import path from 'node:path'
import * as crypto from 'node:crypto'

const { createHash, hash, randomUUID } = crypto
export const RESTORE_ORIGIN_FILE = 'restore-origin.json'

export const statID = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`
export const stamp = stat => ({ identity: statID(stat), mtime: stat.mtimeMs, ctime: stat.ctimeMs })
export const sameVersion = (stat, saved) => saved.mtime === stat.mtimeMs && saved.ctime === stat.ctimeMs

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
    // Standalone JSONL writers lack a checked prefix. Check only the boundary on the same handle.
    if (flags === 'a+') {
      const { size } = fs.fstatSync(fd)
      if (size && readBytes(fd, size - 1, 1)[0] !== 10) throw new Error('Incomplete ledger tail')
    }
    fs.writeFileSync(fd, bytes)
    fs.fsyncSync(fd)
    if (stat) return fs.fstatSync(fd)
  } finally { fs.closeSync(fd) }
}

// Decode only from a line boundary to preserve UTF-8 split across file reads.
export function tailLines(file, limit, maxBytes = Infinity, quotedKey) {
  const fd = fs.openSync(file, 'r')
  try {
    let end = fs.fstatSync(fd).size
    const floor = Math.max(0, end - maxBytes)
    let lines = 0, hasBytes = false
    const chunks = []
    scan: while (end > floor) {
      const start = Math.max(floor, end - (quotedKey ? 256 : 64) * 1024)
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
    const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks.reverse())
    if (quotedKey && !bytes.includes('\\u') && ![].concat(quotedKey).some(key =>
      bytes.includes(key) || (key.includes('/') && bytes.includes('\\/')))) return []
    const text = bytes.toString('utf8').split('\n')
    if (floor && end === floor) text.shift()
    return text.filter(Boolean)
  } finally { fs.closeSync(fd) }
}

export function putBlob(root, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8')
  const hash = sha256(bytes)
  const directory = path.join(root, 'blobs')
  fs.mkdirSync(directory, { recursive: true })
  const file = path.join(directory, hash)
  if (!fs.existsSync(file)) {
    const tmp = path.join(directory, '.writing-' + randomUUID())
    writeDurably(tmp, bytes, 'wx')
    try {
      fs.linkSync(tmp, file)
    } catch (error) {
      if (['EPERM', 'ENOTSUP', 'ENOSYS', 'EOPNOTSUPP'].includes(error.code)) {
        // Publish the complete, flushed file even on volumes without hard links.
        withOwnerLock(root, '.blob-' + hash, { timeout: 1000, interval: 10, busy: 'Blob busy' }, () => {
          if (!fs.lstatSync(file, { throwIfNoEntry: false })) fs.renameSync(tmp, file)
        })
      } else if (error.code !== 'EEXIST') throw error
    } finally { fs.rmSync(tmp, { force: true }) }
  }
  if (sha256(fs.readFileSync(file)) !== hash) throw new Error('Existing evidence blob is corrupt: ' + hash)
  return { sha256: hash, bytes: bytes.length }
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

export function withJournalLock(root, run, timeout = 8000) {
  return withOwnerLock(root, '.journal-lock', {
    timeout, interval: 10, busy: 'Memory journal is busy',
  }, run)
}

function lockOwner(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'))?.pid }
  catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
}

export function reclaimOwnerLock(root, name, manual = false) {
  const dir = path.join(root, name)
  const observed = fs.statSync(dir, { throwIfNoEntry: false })
  if (!observed) return false
  const pid = lockOwner(dir)
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0)
      if (manual) throw new Error('Writer is still alive; refusing to unlock')
      return false
    } catch (error) {
      if (error.code !== 'ESRCH') {
        if (manual) throw error
        return false
      }
    }
  } else if (Date.now() - observed.mtimeMs <= 30000) {
    if (manual) throw new Error('Invalid lock owner and lock is recent; inspect manually')
    return false
  }
  return withOwnerLock(root, name + '.reclaim', { timeout: 1000, interval: 5, busy: 'Lock recovery is busy' }, () => {
    const current = fs.statSync(dir, { throwIfNoEntry: false })
    if (!current || statID(current) !== statID(observed) || current.mtimeMs !== observed.mtimeMs || lockOwner(dir) !== pid) return false
    fs.rmSync(path.join(dir, 'owner.json'), { force: true })
    fs.rmdirSync(dir)
    return true
  })
}

export function withOwnerLock(root, name, { timeout, interval, busy }, run) {
  const dir = path.join(root, name)
  const ownerFile = path.join(dir, 'owner.json')
  const waiting = dir + '.waiting'
  fs.mkdirSync(root, { recursive: true })
  const started = Date.now()
  let denied = 0, probe = 0
  for (;;) {
    try {
      try {
        fs.mkdirSync(dir)
        break
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
      // A long-lived contender asks the next writer to yield after release.
      // This empty directory is only a hint, never proof of ownership.
      if (Date.now() >= probe) {
        if (reclaimOwnerLock(root, name)) continue
        if (probe && !fs.existsSync(waiting)) {
          try { fs.mkdirSync(waiting) } catch {}
        }
        probe = Date.now() + 200
      }
      denied = 0
    } catch (error) {
      // Windows can briefly deny both mkdir and owner reads during removal.
      // Only retry acquisition. Never repeat a partially executed writer.
      if (error.code !== 'EPERM' || ++denied > 8 || Date.now() - started >= timeout) throw error
    }
    if (Date.now() - started >= timeout) throw Object.assign(new Error(busy), { code: 'ELOCKED' })
    pause(interval)
  }
  try {
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid }))
    return run()
  } finally {
    fs.rmSync(ownerFile, { force: true })
    fs.rmdirSync(dir)
    if (fs.existsSync(waiting)) {
      try { fs.rmdirSync(waiting) } catch {}
      pause(interval)
    }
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

// Reuse a checked prefix only when the actual bytes still match. A possible
// duplicate, escaped key or intervening writer needs the normal record scan.
export function checkedAppend(file, saved, { line = '', dedupeKey, historyKey } = {}) {
  if (!saved?.textChecked || !Number.isSafeInteger(saved.records) || saved.records < 0 ||
      !Number.isSafeInteger(saved.bytes) || saved.bytes < 0) return
  const needles = []
  for (const key of [dedupeKey, historyKey]) {
    if (!key) continue
    if (typeof key !== 'string' || !/^[\w.:-]{1,256}$/.test(key)) return
    needles.push(Buffer.from(`"${key}"`))
  }
  // The allowed ASCII keys can only be escaped as \u002x through \u007x.
  // A Windows path or an ANSI escape elsewhere must not force a full scan.
  const keep = needles.length ? Math.max(4, ...needles.map(needle => needle.length - 1)) : 0
  const tail = Buffer.from(line)
  const digest = createHash('sha256')
  if (!fs.existsSync(file)) return
  const fd = fs.openSync(file, 'r')
  try {
    if (fs.fstatSync(fd).size !== saved.bytes + tail.length) return
    const block = Buffer.allocUnsafe(Math.min(saved.bytes, 256 * 1024))
    let overlap = 0
    for (let offset = 0; offset < saved.bytes;) {
      const length = Math.min(block.length - overlap, saved.bytes - offset)
      if (fs.readSync(fd, block, overlap, length, offset) !== length) return
      const bytes = block.subarray(0, overlap + length)
      if (keep && (needles.some(needle => bytes.includes(needle)) ||
          (bytes.includes('\\u00') && /\\u00[2-7]/.test(bytes.toString('latin1'))))) return
      digest.update(bytes.subarray(overlap))
      offset += length
      if (offset === saved.bytes && bytes.at(-1) !== 10) return
      if (keep && offset < saved.bytes) {
        overlap = keep
        bytes.copy(block, 0, bytes.length - overlap)
      }
    }
    if (digest.copy().digest('hex') !== saved.sha256) throw new Error('Integrity failure: checkpointed bytes changed, deleted or reordered')
    if (tail.length && !readBytes(fd, saved.bytes, tail.length).equals(tail)) return
    return digest.update(tail)
  } finally { fs.closeSync(fd) }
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

export const appendSeal = ({ sha256: hash, records, maxSeq }) => sha256(JSON.stringify([hash, records, maxSeq]))
export const maxSequence = rows => rows.reduce((max, row) => Math.max(max, Number(row.seq) || 0), 0)

export function checkedCheckpoint(previous, bytes, hash, records, metadata) {
  const next = checkpointEntry(previous, bytes, hash, records, { ...metadata, textChecked: true })
  next.appendSeal = appendSeal(next)
  return next
}

export function reportIntegrity(names, read, inspect) {
  let state
  try { state = read() } catch (error) { return { ok: false, status: 'BAD', problems: [{ reason: error.message }], files: {} } }
  const files = {}, problems = []
  let pending = 0, untracked = 0
  for (const name of names) {
    const saved = state.files[name]
    const d = inspect(name, saved)
    files[name] = { records: d.records ?? d.rows.length, bytes: d.size ?? d.bytes.length,
      checkpointed: !!saved, baselineAt: saved?.baselineAt, pending: d.pending }
    problems.push(...d.problems.map((p) => ({ file: name, ...p })))
    if (d.pending) pending++
    if (!saved && files[name].bytes) untracked++
  }
  const status = problems.length ? 'BAD' : pending ? (untracked ? 'UNTRACKED' : 'PENDING') : 'OK'
  return { ok: status === 'OK', status, pending, untracked, files, problems }
}
