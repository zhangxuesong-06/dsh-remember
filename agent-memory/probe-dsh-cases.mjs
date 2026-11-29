// Exercise the installed DSH headless host with a loopback provider and synthetic ledgers.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildPackage } from './tools/build-package.mjs'

const cli = process.argv[2]
assert.ok(cli && path.isAbsolute(cli), 'Usage: node agent-memory/probe-dsh-cases.mjs <absolute DSH lib/bin.js>')
const temp = fs.realpathSync.native(os.tmpdir())
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(temp, 'memory-dsh-e2e-')))
const join = (...parts) => path.join(root, ...parts)
const home = join('dsh')
const memory = join('ledger')
const project = join('project')
const denied = join('other', 'project')
const profile = join('dsh', 'profiles', 'headless')
const installed = path.join(profile, 'node_modules', 'dsh-memory')
const original = 'fixture_export_id: preserve this 😀\r\n  second line'
const prompt = 'Look up the synthetic decision about retrying exports and read its original evidence.'
const answer = 'Synthetic DSH probe complete.'
const env = { ...process.env, DSH_HOME: home, DSH_AGENTS_HOME: join('agents'), DSH_MEMORY_HOME: memory,
  DSH_DISABLE_MAINTENANCE: '1', DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_API_KEY: 'synthetic-loopback',
  MEMORY_CASE_RECALL: 'manual', NO_PROXY: '127.0.0.1,localhost' }

const requests = []
let wrongScope = false
let probeError
let sourceDir
const run = promisify(execFile)
const call = { cwd: project, env, encoding: 'utf8', timeout: 25_000, windowsHide: true }
const sync = () => {
  const result = JSON.parse(execFileSync(process.execPath, [path.join(installed, 'cli.mjs'), 'case-index-sync', project], call))
  assert.equal(result.state, 'ready')
}
function send(res, delta, finish) {
  const chunk = (delta, finish_reason) => ({ id: 'dsh-probe', object: 'chat.completion.chunk', created: 1,
    model: 'deepseek-v4-flash', choices: [{ index: 0, delta, finish_reason }] })
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const part of [chunk({ role: 'assistant', ...delta }, null), chunk({}, finish)]) {
    res.write(`data: ${JSON.stringify(part)}\n\n`)
  }
  res.end('data: [DONE]\n\n')
}
const tool = (res, name, args) => send(res, { tool_calls: [{ index: 0, id: `call-${name}`, type: 'function',
  function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST')
    assert.match(req.url, /\/chat\/completions$/)
    let body = ''
    for await (const chunk of req) body += chunk
    const { messages, tools = [] } = JSON.parse(body)
    const names = tools.map(item => item.function.name)
    const outputs = messages.filter(message => message.role === 'tool')
    requests.push({ toolCount: names.length, outputCount: outputs.length })
    if (wrongScope) {
      assert.ok(!names.includes('recall') && !names.includes('memory_read'))
      assert.ok(!JSON.stringify(messages).includes('preserve this'))
      return send(res, { content: answer }, 'stop')
    }
    assert.ok(names.includes('recall') && names.includes('memory_read'),
      JSON.stringify({ names, tail: messages.at(-1), diagnostic: fs.readFileSync(path.join(memory, 'diag.log'), 'utf8') }))
    if (!outputs.length) return tool(res, 'recall', { query: 'fixture_export_id', cases: true })
    const result = JSON.parse(outputs.at(-1).content)
    if (outputs.length === 1) {
      assert.equal(result.state, 'ready', JSON.stringify(result))
      const [card] = result.cards
      assert.equal(card.summary, original)
      return tool(res, 'memory_read', { ref: card.evidence[0].ref })
    }
    assert.deepEqual(result, { state: 'exact', text: original })
    send(res, { content: answer }, 'stop')
  } catch (error) {
    probeError ??= error
    res.writeHead(400).end('Synthetic probe assertion failed')
  }
})

try {
  for (const directory of [profile, memory, project, denied]) fs.mkdirSync(directory, { recursive: true })
  buildPackage('dsh', installed)
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ name: 'memory-dsh-probe', version: '1.0.0', private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-memory'] } } }))
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), '- id: session-title-llm\n  disabled: true\n')
  fs.writeFileSync(path.join(memory, 'config.json'), JSON.stringify({ enabled: true, workspaces: [project],
    backfillOnMount: false, anchor: false, arrival: false, facts: false, perTurnPriming: false }))
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  fs.writeFileSync(path.join(home, 'settings.yaml'), `llm-deepseek:\n  baseURL: http://127.0.0.1:${server.address().port}\n`)
  process.env.DSH_MEMORY_HOME = memory
  const { workspaceDir } = await import('../dsh-memory/lib/config.mjs')
  const { Ledger } = await import('../dsh-memory/lib/store.mjs')
  sourceDir = workspaceDir(project)
  const ledger = new Ledger(sourceDir).open()
  try { ledger.append({ id: 'fixture', type: 'decision', who: 'he', ts: Date.now() - 1000, text: original, sid: 'previous' }); ledger.seal(true) }
  finally { ledger.close() }
  sync()
  const headless = (cwd) => run(process.execPath, [cli, '--profile', 'headless', prompt], { ...call, cwd })
  try {
    assert.match((await headless(project)).stdout, /Synthetic DSH probe complete\./)
    const rows = fs.readFileSync(path.join(sourceDir, 'stream.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.ok(rows.some(row => row.who === 'he' && row.text === prompt), 'User prompt missing from real host ledger')
    assert.ok(rows.some(row => row.who === 'me' && row.text === answer), 'Final reply missing from real host ledger')
    wrongScope = true
    assert.match((await headless(denied)).stdout, /Synthetic DSH probe complete\./)
    assert.ok(!fs.existsSync(workspaceDir(denied)), 'Excluded workspace wrote to memory')
  } catch (error) { throw probeError || error }
  console.log(JSON.stringify({ captured: ['user', 'assistant'], exactEvidence: true, foreignWorkspaceDenied: true, requests }))
} finally {
  server.closeAllConnections()
  server.close()
  assert.equal(path.dirname(fs.realpathSync.native(root)), temp)
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
