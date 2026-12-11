import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { createJournal, scanFile } from '../tools/mem-journal.mjs'
import { verifyBlobs as verifyOpenCodeBlobs } from '../tools/mem-verify-blobs.mjs'
import { createIntegrity, scan, verifyBlobs as verifyDshBlobs } from '../dsh-memory/lib/evidence.mjs'
import { portableCaseFormat } from '../dsh-memory/lib/memory-case-index.mjs'
import { RESTORE_ORIGIN_FILE, restoreSegments, sha256 } from '../tools/mem-journal-files.mjs'

const journal = {
  origin: 'root',
  integrity: createJournal,
  scan: scanFile,
  verifyBlobs: verifyOpenCodeBlobs,
}
const stream = {
  journals: ['stream.jsonl', 'marks.jsonl'],
  integrity: createIntegrity,
  scan,
  verifyBlobs: verifyDshBlobs,
}
const flatStream = { ...stream, origin: 'root', state: ['integrity.json', 'pending.json', 'config.json'] }
const formats = {
  opencode: {
    ...journal,
    journals: ['stream.jsonl', 'tools.jsonl', 'episodes.jsonl', 'marks.jsonl'],
    state: ['integrity.json', 'pins.json', 'aliases.json', 'assoc.json', 'config.json', 'pending.json', 'seqs.json', 'state.json'],
  },
  dsh: {
    ...stream,
    origin: 'dir',
    state: ['integrity.json', 'seqs.json', 'state.json', 'personal-workspace.json'],
  },
  codex: { ...journal, journals: ['stream.jsonl', 'tools.jsonl'], state: ['integrity.json'] },
  workbuddy: flatStream,
  zcode: flatStream,
}
const hashName = /^[a-f0-9]{64}$/
const corrupt = detail => new Error(`CORRUPT_SNAPSHOT: ${detail}`)
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
const count = value => Number.isSafeInteger(value) && value >= 0
const object = value => value && typeof value === 'object' && !Array.isArray(value)

function validateSegments(segments, streams, streamBytes) {
  const roots = new Set()
  for (const { originalRoot, streamBytes: boundary } of segments) {
    if (originalRoot.includes('\0') || roots.has(originalRoot)) throw new Error('Invalid restore segment root')
    roots.add(originalRoot)
    for (const stream of streams) {
      if (boundary[stream] > streamBytes[stream]) throw new Error(`Invalid restore boundary for ${stream}`)
    }
  }
}

function comparablePath(value) {
  if (process.platform !== 'win32') return path.resolve(value)
  return path.resolve(value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i, ''))
}

function contains(parent, file) {
  const relative = path.relative(comparablePath(parent), comparablePath(file))
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}

function liveLocation(value) {
  try { return fs.realpathSync.native(value) } catch { return value }
}

function regularFile(root, name, required) {
  const file = path.join(root, name)
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat && !required) return null
  if (!stat?.isFile()) throw corrupt(`${name} is missing or is not a regular file`)
  return file
}

function verifyCopy(ledger, format, blobs) {
  const checkpoint = readJson(path.join(ledger, 'integrity.json'))
  if (checkpoint?.version !== 1 || !object(checkpoint.files)) throw corrupt('integrity.json: invalid checkpoint')
  for (const [name, saved] of Object.entries(checkpoint.files)) {
    if (!format.journals.includes(name) || !object(saved) || !count(saved.bytes) || !count(saved.records)
      || typeof saved.sha256 !== 'string' || !hashName.test(saved.sha256)) {
      throw corrupt(`integrity.json: invalid entry for ${name}`)
    }
  }
  const integrity = format.integrity(ledger).verify()
  if (integrity.problems.length) {
    const [{ file, reason }] = integrity.problems
    throw corrupt(`${file || 'integrity.json'}: ${reason}`)
  }
  if (!integrity.ok) throw new Error(`UNVERIFIED_SNAPSHOT: ledger=${integrity.status}`)
  for (const [name, saved] of Object.entries(checkpoint.files)) {
    if (integrity.files[name].records !== saved.records) throw corrupt(`integrity.json: record count mismatch in ${name}`)
  }
  const rows = format.journals.flatMap(name => format.scan(path.join(ledger, name)).rows)
  const evidence = format.verifyBlobs(ledger, [...rows, ...blobs.map(sha256 => ({ sha256 }))])
  if (evidence.problems.length) {
    const [{ blob, reason }] = evidence.problems
    throw new Error(`${reason.startsWith('ENOENT:') ? 'MISSING_BLOB' : 'CORRUPT_BLOB'}: ${blob}: ${reason}`)
  }
  return {
    status: integrity.status, records: rows.length, blobs: evidence.checked,
    streamBytes: Object.fromEntries(format.journals.map(name => [path.basename(name, '.jsonl'), integrity.files[name].bytes])),
  }
}

