// 每条会话的跨进程状态：钩子一次一进程，锚指纹、已展示过的段、沉默闸计数得落盘。
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { SESSIONS, diag } from './config.mjs'
import { readJson, replaceText } from './config-files.mjs'

const EMPTY = { titleWritten: false, shownIds: [], idleTurns: 0, lastCue: '', compacted: false }

function safeSid(sid) {
  return String(sid || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
}

export function sessPath(sid) {
  return join(SESSIONS, safeSid(sid) + '.json')
}

export function loadSession(sid) {
  try {
    const value = readJson(sessPath(sid))
    if (value && typeof value === 'object') return { ...EMPTY, ...value }
  } catch {}
  return { ...EMPTY, shownIds: [] }
}

export function saveSession(sid, state) {
  try {
    mkdirSync(SESSIONS, { recursive: true })
    replaceText(sessPath(sid), JSON.stringify({ ...EMPTY, ...state }))
    return true
  } catch (e) { diag('sessions 写失败：' + (e && e.message)); return false }
}
