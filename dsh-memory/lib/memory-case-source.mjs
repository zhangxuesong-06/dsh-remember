import fs from 'node:fs'
import path from 'node:path'
import { readBytes as read, RESTORE_ORIGIN_FILE, restoreSegments } from './mem-journal-files.mjs'
import { digest, key, referenceScope } from './memory-cards.mjs'

export const BATCH = 1024 * 1024
const LEGACY_ADAPTERS = ['opencode', 'codex', 'dsh', 'workbuddy', 'zcode']
export function portableCaseFormat(adapter, format) {
  return format === 'journal-v1' && typeof adapter === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(adapter)
    && !LEGACY_ADAPTERS.includes(adapter)
}

export function supportedSource(adapter, format) {
  return format === undefined ? LEGACY_ADAPTERS.includes(adapter) : portableCaseFormat(adapter, format)
}
const real = value => fs.realpathSync.native(value)

function projectRoot(origin) {
  for (let dir = origin; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir
    if (path.dirname(dir) === dir) return origin
  }
}

export const caseProject = cwd => projectRoot(real(cwd))

export function caseSource(adapter, root, cwd, { singleProject = false, tailPolicy, format } = {}) {
  if (!supportedSource(adapter, format)) throw new TypeError('Unsupported case source')
  const inlineToolText = adapter === 'codex' || format !== undefined
  const streams = inlineToolText || adapter === 'opencode' ? ['stream', 'tools'] : ['stream']
  const origin = restoreOrigin(adapter, root, streams, format)
  let project, testRoot
  try {
    if (singleProject) project = origin?.segments[0].originalRoot || real(root)
    if (cwd && path.isAbsolute(cwd)) testRoot = real(cwd)
    if (!singleProject && testRoot) project = projectRoot(testRoot)
  } catch {}
  return { adapter, root, project, testRoot, singleProject, streams, tailPolicy, origin, format, inlineToolText }
}

function restoreOrigin(adapter, root, streams, format) {
  if (process.env.MEMORY_CASE_RESTORE !== '1') return null
  try {
    const file = path.join(root, RESTORE_ORIGIN_FILE)
    if (!fs.lstatSync(file).isFile()) return null
    const origin = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (origin?.adapter === adapter && origin.format === format) {
      return { segments: restoreSegments(origin, streams), indexKey: digest(key(origin)).slice(0, 12) }
    }
  } catch {}
  return null
}

export function sourceRoot(source) {
  return real(source.root)
}

function scopeAt(source, project, stream, end, root) {
  const origin = source.origin?.segments.find(segment => end <= segment.streamBytes[stream])
  if (origin) {
    return referenceScope(digest(key(source.adapter, origin.originalRoot)), source.singleProject ? origin.originalRoot : project)
  }
  const localRoot = root || source.localRoot || sourceRoot(source)
  return referenceScope(source.ledger || digest(key(source.adapter, localRoot)), source.singleProject ? localRoot : project)
}

export function restoredEnd(source, stream, offset) {
  return source.streams.length === 2 && source.origin?.segments.some(segment => segment.streamBytes[stream] === offset)
}

export function streamFile(source, stream) {
  if (!source.streams.includes(stream)) throw new Error('Unknown source stream')
  const file = path.join(sourceRoot(source), stream + '.jsonl')
  if (real(file) !== file) throw new Error('Source path redirected')
  return file
}

export function scopeOf(source, row) {
  if (source.singleProject) return source.project
  const workspace = row.workspace ?? row.ws
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) return null
  if (source.projects?.has(workspace)) return source.projects.get(workspace)
  let project = null
  try { project = caseProject(workspace) } catch {}
  if (source.projects && source.projects.size < 128) source.projects.set(workspace, project)
  return project
}

export function mapRow(source, row, stream, offset, hash, bytes) {
  const project = scopeOf(source, row)
  if (!project) return null
  const sid = row.sid || ''
  const turn = row.turnID ?? row.turn
  const type = row.kind || row.type
  const id = String(row.id || row.eventKey || row.seq || `${offset}:${hash}`)
  const ref = { scope: scopeAt(source, project, stream, offset + bytes), stream, id,
    field: 'text', coverage: row.coverage === 'sample' || row.completion === 'preview' ? 'sample' : 'full', hash, offset, bytes }
  const event = { project, sid, turn: turn == null ? null : String(turn), id, ref, ts: Number(row.ts) || 0 }
  if (type === 'test/observation' && ['workbuddy', 'zcode', 'codex'].includes(source.adapter) && row.status === 'completed'
    && row.caseTest && row.evidence?.sha256 && !row.error) {
    Object.assign(ref, { field: 'blob', sha256: row.evidence.sha256 })
    return { ...event, kind: 'test', data: row.caseTest }
  }
  if (stream === 'tools' || type === 'tool/call' || type === 'tool/result') {
    const phase = row.phase || row.status
    const kind = phase === 'call' || type === 'tool/call' ? 'call' : 'result'
    const evidence = (kind === 'call' ? row.input : row.output) || row.evidence
    if (evidence?.sha256) Object.assign(ref, { field: 'blob', sha256: evidence.sha256 })
    else if (!source.inlineToolText || typeof row.text !== 'string') ref.coverage = 'sample'
    const test = phase === 'completed' && !row.error ? row.caseTest || null : null
    return { ...event, kind, data: { call: row.callID || row.callId, origin: row.callEventID, tool: row.tool,
      phase, path: row.files?.[0]?.path, error: row.error, test } }
  }
  if (type === 'episode') return { ...event, kind: 'episode', data: {} }
  if (['decision', 'constraint', 'correction', 'withdrawal'].includes(type)) {
    return { ...event, kind: type === 'withdrawal' ? 'correction' : type, data: { text: row.text, supersedes: row.supersedes } }
  }
  if (row.who === 'user' || row.who === 'he') {
    if (row.source?.type === 'derived.observation') return null
    const request = { ...event, kind: 'request', data: { text: row.text } }
    if (sid && turn != null) return request
    if (sid && ['user/message', 'hook.user_prompt'].includes(row.source?.type)) {
      return { ...request, turn: key('unpaired-user', id), data: { text: row.text, unpaired: true } }
    }
  }
  if (source.adapter !== 'opencode' && ['assistant', 'me'].includes(row.who) && sid && turn != null) {
    return { ...event, kind: 'episode', data: {} }
  }
  return null
}

