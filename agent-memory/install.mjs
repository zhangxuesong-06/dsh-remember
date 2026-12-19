#!/usr/bin/env node
// 通用安装器：先识别，再选择 adapter，最后调用对应后端的安装脚本。
//
// 用法：
//   node agent-memory/install.mjs --dry-run
//   node agent-memory/install.mjs --harness dsh --workspace "D:\deepseek harness"
//   node agent-memory/install.mjs --harness opencode
//   node agent-memory/install.mjs --harness workbuddy
//
// 默认 auto：只自动选“已经装过记忆”的那一个；多个就要求显式指定，绝不猜。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { detectHarnesses, chooseHarness, HARNESSES } from './detect.mjs'
import { ADAPTERS } from './adapters/index.mjs'
import { buildPackage } from './tools/build-package.mjs'
import { replaceText, timestampedBackup } from '../dsh-memory/lib/config-files.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')

export function parseArgs(argv = process.argv.slice(2)) {
  const out = { harness: 'auto', workspace: '', profile: 'desktop', dryRun: false, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (['--harness', '--workspace', '--profile'].includes(a)) {
      const value = argv[++i]
      if (!value || value.startsWith('-')) throw new Error(a + ' 缺少参数值')
      out[a.slice(2)] = value
    } else if (a === '--dry-run') out.dryRun = true
    else if (a === '--from-repo') out.fromRepo = true
    else if (a === '--json') out.json = true
    else if (a === '--help' || a === '-h') out.help = true
    else throw new Error('未知安装参数 ' + a)
  }
  return out
}

export function planInstall(harness, { home = os.homedir(), repoRoot = REPO, workspace = '', profile = 'desktop', fromRepo = false } = {}) {
  const adapter = ADAPTERS[harness.id]
  if (!adapter) throw new Error('未知 harness: ' + harness.id)
  const plan = adapter.plan({ home, repoRoot, workspace, profile, fromRepo })
  if (fromRepo) {
    plan.fromRepo = true
    plan.note += ` 开发模式，运行时直接加载受信任的仓库 ${repoRoot}。修改代码会影响下一次加载。`
    if (plan.command) plan.command.push(harness.id === 'dsh' ? '-FromRepo' : '--from-repo')
  }
  return plan
}

function updateOpencodeConfig(plan) {
  const file = plan.config
  if (!fs.existsSync(file)) throw new Error('找不到 ' + file + '；先启动一次 OpenCode。')
  const original = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  let json
  try { json = JSON.parse(original) } catch {
    throw new Error(file + ' 不是纯 JSON（可能是 JSONC）；请手动把 ' + plan.pluginPath + ' 加进 plugins。')
  }
  json.plugins = Array.isArray(json.plugins) ? json.plugins : []
  const refersTo = (plugin, dir) => typeof plugin === 'string' && path.isAbsolute(plugin) && !path.relative(dir, plugin)
  if (plan.installed === plan.pluginPath) buildPackage('opencode', plan.installed)
  else if (!plan.fromRepo && json.plugins.some(p => refersTo(p, plan.installed))) {
    throw new Error('已有独立包。请先安装 agent-memory 的构建依赖再升级。')
  }
  const updated = []
  for (const plugin of json.plugins) {
    if (!refersTo(plugin, plan.adapter) && !refersTo(plugin, plan.installed)) updated.push(plugin)
    else if (!updated.includes(plan.pluginPath)) updated.push(plan.pluginPath)
  }
  if (!updated.includes(plan.pluginPath)) updated.push(plan.pluginPath)
  if (JSON.stringify(updated) === JSON.stringify(json.plugins)) return { changed: false, file }
  const backup = timestampedBackup(file)
  fs.copyFileSync(file, backup)
  json.plugins = updated
  replaceText(file, JSON.stringify(json, null, 2), '.tmp')
  return { changed: true, file, backup }
}

export function execute(plan, { dryRun = false } = {}) {
  if (dryRun) return { dryRun: true, plan }
  if (plan.action === 'update-opencode-config') return updateOpencodeConfig(plan)
  const [cmd, ...args] = plan.command
  const r = spawnSync(cmd, args, { cwd: plan.cwd, stdio: 'inherit', windowsHide: true })
  if (r.error) throw r.error
  if (r.status !== 0) throw new Error(`${plan.harness} 安装失败（exit ${r.status}）`)
  return { ok: true, harness: plan.harness }
}

function printHelp() {
  console.log(`agent-memory 通用安装器

  node agent-memory/install.mjs --dry-run
  node agent-memory/install.mjs --harness dsh --workspace "D:\\deepseek harness"
  node agent-memory/install.mjs --harness opencode
  node agent-memory/install.mjs --harness workbuddy
  node agent-memory/install.mjs --harness zcode
  node agent-memory/install.mjs --harness codex

  --harness auto|${HARNESSES.join('|')}   默认 auto：只自动选已装过记忆的那个
  --workspace <路径>                       DSH 首次安装时写入的工作区
  --profile desktop|web                    DSH 注册目标，默认 desktop
  --dry-run                                只打印计划，不写任何文件
  --from-repo                              开发模式，直接加载本仓库代码
  --json                                   用 JSON 输出识别结果
`)
}

function main() {
  const args = parseArgs()
  if (args.help) { printHelp(); return }
  const candidates = detectHarnesses({ home: os.homedir(), repoRoot: REPO, codexHome: process.env.CODEX_HOME, dshHome: process.env.DSH_HOME || '' })
  const choice = chooseHarness(candidates, args.harness)

  if (args.json) {
    console.log(JSON.stringify({ candidates, choice, args }, null, 2))
    // JSON 是识别结果，不是安装失败；让调用方按 choice.ok 自行判断。
    return
  }

  if (!choice.ok) {
    console.error(choice.reason)
    for (const c of choice.candidates || candidates) {
      console.error(`  ${c.id.padEnd(10)} ${c.installed ? '已装记忆' : '仅检测到软件'}  ${c.markers[0] || ''}`)
    }
    console.error(`\n用 --harness ${HARNESSES.join('|')} 明确指定。`)
    // 识别结果不是安装失败：dry-run / json 是给人或模型看的，退出码保持 0。
    if (!args.dryRun && !args.json) process.exitCode = 2
    return
  }

  const plan = planInstall(choice.harness, args)
  console.log(`识别：${choice.harness.label}（${choice.harness.id}）`)
  console.log(`适配器：${plan.adapter}`)
  console.log(`动作：${plan.note}`)
  if (args.dryRun) {
    console.log('[dry-run] 没有写任何文件。')
    return
  }
  const result = execute(plan, { dryRun: false })
  console.log(JSON.stringify(result))
  console.log('下一步：重启对应的 harness，然后跑 health / verify。')
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main()
