// 常驻 MCP server（stdio）。协议握手和工具发现保持轻量，账本实现按需加载。
import { createInterface } from 'node:readline'
import { fstatSync, writeSync } from 'node:fs'
import { BASE_TOOLS } from './mcp-tools.mjs'

const VERSION = '0.1.0'
const PROTOCOL = '2024-11-05'
let fresh = true
let runtime
let tools

async function getRuntime() {
  runtime ??= await import('./mcp-runtime.mjs')
  return runtime
}

async function getTools() {
  if (tools) return tools
  // The normal path has only the five built-in tools. Method tools are an
  // opt-in feature, so keep their dependency tree out of startup as well.
  tools = process.env.MEMORY_CASE_SOURCES === undefined
    ? BASE_TOOLS
    : (await getRuntime()).TOOLS
  return tools
}

function reply(id, result) {
  writeSync(1, JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}

function fail(id, code, message) {
  writeSync(1, JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n')
}

async function handle(msg) {
  const first = fresh
  fresh = false
  const { id, method, params } = msg || {}
  try {
    if (method === 'initialize') {
      return reply(id, {
        protocolVersion: (params && params.protocolVersion) || PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'zcode-memory', version: VERSION },
        instructions: '这是跨会话的长期记忆库。记不清的事先用 trace 核对原话，再用 recall 展开。',
      })
    }
    if (method && method.startsWith('notifications/')) return
    if (method === 'ping') return reply(id, {})
    if (method === 'tools/list') return reply(id, { tools: await getTools() })
    if (method === 'tools/call') {
      const { callTool } = await getRuntime()
      try {
        return reply(id, await callTool(params && params.name, (params && params.arguments) || {}))
      } catch (e) {
        return reply(id, { content: [{ type: 'text', text: `工具失败：${e && e.message}` }], isError: true })
      }
    }
    if (method === 'resources/list') return reply(id, { resources: [] })
    if (method === 'prompts/list') return reply(id, { prompts: [] })
    // Windows ZCode 在独立进程探测，stderr 指向 NUL。正式连接和其他客户端继续服务。
    let probe = false
    if (first && method === 'server/discover' && id === 'server-discover-probe-1' &&
        process.platform === 'win32' && process.env.ZCODE_PLUGIN_ROOT &&
        params?._meta?.['io.modelcontextprotocol/clientInfo']?.name === 'zcode' &&
        params._meta['io.modelcontextprotocol/protocolVersion'] === '2026-07-28') {
      try { probe = !process.stderr.isTTY && fstatSync(2).isCharacterDevice() } catch {}
    }
    fail(id, -32601, 'Method not found: ' + method)
    if (probe) process.exit(0)
  } catch (e) {
    fail(id, -32603, String(e && e.message))
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (!line.trim()) return
  let msg = null
  try { msg = JSON.parse(line) } catch { return }
  handle(msg)
})
