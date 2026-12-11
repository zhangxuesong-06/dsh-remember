// Durable JSONL storage. Legacy files are enrolled as a baseline, never rewritten.
// A separate checkpoint detects changed/deleted/reordered bytes, including tail loss.
import fs from 'node:fs'
import path from 'node:path'
import * as crypto from 'node:crypto'

const { createHash, randomUUID, hash } = crypto
export const sha256 = hash
  ? value => hash('sha256', value)
  : value => createHash('sha256').update(value).digest('hex')
export function stamp(stat) {
  return { identity: `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`, mtime: stat.mtimeMs, ctime: stat.ctimeMs }
}
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
export const FILES = ['stream.jsonl', 'tools.jsonl', 'episodes.jsonl', 'marks.jsonl']

export function scanFile(file) {
  if (!fs.existsSync(file)) return { bytes: Buffer.alloc(0), rows: [], errors: [], lineNumbers: [] }
  const bytes = fs.readFileSync(file)
  const rows = [], errors = [], lineNumbers = []
  bytes.toString('utf8').replace(/^\uFEFF/, '').split('\n').forEach((line, i) => {
    if (!line.trim()) return
    try {
      const row = JSON.parse(line)
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('not a record')
      rows.push(row)
      lineNumbers.push(i + 1)
    } catch { errors.push({ line: i + 1, reason: 'invalid JSON record' }) }
  })
  return { bytes, rows, errors, lineNumbers }
}

