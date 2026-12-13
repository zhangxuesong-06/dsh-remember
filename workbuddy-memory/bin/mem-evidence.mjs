import os from 'node:os'
import path from 'node:path'
export { artifactPaths, atomicWrite, createIntegrity, putBlob, readBlob, scan, sha256, snapshot, verifyBlobs } from './evidence-files.mjs'

// 库根：一处定义，hook / CLI / 维护进程都走这里，避免"写一份、备份另一份"。
// 只有显式 WORKBUDDY_MEM_HOME 才改道；否则固定共享根，不猜、不回落旧目录。
export function resolveRoot(env = process.env) {
  if (env.WORKBUDDY_MEM_HOME) return path.resolve(env.WORKBUDDY_MEM_HOME)
  return path.join(os.homedir(), '.agent-memory', 'workbuddy')
}
