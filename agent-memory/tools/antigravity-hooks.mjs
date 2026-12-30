#!/usr/bin/env node
// 安装 Antigravity 自动采集钩子。只改 ~/.gemini/config/hooks.json，不触碰记忆账本。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { replaceText, timestampedBackup } from '../../dsh-memory/lib/config-files.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '../..')
const HOOK_NAME = 'antigravity-memory'
const TOOL_MATCHER = 'write_file|edit_file|run_command|write_to_file|replace_file_content|multi_replace_file_content'

export function parseArgs(argv = process.argv.slice(2)) {
  const out = { dryRun: false, home: os.homedir(), repo: REPO, ledger: '' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run') out.dryRun = true
    else if (['--home', '--repo', '--ledger'].includes(arg)) {
      const value = argv[++i]
      if (!value || value.startsWith('-')) throw new Error(`${arg} 缺少参数值`)
      out[arg.slice(2)] = value
    } else if (arg === '--help' || arg === '-h') out.help = true
    else throw new Error(`未知安装参数 ${arg}`)
  }
  return out
}

export function planInstall({ home = os.homedir(), repo = REPO, ledger = '' } = {}) {
  const config = path.resolve(home, '.gemini', 'config', 'hooks.json')
  const entry = path.resolve(repo, 'agent-memory', 'tools', 'antigravity-hook.mjs')
  const memoryHome = path.resolve(ledger || path.join(home, '.agent-memory', 'antigravity'))
  const command = `node "${entry}" --ledger "${memoryHome}"`
  return {
    config,
    entry,
    memoryHome,
    hookName: HOOK_NAME,
    value: {
      PreInvocation: [{ type: 'command', command, timeout: 10 }],
      PreToolUse: [{ matcher: TOOL_MATCHER, hooks: [{ type: 'command', command, timeout: 10 }] }],
      PostToolUse: [{ matcher: TOOL_MATCHER, hooks: [{ type: 'command', command, timeout: 10 }] }],
      Stop: [{ type: 'command', command, timeout: 15 }],
    },
  }
}

function readConfig(file) {
  if (!fs.existsSync(file)) return {}
  let parsed
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } catch (error) {
    throw new Error(`Antigravity 钩子配置不是有效 JSON，已中止（没有覆盖）：${file} — ${error.message}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Antigravity 钩子配置不是对象，已中止（没有覆盖）：${file}`)
  }
  return parsed
}

export function prepareConfig(original, plan) {
  return { ...original, [plan.hookName]: plan.value }
}

export function install(plan, { dryRun = false } = {}) {
  const original = readConfig(plan.config)
  const next = prepareConfig(original, plan)
  const changed = JSON.stringify(original) !== JSON.stringify(next)
  if (dryRun || !changed) return { changed, dryRun, config: plan.config, hookName: plan.hookName }
  fs.mkdirSync(path.dirname(plan.config), { recursive: true })
  const backup = fs.existsSync(plan.config) ? timestampedBackup(plan.config) : null
  if (backup) fs.copyFileSync(plan.config, backup)
  replaceText(plan.config, JSON.stringify(next, null, 2) + '\n', '.tmp-' + process.pid)
  return { changed: true, config: plan.config, backup, hookName: plan.hookName, entry: plan.entry, memoryHome: plan.memoryHome }
}

function printHelp() {
  console.log(`Antigravity 记忆钩子安装器\n\n  node agent-memory/tools/antigravity-hooks.mjs [--dry-run]\n  --home <路径>    使用隔离 HOME，默认当前用户 HOME\n  --repo <路径>    仓库根目录，默认本仓库\n  --ledger <路径>  记忆账本目录，默认 <HOME>/.agent-memory/antigravity\n`)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = parseArgs()
  if (args.help) printHelp()
  else {
    const plan = planInstall(args)
    console.log(`${args.dryRun ? '[dry-run] ' : ''}登记 ${plan.hookName} → ${plan.entry}`)
    console.log(JSON.stringify(install(plan, { dryRun: args.dryRun }), null, 2))
  }
}
