// Content addressed local evidence. Blobs are never included in automatic context.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { sha256, writeDurably } from './mem-journal-files.mjs'

export { sha256 }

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
      try { fs.linkSync(tmp, file) } catch (error) { if (error.code !== 'EEXIST') throw error }
    } finally { fs.rmSync(tmp, { force: true }) }
  }
  if (sha256(fs.readFileSync(file)) !== hash) throw new Error('Existing evidence blob is corrupt: ' + hash)
  return { sha256: hash, bytes: bytes.length }
}

export function readBlob(root, hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid blob hash')
  const bytes = fs.readFileSync(path.join(root, 'blobs', hash))
  if (sha256(bytes) !== hash) throw new Error('Evidence blob hash mismatch: ' + hash)
  return bytes
}

export function snapshot(root, file, maxBytes = 8 * 1024 * 1024, { dryRun = false } = {}) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return { path: file, state: 'not-file' }
    if (stat.size > maxBytes) return { path: file, state: 'oversize', bytes: stat.size, limit: maxBytes }
    const bytes = fs.readFileSync(file)
    const evidence = dryRun ? { sha256: sha256(bytes), bytes: bytes.length } : putBlob(root, bytes)
    return { path: file, state: 'saved', ...evidence }
  } catch (error) {
    return { path: file, state: error.code === 'ENOENT' ? 'missing' : 'unreadable', error: error.code || error.message }
  }
}

export function artifactPaths(tool, input, directory, policy = 'opencode') {
  const name = String(tool).split(/[._]/).pop().toLowerCase()
  const paths = []
  const add = (p) => { if (typeof p === 'string' && p.trim()) paths.push(path.resolve(directory, p)) }
  const extra = (policy !== 'opencode' && name === 'ops_replace') || (policy === 'extended'
    && (/^(applypatch|notebookedit|notebook_edit)$/.test(name) || /applypatch$/.test(String(tool))))
  if (extra || /^(write|edit|patch|multiedit|multi_edit|apply_patch)$/.test(name) || /(?:apply_patch|multi_edit)$/.test(String(tool))) {
    add(input?.filePath || input?.file_path || input?.path || input?.file)
    for (const edit of input?.edits || []) add(edit.filePath || edit.file_path || edit.path)
    const patch = input?.patchText || input?.patch || input?.input || ''
    if (typeof patch === 'string') {
      for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) add(match[1].trim())
    }
  }
  return [...new Set(paths)]
}

export function describeArtifact({ path, before, after }, tool) {
  const removed = after?.state === 'missing' && before?.state === 'saved'
  const written = after?.state === 'saved' && (before?.state !== 'saved' || before.sha256 !== after.sha256)
  if (!removed && !written) return null
  return `${removed ? '删除' : '写入'} ${path}；工具 ${tool} 已完成；版本 ${after.sha256 || 'missing'}`
}

export function snapshotVersions(root, paths, before, { positional = false, maxBytes, includePath = true } = {}) {
  return paths.map((path, index) => {
    const unknown = includePath ? { path, state: 'unknown' } : { state: 'unknown' }
    return {
      path,
      before: (positional ? before?.[index] : before?.find(file => file.path === path)) || unknown,
      after: root ? snapshot(root, path, maxBytes) : unknown,
    }
  })
}

export function* changedArtifacts(files, tool) {
  for (const file of files) {
    const text = describeArtifact(file, tool)
    if (text) yield { text, path: file.path, versions: file }
  }
}

export function* artifactRecords(result, { eventPrefix = result.eventKey, fields, source }) {
  if (result.status === 'error' || !Array.isArray(result.files)) return
  for (const artifact of changedArtifacts(result.files, result.tool)) {
    yield {
      who: 'act', ...fields, ...artifact, tool: result.tool, type: 'artifact', artifact: true,
      eventKey: `${eventPrefix}:artifact:${artifact.path}`, source,
    }
  }
}

export function collectBlobHashes(value, hashes, legacy = false) {
  if (!value || typeof value !== 'object') return hashes
  if (typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256)) hashes.add(value.sha256)
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') collectBlobHashes(child, hashes, legacy)
    else if (legacy && typeof child === 'string' && /^[a-f0-9]{64}$/.test(child)) hashes.add(child)
  }
  return hashes
}

export function verifyBlobs(root, rows) {
  const hashes = new Set()
  for (const row of rows) collectBlobHashes(row, hashes)
  const problems = []
  for (const hash of hashes) {
    try { readBlob(root, hash) } catch (error) { problems.push({ blob: hash, reason: error.message }) }
  }
  return { checked: hashes.size, problems }
}
