// 识别当前机器上装了哪些 harness，以及它们是否已经装过记忆。
//
// 这里只做“发现”，不做写入。安装器拿到结果后再决定用哪个 adapter。
// 判断优先看“已经装过”的显式标记，其次才看目录是否存在——避免把
// 只是装了 DSH、但没装记忆的机器误判成“要更新 DSH 记忆”。
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { ADAPTERS } from './adapters/index.mjs'
import { readJson as readConfig } from '../dsh-memory/lib/config-files.mjs'

export const HARNESSES = Object.keys(ADAPTERS)

function readJson(file) {
  try { return readConfig(file) } catch { return null }
}

const exists = fs.existsSync

export function detectHarnesses({ home = os.homedir(), repoRoot = process.cwd(), codexHome = path.join(home, '.codex'), dshHome = '' } = {}) {
  const out = []
  function add(id, installed, markers, install, details = {}) {
    const { label, packageDir } = ADAPTERS[id].meta
    out.push({ id, label, installed, ...details, markers: markers.filter(exists), adapter: path.join(repoRoot, packageDir), install })
  }

  // ——— DSH ———
  const dshRoot = path.resolve(dshHome || path.join(home, '.dsh'))
  const dshInstalled = path.join(dshRoot, 'profiles', 'node_modules', 'dsh-memory')
  const sharedDshMemory = path.join(home, '.agent-memory', 'dsh')
  const dshConfig = path.join(process.env.DSH_MEMORY_HOME || (
    !dshHome && exists(sharedDshMemory) ? sharedDshMemory : path.join(dshRoot, 'dsh-memory')
  ), 'config.json')
  const profiles = ['desktop', 'web'].flatMap((id) => {
    const manifest = path.join(dshRoot, 'profiles', id, 'package.json')
    if (!exists(manifest)) return []
    const bundles = readJson(manifest)?.dsh?.profile?.bundles
    const registered = Array.isArray(bundles) && bundles.includes('dsh-memory')
    let packageAvailable = false
    try {
      const resolve = createRequire(manifest).resolve
      resolve('dsh-memory')
      resolve('dsh-memory/cordis.patch.yml')
      packageAvailable = true
    } catch {}
    return [{ id, manifest, registered, packageAvailable }]
  })
  if (exists(dshRoot) || profiles.length) {
    add('dsh', exists(dshInstalled) || exists(dshConfig) || profiles.some(p => p.registered || p.packageAvailable),
      [dshInstalled, dshConfig, ...profiles.map(p => p.manifest)],
      'powershell -ExecutionPolicy Bypass -File dsh-memory/install.ps1', { profiles })
  }

  // ——— OpenCode ———
  const ocRoot = path.join(home, '.config', 'opencode')
  const ocConfig = path.join(ocRoot, 'opencode.json')
  const ocConfigC = path.join(ocRoot, 'opencode.jsonc')
  const ocJson = readJson(ocConfig) || readJson(ocConfigC)
  const ocPlugins = ocJson && Array.isArray(ocJson.plugins) ? ocJson.plugins : []
  const ocMemory = path.join(home, '.opencode-mem')
  if (exists(ocRoot) || exists(ocMemory)) {
    const installed = ocPlugins.some(p => /self-memory|agent-memory/.test(JSON.stringify(p || '')))
      || exists(path.join(ocMemory, 'stream.jsonl'))
    add('opencode', installed, [ocConfig, ocConfigC, ocMemory],
      '把 plugin/self-memory 的绝对路径加进 ~/.config/opencode/opencode.json 的 plugins')
  }

  // ——— WorkBuddy ———
  const wbRoot = path.join(home, '.workbuddy')
  const wbSettings = path.join(wbRoot, 'settings.json')
  const wbSkill = path.join(wbRoot, 'skills', 'self-memory', 'bin', 'mem.mjs')
  const wbJson = readJson(wbSettings)
  const wbHooks = wbJson && wbJson.hooks ? JSON.stringify(wbJson.hooks) : ''
  const wbInstalled = wbHooks.includes('self-memory') || exists(wbSkill)
  if (exists(wbRoot)) {
    add('workbuddy', wbInstalled, [wbSettings, wbSkill], 'node workbuddy-memory/install.mjs')
  }

  // ——— ZCode ———
  const zcRoot = path.join(home, '.zcode')
  const zcCliConfig = path.join(zcRoot, 'cli', 'config.json')
  const zcJson = readJson(zcCliConfig)
  const zcConfigText = zcJson ? JSON.stringify(zcJson) : ''
  const zcLegacyStream = path.join(zcRoot, 'memory', 'stream.jsonl')
  const zcSharedStream = path.join(home, '.agent-memory', 'zcode', 'stream.jsonl')
  const zcConfigured = /zcode-memory|hx-local/.test(zcConfigText)
  const zcInstalled = zcConfigured || exists(zcLegacyStream) || exists(zcSharedStream)
  if (exists(zcRoot)) {
    add('zcode', zcInstalled, [zcCliConfig, zcLegacyStream, zcSharedStream],
      'node agent-memory/tools/zcode-market.mjs（然后在插件市场里安装 zcode-memory，重启 ZCode）')
  }

  const codexConfig = path.join(codexHome, 'config.toml')
  if (exists(codexHome)) {
    let configured = false
    try {
      configured = /^\[plugins\."codex-memory@local-agent-memory"\]\s*$/m.test(fs.readFileSync(codexConfig, 'utf8'))
    } catch {}
    add('codex', configured, [codexConfig], 'node codex-memory/install.mjs')
  }
  return out
}

// 自动选择：只选“已经装过”的；没有装过的只在唯一候选时才选。
// 多个候选就返回 ambiguous，让安装器要求显式 --harness，绝不猜。
export function chooseHarness(candidates, requested = 'auto') {
  if (requested && requested !== 'auto') {
    const hit = candidates.find((c) => c.id === requested)
    if (!hit) return { ok: false, reason: `没有发现 ${requested}；先确认它装在本机。`, candidates }
    return { ok: true, harness: hit }
  }
  const installed = candidates.filter((c) => c.installed)
  if (installed.length === 1) return { ok: true, harness: installed[0] }
  if (installed.length > 1) return { ok: false, reason: '多个 harness 都装过记忆，请显式指定 --harness。', candidates: installed, ambiguous: true }
  if (candidates.length === 1) return { ok: true, harness: candidates[0] }
  if (candidates.length > 1) return { ok: false, reason: '发现了多个 harness，但都没有装过记忆，请显式指定 --harness。', candidates, ambiguous: true }
  return { ok: false, reason: `没有发现可用 harness（${HARNESSES.join(' / ')}）。`, candidates }
}
