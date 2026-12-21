#!/usr/bin/env node
// 通用维护：校验、快照、保留策略、无引用 blob 清理。
//
// 只由插件/软件触发，不依赖 Windows 计划任务：
//   node mem-maintenance.mjs --root ~/.opencode-mem --due
//   node mem-maintenance.mjs --root ~/.opencode-mem --backup
//   node mem-maintenance.mjs --root ~/.opencode-mem --verify
//   node mem-maintenance.mjs --root ~/.opencode-mem --prune [--apply]
//
// 设计取舍：
//   - JSONL 复制；blob 用硬链接（同盘），快照几乎不占额外空间。
//   - 原始账本永不自动删除；只清“未被任何记录引用且超过 N 天”的 blob。
//   - --due 有最小间隔，避免每个工作区实例都做一遍；多个实例靠锁和上次时间收敛。
import { arg, has, readJson, atomicWrite, withMaintenanceLock, duringMaintenance, journalMaintenance,
  recordMaintenance, printMaintenance, verificationSummary, runMaintenanceCommand } from '../dsh-memory/lib/maintenance-files.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createJournal, scanFile } from './mem-journal.mjs'
import { verifyBlobs } from './mem-verify-blobs.mjs'
import { streamRows } from './mem-stream.mjs'
import { caseSource, portableCaseFormat, runCaseSync } from './memory-case-index.mjs'
import { RESTORE_ORIGIN_FILE } from './mem-journal-files.mjs'

const journals = ['stream.jsonl', 'tools.jsonl', 'episodes.jsonl', 'marks.jsonl']
const SMALL = [
  ...journals,
  'integrity.json', 'pins.json', 'aliases.json', 'assoc.json',
  'config.json', 'pending.json', 'seqs.json', 'state.json',
]

const root = path.resolve(arg('root', process.env.AGENT_MEMORY_ROOT
  || process.env.OPENCODE_MEM_HOME
  || path.join(os.homedir(), '.opencode-mem')))
const maintenanceFile = path.join(root, 'maintenance.json')
const adapter = arg('adapter')
const format = arg('format')

const ordered = ['integrity.json', ...SMALL.filter(name => name !== 'integrity.json')]
// Copy the checkpoint first so concurrent appends can only leave a pending tail.
const maintenance = journalMaintenance(root, ordered, {
  journals, verify: dir => createJournal(dir).verify(), scan: scanFile, verifyBlobs,
  *rowsFrom(dir) { for (const name of journals) yield* streamRows(path.join(dir, name)) },
  snapshotOptions: {
    describeFailure: (out, blobs) => ': ' + (out.problems[0]?.reason || blobs.problems[0]?.reason || out.status),
    details: manifest => ({
      ...(format ? { adapter, format } : {}), ...manifest,
      files: [...SMALL, RESTORE_ORIGIN_FILE].filter(name => manifest.files.includes(name)),
      blobs: { ...manifest.blobs, total: manifest.blobs.linked + manifest.blobs.copied },
    }),
  },
})
const saveSnapshot = maintenance.snapshot
function snapshot() {
  if (!fs.existsSync(root)) throw new Error('memory root does not exist: ' + root)
  return saveSnapshot()
}
maintenance.snapshot = snapshot

async function due() {
  let replay
  if (has('replay-projections')) {
    process.env.OPENCODE_MEM_HOME = root
    const [core, { createCapture }] = await Promise.all([import('./mem-runtime.mjs'), import('./mem-capture.mjs')])
    replay = createCapture(core, '').replay
  }
  function verifyAndReplay() {
    const v = maintenance.verify()
    if (v.status !== 'BAD' && v.status !== 'BUSY') replay?.()
    return verificationSummary(v)
  }
  return duringMaintenance(root, maintenanceFile, process.env.MEM_MAINTENANCE_INTERVAL_HOURS,
    interval => recordMaintenance(maintenance, maintenanceFile, interval, { verify: verifyAndReplay() }),
    replay && verifyAndReplay)
}

async function main() {
  if ((adapter !== null || format !== null) && (!arg('root') || !portableCaseFormat(adapter, format))) {
    throw new Error('账本格式需要显式 --root、唯一的适配器 ID 和 --format journal-v1')
  }
  if (has('case-index-sync') || has('case-index-rebuild')) {
    if (!arg('root')) throw new Error('案例索引维护需要显式 --root')
    const result = withMaintenanceLock(root, () => {
      if (has('case-index-rebuild') && createJournal(root).verify().status === 'BAD') return { state: 'stale' }
      return runCaseSync(caseSource(adapter ?? 'opencode', root, undefined, { format: format ?? undefined }), has('case-index-rebuild'))
    })
    console.log(JSON.stringify(result))
    if (result.state !== 'ready') process.exitCode = 1
    return
  }
  if (has('due')) return printMaintenance(await due())
  const verifyAndRecord = () => {
    const result = maintenance.verify()
    const last = readJson(maintenanceFile, {})
    atomicWrite(maintenanceFile, { ...last, lastRun: Date.now(), root, verify: verificationSummary(result) })
    return result
  }
  if (runMaintenanceCommand({ ...maintenance, verify: verifyAndRecord })) return
  console.log('用法: node mem-maintenance.mjs --root <记忆目录> [--due|--verify|--backup|--prune] [--apply] [--keep N] [--keep-days N] [--force]')
}

await main()