export function readEvidence(source, ref, range, acceptEvent) {
  if (!source.project || !ref || !source.streams.includes(ref.stream)
    || !Number.isSafeInteger(ref.offset) || ref.offset < 0) return { state: 'denied' }
  let fd
  try {
    const root = sourceRoot(source)
    const size = ref.bytes
    if (!Number.isSafeInteger(size) || size < 1 || size >= BATCH) return { state: 'missing' }
    const end = ref.offset + size
    if (ref.scope !== scopeAt(source, source.project, ref.stream, end, root)) return { state: 'denied' }
    fd = fs.openSync(streamFile(source, ref.stream), 'r')
    if (ref.offset && read(fd, ref.offset - 1, 1)[0] !== 10) return { state: 'corrupt' }
    const bytes = read(fd, ref.offset, size + 1)
    const atRestoredEnd = bytes.length === size && restoredEnd(source, ref.stream, end)
    if (!atRestoredEnd && (bytes.length !== size + 1 || bytes[size] !== 10)) return { state: 'missing' }
    const line = bytes.subarray(0, size)
    const row = JSON.parse(line.toString('utf8').replace(/^\uFEFF/, ''))
    if (scopeOf(source, row) !== source.project) return { state: 'denied' }
    if (digest(line) !== ref.hash) return { state: 'corrupt' }
    const event = mapRow(source, row, ref.stream, ref.offset, ref.hash, size)
    if (!event || ref.id !== undefined && (event.id !== ref.id || event.ref.sha256 !== ref.sha256
      || event.ref.field !== ref.field)) return { state: 'corrupt' }
    if (acceptEvent && !acceptEvent(event, row.workspace ?? row.ws)) return { state: 'denied' }
    let text
    const { field, sha256 } = event.ref
    if (field === 'blob') {
      if (!/^[a-f0-9]{64}$/.test(sha256)) return { state: 'corrupt' }
      const file = path.join(root, 'blobs', sha256)
      if (real(file) !== file || fs.statSync(file).size > BATCH) return { state: 'missing' }
      const blob = fs.readFileSync(file)
      if (digest(blob) !== sha256) return { state: 'corrupt' }
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(blob) }
      catch { return { state: 'missing' } }
    } else {
      text = row.text
    }
    if (typeof text !== 'string') return { state: 'missing' }
    if (range) {
      const [start, stop] = range
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(stop) || start < 0 || stop <= start || stop > text.length
        || [start, stop].some(i => /[\uDC00-\uDFFF]/.test(text[i] || ''))) return { state: 'missing' }
      text = text.slice(start, stop)
    }
    return { state: event.ref.coverage === 'sample' ? 'sample' : 'exact', text }
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'missing' : 'corrupt' }
  } finally { if (fd !== undefined) fs.closeSync(fd) }
}

export function readCaseRef(source, value, range, acceptEvent) {
  const token = typeof value === 'string' && /^case:([a-f0-9]{32}):([st]):([a-z0-9]{1,11}):([a-z0-9]{1,4}):([\w-]{43})$/.exec(value)
  if (!source.project || !token) return { state: 'denied' }
  const [, scope, stream, offset, bytes, hash] = token
  const ref = { scope, stream: stream === 't' ? 'tools' : 'stream', offset: parseInt(offset, 36), bytes: parseInt(bytes, 36),
    hash: Buffer.from(hash, 'base64url').toString('hex') }
  const match = typeof range === 'string' && range.match(/^(\d+):(\d+)$/)
  if (range !== undefined && !match) return { state: 'denied' }
  const result = readEvidence(source, ref, match ? [Number(match[1]), Number(match[2])] : undefined, acceptEvent)
  if (match || !result.text || result.text.length <= 12000) return result
  const boundary = offset => offset - Number(/[\uDC00-\uDFFF]/.test(result.text[offset] || ''))
  const end = boundary(12000)
  return { ...result, text: result.text.slice(0, end),
    next: `${end}:${boundary(Math.min(end + 12000, result.text.length))}`, total: result.text.length }
}
