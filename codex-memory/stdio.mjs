import { createInterface } from 'node:readline'

const events = new Set(['UserPromptSubmit', 'Stop', 'PostToolUse'])
const testEvidence = process.argv.includes('--test-evidence')
if (testEvidence) events.add('PreToolUse')

async function dispatch(method, params) {
  if (method === 'initialize' && typeof params?.protocolVersion === 'string') {
    return {
      protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'codex_memory_events', version: '1' },
    }
  }
  if (method === 'tools/list') return { tools: [] }
  if (method === 'ping') return {}
  const event = params?.arguments
  const thread = params?._meta?.threadId
  if (method !== 'tools/call' || params?.name !== 'capture' || typeof thread !== 'string' || !thread ||
      thread !== event?.session_id || !events.has(event.hook_event_name)) {
    throw new Error('Invalid Codex memory event')
  }
  const { capture, captureError } = await import('./capture.mjs')
  const output = await capture(event, { testEvidence, stdio: true }).catch(captureError)
  return { content: [{ type: 'text', text: JSON.stringify(output) }] }
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let request
  try { request = JSON.parse(line) } catch { continue }
  if (request?.id === undefined) continue
  const response = { jsonrpc: '2.0', id: request.id }
  try {
    response.result = await dispatch(request.method, request.params)
  } catch {
    response.error = { code: -32603, message: 'Codex memory hook failed' }
  }
  process.stdout.write(JSON.stringify(response) + '\n')
}
