const bytes = value => Buffer.byteLength(value, 'utf8')
const clean = value => String(value ?? '').replace(/[\s\uFFFD\p{Cs}]+/gu, ' ').trim()

function clip(value, limit) {
  if (bytes(value) <= limit) return value
  if (limit < 4) return ''
  let remaining = limit - 3
  let out = ''
  for (const ch of value) {
    remaining -= bytes(ch)
    if (remaining < 0) break
    out += ch
  }
  return out ? out + '…' : ''
}

export function renderCallSlip(card, { key = '' } = {}, { maxBytes = 320 } = {}) {
  const budget = Number.isFinite(maxBytes) ? Math.min(320, maxBytes) : 320
  const read = `library_read("${card.id}")`
  const tail = `须先调 ${read} 核对 L0 原文，核实即停搜，勿查旧库。排除旧方案时采用编号填 NONE，禁填旧编号。`
  const head = `[记忆索书单 #${card.id} | ${card.kind} | 命中: ${clip(clean(key), 48)}]`
  const parts = [
    { label: '结论: ', text: clean(card.summary || card.title), minimum: 30 },
    { label: '建议: ', text: clean(card.action_hint), minimum: 0 },
    { label: '适用: ', text: clean(card.conditions?.join('、')), minimum: 0 },
    { label: '排除: ', text: clean(card.exclusions?.join('、')), minimum: 0 },
  ]
  const render = () => [head, ...parts.filter(p => p.text).map(p => p.label + p.text), tail].join('\n')
  // Preserve the exclusion boundary until optional advice and detail are gone.
  for (const index of [1, 0, 2, 3]) {
    const excess = bytes(render()) - budget
    if (excess <= 0) break
    const part = parts[index]
    part.text = clip(part.text, Math.max(part.minimum, bytes(part.text) - excess))
  }
  const full = render()
  if (bytes(full) <= budget) return full
  // Even a compact slip must keep the readback and rejection rules intact.
  const compact = `先调 ${read} 核对原文。排除时采用编号填 NONE。`
  const short = `[#${card.id}]\n${compact}`
  if (budget < bytes(short)) return ''
  const summary = clip(clean(card.summary), budget - bytes(short) - 1)
  return summary ? `[#${card.id}] ${summary}\n${compact}` : short
}
