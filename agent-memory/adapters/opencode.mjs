// OpenCode 适配器：请求边界钩子，context 只改发出副本。
import path from 'node:path'
import { canBundle } from '../tools/build-package.mjs'

export const meta = {
  id: 'opencode',
  label: 'OpenCode',
  packageDir: 'plugin/self-memory',
  capabilities: ['session.hook', 'tool.transform', 'context.copy'],
  entry: 'plugin/self-memory/index.js',
}

export function plan({ repoRoot, home, fromRepo = false }) {
  const adapter = path.join(repoRoot, meta.packageDir)
  const bundled = canBundle && !fromRepo
  const installed = path.join(home, '.config', 'agent-memory', meta.packageDir).replaceAll('\\', '/')
  return {
    harness: meta.id,
    adapter,
    action: 'update-opencode-config',
    config: path.join(home, '.config', 'opencode', 'opencode.json'),
    installed,
    pluginPath: bundled ? installed : adapter.replaceAll('\\', '/'),
    note: bundled ? '构建独立包并更新 opencode.json 的插件路径。' : '在 opencode.json 登记源码路径。',
    verify: ['node', 'tools/mem.mjs', 'health'],
  }
}
