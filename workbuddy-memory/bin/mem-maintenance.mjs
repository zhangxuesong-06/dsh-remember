#!/usr/bin/env node
// WorkBuddy 维护：校验、快照、保留、无引用 blob 清理。
// 由 Stop hook 以 --due 触发；不注册系统计划任务。
import { arg, has, duringMaintenance, journalMaintenance, recordMaintenance, printMaintenance,
  verificationSummary, runMaintenanceCommand } from './maintenance-files.mjs'
import path from 'node:path'
import { createIntegrity, scan, verifyBlobs, resolveRoot } from './mem-evidence.mjs'

// 根目录必须和 hook / CLI 一致：共用 resolveRoot，只有 --root 或 WORKBUDDY_MEM_HOME 才改道。
const override = arg('root')
const root = override ? path.resolve(override) : resolveRoot()
const maintenanceFile = path.join(root, 'maintenance.json')
const journals = ['stream.jsonl', 'marks.jsonl']
const SMALL = ['integrity.json', ...journals, 'pending.json', 'config.json']
const maintenance = journalMaintenance(root, SMALL, {
  journals, verify: dir => createIntegrity(dir, journals).verify(), scan, verifyBlobs,
  pruneOptions: { legacy: true },
  snapshotOptions: {
    details: ({ blobs, verify, ...manifest }, target) => {
      const streamScan = scan(path.join(target, 'stream.jsonl'))
      return { ...manifest, stream: { bytes: streamScan.bytes.length, records: streamScan.rows.length }, blobs, verify }
    },
  },
})

function due() {
  return duringMaintenance(root, maintenanceFile, process.env.WORKBUDDY_MAINTENANCE_INTERVAL_HOURS,
    interval => recordMaintenance(maintenance, maintenanceFile, interval, { verify: verificationSummary(maintenance.verify()) }))
}

if (has('due')) printMaintenance(due())
else if (!runMaintenanceCommand(maintenance)) {
  console.log('用法: node mem-maintenance.mjs [--due|--verify|--backup|--prune] [--apply] [--keep N] [--keep-days N]')
}
