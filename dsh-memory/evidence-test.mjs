// 证据层回归测试：不碰真实记忆，全部在临时目录。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { Ledger } from './lib/store.mjs'
import { eventToRecords } from './lib/capture.mjs'
import { readBlob } from './lib/evidence.mjs'
import { priming, search } from './lib/retrieve.mjs'

const base = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA, 'Temp/opencode') : os.tmpdir()
fs.mkdirSync(base, { recursive: true })
const root = fs.mkdtempSync(path.join(base, 'dsh-evidence-'))
let n = 0
const pass = []
const check = (name, cond, extra = '') => {
  if (cond) pass.push(name)
  else { console.error('FAIL ' + name + (extra ? '  ' + extra : '')); process.exitCode = 1 }
}
const fresh = () => new Ledger(path.join(root, 'case-' + (++n))).open()

try {
  // The Windows host publishes the exit code on the job, not the message.
  {
    const previous = process.env.MEMORY_CASE_RECALL
    process.env.MEMORY_CASE_RECALL = 'manual'
    const cwd = fs.realpathSync.native(root)
    const command = 'node --test --test-isolation=none --test-reporter=tap check.test.mjs'
    const file = path.join(cwd, 'check.test.mjs')
    const tap = "TAP version 13\nnot ok 1 - verify job\n  code: 'ERR_ASSERTION'\n1..1\n# tests 1\n# pass 0\n# fail 1\n# skipped 0\n# todo 0\n"
    function capture(change) {
      fs.writeFileSync(file, 'original')
      const job = { id: 'j', owner: 's', kind: 'pwsh', label: command, status: 'completed',
        detail: 'exit code: 1', output: { total: Buffer.byteLength(tap), earliest: 0 } }
      const output = { chunks: [{ at: 0, channel: 'stdout', text: tap }], next: job.output.total, lossy: false }
      const jobs = { get: () => job, readAt: () => output }
      const ctx = { sid: 's', cwd, root, pending: new Map(), jobs }
      const emit = (type, data) => eventToRecords({ type, data }, ctx)
      const settled = { ...job, jobId: job.id, toolCall: { callId: 'c', rootCallId: 'c' }, cause: 'producer', producerReported: true }
      const message = { toolCallId: 'c', isError: false, source: { kind: 'tool', callId: 'c' },
        content: [{ type: 'text', text: tap + '[exit code: 1]' }] }
      emit('tool/call', { name: 'pwsh', arguments: { command }, callId: 'c', turn: 1 })
      change?.({ job, output, message, settled })
      emit('job/settled', settled)
      const [row] = emit('tool/result', { message, turn: 1, meta: { cwd } })
      assert.ok(row.evidence)
      return row
    }
    const row = capture()
    assert.equal(row.caseTest?.passed, false)
    assert.equal(readBlob(root, row.evidence.sha256).toString(), tap + '[exit code: 1]')
    for (const change of [
      ({ job }) => { job.owner = 'other' },
      ({ settled }) => { settled.toolCall.callId = 'other' },
      ({ output }) => { output.lossy = true },
      ({ output }) => { output.next-- },
      ({ output }) => { output.chunks[0].channel = 'stderr' },
      ({ job }) => { job.detail = 'exit code: 0' },
      ({ message }) => { message.content[0].text += '\n[stopped]' },
      ({ message }) => { message.truncated = true },
      ({ message }) => { message.truncated = null },
      ({ message }) => { message.timedOut = true },
      ({ message }) => { message.interrupted = true },
      ({ message }) => { message.metadata = { stdoutTruncated: true } },
      ({ output }) => { output.chunks = undefined },
      ({ settled }) => { delete settled.toolCall },
      () => fs.writeFileSync(file, 'changed'),
    ]) assert.equal(capture(change).caseTest, undefined)
    if (previous === undefined) delete process.env.MEMORY_CASE_RECALL
    else process.env.MEMORY_CASE_RECALL = previous
  }
  // Cold priming and the full lexical index must agree on scores and order.
  {
    const l = fresh()
    const texts = ['ＦＯＯ v2.4.1 跨项目 跨项目 ＣＨＥＣＫ中文', 'foo 2.4.1 checked', '跨项目 foobar v2.4.1rc',
      'foo later check.check', 'recent check_1']
    for (const [i, text] of texts.entries()) l.append({ sid: 's' + i, ts: i + 1, who: 'he', text })
    l.append({ who: 'act', text: 'foo', ts: 6 })
    l.seal()
    const compare = (store, cue) => priming(store, cue, { now: 86400000, maxDf: 3 })
    const many = Array.from({ length: 33 }, (_, i) => 't' + i).join(' ')
    for (const cue of ['foo 跨项目', 'v2.4.1', 'foo', '跨项目', 'ＦＯＯ 2.4.1', 'check', '2.4.1',
      'foo'.repeat(30000) + ' 跨项目', '中文 check ' + many]) {
      const cold = new Ledger(l.dir).open()
      const first = compare(cold, cue)
      assert.equal(cold._postings, null)
      assert.equal(first.length > 0, cue !== 'foo')
      assert.deepEqual(compare(cold, cue), first)
      assert.ok(cold._postings.size)
      cold.close()
    }
    l.close()
  }
  // Mount and append can use the ledger before the lexical index is needed.
  {
    const seed = fresh()
    seed.append({ who: 'he', sid: 'old', text: 'historical export_id' })
    seed.seal(true)
    seed.close()
    const l = new Ledger(seed.dir).open()
    check('打开账本及统计原话时不建倒排表', l.stats({ includeTerms: false }).traces === 1 && l._postings === null)
    l.append({ who: 'me', sid: 'old', text: 'current export_id' })
    check('首次查询覆盖历史和追加的记录', search(l, 'export_id').length === 2)
    const other = new Ledger(seed.dir).open()
    other.append({ who: 'he', sid: 'new', text: 'interleaved export_id' })
    other.close()
    l.append({ who: 'me', sid: 'new', text: 'after refresh export_id' })
    l.seal()
    check('并行追加后首次重查仍覆盖完整账本', search(l, 'export_id').length === 4)
    l.close()
  }
  // 1. 完整长文本
  {
    const l = fresh()
    const long = '头'.repeat(5000) + '中间必须保留' + '尾'.repeat(5000)
    l.append({ who: 'he', text: long, sid: 's' })
    l.seal(true)
    check('完整长文本保留中部', l.fullText(0).includes('中间必须保留'))
    check('正文带指纹', !!l.fullRecord(0).hash)
    l.close()
  }

  // 2. 来源事件去重，不同事件同文分别保留
  {
    const l = fresh()
    l.append({ who: 'he', text: '同一句话', eventKey: 's:1' })
    l.append({ who: 'he', text: '同一句话', eventKey: 's:1' })
    l.append({ who: 'he', text: '同一句话', eventKey: 's:2' })
    check('同一事件只落一条', l.docs.length === 2, 'docs=' + l.docs.length)
    l.close()
  }

  // 3. 工具前后版本与失败隔离
  {
    const first = fresh()
    const second = new Ledger(first.dir).open()
    const record = { who: 'he', text: 'shared event', sid: 'shared', eventKey: 'shared:1' }
    first.append(record)
    check('另一实例刚写入的事件不会重复落盘', second.append(record) === -1 && second.rows().length === 1)
    first.close()
    second.close()
  }

  {
    const l = fresh()
    const file = path.join(root, 'feature.js')
    fs.writeFileSync(file, 'version one')
    const pending = new Map()
    const ctx = { sid: 's', line: 's', root: l.dir, cwd: root, pending }
    const call = eventToRecords({ type: 'tool/call', seq: 1, time: Date.now(), data: { name: 'write', callId: 'c1', arguments: { path: file } } }, ctx)
    for (const r of call) l.append(r)
    fs.writeFileSync(file, 'version two')
    const result = eventToRecords({ type: 'tool/result', seq: 2, time: Date.now(), data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'saved' }], isError: false } } }, ctx)
    for (const r of result) l.append(r)
    const artifact = l.rows().find((r) => r.type === 'artifact')
    check('成功写入生成产物记录', !!artifact)
    check('保存了前后两个版本', artifact && readBlob(l.dir, artifact.versions.before.sha256).toString() === 'version one'
      && readBlob(l.dir, artifact.versions.after.sha256).toString() === 'version two')
    check('完整结果可回读', l.rows().some((r) => r.evidence && readBlob(l.dir, r.evidence.sha256).toString() === 'saved'))
    check('账本校验通过', l.verify().status === 'OK', l.verify().status)
    l.close()
  }

  // 4. 篡改与截尾
  {
    const l = fresh()
    l.append({ who: 'he', text: 'first' })
    l.append({ who: 'me', text: 'second' })
    const bytes = fs.readFileSync(l.streamPath, 'utf8')
    fs.writeFileSync(l.streamPath, bytes.replace('first', 'fIrst'))
    check('改正文被检出', l.verify().status === 'BAD')
    fs.writeFileSync(l.streamPath, bytes.split('\n').slice(0, 1).join('\n') + '\n')
    check('删行被检出', l.verify().status === 'BAD')
    l.close()
  }

  // 5. 合法尾部需显式接纳
  {
    const l = fresh()
    l.append({ who: 'he', text: 'committed' })
    fs.appendFileSync(l.streamPath, JSON.stringify({ who: 'me', text: 'tail' }) + '\n')
    check('合法尾部显示 PENDING', l.verify().status === 'PENDING', l.verify().status)
    l.sync()
    check('接纳后 OK', l.verify().status === 'OK')
    l.close()
  }

  {
    const l = fresh()
    l.append({ who: 'he', text: 'original' })
    const bytes = fs.readFileSync(l.streamPath, 'utf8')
    fs.writeFileSync(l.streamPath, bytes.replace('"turn":null', '"turn":1234'))
    check('元数据篡改被检出', l.verify().status === 'BAD')
    l.append({ who: 'me', text: 'next' })
    check('新记录不会把篡改过的前缀接纳为基线', l.verify().status === 'BAD', l.verify().status)
    check('完整性报错时仍保存最新原话', l.rows().some((row) => row.text === 'next'))
    l.close()
  }

  // 6. 重放补齐产物索引
  {
    const l = fresh()
    const file = path.join(root, 'replay.js')
    const before = { path: file, state: 'saved', sha256: 'a'.repeat(64) }
    const after = { path: file, state: 'saved', sha256: 'b'.repeat(64) }
    l.append({ who: 'act', type: 'tool/result', text: '写完了', tool: 'write', eventKey: 's:9',
      status: 'completed', files: [{ path: file, before, after }] })
    check('重放前没有产物', l.rows().filter((r) => r.type === 'artifact').length === 0)
    l.replay()
    l.replay()
    check('重放只补一条产物', l.rows().filter((r) => r.type === 'artifact').length === 1)
    l.close()
  }

  console.log(`\n${pass.length} passed, ${process.exitCode ? 'failures' : '0 failed'}`)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
