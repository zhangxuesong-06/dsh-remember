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
  splitWorkspace = false, includeWorkspace = false, reopening = false,
}) {
  const segments = []
  let current = null
  let prevTs = 0
  let prevUserText
  let prevUserToks = null
  for (let i = reopening ? 0 : from; i < docs.length; i++) {
    const doc = docs[i]
    if (!doc || (doc.who !== 'he' && doc.who !== 'me')) continue

    const isUser = doc.who === 'he'
    const newMeeting = prevTs > 0 && doc.ts - prevTs > meetingGapMs
    // 回补可能倒序。已封段只恢复最高时间戳和上一次用户发言。
    prevTs = Math.max(prevTs, doc.ts)
    if (i < from) {
      if (isUser && doc.text.length >= 2) prevUserText = doc.text
      continue
    }
    const newSession = current?.sid && doc.sid && current.sid !== doc.sid
    const newWorkspace = splitWorkspace && current?.ws && doc.ws && current.ws !== doc.ws
    let split = !current || newSession || newWorkspace || newMeeting
      || (isUser && current.turns >= 3 && isClosing(doc.text))
      || (isUser && current.turns >= minTurnsPerEpisode && isTransition(doc.text))
      || current.turns >= maxTurnsPerEpisode || current.chars + doc.text.length > maxCharsPerEpisode
    // Only compare vocabulary when topic drift could change the boundary.
    if (isUser && doc.text.length >= 2) {
      let tokens
      if (!split && doc.text.length >= 8 && prevUserText && current.turns >= minTurnsPerEpisode) {
        prevUserToks ??= new Set(tokenize(prevUserText))
        tokens = new Set(tokenize(doc.text))
        let overlap = 0
        for (const token of tokens) if (prevUserToks.has(token)) overlap++
        split = overlap / Math.max(1, Math.min(tokens.size, prevUserToks.size)) < 0.05
      }
      prevUserText = doc.text
      prevUserToks = tokens
    }
    if (split) {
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
