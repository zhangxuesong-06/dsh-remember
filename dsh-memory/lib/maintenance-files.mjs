import fs from 'node:fs'
import path from 'node:path'
import { collectBlobHashes } from './artifact-files.mjs'
import { pause, RESTORE_ORIGIN_FILE, sha256, withOwnerLock } from './mem-journal-files.mjs'

export function arg(name, fallback = null) {
  const i = process.argv.indexOf('--' + name)
  return i >= 0 ? (process.argv[i + 1] || '') : fallback
}

export const has = name => process.argv.includes('--' + name)

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } catch { return fallback }
}

export function atomicWrite(file, value, suffix = '') {
  const tmp = file + '.tmp-' + process.pid + suffix
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

export function withMaintenanceLock(root, fn) {
  return withOwnerLock(root, '.maintenance-lock', { timeout: 10000, interval: 20, busy: 'maintenance is busy' }, fn)
}

export function withSnapshot(root, snapshotsRoot, files, finish) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\.(\d+)Z$/, '-$1')
  const target = path.join(snapshotsRoot, stamp)
  fs.mkdirSync(target, { recursive: true })
  try {
    for (const name of files) {
      const from = path.join(root, name)
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(target, name))
    }
    const origin = path.join(root, RESTORE_ORIGIN_FILE)
    const stat = fs.lstatSync(origin, { throwIfNoEntry: false })
    if (stat) {
      if (!stat.isFile()) throw new Error('Restore origin is not a regular file')
      fs.copyFileSync(origin, path.join(target, RESTORE_ORIGIN_FILE))
    }
    const fromBlobs = path.join(root, 'blobs')
    const toBlobs = path.join(target, 'blobs')
    fs.mkdirSync(toBlobs, { recursive: true })
    let linked = 0, copied = 0
    if (fs.existsSync(fromBlobs)) {
      for (const name of fs.readdirSync(fromBlobs)) {
        const from = path.join(fromBlobs, name)
        const to = path.join(toBlobs, name)
        try { fs.linkSync(from, to); linked++ } catch {
          try { fs.copyFileSync(from, to); copied++ } catch {}
        }
      }
    }
    return finish({ target, stamp, toBlobs, linked, copied })
  } catch (error) {
    fs.rmSync(target, { recursive: true, force: true })
    throw error
  }
}

export function retrySnapshot(snapshot) {
  let last
  for (let i = 0; i < 3; i++) {
    try { return snapshot() } catch (error) { last = error; pause(80) }
  }
  throw last
}

export function retainSnapshots(snapshots, keep = Number(arg('keep', 14))) {
  if (!fs.existsSync(snapshots)) return []
  const dirs = fs.readdirSync(snapshots).filter(name => /^\d{8}-\d{6}(-\d+)?$/.test(name)).sort()
  const drop = dirs.slice(0, Math.max(0, dirs.length - keep))
  for (const name of drop) fs.rmSync(path.join(snapshots, name), { recursive: true, force: true })
  return drop
}

export function prunePolicy() {
  const apply = has('apply')
  const keepDays = Number(arg('keep-days', 30))
  return { apply, keepDays, since: Date.now() - keepDays * 86400e3 }
}

export function pruneBlobs(root, rows, { apply, keepDays, since }, { legacy = false, resilient = false } = {}) {
  const refs = collectBlobHashes(rows, new Set(), legacy)
  const blobs = path.join(root, 'blobs')
  const empty = { checked: refs.size, candidates: [], deleted: 0 }
  const result = { checked: refs.size, keepDays, apply, candidates: [], deleted: 0 }
  if (!fs.existsSync(blobs)) return resilient ? result : empty
  for (const name of fs.readdirSync(blobs)) {
    if (refs.has(name)) continue
    const file = path.join(blobs, name)
    let stat
    try { stat = fs.statSync(file) } catch (error) {
      if (!resilient) throw error
      continue
    }
    if ((resilient && !stat.isFile()) || stat.mtimeMs >= since) continue
    const row = { name, bytes: stat.size }
    if (apply) {
      try { fs.unlinkSync(file); row.deleted = true; result.deleted++ } catch (error) {
        if (!resilient) throw error
      }
    }
    result.candidates.push(row)
  }
  return result
}

export function verifyWithBlobs(root, verify, readRows, verifyBlobs) {
  let result
  try { result = verify() } catch (error) {
    return { status: 'BUSY', problems: [{ reason: error.message }], blobs: 0 }
  }
  const blobs = verifyBlobs(root, readRows(root))
  const problems = [...result.problems, ...blobs.problems]
  return { ...result, status: problems.length ? 'BAD' : result.status, problems, blobs: blobs.checked }
}

