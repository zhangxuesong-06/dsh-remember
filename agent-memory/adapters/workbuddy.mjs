// WorkBuddy 适配器：每次 hook 起独立进程，前后配对必须落盘。
import path from 'node:path'

export const meta = {
  id: 'workbuddy',
  label: 'WorkBuddy',
  packageDir: 'workbuddy-memory',
  capabilities: ['hook.stdin', 'hook.process', 'pending.file'],
  entry: 'workbuddy-memory/bin/mem.mjs',
}

export function plan({ repoRoot }) {
  const adapter = path.join(repoRoot, meta.packageDir)
  return {
    harness: meta.id,
    adapter,
    command: [process.execPath, path.join(adapter, 'install.mjs')],
    cwd: adapter,
    note: '复制脚本并挂 hook；settings.json 改前备份。装完要重开 WorkBuddy。',
    verify: ['node', '~/.workbuddy/skills/self-memory/bin/mem.mjs', 'health'],
  }
}
