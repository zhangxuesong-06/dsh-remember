// DSH 适配器：常驻 session/event，按工作区/线隔离。
import os from 'node:os'
import path from 'node:path'

export const meta = {
  id: 'dsh',
  label: 'DeepSeek Harness',
  packageDir: 'dsh-memory',
  capabilities: ['session.event', 'systemPrompt.section', 'tools.register'],
  entry: 'dsh-memory/index.js',
}

export function plan({ repoRoot, home = os.homedir(), workspace = '', profile = 'desktop' }) {
  if (!['desktop', 'web'].includes(profile)) throw new Error(`未知 DSH profile: ${profile}（可选 desktop / web）`)
  const root = path.resolve(process.env.DSH_HOME || path.join(home, '.dsh'))
  const adapter = path.join(repoRoot, meta.packageDir)
  return {
    harness: meta.id,
    adapter,
    command: ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(adapter, 'install.ps1'),
      '-Profile', profile,
      ...(workspace ? ['-Workspace', workspace] : [])],
    cwd: adapter,
    note: `更新 ${path.join(root, 'profiles', 'node_modules', 'dsh-memory')}，注册到 ${profile} profile，保留已有记忆配置。装完要重启 DSH。`,
    verify: ['node', path.join(root, 'profiles', 'node_modules', 'dsh-memory', 'cli.mjs'), 'health', '<工作区>'],
  }
}
