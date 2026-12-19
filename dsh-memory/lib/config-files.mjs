import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const recallDefaults = {
  perTurnPriming: true,
  primeMax: 3,
  primeMinScore: 0,
  primeMaxDf: 22,
  primeRecentCooldown: 8,
  emotionCue: true,
  emotionCueMaxChars: 80,
  anchor: true,
  anchorQuotes: 5,
  anchorChars: 150,
  arrival: true,
  arrivalChars: 2400,
  facts: true,
  factMax: 8,
  recallMaxChars: 2200,
  recency: { t0: 0.25, alpha: 0.8, floor: 0 },
  meetingGapMs: 2 * 60 * 60 * 1000,
}

export function normPath(p) {
  return String(p || '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase()
}

export function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

export const uniqueTempSuffix = () => '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
export const timestampedBackup = file => file + '.bak-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)

export function replaceText(file, text, suffix = uniqueTempSuffix()) {
  const tmp = file + suffix
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

export function createConfigFiles(root, defaults, { tmpSuffix, badConfig, backupOverrides }) {
  const config = join(root, 'config.json')
  const backup = join(root, 'config.json.bak')
  const diagnostics = join(root, 'diag.log')
  let lastGood = null

  const write = (file, text) => replaceText(file, text, tmpSuffix?.())

  function diag(msg) {
    try {
      mkdirSync(root, { recursive: true })
      appendFileSync(diagnostics, new Date().toISOString() + '  ' + msg + '\n', 'utf8')
    } catch {}
  }

  function load({ authorization = false } = {}) {
    let raw = null
    try { raw = readFileSync(config, 'utf8').replace(/^\uFEFF/, '') } catch {}
    if (raw === null) {
      if (authorization) return null
      try {
        mkdirSync(root, { recursive: true })
        write(config, JSON.stringify(defaults, null, 2))
      } catch {}
      return { ...defaults }
    }

    let parsed
    try { parsed = JSON.parse(raw) } catch {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (!authorization && raw !== lastGood) {
        // Hook processes start with an empty cache. Avoid replacing the same backup on every event.
        if (lastGood === null) try { lastGood = readFileSync(backup, 'utf8') } catch {}
        if (raw !== lastGood) try { write(backup, raw); lastGood = raw } catch {}
      }
      return { ...defaults, ...parsed }
    }
    if (authorization) return null

    diag(badConfig)
    let saved
    try {
      saved = JSON.parse(readFileSync(backup, 'utf8'))
    } catch {}
    return { ...defaults, ...saved, ...backupOverrides }
  }

  function save(cfg) {
    try {
      mkdirSync(root, { recursive: true })
      const text = JSON.stringify(cfg, null, 2)
      write(config, text)
      write(backup, text)
      lastGood = text
      return true
    } catch { return false }
  }

  return { load, save, diag }
}
