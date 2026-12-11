import { headline } from './memory-text.mjs'
import { domainOf, episodeSalience, isClosing, isTransition } from './signal.mjs'
import { tokenize } from './tokenize.mjs'

export const episodeLimits = {
  meetingGapMs: 2 * 60 * 60 * 1000,
  minTurnsPerEpisode: 4,
  maxTurnsPerEpisode: 14,
  maxCharsPerEpisode: 3200,
}

export function segmentEpisodes(docs, {
  from = 0, meetingGapMs = episodeLimits.meetingGapMs, minTurnsPerEpisode = episodeLimits.minTurnsPerEpisode,
  maxTurnsPerEpisode = episodeLimits.maxTurnsPerEpisode, maxCharsPerEpisode = episodeLimits.maxCharsPerEpisode,
  splitWorkspace = false, includeWorkspace = false,
}) {
  const segments = []
  let current = null
  let prevTs = 0
  let prevUserToks = null
  for (let i = from; i < docs.length; i++) {
    const doc = docs[i]
    if (!doc || (doc.who !== 'he' && doc.who !== 'me')) continue

    const newMeeting = prevTs > 0 && doc.ts - prevTs > meetingGapMs
    const newSession = current?.sid && doc.sid && current.sid !== doc.sid
    const newWorkspace = splitWorkspace && current?.ws && doc.ws && current.ws !== doc.ws
    const isUser = doc.who === 'he'
    const tokens = isUser && doc.text.length >= 2 ? new Set(tokenize(doc.text)) : null
    let drift = false
    if (tokens && doc.text.length >= 8 && prevUserToks && current?.turns >= minTurnsPerEpisode) {
      let overlap = 0
      for (const token of tokens) if (prevUserToks.has(token)) overlap++
      drift = overlap / Math.max(1, Math.min(tokens.size, prevUserToks.size)) < 0.05
    }
    if (tokens) prevUserToks = tokens

    if (!current || newSession || newWorkspace || newMeeting || drift
      || (isUser && current.turns >= 3 && isClosing(doc.text))
      || (isUser && current.turns >= minTurnsPerEpisode && isTransition(doc.text))
      || current.turns >= maxTurnsPerEpisode || current.chars + doc.text.length > maxCharsPerEpisode) {
      current = { from: i, to: i, startTs: doc.ts, endTs: doc.ts, turns: 0, chars: 0, sid: doc.sid || null }
      if (includeWorkspace) current.ws = doc.ws || null
      if (splitWorkspace) current.wsName = doc.wsName || null
      current.newMeeting = newMeeting
      segments.push(current)
    }
    if (!current.sid && doc.sid) current.sid = doc.sid
    if (includeWorkspace && !current.ws && doc.ws) {
      current.ws = doc.ws
      if (splitWorkspace) current.wsName = doc.wsName || null
    }
    current.to = i
    current.endTs = doc.ts
    current.turns++
    current.chars += doc.text.length
    // 回补旧记录可能让时间戳倒序，继续以最大时间戳判定间隔。
    prevTs = Math.max(prevTs, doc.ts)
  }
  return segments
}

export function episodeTraces(docs, episode, limit = Infinity) {
  const traces = []
  for (let id = episode.from; id <= episode.to && traces.length < limit; id++) {
    const doc = docs[id]
    if (!doc || (doc.who !== 'he' && doc.who !== 'me')) continue
    traces.push({ id, who: doc.who, ts: doc.ts, text: doc.text })
  }
  return traces
}

export function episodeAnnotation(traces, episode, workBuddy = false) {
  const { turns, salience, emotion } = episodeSalience(traces, workBuddy)
  const good = (text) => String(text || '').replace(/\[图×\d+\]/g, '').replace(/\s+/g, '').length >= 6
  const firstUser = traces.find((trace) => trace.who === 'he' && good(trace.text))
  const source = firstUser?.text ?? ((traces.find((trace) => good(trace.text)) || traces[0])?.text || '')
  const title = episode.title || headline(source, 30)
  return {
    title,
    turns: turns || episode.turns || 0,
    salience: Math.max(salience || 0, episode.salience || 0),
    emotion: Math.max(emotion || 0, episode.emotion || 0),
    domain: episode.domain || domainOf((workBuddy ? title : episode.title || '') + ' ' + source, workBuddy),
  }
}
