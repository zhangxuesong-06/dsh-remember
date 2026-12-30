// 安装/更新 WorkBuddy 的 self-memory skill，并把 PostToolUse 挂上。
// 只改 hooks 里和 self-memory 有关的条目；其它设置原样保留，改前备份 settings.json。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { caseReaders, copyPackageFiles, replacePackage } from '../agent-memory/tools/build-package.mjs'
import { replaceText, timestampedBackup } from '../dsh-memory/lib/config-files.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const home = os.homedir()
const defaultSkillDir = path.join(home, '.workbuddy', 'skills', 'self-memory')
const linked = fs.lstatSync(defaultSkillDir, { throwIfNoEntry: false })
const skillDir = linked?.isSymbolicLink() ? fs.realpathSync.native(defaultSkillDir) : defaultSkillDir
if (linked?.isSymbolicLink()) {
  const expected = path.join(fs.realpathSync.native(home), '.config', 'magpie', 'library', 'skills', 'self-memory')
  if (path.relative(expected, skillDir)) throw new Error('非预期的 self-memory 链接目标 ' + skillDir)
}
const binDir = path.join(skillDir, 'bin')
const settingsPath = path.join(home, '.workbuddy', 'settings.json')

const files = [
  ['../tools/mem-artifacts.mjs', 'bin/artifact-files.mjs'],
  ['../tools/mem-journal-files.mjs', 'bin/mem-journal-files.mjs'],
  ...[...caseReaders, 'evidence-files', 'mem-recall', 'cli-read', 'episode-segments', 'ledger-records',
    'maintenance-files', 'memory-regression', 'memory-text', 'retrieve', 'signal']
    .map(name => [`../dsh-memory/lib/${name}.mjs`, `bin/${name}.mjs`]),
  'bin/mem-evidence.mjs', 'bin/mem-maintenance.mjs', 'bin/mem-index.mjs', 'bin/mem.mjs', 'SKILL.md',
]

const original = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '') : null
const settings = JSON.parse(original ?? '{}')
if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('settings.json 必须是对象')

replacePackage(skillDir, staging => {
  const worker = path.join(binDir, 'memory-case-index.mjs.main.mjs')
  copyPackageFiles(staging, here, files, { fromRepo: process.argv.includes('--from-repo') })
  if (fs.existsSync(skillDir)) fs.cpSync(skillDir, staging, {
    recursive: true, force: false, verbatimSymlinks: true,
    filter(file) {
      const old = fs.lstatSync(file)
      if (file === worker && old.isFile() && fs.readFileSync(file, 'utf8').startsWith('// agent-memory --from-repo\n')) return false
      const next = fs.lstatSync(path.join(staging, path.relative(skillDir, file)), { throwIfNoEntry: false })
      if (!next || (next.isDirectory() && old.isDirectory())) return true
      if (next.isFile() && old.isFile() && file !== worker) return false
      throw new Error('已有自定义文件或目录，无法替换 ' + file)
    },
  })
})
console.log('已安装 ' + skillDir)
if (original === null) {
  console.log('找不到 ' + settingsPath + '；脚本已装好，但 hook 需要手动挂。')
  process.exit(0)
}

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

upsert('SessionStart', { matcher: '^compact$' })
upsert('UserPromptSubmit')
upsert('PreToolUse', { matcher: TOOLS })
upsert('PostToolUse', { matcher: TOOLS, timeout: 20 })
upsert('PostToolUseFailure', { matcher: TOOLS, timeout: 20 })
upsert('Stop')
upsert('SubagentStop', { timeout: 20 })
const next = JSON.stringify(settings, null, 2)
if (next !== original) {
  const backup = timestampedBackup(settingsPath)
  fs.copyFileSync(settingsPath, backup)
  console.log('备份 ' + backup)
  replaceText(settingsPath, next)
}
console.log('捕获工具：' + TOOLS)
console.log('重开一次 WorkBuddy 让新 hook 生效。')
