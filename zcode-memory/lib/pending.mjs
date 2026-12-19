// 工具调用的前后配对。
//
// ZCode 的 PreToolUse 和 PostToolUse 是两次独立进程，进程内的 Map 记不住任何事，
// 所以「调用前文件长什么样」必须落盘。键用 session + tool_use_id；6 小时后当废件清掉
// （用户中途关了会话、钩子崩了，都会留下只有 pre 没有 post 的条目）。
import { HOME, PENDING, diag } from './config.mjs'
import { replaceText } from './config-files.mjs'
import { createPendingStore, pendingKey } from './evidence-files.mjs'

export { pendingKey as keyOf }
const store = createPendingStore(HOME, PENDING, replaceText,
  error => diag('pending 写失败：' + (error && error.message)))
export const { read: readPending, write: writePending } = store

export function putPending(sid, callId, value) {
  return store.put(pendingKey(sid, callId), value)
}

export function takePending(sid, callId, expected) {
  const key = pendingKey(sid, callId)
  const entry = expected ?? store.get(key)
  return entry && store.take(key, entry)
}
