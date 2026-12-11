// 工具调用的前后配对。
//
// ZCode 的 PreToolUse 和 PostToolUse 是两次独立进程，进程内的 Map 记不住任何事，
// 所以「调用前文件长什么样」必须落盘。键用 session + tool_use_id；6 小时后当废件清掉
// （用户中途关了会话、钩子崩了，都会留下只有 pre 没有 post 的条目）。
import { HOME, PENDING, diag } from './config.mjs'
import { replaceText } from './config-files.mjs'
import { createPendingStore, pendingKey } from './evidence-files.mjs'

export { pendingKey as keyOf }
export const { read: readPending, write: writePending } = createPendingStore(HOME, PENDING, replaceText,
  error => diag('pending 写失败：' + (error && error.message)))

export function putPending(sid, callId, value) {
  const map = readPending()
  map[pendingKey(sid, callId)] = { ...value, ts: Date.now() }
  return writePending(map)
}

export function takePending(sid, callId) {
  const map = readPending()
  const key = pendingKey(sid, callId)
  const value = map[key] || null
  if (value) { delete map[key]; writePending(map) }
  return value
}
