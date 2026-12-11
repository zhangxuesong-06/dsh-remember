import { tokenize } from './tokenize.mjs'

// 极简标题：不生成新句子，只从原话里挑一行最像「那件事叫什么」的。
export function headline(text, max = 30) {
  let s = String(text || '')
    .replace(/\[图×\d+\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return '（没留下的话）'
  const pieces = s.split(/[。！？!?\n；;]/).map((x) => x.trim()).filter(Boolean)
  // 「先暂停」这种太短，不足以当标题，往后找一句像样的
  let pick = pieces.find((x) => x.length >= 8) || pieces[0] || s
  pick = pick.replace(/^(对了|另外|顺便|那|所以|然后)[，,]?/, '')
  return pick.length > max ? pick.slice(0, max) + '…' : pick
}

// 话题指纹：用来判断「是不是还在说同一件事」，好让注入的那几行别每轮都变
export function topicKey(text, n = 6) {
  const freq = new Map()
  for (const t of tokenize(text)) freq.set(t, (freq.get(t) || 0) + 1)
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, n)
    .map((x) => x[0])
    .sort()
    .join('|')
}

const pad2 = value => String(value).padStart(2, '0')

export function localDay(ts, includeYear = true) {
  const date = new Date(ts)
  const monthDay = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
  return includeYear ? `${date.getFullYear()}-${monthDay}` : monthDay
}

export function localClock(ts, omitInvalid = false) {
  const date = new Date(ts)
  if (omitInvalid && !Number.isFinite(date.getTime())) return ''
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

export function episodeSpeech(text, full) {
  const raw = String(text || '').replace(/\s+$/, '')
  const body = full || raw.length <= 300 ? raw : raw.slice(0, 210) + '……' + raw.slice(-70)
  return body.replace(/\n+/g, ' / ')
}

export function* episodeItems(docs, { from, to }) {
  let actions = []
  let count = 0
  const group = () => ({ count, actions: actions.map(({ name, n }) => n > 1 ? `${name}×${n}` : name).join(' → ') })
  for (let id = from; id <= to; id++) {
    const doc = docs[id]
    if (!doc) continue
    if (doc.who === 'act' && doc.type !== 'tool/result') {
      const name = doc.tool || '动手'
      const last = actions.at(-1)
      if (last?.name === name) last.n += 1
      else actions.push({ name, n: 1 })
      count += 1
    } else if (doc.who === 'he' || doc.who === 'me') {
      if (count) {
        yield group()
        actions = []
        count = 0
      }
      yield { id, doc }
    }
  }
  if (count) yield group()
}
