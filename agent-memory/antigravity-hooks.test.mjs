import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { install, parseArgs, planInstall, prepareConfig } from './tools/antigravity-hooks.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const HOOK_SCRIPT = path.join(REPO, 'agent-memory', 'tools', 'antigravity-hook.mjs')

function runHook(ledger, payload, { viaCmd = false, extraEnv = {} } = {}) {
  const env = { ...process.env, MEMORY_DISABLE_MAINTENANCE: '1', ...extraEnv }
  delete env.ZCODE_MEM_HOME
  if (viaCmd && process.platform === 'win32') {
    const cmdLine = `node "${HOOK_SCRIPT}" --ledger "${ledger}"`
    return spawnSync('cmd.exe', ['/d', '/s', '/c', cmdLine], {
      input: typeof payload === 'string' ? payload : JSON.stringify(payload),
      encoding: 'utf8',
      env,
      windowsVerbatimArguments: true,
    })
  }
  return spawnSync(process.execPath, [HOOK_SCRIPT, '--ledger', ledger], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env,
  })
}

function readStream(ledger) {
  const file = path.join(ledger, 'stream.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

test('Antigravity hooks 安装器保留其他钩子、按正确结构写入且幂等', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-hooks-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const config = path.join(home, '.gemini', 'config', 'hooks.json')
  fs.mkdirSync(path.dirname(config), { recursive: true })
  fs.writeFileSync(config, JSON.stringify({ otherHook: { Stop: [{ type: 'command', command: 'echo ok' }] } }))

  const plan = planInstall({ home, repo: 'E:/记忆', ledger: path.join(home, 'ledger') })
  const first = install(plan)
  assert.equal(first.changed, true)
  assert.ok(first.backup && fs.existsSync(first.backup))

  const actual = JSON.parse(fs.readFileSync(config, 'utf8'))
  assert.deepEqual(actual.otherHook, { Stop: [{ type: 'command', command: 'echo ok' }] })
  const entry = actual['antigravity-memory']
  assert.ok(entry)
  // Antigravity hooks.md: PreInvocation & Stop are flat handler arrays; PreToolUse & PostToolUse use matcher + hooks
  assert.equal(Array.isArray(entry.PreInvocation), true)
  assert.equal(entry.PreInvocation[0].type, 'command')
  assert.equal('matcher' in entry.PreInvocation[0], false)
  assert.equal(Array.isArray(entry.Stop), true)
  assert.equal(entry.Stop[0].type, 'command')
  assert.equal('matcher' in entry.Stop[0], false)
  assert.equal(typeof entry.PreToolUse[0].matcher, 'string')
  assert.equal(entry.PreToolUse[0].hooks[0].type, 'command')
  assert.equal(typeof entry.PostToolUse[0].matcher, 'string')
  assert.equal(entry.PostToolUse[0].hooks[0].type, 'command')
  assert.match(entry.PreInvocation[0].command, /antigravity-hook\.mjs/)
  assert.match(entry.PreInvocation[0].command, /--ledger/)
  assert.equal(install(plan).changed, false)
})

test('Antigravity hooks 安装器 dry-run 和坏配置都不覆盖文件', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-hooks-dry-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const plan = planInstall({ home, repo: 'E:/记忆' })
  const dry = install(plan, { dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.changed, true)
  assert.equal(fs.existsSync(plan.config), false)

  fs.mkdirSync(path.dirname(plan.config), { recursive: true })
  fs.writeFileSync(plan.config, '{broken')
  assert.throws(() => install(plan), /不是有效 JSON/)
  assert.equal(fs.readFileSync(plan.config, 'utf8'), '{broken')
  assert.equal(parseArgs(['--home', home, '--dry-run']).home, home)
  assert.deepEqual(Object.keys(prepareConfig({}, plan)), ['antigravity-memory'])
})

test('Antigravity hook 自动采集用户原话、文件写入前后快照和完整助手回复（含截断回读 transcript_full）', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-capture- '))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const ledger = path.join(root, 'ledger')
  const ws = path.join(root, 'proj')
  const logs = path.join(root, 'logs')
  fs.mkdirSync(ledger, { recursive: true })
  fs.writeFileSync(path.join(ledger, 'config.json'), JSON.stringify({ enabled: true, exclude: [], workspaces: [] }))
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(logs, { recursive: true })

  const targetFile = path.join(ws, 'demo.txt')
  fs.writeFileSync(targetFile, 'old-version\n')

  // 1. PreInvocation (invocationNum = 0): captures user prompt + session title
  const r1 = runHook(ledger, {
    hookEventName: 'PreInvocation',
    conversationId: 'conv-1',
    cwd: ws,
    workspacePaths: [ws],
    invocationNum: 0,
    initialNumSteps: 0,
    lastUserInput: '请把 demo.txt 改成新版本，并检查结果',
  }, { viaCmd: true })
  assert.equal(r1.status, 0, r1.stderr)
  assert.deepEqual(JSON.parse(r1.stdout), {})

  // 2. PreInvocation (invocationNum = 1): follow-up call must NOT duplicate user message
  const r1b = runHook(ledger, {
    hookEventName: 'PreInvocation',
    conversationId: 'conv-1',
    cwd: ws,
    invocationNum: 1,
    initialNumSteps: 3,
    lastUserInput: '请把 demo.txt 改成新版本，并检查结果',
  })
  assert.equal(r1b.status, 0)
  assert.deepEqual(JSON.parse(r1b.stdout), {})

  // 3. PreToolUse + file edit + PostToolUse: captures tool call, result, and before/after SHA-256 artifact
  const r2 = runHook(ledger, {
    hookEventName: 'PreToolUse',
    conversationId: 'conv-1',
    cwd: ws,
    stepIdx: 2,
    toolCall: { id: 'call-write-1', name: 'write_file', args: { Path: targetFile, Content: 'new-version\n' } },
  })
  assert.equal(r2.status, 0)
  assert.deepEqual(JSON.parse(r2.stdout), {})

  fs.writeFileSync(targetFile, 'new-version\n')

  const r3 = runHook(ledger, {
    hookEventName: 'PostToolUse',
    conversationId: 'conv-1',
    cwd: ws,
    stepIdx: 2,
    toolCall: { id: 'call-write-1', name: 'write_file', args: { Path: targetFile, Content: 'new-version\n' } },
  })
  assert.equal(r3.status, 0)
  assert.deepEqual(JSON.parse(r3.stdout), {})

  // 4. PostToolUse with error
  const rErr = runHook(ledger, {
    hookEventName: 'PostToolUse',
    conversationId: 'conv-1',
    cwd: ws,
    stepIdx: 3,
    error: 'exit status 1',
    toolCall: { id: 'call-cmd-1', name: 'run_command', args: { CommandLine: 'node --test' } },
  })
  assert.equal(rErr.status, 0)
  assert.deepEqual(JSON.parse(rErr.stdout), {})

  // 5. Stop: reads transcript.jsonl + resolves truncated content from transcript_full.jsonl without storing thinking
  const fullReply = '已完成 demo.txt 更新：' + '详细说明。'.repeat(120)
  const transcriptPath = path.join(logs, 'transcript.jsonl')
  const transcriptFullPath = path.join(logs, 'transcript_full.jsonl')
  fs.writeFileSync(transcriptPath, [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n请把 demo.txt 改成新版本，并检查结果\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', thinking: '隐藏思考不应落盘', tool_calls: [{ name: 'write_file' }] }),
    JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', thinking: '绝不保存的思考内容', content: fullReply.slice(0, 20) + '\n<truncated>', truncated_fields: ['content'] }),
  ].join('\n') + '\n')
  fs.writeFileSync(transcriptFullPath, [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n请把 demo.txt 改成新版本，并检查结果\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', thinking: '隐藏思考不应落盘', tool_calls: [{ name: 'write_file' }] }),
    JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', thinking: '绝不保存的思考内容', content: fullReply }),
  ].join('\n') + '\n')

  const rStop = runHook(ledger, {
    hookEventName: 'Stop',
    conversationId: 'conv-1',
    cwd: ws,
    transcriptPath,
    terminationReason: 'NO_TOOL_CALL',
    lastUserInput: '请把 demo.txt 改成新版本，并检查结果',
  })
  assert.equal(rStop.status, 0, rStop.stderr)
  assert.deepEqual(JSON.parse(rStop.stdout), {})

  // Repeated Stop is idempotent
  const rStop2 = runHook(ledger, {
    hookEventName: 'Stop',
    conversationId: 'conv-1',
    cwd: ws,
    transcriptPath,
    terminationReason: 'NO_TOOL_CALL',
    lastUserInput: '请把 demo.txt 改成新版本，并检查结果',
  })
  assert.equal(rStop2.status, 0)

  const rows = readStream(ledger)
  const users = rows.filter(r => r.type === 'user/message')
  const titles = rows.filter(r => r.type === 'session/title')
  const assistants = rows.filter(r => r.type === 'assistant/message')
  const artifacts = rows.filter(r => r.type === 'artifact')
  const toolResults = rows.filter(r => r.type === 'tool/result')

  assert.equal(users.length, 1)
  assert.equal(users[0].text, '请把 demo.txt 改成新版本，并检查结果')
  assert.equal(titles.length, 1)
  assert.equal(assistants.length, 1)
  assert.equal(assistants[0].text, fullReply)
  assert.doesNotMatch(JSON.stringify(rows), /绝不保存的思考内容|隐藏思考不应落盘/)
  assert.equal(artifacts.length, 1)
  assert.equal(artifacts[0].versions.before.state, 'saved')
  assert.equal(artifacts[0].versions.after.state, 'saved')
  assert.notEqual(artifacts[0].versions.before.sha256, artifacts[0].versions.after.sha256)
  assert.equal(toolResults.some(r => r.status === 'error' && r.tool === 'run_command'), true)

  // Verify ledger integrity via zcode-memory CLI
  const verify = spawnSync(process.execPath, [path.join(REPO, 'zcode-memory', 'bin', 'cli.mjs'), 'maint', 'verify'], {
    encoding: 'utf8',
    env: { ...process.env, ZCODE_MEM_HOME: ledger },
  })
  assert.equal(verify.status, 0, verify.stdout + verify.stderr)
})

