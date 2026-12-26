import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { install, parseArgs, planInstall, prepareConfig } from './tools/antigravity-mcp.mjs'

test('Antigravity MCP 安装器保留其他服务器并幂等写入', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-mcp-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const config = path.join(home, '.gemini', 'config', 'mcp_config.json')
  fs.mkdirSync(path.dirname(config), { recursive: true })
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { other: { command: 'other' } }, keep: true }))
  const plan = planInstall({ home, repo: 'C:/repo', ledger: path.join(home, 'ledger') })
  const first = install(plan)
  assert.equal(first.changed, true)
  assert.ok(first.backup && fs.existsSync(first.backup))
  const actual = JSON.parse(fs.readFileSync(config, 'utf8'))
  assert.deepEqual(actual.mcpServers.other, { command: 'other' })
  assert.equal(actual.keep, true)
  assert.equal(actual.mcpServers['antigravity-memory'].args[0], path.resolve('C:/repo/zcode-memory/bin/mcp.mjs'))
  assert.equal(actual.mcpServers['antigravity-memory'].env.ZCODE_MEM_HOME, path.resolve(home, 'ledger'))
  assert.equal(install(plan).changed, false)
})

test('Antigravity MCP 安装器 dry-run 和坏配置都不覆盖文件', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-mcp-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const plan = planInstall({ home, repo: 'C:/repo' })
  const dry = install(plan, { dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.changed, true)
  assert.equal(fs.existsSync(plan.config), false)
  fs.mkdirSync(path.dirname(plan.config), { recursive: true })
  fs.writeFileSync(plan.config, '{broken')
  assert.throws(() => install(plan), /不是有效 JSON/)
  assert.equal(fs.readFileSync(plan.config, 'utf8'), '{broken')
  assert.equal(parseArgs(['--home', home, '--dry-run']).home, home)
  assert.deepEqual(Object.keys(prepareConfig({}, plan).mcpServers), ['antigravity-memory'])
})
