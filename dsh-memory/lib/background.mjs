import { spawn } from 'node:child_process'
import { basename } from 'node:path'

export function nodeRuntime(fallback) {
  return /^node(\.exe)?$/i.test(basename(process.execPath)) ? process.execPath : process.env[fallback] || 'node'
}

export function spawnBackground(executable, args, error) {
  const child = spawn(executable, args, { detached: true, stdio: 'ignore', windowsHide: true })
  child.on('error', error)
  child.unref()
  return child
}

export function runBackground(executable, args, log, label) {
  try {
    const child = spawnBackground(executable, args, error => log(label + '进程失败：' + error.message))
    child.on('exit', code => { if (code) log(label + '进程退出：' + code) })
  } catch (error) { log(label + '启动失败：' + error.message) }
}
