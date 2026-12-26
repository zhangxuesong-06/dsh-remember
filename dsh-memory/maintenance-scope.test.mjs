import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Ledger } from './lib/store.mjs'
import { maintenanceArgs } from './index.js'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeLedger(dir) {
  const ledger = new Ledger(dir, {}).open()
  ledger.close()
}

test('后台维护参数携带当前账本，避免扫描共享根下的其他账本', () => {
  const script = path.join(repo, 'dsh-memory', 'tools', 'maintenance.mjs')
  const dir = path.join('C:', 'memory', 'current')
  assert.deepEqual(maintenanceArgs(script, dir), [script, '--due', '--dir', dir])
  assert.deepEqual(maintenanceArgs(script), [script, '--due'])
})

test('指定账本的维护只校验并快照该账本', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-maintenance-scope-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const selected = path.join(root, 'selected')
  const other = path.join(root, 'other')
  makeLedger(selected)
  makeLedger(other)

  const result = spawnSync(process.execPath, [
    path.join(repo, 'dsh-memory', 'tools', 'maintenance.mjs'), '--due', '--dir', selected,
  ], {
    cwd: repo,
    env: { ...process.env, DSH_MEMORY_HOME: root, DSH_MAINTENANCE_INTERVAL_HOURS: '0' },
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const report = JSON.parse(result.stdout)
  assert.deepEqual(report.verify.map(row => path.resolve(row.dir)), [path.resolve(selected)])
  assert.ok(fs.existsSync(path.join(selected, 'snapshots')))
  assert.equal(fs.existsSync(path.join(other, 'snapshots')), false)
})
