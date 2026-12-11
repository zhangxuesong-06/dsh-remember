// zcode-memory 维护：校验、接纳合法尾巴、快照、保留、无引用 blob 清理、体积报告。
// 由 SessionStart 钩子以 --due 触发；也可以手动跑。不做系统计划任务。
import { readJson, has, atomicWrite as writeJson, duringMaintenance, journalMaintenance, recordMaintenance,
  printMaintenance, verificationSummary, runMaintenanceCommand } from '../lib/maintenance-files.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { HOME } from '../lib/config.mjs'
import { createIntegrity, scan, verifyBlobs } from '../lib/evidence.mjs'

const root = HOME
const maintenanceFile = path.join(root, 'maintenance.json')
const journals = ['stream.jsonl', 'marks.jsonl']
const SMALL = ['integrity.json', ...journals, 'pending.json', 'config.json']
const integrity = dir => createIntegrity(dir, journals)

function atomicWrite(file, value) {
  writeJson(file, value, '-' + Math.random().toString(36).slice(2, 8))
}

const maintenance = journalMaintenance(root, SMALL, {
  journals, verify: dir => integrity(dir).verify(), scan, verifyBlobs,
  snapshotOptions: { write: atomicWrite }, pruneOptions: { resilient: true },
})

// 把当前完整的尾巴接纳成基线。钩子只在小库上顺手记基线；大库靠这里收口。
function syncBaseline() {
  try {
    const v = integrity(root).sync()
    return { ok: true, status: v.status, problems: v.problems.length }
  } catch (error) {
    return { ok: false, reason: error && error.message }
  }
}

function dirSize(dir) {
  let bytes = 0
  let files = 0
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) { const sub = dirSize(p); bytes += sub.bytes; files += sub.files }
      else { try { bytes += fs.statSync(p).size; files += 1 } catch {} }
    }
  } catch {}
  return { bytes, files }
}

function report() {
  const stream = path.join(root, 'stream.jsonl')
  const rows = scan(stream).rows
  const byType = {}
  for (const r of rows) byType[r.type || 'unknown'] = (byType[r.type || 'unknown'] || 0) + 1
  return {
    root,
    stream: { bytes: fs.existsSync(stream) ? fs.statSync(stream).size : 0, records: rows.length, byType },
    marks: fs.existsSync(path.join(root, 'marks.jsonl')) ? fs.statSync(path.join(root, 'marks.jsonl')).size : 0,
    blobs: dirSize(path.join(root, 'blobs')),
    snapshots: dirSize(maintenance.snapshots),
    sessions: fs.existsSync(path.join(root, 'sessions')) ? fs.readdirSync(path.join(root, 'sessions')).length : 0,
    pending: Object.keys(readJson(path.join(root, 'pending.json'), {})).length,
  }
}

function due() {
  return duringMaintenance(root, maintenanceFile, process.env.ZCODE_MEM_MAINTENANCE_INTERVAL_HOURS, interval =>
    recordMaintenance(maintenance, maintenanceFile, interval, {
      sync: syncBaseline(), verify: verificationSummary(maintenance.verify()),
    }, () => {
    const rep = report()
      return { size: { streamBytes: rep.stream.bytes, records: rep.stream.records, blobs: rep.blobs, snapshots: rep.snapshots } }
    }, atomicWrite))
}

try {
  if (has('due')) printMaintenance(due())
  else if (has('verify')) runMaintenanceCommand(maintenance)
  else if (has('sync')) {
    const r = syncBaseline()
    printMaintenance(r)
    if (!r.ok) process.exitCode = 1
  } else if (runMaintenanceCommand(maintenance)) { /* handled */ }
  else if (has('report')) printMaintenance(report())
  else console.log('用法: node tools/maintenance.mjs [--due|--verify|--sync|--backup|--prune|--report] [--apply] [--keep N] [--keep-days N] [--force]')
} catch (error) {
  console.error(error && error.message ? error.message : String(error))
  process.exitCode = 1
}
