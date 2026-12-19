// 原文召回分词，由 OpenCode 和跨库只读查询共享。
const CJK = /[\u4e00-\u9fff]+/g
const LATIN = /[a-zA-Z][a-zA-Z0-9_.\-]*/g

export function tok(s) {
  const o = []
  for (const r of String(s).match(CJK) || []) {
    if (r.length === 1) o.push(r)
    else for (let i = 0; i + 1 < r.length; i++) o.push(r.slice(i, i + 2))
  }
  for (const word of String(s).match(LATIN) || []) o.push(word.toLowerCase())
  return o
}