export function openJournal(root) {
  const checkpoint = path.join(root, 'integrity.json')
  function readCheckpoint() {
    if (!fs.existsSync(checkpoint)) return { version: 1, files: {} }
    const value = JSON.parse(fs.readFileSync(checkpoint, 'utf8').replace(/^\uFEFF/, ''))
    if (value.version !== 1 || !value.files || typeof value.files !== 'object') throw new Error('Invalid integrity checkpoint')
    return value
  }
  function atomicWrite(file, value) {
    const tmp = file + '.tmp-' + randomUUID()
    const fd = fs.openSync(tmp, 'wx', 0o600)
    try { fs.writeFileSync(fd, JSON.stringify(value, null, 2)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    try { fs.renameSync(tmp, file) } catch (error) { fs.rmSync(tmp, { force: true }); throw error }
  }
  function locked(fn, timeoutMs = 8000) {
    fs.mkdirSync(root, { recursive: true })
    const lock = path.join(root, '.journal-lock')
    const started = Date.now()
    for (;;) {
      try {
        fs.mkdirSync(lock)
        fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }))
        break
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        // 上一个持有者如果是崩溃退出，锁会永久留在盘上。只回收能确认已死亡的 PID，
        // 不按年龄强拆活进程的锁；owner 文件缺失/损坏时留给 unlock 人工处理。
        let owner = null
        try { owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')) } catch {}
        if (owner && Number.isInteger(owner.pid) && owner.pid > 0) {
          try { process.kill(owner.pid, 0) } catch (probe) {
            if (probe.code === 'ESRCH') {
              fs.rmSync(lock, { recursive: true, force: true })
              continue
            }
          }
        } else {
          // 软件更新/崩溃可能停在 mkdir 和 owner.json 之间，留下空 owner。
          // 只有锁已经老到不可能还是“刚创建、正在写 owner”的活进程，才回收。
          try {
            const age = Date.now() - fs.statSync(lock).mtimeMs
            if (age > 30000) {
              fs.rmSync(lock, { recursive: true, force: true })
              continue
            }
          } catch {}
        }
        if (Date.now() - started > timeoutMs) throw new Error('Memory journal is busy; use unlock only after its writer has stopped')
        sleep(10)
      }
    }
    try { return fn() } finally {
      fs.rmSync(path.join(lock, 'owner.json'), { force: true })
      fs.rmdirSync(lock)
    }
  }
  function inspect(name, saved, forAppend = false) {
    const file = path.join(root, name)
    const data = scanFile(file)
    const problems = [...data.errors]
    // The append checkpoint extends this very byte sequence. Reuse its hash
    // state after comparing the old digest, without hashing the prefix twice.
    const digest = forAppend ? createHash('sha256').update(data.bytes) : null
    if (saved) {
      if (data.bytes.length < saved.bytes) problems.push({ reason: 'truncated or missing file' })
      else {
        const actual = digest && saved.bytes === data.bytes.length
          ? digest.copy().digest('hex') : sha256(data.bytes.subarray(0, saved.bytes))
        if (actual !== saved.sha256) problems.push({ reason: 'checkpointed bytes changed, deleted or reordered' })
      }
    }
    // A byte-identical checkpoint made by this writer has already checked the same text hashes.
    const checked = forAppend && saved?.textChecked === true && saved.bytes === data.bytes.length && !problems.length
    if (!checked) for (const row of data.rows) {
      if (!row.hash || typeof row.text !== 'string') continue
      const actual = sha256(row.text)
      if (!(actual === row.hash || actual.slice(0, 16) === row.hash)) problems.push({ id: row.id || row.seq, reason: 'text hash mismatch' })
    }
    return { ...data, problems, digest, pending: saved ? data.bytes.length > saved.bytes : data.bytes.length > 0 }
  }
  function writeChecked(name, prepare) {
    if (!FILES.includes(name)) throw new Error('Unknown journal')
    locked(() => {
      const state = readCheckpoint()
      const old = state.files[name]
      const d = inspect(name, old, true)
      if (d.problems.length) throw new Error(`Integrity failure in ${name}: ${d.problems[0].reason}`)
      // Do not silently bless a complete/partial tail left by an interrupted writer.
      if (old && d.pending) throw new Error(`Uncheckpointed tail in ${name}; run verify and sync explicitly`)
      let seq
      const rows = []
      prepare(d.rows, (value, dedupeKey) => {
        const row = { ...value, id: value.id || randomUUID(), ts: value.ts ?? Date.now() }
        if (name === 'stream.jsonl') {
          seq ??= d.rows.reduce((max, r) => Math.max(max, Number(r.seq) || 0), 0)
          row.seq = ++seq
        }
        if (dedupeKey) row.eventKey = dedupeKey
        if (typeof row.text === 'string') row.hash = sha256(row.text)
        rows.push(row)
        return row
      })
      if (!rows.length) return
      const separator = d.bytes.length && d.bytes[d.bytes.length - 1] !== 10 ? '\n' : ''
      const tail = Buffer.from(separator + rows.map(row => JSON.stringify(row) + '\n').join(''), 'utf8')
      // Enroll legacy data before the first append. Baseline is not a historical guarantee.
      if (!old) {
        state.files[name] = { bytes: d.bytes.length, sha256: d.digest.copy().digest('hex'), records: d.rows.length, baselineAt: new Date().toISOString() }
        atomicWrite(checkpoint, state)
      }
      const file = path.join(root, name)
      const fd = fs.openSync(file, 'a', 0o600)
      let stat
      try { fs.writeFileSync(fd, tail); fs.fsyncSync(fd); stat = fs.fstatSync(fd) } finally { fs.closeSync(fd) }
      const hash = d.digest.update(tail).digest('hex')
      state.files[name] = { bytes: d.bytes.length + tail.length, sha256: hash, records: d.rows.length + rows.length,
        ...(name === 'tools.jsonl' ? { previousSha256: state.files[name].sha256 } : {}),
        ...stamp(stat), textChecked: true,
        baselineAt: state.files[name]?.baselineAt || new Date().toISOString() }
      atomicWrite(checkpoint, state)
    })
  }
  function append(name, value, { dedupeKey = null, beforeAppend } = {}) {
    let saved
    writeChecked(name, (rows, add) => {
      if (dedupeKey) saved = rows.find(row => row.eventKey === dedupeKey)
      if (saved) return
      beforeAppend?.(rows)
      saved = add(value, dedupeKey)
    })
    return saved
  }
  return { root, checkpoint, readCheckpoint, atomicWrite, locked, inspect, append, writeChecked,
    rows: (name) => scanFile(path.join(root, name)).rows }
}
