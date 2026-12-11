// 安装/更新 WorkBuddy 的 self-memory skill，并把 PostToolUse 挂上。
// 只改 hooks 里和 self-memory 有关的条目；其它设置原样保留，改前备份 settings.json。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const home = os.homedir()
const skillDir = path.join(home, '.workbuddy', 'skills', 'self-memory')
const binDir = path.join(skillDir, 'bin')
const settingsPath = path.join(home, '.workbuddy', 'settings.json')

fs.mkdirSync(binDir, { recursive: true })
for (const [from, to] of [
  [path.join(here, '../dsh-memory/lib/evidence-files.mjs'), path.join(binDir, 'evidence-files.mjs')],
  [path.join(here, '../dsh-memory/lib/mem-recall.mjs'), path.join(binDir, 'mem-recall.mjs')],
  ...['memory-cards.mjs', 'memory-case-index.mjs', 'memory-case-tools.mjs', 'memory-method-recall.mjs', 'tokenize.mjs'].map(name =>
    [path.join(here, '../dsh-memory/lib', name), path.join(binDir, name)]),
  [path.join(here, 'bin', 'mem-evidence.mjs'), path.join(binDir, 'mem-evidence.mjs')],
  [path.join(here, 'bin', 'mem-maintenance.mjs'), path.join(binDir, 'mem-maintenance.mjs')],
  [path.join(here, 'bin', 'mem-index.mjs'), path.join(binDir, 'mem-index.mjs')],
  [path.join(here, 'bin', 'mem.mjs'), path.join(binDir, 'mem.mjs')],
  [path.join(here, 'SKILL.md'), path.join(skillDir, 'SKILL.md')],
]) {
  fs.copyFileSync(from, to)
  console.log('复制 ' + to)
}

if (!fs.existsSync(settingsPath)) {
  console.log('找不到 ' + settingsPath + '；脚本已装好，但 hook 需要手动挂。')
  process.exit(0)
}

const original = fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '')
let settings
try { settings = JSON.parse(original) } catch (error) {
  console.error('settings.json 不是合法 JSON，未改动：' + error.message)
  process.exit(1)
}

const backup = settingsPath + '.bak-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
fs.writeFileSync(backup, original, 'utf8')
console.log('备份 ' + backup)

settings.hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {}
const command = 'node "' + path.join(binDir, 'mem.mjs').replace(/\\/g, '/') + '" hook 2>/dev/null || true'
const isSelf = (hook) => /(?:^|[/\\])self-memory[/\\]bin[/\\]mem\.mjs(?=["'\s]|$)/.test(String(hook?.command || ''))

// 覆盖式注册：每次安装都按当前清单重写和 self-memory 有关的条目，
// 这样工具范围（matcher）升级才真的能生效；别人的 hook 一个不动。
function upsert(event, { matcher = null, timeout = 10 } = {}) {
  const list = (Array.isArray(settings.hooks[event]) ? settings.hooks[event] : [])
    .map(group => ({ ...group, hooks: (group.hooks || []).filter(hook => !isSelf(hook)) }))
    .filter(group => group.hooks.length)
  const group = { hooks: [{ type: 'command', command, timeout }] }
  if (matcher) group.matcher = matcher
  list.push(group)
  settings.hooks[event] = list
}

// 记录范围：写/改/跑之外，读和查也算「当时看到过什么」，子智能体（Task/Agent）与网络取回也要留证据。
// 轻工具（Read/Grep/Glob…）的全文在运行时按策略截断，不会把大文件塞进证据库。
const TOOLS = 'Bash|Write|Edit|MultiEdit|NotebookEdit|PowerShell|Read|Grep|Glob|Task|Agent|WebFetch|WebSearch'

const registered = []
upsert('SessionStart', { matcher: '^compact$' })
upsert('UserPromptSubmit')
upsert('PreToolUse', { matcher: TOOLS })
upsert('PostToolUse', { matcher: TOOLS, timeout: 20 })
upsert('Stop')
upsert('SubagentStop', { timeout: 20 })
registered.push('SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop')

const tmp = settingsPath + '.tmp'
fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf8')
fs.renameSync(tmp, settingsPath)
console.log('已注册 hook：' + registered.join(', '))
console.log('捕获工具：' + TOOLS)
console.log('重开一次 WorkBuddy 让新 hook 生效。')
