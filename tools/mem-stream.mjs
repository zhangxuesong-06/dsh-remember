import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { appendSeal, checkRecordHashes } from './mem-journal-files.mjs'

// Read a fixed prefix. Carry an unfinished line as bytes so that UTF-8 and
// JSON escapes survive block boundaries. Like scanFile, accept a final record
// without LF and let the integrity check report malformed records.
export function* streamRows(file, state = {}) {
  let fd
  try {
    try { fd = fs.openSync(file, 'r') }
    catch (error) { if (error.code === 'ENOENT') return; throw error }
    const size = fs.fstatSync(fd).size
    let block = Buffer.allocUnsafe(Math.min(128 * 1024, size))
    let line = 0, offset = 0, used = 0
    while (offset < size) {
      const n = fs.readSync(fd, block, used, Math.min(block.length - used, size - offset), offset)
      if (!n) throw new Error('Journal truncated while reading')
      state.chunk?.(block.subarray(used, used + n), offset)
      offset += n
      used += n
      const bytes = block.subarray(0, used)
      let start = 0
      while (start < used) {
        let end = bytes.indexOf(10, start)
        if (end < 0) {
          if (offset < size) break
          end = used
        }
        let text = bytes.toString('utf8', start, end)
        start = end + 1
        if (++line === 1) text = text.replace(/^\uFEFF/, '')
        if (!text.trim()) continue
        let row
        try { row = JSON.parse(text) } catch {}
        if (row && typeof row === 'object' && !Array.isArray(row)) yield row
        else state.errors?.push({ line, reason: 'invalid JSON record' })
      }
      if (start >= used) used = 0
      else if (start) used = block.copy(block, 0, start, used)
      else if (used === block.length) {
        block = Buffer.allocUnsafe(Math.min(size, 2 * used))
        bytes.copy(block)
      }
    }
  } finally { if (fd !== undefined) fs.closeSync(fd) }
}

export function inspectStream(file, saved) {
  const hash = saved && createHash('sha256')
  const problems = [], mismatches = []
  let records = 0, size = 0
  const rows = streamRows(file, {
    errors: problems,
    chunk(bytes, offset) {
      size += bytes.length
      if (hash && offset < saved.bytes) hash.update(bytes.subarray(0, saved.bytes - offset))
    },
  })
  for (const row of rows) {
    records++
    checkRecordHashes([row], mismatches)
  }
  if (saved && size < saved.bytes) problems.push({ reason: 'truncated or missing file' })
  else if (saved && hash.digest('hex') !== saved.sha256) problems.push({ reason: 'checkpointed bytes changed, deleted or reordered' })
  return { records, size, pending: size > (saved?.bytes || 0), problems: problems.concat(mismatches) }
}

// An already complete replay has no side effects. Otherwise writeChecked
// must validate this exact prefix again under the writer lock before reuse.
export function replayPrefix(file, saved, values) {
  if (!saved?.textChecked || saved.bytes < 2 * 1024 * 1024 || saved.appendSeal !== appendSeal(saved)) return
  const keys = new Set(values.map(row => row.eventKey))
  if (values.some(row => !row.eventKey)) return
  const known = new Set(), hash = createHash('sha256')
  let size = 0, count = 0
  for (const row of streamRows(file, { chunk(bytes) { size += bytes.length; hash.update(bytes) } })) {
    count++
    if (keys.has(row.eventKey)) known.add(row.eventKey)
  }
  if (size === saved.bytes && count === saved.records && hash.digest('hex') === saved.sha256) {
    return { prefix: saved.sha256, known, complete: known.size === keys.size }
  }
}
