// 本地证据层：完整工具输出、文件前后版本、字节完整性检查点。
//
// 原始 JSONL 只追加。证据按 SHA-256 存在 blobs/，不进入检索。
// integrity.json 是“当前接纳到哪里”的基线：它能发现已接纳字节被改、删、重排或截尾，
// 但不能证明基线之前没有丢过东西，也不证明记录内容真实。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { atomicWrite, putBlob, scan, sha256 } from './evidence-files.mjs'
export { atomicWrite, putBlob, readBlob, scan, sha256, verifyBlobs } from './evidence-files.mjs'

// 库根：一处定义，hook / CLI / 维护进程都走这里，避免"写一份、备份另一份"。
// 只有显式 WORKBUDDY_MEM_HOME 才改道；否则固定共享根，不猜、不回落旧目录。
export function resolveRoot(env = process.env) {
  if (env.WORKBUDDY_MEM_HOME) return path.resolve(env.WORKBUDDY_MEM_HOME)
  return path.join(os.homedir(), '.agent-memory', 'workbuddy')
}

export function createIntegrity(root, names = ['stream.jsonl', 'marks.jsonl']) {
  const checkpoint = path.join(root, 'integrity.json')
  const read = () => {
    if (!fs.existsSync(checkpoint)) return { version: 1, files: {} }
    const value = JSON.parse(fs.readFileSync(checkpoint, 'utf8').replace(/^\uFEFF/, ''))
    if (value.version !== 1 || !value.files || typeof value.files !== 'object') throw new Error('Invalid integrity checkpoint')
    return value
  }
  const inspect = (name, saved) => {
    const data = scan(path.join(root, name))
    const problems = [...data.errors]
    if (saved) {
      if (data.bytes.length < saved.bytes) problems.push({ reason: 'truncated or missing file' })
      else if (sha256(data.bytes.subarray(0, saved.bytes)) !== saved.sha256) {
        problems.push({ reason: 'checkpointed bytes changed, deleted or reordered' })
      }
    }
    for (const row of data.rows) {
      if (!row.hash || typeof row.text !== 'string') continue
      const actual = sha256(row.text)
      if (actual !== row.hash && actual.slice(0, 16) !== row.hash) problems.push({ id: row.id || row.seq, reason: 'text hash mismatch' })
    }
    return { ...data, problems, pending: saved ? data.bytes.length > saved.bytes : data.bytes.length > 0 }
  }
  const verify = () => {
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
  const sync = () => {
    const state = read()
    for (const name of names) {
      const d = inspect(name, state.files[name])
      if (d.problems.length) throw new Error(`Integrity failure in ${name}: ${d.problems[0].reason}`)
      if (d.partial) throw new Error(`Incomplete tail in ${name}; wait for the writer to finish`)
      if (d.bytes.length || state.files[name]) {
        state.files[name] = { bytes: d.bytes.length, sha256: sha256(d.bytes), records: d.rows.length,
          baselineAt: state.files[name]?.baselineAt || new Date().toISOString() }
      }
    }
    atomicWrite(checkpoint, state)
    return verify()
  }
  // 每次追加后调用：把当前字节接纳为新基线。失败时不吞掉——调用方记日志。
  const record = (name, appendedLine) => {
    if (!names.includes(name)) throw new Error('Unknown integrity file')
    const state = read()
    const file = path.join(root, name)
    const saved = state.files[name]
    const checkPrefix = (bytes, hash) => {
      if (bytes.length < saved.bytes || hash !== saved.sha256) throw new Error('Journal checkpointed bytes changed; run verify')
    }
    let next
    if (saved && typeof appendedLine === 'string' && /^[^\n]+\n$/.test(appendedLine)) {
      const bytes = fs.readFileSync(file)
      const digest = createHash('sha256').update(bytes.subarray(0, saved.bytes))
      checkPrefix(bytes, digest.copy().digest('hex'))
      const tail = bytes.subarray(saved.bytes)
      if ((!saved.bytes || bytes[saved.bytes - 1] === 10) && tail.equals(Buffer.from(appendedLine))) {
        const row = JSON.parse(appendedLine)
        if (row && typeof row === 'object' && !Array.isArray(row)) {
          next = { bytes: bytes.length, sha256: digest.update(tail).digest('hex'), records: saved.records + 1 }
        }
      }
    }
    if (!next) {
      const data = scan(file)
      // 另一个进程可能正在写最后一行；不要把半行接纳成基线。
      if (data.errors.length || data.partial) throw new Error('Journal has an incomplete or invalid tail; run verify')
      if (saved) checkPrefix(data.bytes, sha256(data.bytes.subarray(0, saved.bytes)))
      next = { bytes: data.bytes.length, sha256: sha256(data.bytes), records: data.rows.length }
    }
    state.files[name] = { ...next, baselineAt: saved?.baselineAt || new Date().toISOString() }
    atomicWrite(checkpoint, state)
  }
  return { root, names, verify, sync, record }
}

export function snapshot(root, file, maxBytes = 8 * 1024 * 1024) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return { path: file, state: 'not-file' }
    if (stat.size > maxBytes) return { path: file, state: 'oversize', bytes: stat.size, limit: maxBytes }
    const bytes = fs.readFileSync(file)
    return { path: file, state: 'saved', ...putBlob(root, bytes) }
  } catch (error) {
    return { path: file, state: error.code === 'ENOENT' ? 'missing' : 'unreadable', error: error.code || error.message }
  }
}

export function artifactPaths(tool, input, directory) {
  const name = String(tool || '').split(/[._]/).pop().toLowerCase()
  const paths = []
  const add = (p) => { if (typeof p === 'string' && p.trim()) paths.push(path.resolve(directory || '.', p)) }
  if (/^(write|edit|patch|multiedit|multi_edit|apply_patch|ops_replace)$/.test(name) || /(?:apply_patch|multi_edit)$/.test(String(tool))) {
    add(input?.filePath || input?.file_path || input?.path || input?.file)
    for (const edit of input?.edits || []) add(edit.filePath || edit.file_path || edit.path)
    const patch = input?.patchText || input?.patch || input?.input || ''
    if (typeof patch === 'string') {
      for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) add(match[1].trim())
    }
  }
  return [...new Set(paths)]
}
