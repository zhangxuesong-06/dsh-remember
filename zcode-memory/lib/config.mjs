// 配置与目录。
//
// 与 dsh-memory 最大的不同：这里没有「一个工作区一条身份线」。
// 只有一个用户，换文件夹不该失忆——所以整个 ZCode 共用一条流，
// 工作区（ws）只是记录上的标签，用于展示和按需过滤，不切库。
//
// 数据根优先级：ZCODE_MEM_HOME > 已存在的共享库 ~/.agent-memory/zcode > ~/.zcode/memory
import { existsSync } from 'node:fs'
import { createConfigFiles, normPath, recallDefaults } from './config-files.mjs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

const HOME_DIR = homedir()
export const SHARED_ROOT = join(HOME_DIR, '.agent-memory', 'zcode')
export const LEGACY_ROOT = join(HOME_DIR, '.zcode', 'memory')

function memoryHome() {
  if (process.env.ZCODE_MEM_HOME) return process.env.ZCODE_MEM_HOME
  return existsSync(SHARED_ROOT) ? SHARED_ROOT : LEGACY_ROOT
}

export const HOME = memoryHome()
export const CFG_PATH = join(HOME, 'config.json')
export const CFG_BAK = join(HOME, 'config.json.bak')
export const DIAG = join(HOME, 'diag.log')
export const STREAM = join(HOME, 'stream.jsonl')
export const MARKS = join(HOME, 'marks.jsonl')
export const PENDING = join(HOME, 'pending.json')
export const SESSIONS = join(HOME, 'sessions')

export const DEFAULT_CFG = {
  enabled: true,
  // 钩子里的总开关：false 时只写用户/助手原话，不记工具。
  capture: true,
  // 空数组 = 所有工作区都记。写路径则是白名单（按规范化路径相等判断）。
  workspaces: [],
  // 子串排除：临时目录、node_modules、.git 之类，命中就不记。
  exclude: ['\\appdata\\local\\temp\\', '\\node_modules\\', '\\.git\\'],
  ...recallDefaults,
  // 写入前把明显的密钥抹掉。默认关：这个库的立身之本是原话。
  redact: false,
  // 单个文件快照上限（字节）。超了只记状态，不存内容。
  maxBlobBytes: 2 * 1024 * 1024,
  // 流超过这个大小，钩子里就不再建索引做预激活，只给最近段标题。
  hookBudgetBytes: 5 * 1024 * 1024,
}

export { normPath }

export const { load, save: saveCfg, diag } = createConfigFiles(HOME, DEFAULT_CFG, {
  badConfig: '配置读不出来（格式坏了）：这次用上一份好的；没有写盘，把文件改好就自动恢复。',
})

export function loadCfg() {
  return load()
}

// ws 存规范化后的完整路径：只存末段目录名会撞车（记忆、work、src 到处都有）。
export function wsOf(cwd) {
  return normPath(cwd || process.cwd())
}

export function wsNameOf(cwd) {
  const full = String(cwd || process.cwd()).replace(/[\\/]+$/, '')
  return basename(full.replace(/\//g, '\\')) || full || 'root'
}

export function inScope(cfg, cwd) {
  const ws = wsOf(cwd)
  if (Array.isArray(cfg.workspaces) && cfg.workspaces.length) {
    const allow = cfg.workspaces.map(normPath)
    if (!allow.includes(ws)) return false
  }
  for (const bad of cfg.exclude || []) {
    if (!bad) continue
    if (ws.includes(normPath(bad))) return false
  }
  return true
}


// 只抹最常见的几种，宁可漏也不误伤原话之外的结构。
export function redact(text) {
  return String(text)
    .replace(/sk-[A-Za-z0-9_-]{20,}/g, 'sk-[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{20,}/gi, 'Bearer [REDACTED]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[PRIVATE KEY REDACTED]')
}
