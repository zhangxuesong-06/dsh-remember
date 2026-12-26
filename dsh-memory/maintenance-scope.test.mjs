import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Ledger } from './lib/store.mjs'
import { maintenanceArgs, maintenanceKey } from './index.js'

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

test('后台维护按账本去重，路径规范化后仍能区分工作区', () => {
  assert.equal(maintenanceKey('C:/memory/current'), maintenanceKey('C:/memory/current/'))
  assert.notEqual(maintenanceKey('C:/memory/current'), maintenanceKey('C:/memory/other'))
})

test('指定账本的维护只校验并快照该账本', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-maintenance-scope-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const selected = path.join(root, 'selected')
  const other = path.join(root, 'other')
  makeLedger(selected)
  makeLedger(other)
  const rootMaintenance = { lastRun: Date.now() }
  fs.writeFileSync(path.join(root, 'maintenance.json'), JSON.stringify(rootMaintenance), 'utf8')
  const rootLock = path.join(root, '.maintenance-lock')
  fs.mkdirSync(rootLock)
  fs.writeFileSync(path.join(rootLock, 'owner.json'), JSON.stringify({ pid: process.pid }), 'utf8')

  let result
  try {
    result = spawnSync(process.execPath, [
      path.join(repo, 'dsh-memory', 'tools', 'maintenance.mjs'), '--due', '--dir', selected,
    ], {
      cwd: repo,
      env: { ...process.env, DSH_MEMORY_HOME: root },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    })
  } finally {
    fs.rmSync(rootLock, { recursive: true, force: true })
  }
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const report = JSON.parse(result.stdout)
  assert.deepEqual(report.verify.map(row => path.resolve(row.dir)), [path.resolve(selected)])
  assert.ok(fs.existsSync(path.join(selected, 'snapshots')))
  assert.ok(fs.existsSync(path.join(selected, 'maintenance.json')))
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'maintenance.json'), 'utf8')), rootMaintenance)
  assert.equal(fs.existsSync(path.join(other, 'snapshots')), false)

  const otherRun = spawnSync(process.execPath, [
    path.join(repo, 'dsh-memory', 'tools', 'maintenance.mjs'), '--due', '--dir', other,
  ], {
    cwd: repo,
    env: { ...process.env, DSH_MEMORY_HOME: root },
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(otherRun.status, 0, otherRun.stderr || otherRun.stdout)
  assert.equal(JSON.parse(otherRun.stdout).verify[0].dir, other)
  assert.ok(fs.existsSync(path.join(other, 'maintenance.json')))
  assert.ok(fs.existsSync(path.join(other, 'snapshots')))
})
