import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundleEntries, canBundle, caseReaders, copyPackageFiles, replacePackage } from '../agent-memory/tools/build-package.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.dirname(here)
const defaultMarketplace = path.join(here, 'local-marketplace')
const pluginName = 'codex-memory'
const marketplaceName = 'local-agent-memory'
const metadata = [
  ['codex-memory/.codex-plugin/plugin.json', '.codex-plugin/plugin.json'],
  ['codex-memory/hooks/hooks.json', 'hooks/hooks.json'],
  ['codex-memory/skills/codex-memory/SKILL.md', 'skills/codex-memory/SKILL.md'],
]
const files = [
  'codex-memory/hook.mjs',
  'codex-memory/capture.mjs',
  'agent-memory/recall.mjs',
  'agent-memory/repo.mjs',
  ...caseReaders.map(name => `dsh-memory/lib/${name}.mjs`),
  'tools/mem-tokenize.mjs',
  ['dsh-memory/lib/mem-recall.mjs', 'tools/mem-recall.mjs'],
  'tools/mem-journal-write.mjs',
  'tools/mem-journal-files.mjs',
  'dsh-memory/lib/mem-journal-files.mjs',
]

// Codex dispatches these events directly over stdio, without a shell per invocation.
function useStdio(dir, hooks, python, tests) {
  if (python !== undefined && (!path.isAbsolute(python) || !fs.statSync(python, { throwIfNoEntry: false })?.isFile())) {
    throw new Error('Expected an absolute path to a Python 3 interpreter')
  }
  const server = 'codex_memory_events'
  const args = python ? ['-ISBu', '-X', 'utf8', 'codex-memory/stdio.py', process.execPath] : ['codex-memory/stdio.mjs']
  if (tests) args.push('--test-evidence')
  const config = {
    command: python ?? process.execPath, cwd: '.', args,
    env_vars: ['CODEX_HOME', 'CODEX_MEMORY_HOME', 'AGENT_MEMORY_HOME', 'MEMORY_CASE_RECALL',
      'MEMORY_CASE_SOURCES', 'MEMORY_CASE_RESTORE', 'MEMORY_DISABLE_MAINTENANCE'],
  }
  if (python) copyPackageFiles(dir, repo, ['codex-memory/stdio.py'])
  const probe = spawnSync(config.command, config.args, {
    cwd: dir, input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n', encoding: 'utf8', windowsHide: true, timeout: 5000,
  })
  if (probe.status !== 0 || !/"result":\s*\{\}/.test(probe.stdout)) {
    throw new Error(`${python ? 'Python 3' : 'Node'} failed to start the Codex stdio hook`)
  }
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { [server]: config } }))
  const file = path.join(dir, '.codex-plugin/plugin.json')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), mcpServers: './.mcp.json' }))
  for (const [name, [rule]] of Object.entries(hooks)) {
    const fields = ['hook_event_name', 'session_id', 'turn_id', 'cwd']
    if (name === 'UserPromptSubmit') fields.push('prompt')
    else if (name === 'Stop') fields.push('last_assistant_message')
    else fields.push('tool_use_id', 'tool_name', 'tool_input')
    if (name === 'PostToolUse') fields.push('tool_response')
    if (tests && name !== 'UserPromptSubmit') fields.push('transcript_path')
    const input = Object.fromEntries(fields.map(key => [key, '${' + key + '}']))
    rule.hooks = [{ type: 'mcp_tool', server, tool: 'capture', input, timeout: 15 }]
  }
}

export function buildMarketplace(root = defaultMarketplace, { testEvidence = false, hookPython, nodeStdio = false, fromRepo = false } = {}) {
  if (nodeStdio && hookPython !== undefined) throw new Error('Choose one Codex stdio runtime')
  const stdio = nodeStdio || hookPython !== undefined
  const plugin = path.join(root, 'plugins', pluginName)
  const installed = fs.lstatSync(plugin, { throwIfNoEntry: false })
  if (installed?.isDirectory() && fs.readdirSync(plugin).length) {
    const marker = path.join(plugin, '.codex-plugin', 'plugin.json')
    if (!fs.existsSync(marker) || JSON.parse(fs.readFileSync(marker, 'utf8')).name !== pluginName) {
      throw new Error(`Package output would replace an unrelated directory: ${plugin}`)
    }
  }
  replacePackage(plugin, staging => {
    copyPackageFiles(staging, repo, metadata)
    const entries = [
      'codex-memory/hook.mjs', 'agent-memory/recall.mjs',
      'dsh-memory/lib/memory-method-recall.mjs', 'dsh-memory/lib/memory-case-index.mjs',
    ]
    if (nodeStdio) entries.push('codex-memory/stdio.mjs')
    if (fromRepo) copyPackageFiles(staging, repo, entries, { fromRepo })
    else if (canBundle) {
      bundleEntries(staging, entries, testEvidence ? [] : ['./regression.mjs'])
    } else {
      copyPackageFiles(staging, repo, files)
      if (nodeStdio) copyPackageFiles(staging, repo, ['codex-memory/stdio.mjs'])
      if (testEvidence) copyPackageFiles(staging, repo, ['codex-memory/regression.mjs', 'dsh-memory/lib/memory-regression.mjs'])
    }
    const file = path.join(staging, 'hooks/hooks.json')
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
    const { hooks } = manifest
    if (testEvidence) {
      if (!stdio) for (const event of ['PostToolUse', 'Stop']) {
        const command = hooks[event][0].hooks[0]
        command.command += ' --test-evidence'
        command.commandWindows += ' --test-evidence'
      }
      hooks.PreToolUse = [{ ...hooks.PostToolUse[0], matcher: '^Bash$' }]
    }
    if (stdio) useStdio(staging, hooks, hookPython, testEvidence)
    fs.writeFileSync(file, JSON.stringify(manifest))
  })
  const manifest = path.join(root, '.agents', 'plugins', 'marketplace.json')
  fs.mkdirSync(path.dirname(manifest), { recursive: true })
  fs.writeFileSync(manifest, JSON.stringify({
    name: marketplaceName,
    plugins: [{
      name: pluginName,
      source: { source: 'local', path: `./plugins/${pluginName}` },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    }],
  }, null, 2) + '\n')
  return root
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const stdio = args.find(arg => arg === '--stdio-hooks' || arg.startsWith('--stdio-hooks='))
  if (args.some(arg => !['--package-only', '--test-evidence', '--from-repo', stdio].includes(arg))) {
    console.error('Usage: node codex-memory/install.mjs [--package-only] [--test-evidence] [--from-repo] [--stdio-hooks[=<absolute-python-path>]]')
    process.exit(2)
  }
  const root = buildMarketplace(defaultMarketplace, {
    testEvidence: args.includes('--test-evidence'), fromRepo: args.includes('--from-repo'),
    nodeStdio: stdio === '--stdio-hooks', hookPython: stdio?.includes('=') ? stdio.slice('--stdio-hooks='.length) : undefined,
  })
  if (args.includes('--package-only')) {
    console.log(root)
  } else {
    for (const command of [['marketplace', 'add', root], ['add', `${pluginName}@${marketplaceName}`]]) {
      const result = spawnSync('codex', ['plugin', ...command], { stdio: 'inherit', windowsHide: true })
      if (result.error || result.status !== 0) {
        console.error(result.error?.message || `codex plugin ${command[0]} failed (${result.status})`)
        process.exit(result.status || 1)
      }
    }
  }
}