function restore(adapter, input, output, layout) {
  const format = layout ? formats.codex : formats[adapter]
  const snapshot = fs.realpathSync.native(input)
  const parent = fs.realpathSync.native(output)
  let manifest
  try { manifest = readJson(regularFile(snapshot, 'manifest.json', true)) }
  catch (error) { throw corrupt(`manifest.json: ${error.message}`) }
  if (layout && (manifest?.adapter !== adapter || manifest.format !== layout)) {
    throw corrupt('manifest.json: adapter or journal format mismatch')
  }
  const originalPath = manifest?.[format.origin]
  const originalRoot = manifest?.caseRoot ?? originalPath
  const files = [...format.journals, ...format.state]
  if (![originalRoot, originalPath].every(value => typeof value === 'string' && path.isAbsolute(value))
    || (manifest.files !== undefined && (!Array.isArray(manifest.files)
      || !manifest.files.every(name => name === RESTORE_ORIGIN_FILE || files.includes(name))))
    || (manifest.blobHashes !== undefined && (!Array.isArray(manifest.blobHashes)
      || !manifest.blobHashes.every(hash => typeof hash === 'string' && hashName.test(hash))))) {
    throw corrupt(`manifest.json: invalid ${adapter} backup manifest`)
  }
  const name = path.basename(originalPath)
  if (adapter === 'dsh' && (!name || /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name))) {
    throw corrupt('manifest.json: invalid DSH ledger name')
  }
  if ([snapshot, originalRoot, originalPath, liveLocation(originalPath)].some(dir => contains(dir, parent))) {
    throw new Error('INVALID_OUTPUT: output must be outside the snapshot and the original ledger')
  }

  const root = fs.mkdtempSync(path.join(parent, 'memory-restore-'))
  const ledger = adapter === 'dsh' ? path.join(root, adapter, name) : path.join(root, adapter)
  const copy = (from, name) => fs.copyFileSync(from, path.join(ledger, name), fs.constants.COPYFILE_EXCL)
  const required = new Set(['integrity.json', 'stream.jsonl', ...(manifest.files ?? [])])
  try {
    fs.mkdirSync(ledger, { recursive: true })
    for (const file of files) {
      const from = regularFile(snapshot, file, required.has(file))
      if (!from) continue
      if (format.state.includes(file)) {
        let state
        try { state = readJson(from) } catch (error) { throw corrupt(`${file}: ${error.message}`) }
        if (adapter === 'dsh' && file === 'state.json' && (!object(state)
          || (state.episodes !== undefined && !Array.isArray(state.episodes)))) {
          throw corrupt(`${file}: invalid episode state`)
        }
      }
      copy(from, file)
    }
    const fromBlobs = path.join(snapshot, 'blobs')
    const blobDir = fs.lstatSync(fromBlobs, { throwIfNoEntry: false })
    if (blobDir && !blobDir.isDirectory()) throw corrupt('blobs is not a directory')
    const entries = blobDir ? fs.readdirSync(fromBlobs) : []
    const blobs = entries.filter(name => hashName.test(name))
    const present = new Set(blobs)
    const missing = manifest.blobHashes?.find(hash => !present.has(hash))
    if (missing) throw new Error(`MISSING_BLOB: ${missing}`)
    if (blobs.length) fs.mkdirSync(path.join(ledger, 'blobs'))
    for (const hash of blobs) copy(regularFile(fromBlobs, hash, true), path.join('blobs', hash))
    const { streamBytes, ...verification } = verifyCopy(ledger, format, blobs)
    const backupBlobs = manifest.blobs?.linked + manifest.blobs?.copied
    if (!manifest.blobHashes && count(backupBlobs) && entries.length < backupBlobs) {
      throw new Error(`MISSING_BLOB: legacy manifest recorded ${backupBlobs} entries, found ${entries.length}`)
    }
    let origin = { adapter, originalRoot, streamBytes, format: layout }
    if (required.has(RESTORE_ORIGIN_FILE) || manifest.restoreOriginHash !== undefined) {
      const originFile = regularFile(snapshot, RESTORE_ORIGIN_FILE, true)
      try {
        const bytes = fs.readFileSync(originFile)
        if (manifest.restoreOriginHash !== sha256(bytes)) throw new Error('hash mismatch')
        const prior = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
        if (prior?.adapter !== adapter || prior.format !== layout) throw new Error('adapter or journal format mismatch')
        const streams = ['stream', 'tools'].filter(stream => stream in streamBytes)
        const segments = restoreSegments(prior, streams).map(({ originalRoot, streamBytes }) => ({ originalRoot, streamBytes }))
        const last = segments.at(-1).streamBytes
        if (streams.some(stream => last[stream] < streamBytes[stream])) {
          segments.push({ originalRoot, streamBytes })
        }
        validateSegments(segments, streams, streamBytes)
        origin = { adapter, format: layout, segments }
      } catch (error) { throw corrupt(`${RESTORE_ORIGIN_FILE}: ${error.message}`) }
    }
    fs.writeFileSync(path.join(ledger, RESTORE_ORIGIN_FILE), JSON.stringify(origin), { flag: 'wx' })
    return { adapter, root, ledger, verification }
  } catch (error) {
    if (path.dirname(root) === parent) fs.rmSync(root, { recursive: true, force: true })
    throw error
  }
}

try {
  const { values } = parseArgs({ options: { adapter: { type: 'string' }, format: { type: 'string' },
    snapshot: { type: 'string' }, output: { type: 'string' } } })
  const supported = values.format === undefined ? Object.hasOwn(formats, values.adapter) : portableCaseFormat(values.adapter, values.format)
  if (!supported || !values.snapshot || !values.output) {
    throw new Error(`用法: node agent-memory/restore-memory.mjs --adapter ${Object.keys(formats).join('|')}|<id> --snapshot <快照目录> --output <已存在的输出父目录> [--format journal-v1]`)
  }
  console.log(JSON.stringify(restore(values.adapter, values.snapshot, values.output, values.format), null, 2))
} catch (error) {
  console.error(error.code === 'ERR_STRING_TOO_LONG' ? 'UNVERIFIED_SNAPSHOT: journal exceeds the verifier string limit' : error.message)
  process.exitCode = 1
}