test('Antigravity hook 在坏输入、缺失 transcript 和后续模型调用下都安全退出 0 并返回 {}', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-guard-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const ledger = path.join(root, 'ledger')

  const bad = runHook(ledger, '{not-json')
  assert.equal(bad.status, 0)
  assert.deepEqual(JSON.parse(bad.stdout), {})

  const missing = runHook(ledger, {
    hookEventName: 'Stop',
    conversationId: 'conv-missing',
    cwd: root,
    transcriptPath: path.join(root, 'does-not-exist.jsonl'),
  })
  assert.equal(missing.status, 0)
  assert.deepEqual(JSON.parse(missing.stdout), {})

  // Startup boundary guard: PreInvocation with invocationNum > 0 must NOT import ledger/journal modules
  const guard = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import { registerHooks } from 'node:module'
     const loaded = []
     registerHooks({ resolve(specifier, ctx, next) { loaded.push(specifier); return next(specifier, ctx) } })
     const mod = await import(${JSON.stringify('file:///' + HOOK_SCRIPT.replace(/\\/g, '/'))})
     await mod.handlePayload({ hookEventName: 'PreInvocation', invocationNum: 2, conversationId: 'c1', cwd: ${JSON.stringify(root)}, lastUserInput: 'hi' }, { ledger: ${JSON.stringify(ledger)} })
     console.log(JSON.stringify(loaded))`,
  ], { encoding: 'utf8' })
  assert.equal(guard.status, 0, guard.stderr)
  const lines = guard.stdout.trim().split('\n')
  const loaded = JSON.parse(lines.at(-1))
  assert.equal(loaded.some(s => /zcode-memory|journal|store|events/.test(s)), false, `unexpected imports: ${loaded}`)
})
