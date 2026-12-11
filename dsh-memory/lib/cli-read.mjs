import { serializeRange } from './mem-recall.mjs'
export const isDateQuery = text => /^\d{4}-\d{2}-\d{2}$/.test(text)
export function episodeOnDay(episode, day, dayOf) {
  return dayOf(episode.startTs) === day || dayOf(episode.endTs) === day
}

export function printRecentDocuments(docs, count, render) {
  for (let id = Math.max(0, docs.length - count); id < docs.length; id++) {
    if (docs[id]) console.log(render(String(id).padStart(4), docs[id]))
  }
}

export function printVerification(report, records, failed = report.status !== 'OK', pending = false) {
  console.log(`ledger=${report.status} · 记录 ${records} · 证据 ${report.blobs} · 老记录无指纹 ${report.noHash} · 异常 ${report.problems.length}`)
  for (const problem of report.problems.slice(0, 10)) console.log(JSON.stringify(problem))
  if (failed) {
    if (pending) console.log('有未接纳的尾部；确认来源后用 sync。sync 不会修复损坏字节。')
    process.exitCode = 1
  }
}

export function printSync({ status }, records) {
  console.log(`已接纳：ledger=${status} · 记录 ${records}`)
}

export function printReplay(count) {
  console.log(`重建 ${count} 条产物索引（重复执行不会重复写）`)
}

export function printLedgerRecord([input, option, range], readRecord, readEvidence) {
  const ref = String(input || '').replace(/^#/, '')
  if (!ref) return console.log('要给行号、记录 ID 或 64 位证据哈希')
  if (/^[a-f0-9]{64}$/.test(ref)) {
    try { console.log(readEvidence(ref).toString('utf8')) }
    catch (error) { console.log('（证据读不出来：' + error.message + '）') }
    return
  }
  const record = readRecord(ref)
  if (!record) return console.log('（没有这条记录）')
  if (option === '--range') return console.log(serializeRange(record, ref, range))
  console.log(JSON.stringify({ ...record, text: undefined }, null, 2))
  console.log(String(record.text || ''))
}