export function snapshotManifest(location, root, files, { target, stamp, toBlobs }) {
  const origin = path.join(target, RESTORE_ORIGIN_FILE)
  const restoreOriginHash = fs.existsSync(origin) ? sha256(fs.readFileSync(origin)) : undefined
  return {
    createdAt: new Date().toISOString(), ...location, name: stamp,
    caseRoot: fs.realpathSync.native(root),
    files: [...files, RESTORE_ORIGIN_FILE].filter(name => fs.existsSync(path.join(target, name))),
    ...(restoreOriginHash ? { restoreOriginHash } : {}),
    blobHashes: fs.readdirSync(toBlobs).filter(name => /^[a-f0-9]{64}$/.test(name)),
  }
}

export function verifiedSnapshot(root, directory, files, { verify, verifyBlobs, rowsFrom, write = atomicWrite,
  details, describeFailure = () => '' }) {
  return () => retrySnapshot(() => withSnapshot(root, directory, files, snapshot => {
    const { target, linked, copied } = snapshot
    const journal = verify(target)
    const blobs = verifyBlobs(target, rowsFrom(target))
    if (journal.status === 'BAD' || blobs.problems.length) {
      throw new Error('snapshot verify failed' + describeFailure(journal, blobs))
    }
    const manifest = {
      ...snapshotManifest({ root }, root, files, snapshot),
      blobs: { linked, copied }, verify: { status: journal.status, blobs: blobs.checked },
    }
    const result = details ? details(manifest, target) : manifest
    write(path.join(target, 'manifest.json'), result)
    return result
  }))
}

export function printMaintenance(result) {
  console.log(JSON.stringify(result, null, 2))
}

export const verificationSummary = ({ status, problems, blobs }) => ({ status, problems, blobs })

// Single-journal hosts use the same operation order. Host-specific checks and report fields
// are supplied by the entry point, including OpenCode's recovery between verify and snapshot.
export function journalMaintenance(root, files, { journals, verify, scan, verifyBlobs, snapshotOptions, pruneOptions }) {
  const snapshots = path.join(root, 'snapshots')
  const rowsFrom = dir => journals.flatMap(name => scan(path.join(dir, name)).rows)
  const snapshot = verifiedSnapshot(root, snapshots, files, { verify, verifyBlobs, rowsFrom, ...snapshotOptions })
  return { root, snapshots, snapshot,
    verify: () => verifyWithBlobs(root, () => verify(root), rowsFrom, verifyBlobs),
    prune: () => pruneJournal(root, journals, scan, pruneOptions) }
}

export function recordMaintenance(maintenance, file, intervalHours, before, reportFields, write = atomicWrite) {
  const { root, snapshots, snapshot } = maintenance
  const name = snapshot().name
  const snapshotsDropped = retainSnapshots(snapshots)
  const fields = reportFields?.()
  const report = { lastRun: Date.now(), root, intervalHours, ...before, snapshot: name, snapshotsDropped, ...fields }
  write(file, report)
  return report
}

export function runMaintenanceCommand({ root, snapshots, verify, snapshot, prune }) {
  if (has('verify')) {
    const result = verify()
    printMaintenance(result)
    if (result.status === 'BAD') process.exitCode = 1
  } else if (has('backup')) {
    printMaintenance(withMaintenanceLock(root, () => ({ snapshot: snapshot(), dropped: retainSnapshots(snapshots) })))
  } else if (has('prune')) printMaintenance(prune())
  else return false
  return true
}

export function pruneJournal(root, files, scan, { legacy = false, resilient = false } = {}) {
  const policy = prunePolicy()
  const scans = files.map(name => scan(path.join(root, name)))
  if (scans.some(result => result.errors.length || (resilient && result.partial))) {
    const defect = resilient ? 'invalid or incomplete' : 'invalid'
    return { refused: true, reason: `${defect} JSONL; prune aborted`, checked: 0, candidates: [], deleted: 0 }
  }
  return pruneBlobs(root, scans.flatMap(result => result.rows), policy, { legacy, resilient })
}

export function duringMaintenance(root, maintenanceFile, defaultInterval, run, whileSkipped) {
  const interval = Number(arg('interval-hours', defaultInterval || 12))
  const notDue = state => !has('force') && state.lastRun && Date.now() - state.lastRun < interval * 3600e3
  const last = readJson(maintenanceFile, {})
  const skipped = lastRun => ({ skipped: true, reason: 'not due', lastRun, intervalHours: interval })
  if (!whileSkipped && notDue(last)) return skipped(last.lastRun)
  return withMaintenanceLock(root, () => {
    const again = readJson(maintenanceFile, {})
    if (notDue(again)) {
      if (!whileSkipped) return { skipped: true, reason: 'another instance did it', lastRun: again.lastRun }
      whileSkipped()
      return skipped(again.lastRun)
    }
    return run(interval)
  })
}

export function ledgerDirectories(root) {
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root).map(name => path.join(root, name)).filter(dir => {
    try { return fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, 'stream.jsonl')) }
    catch { return false }
  })
}
