// Synthetic only. CWD labels are comparison keys, never opened on disk.
export const workspace = 'E:/synthetic/reader'

export function makeFixtures() {
  const rows = []
  const cases = []
  for (let i = 0; i < 100; i++) {
    const file = 'src/parsers/variant' + i + '.mjs'
    const error = 'E_STREAM_' + i
    const test = { path: 'tests/parser' + i + '.test.mjs', name: 'split' }
    const group = { sid: 'exercise-' + i, workspace }
    const observation = { ...group, type: 'test/observation', status: 'completed' }
    cases.push({ file, error, failureRef: 'synthetic:' + (rows.length + 1) })
    rows.push(
      { ...observation, ts: 1, caseTest: { ...test, passed: false }, error },
      { ...group, ts: 2, tool: 'Edit', who: 'tool', paths: [file], status: 'completed' },
      { ...observation, ts: 3, caseTest: { ...test, passed: true } },
      { ...group, ts: 4, who: 'assistant', text: '对未完成的字符先保留原始字节，再与下一批合并解码。🪁'.repeat(4) },
    )
  }
  for (let i = 0; i < 896; i++) {
    rows.push({ who: 'user', workspace, kind: 'decision', sid: 'decision-' + i, ts: i,
      text: '对于 `src/parsers/other' + i + '.mjs` 使用显式长度。' })
  }
  while (rows.length < 10000) {
    rows.push({ who: 'user', workspace, sid: 'ordinary', ts: rows.length, text: '核对样本记录 item' + rows.length })
  }
  return { rows, cases }
}

export function hook(sid, eventType, fields = {}) {
  return { sid, eventType, adapter: 'codex', ts: Date.now(), cwd: workspace, ...fields }
}

export function read(sid, file, cwd = workspace) {
  return hook(sid, 'tool_read', { tool: { name: 'Read', paths: [file] }, cwd })
}

export function negativeCases(file) {
  return [
    read('directory', 'src/parsers/unrelated.mjs'),
    read('basename', 'other/variant0.mjs'),
    read('other workspace', file, 'D:/another/reader'),
    read('before migration', file, 'C:/synthetic/reader'),
    read('global basename', 'unrelated/index.mjs', 'E:/other'),
    read('superseded', 'legacy/setup.json'),
    read('excluded', 'src/skip.mjs'),
    hook('turn-veto', 'prompt', { text: '纯静态页面 src/blocked.mjs' }),
    read('turn-veto', 'src/blocked.mjs'),
    hook('sibling', 'prompt', { text: '请检查 src/parsers/unrelated.mjs 的边界处理' }),
    hook('file alone', 'tool_fail', { tool: { paths: [file] } }),
    hook('short confirmation', 'prompt', { text: '好' }),
  ]
}
