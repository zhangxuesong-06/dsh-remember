// DSH 维护：校验、快照、保留、无引用 blob 清理。
// 由插件在会话挂载时以 --due 触发，不注册系统计划任务。
import { arg, has, atomicWrite, withMaintenanceLock, withSnapshot, retainSnapshots, prunePolicy, pruneBlobs,
  duringMaintenance, ledgerDirectories, snapshotManifest } from '../lib/maintenance-files.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { HOME } from '../lib/config.mjs'
import { Ledger } from '../lib/store.mjs'

const root = process.env.DSH_MEMORY_HOME || HOME
const selectedArg = arg('dir')
const selectedDir = selectedArg ? path.resolve(selectedArg) : null
const lockRoot = selectedDir || root
const maintenanceFile = path.join(selectedDir || root, 'maintenance.json')
const SMALL = ['integrity.json', 'state.json', 'seqs.json', 'stream.jsonl', 'marks.jsonl', 'personal-workspace.json']

function ledgerDirs() {
  const one = arg('dir')
  if (one) return [path.resolve(one)]
  return ledgerDirectories(root)
}


function verifyDir(dir) {
  let l
  try { l = new Ledger(dir, {}).open() } catch (error) { return { dir, status: 'OPEN_FAILED', problems: [{ reason: error.message }] } }
  try {
    const v = l.verify()
    return { dir, status: v.status, problems: v.problems, blobs: v.blobs, noHash: v.noHash }
  } finally { l.close() }
}

function snapshotDir(dir) {
  return withSnapshot(dir, path.join(dir, 'snapshots'), SMALL, snapshot => {
    const { target, linked, copied } = snapshot
    const v = verifyDir(target)
    if (v.status === 'BAD' || v.status === 'OPEN_FAILED') throw new Error('snapshot verify failed: ' + JSON.stringify(v.problems))
    const manifest = { ...snapshotManifest({ dir }, dir, SMALL, snapshot), blobs: { linked, copied }, verify: v }
    atomicWrite(path.join(target, 'manifest.json'), manifest)
    return manifest
  })
}

function pruneDir(dir) {
  const policy = prunePolicy()
  const rows = []
  let invalid = false
  for (const name of ['stream.jsonl', 'marks.jsonl']) {
    try {
      for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        try { rows.push(JSON.parse(line)) } catch { invalid = true }
      }
    } catch {}
  }
  if (invalid) return { dir, refused: true, reason: 'invalid JSONL; prune aborted', checked: 0, candidates: [], deleted: 0 }
  return { dir, ...pruneBlobs(dir, rows, policy) }
}

function due() {
  return duringMaintenance(lockRoot, maintenanceFile, process.env.DSH_MAINTENANCE_INTERVAL_HOURS, interval => {
    const dirs = ledgerDirs()
    const verify = dirs.map(verifyDir)
    const snapshots = []
    const dropped = []
    for (const dir of dirs) {
      try { snapshots.push(snapshotDir(dir)); dropped.push(...retainSnapshots(path.join(dir, 'snapshots'))) } catch (error) { snapshots.push({ dir, error: error.message }) }
    }
    const report = { lastRun: Date.now(), root, intervalHours: interval, verify, snapshots, snapshotsDropped: dropped }
    atomicWrite(maintenanceFile, report)
    return report
  })
}

if (has('due')) console.log(JSON.stringify(due(), null, 2))
else if (has('verify')) {
  const r = ledgerDirs().map(verifyDir)
  console.log(JSON.stringify(r, null, 2))
  if (r.some((x) => x.status === 'BAD' || x.status === 'OPEN_FAILED')) process.exitCode = 1
}
else if (has('backup')) console.log(JSON.stringify(withMaintenanceLock(lockRoot, () => ledgerDirs().map((d) => ({ dir: d, snapshot: snapshotDir(d), dropped: retainSnapshots(path.join(d, 'snapshots')) }))), null, 2))
else if (has('prune')) console.log(JSON.stringify(ledgerDirs().map(pruneDir), null, 2))
else console.log('用法: node tools/maintenance.mjs [--due|--verify|--backup|--prune] [--dir <库目录>] [--apply] [--keep N] [--keep-days N]')
