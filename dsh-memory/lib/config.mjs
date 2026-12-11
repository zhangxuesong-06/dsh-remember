// 配置与目录。
//
// 一个工作区 = 一条「身份线」的记忆库。换文件夹就是换一个人，
// 同一个文件夹里两只就会串——这是上一轮踩过的坑，这里用目录直接钉死。

import { existsSync } from 'node:fs'
import { createConfigFiles, normPath, recallDefaults } from './config-files.mjs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createHash } from 'node:crypto'

export const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')

function memoryHome() {
  if (process.env.DSH_MEMORY_HOME) return process.env.DSH_MEMORY_HOME
  const shared = join(homedir(), '.agent-memory', 'dsh')
  const legacy = join(DSH_HOME, 'dsh-memory')
  // 显式 DSH_HOME 的安装继续用旧布局；默认安装迁移后走共享仓库。
  if (process.env.DSH_HOME) return legacy
  return existsSync(shared) ? shared : legacy
}

export const HOME = memoryHome()
export const CFG_PATH = join(HOME, 'config.json')
// 上一份「读得动」的配置。读坏的时候退到这里，而不是拿默认值把用户的名单盖掉。
export const CFG_BAK = join(HOME, 'config.json.bak')
export const DIAG = join(HOME, 'diag.log')
export const SESSIONS_DIR = join(DSH_HOME, 'sessions')

export const DEFAULT_CFG = {
  enabled: true,
  scope: 'workspace',
  // 单线文件夹：整个文件夹就是一个人。空数组 = 哪都不生效。
  workspaces: [],
  // 多线文件夹：同一个文件夹里住着不止一只时，用这个把会话分到不同的线上。
  // 形状：[{ "name": "另一个工作区", "cwd": "D:\\path\\to\\workspace", "root": "session-xxx", "members": ["session-yyy"] }]
  // 一个 cwd 只要在 lines 里出现过，这个文件夹就**不再**是「整个文件夹一条线」：
  // 没登记的会话一律不写入、不注入——宁可它没记忆，也不要它记得别人的事。
  // 例外：这个 cwd 只登记了一条线，且它写了 "autoJoin": true —— 新会话自动归这条线。
  // （不加这个，每开一次新对话都要手动往 members 里加人；没人会加，新会话就全成了哑巴。）
  // 另一只搬进来的那天：删掉 autoJoin、给她也开一条线，剩下的自然被按住。
  lines: [],
  // 实时捕获：每一轮、每次工具调用都落盘，不用模型操心
  capture: true,
  // 群聊里「人」的显示名：群里靠它分「人说的」和「别的 bot 说的」，要和 relay 的显示名一致。
  // 写错不会报错，只会安静地少记（人的消息被当成鱼说的跳过）——所以它对不上时，去 diag.log
  // 看「跳过(非X)」那行的 X 是不是 relay 里的名字。
  humanName: 'human',
  // 挂载时把该工作区已有的会话倒进来（只倒一次，靠 seq 去重）
  backfillOnMount: true,
  // 子代理会话只补证据链（任务提示 + 工具/产物），不写模型之间的对话
  backfillSubagents: true,
  // 归档的会话不算记忆（他手动收起来的东西，别自作主张捞回来）
  includeArchived: false,
  ...recallDefaults,
  // 时间衰减（0.2.13.8）：幂律，不是半衰。
  //   t0    拐点（天）——比它近的几乎不动
  //   alpha 尾巴厚度——越大掉得越快
  //   floor 地板——只用来拖住归零
  // 为什么换掉半衰：半衰是「每天掉一样的比例」，于是「今天 vs 三天前」和
  // 「三个月 vs 四个月」掉得一样多；人的感觉正相反，近期陡、远期糊。
  //
  // 这组数是标定出来的，不是拍的。标定脚本：工具/标定-recency.mjs
  // 样本：工具/标定样本-20261101（**冻结**，两份库各 70 个探测词）——
  // 活库每天都长，用活库标出来的数第二天就对不上，这是 10-30 栽过的坑。
  // 两条线一起看（只压一头是作弊）：
  //   A 近期命中：今天和更早都说过这个词 → 第一行该落今天
  //   B 旧事找回：只在 4 天前说过 → 该找回那一段
  //
  // 冻结样本实测（内部测试账号 A / B）。三条前提缺一个数就不成立：
  //   ① 库：工具/标定样本-20261101（6.5 MB，两份库）
  //   ② 现在：同一目录的 NOW.txt，冻在 2026-11-01 09:50:37
  //      ——只冻库不冻时间，「今天」会跟着钟走，A 组的词进出，隔 20 分钟量出两个数（栽过）
  //   ③ 边距：A 组只收 minAge ≤ 0.9 天、B 组只收 ≥ 4.1 天
  //      ——卡在 1.0 / 4.0 边界上的词是刀刃样本，库一变就换身份
  //   旧·半衰30天           A 54%/33%   B 34%/33%
  //   t0=.25 α=.8 floor=0   A 90%/81%   B 43%/39%   ← 当前
  //
  // **别拿 A 的 90 去对比 0.2.13.7 的 81**：那是换了题，不是做得更好。
  // 边距把最难的刀刃词排除了，同一张卷子难度降了。只跟同样加了边距的
  // 「旧·半衰 54/33」比，才是同一个题。
  //
  // floor 从 0.03 降回 0 的理由：地板会把**所有**老段一起抬起来，
  // 该找的那段反倒更容易被别的老段压过去；冻结样本上 A+B 也是 0 更好。
  // 代价说在前面：**远期（几个月以上）没验过**——库里最老只有 7 天。
  // floor=0 时极老的事靠 idf 和 salience 撑；等有更长的库再定这条。
}

export { normPath }

// Personal scope requires a readable primary config, even when a backup exists.
export const { load: loadCfg, save: saveCfg, diag } = createConfigFiles(HOME, DEFAULT_CFG, {
  tmpSuffix: () => '.tmp',
  badConfig: '配置读不出来（格式坏了）：这次用上一份好的，没有就用默认值；**没有写盘**，把文件改好就会自动恢复。',
  backupOverrides: { scope: DEFAULT_CFG.scope },
})

export function sameWorkspace(a, b) {
  return normPath(a) === normPath(b)
}

export function workspaceLine(cfg, cwd, sid) {
  if (!cfg.enabled || !cwd || !sid) return undefined
  const lines = (cfg.lines || []).filter((line) => line && sameWorkspace(line.cwd, cwd))
  if (!lines.length) {
    if (!personalWorkspace(cfg, cwd) && !(cfg.workspaces || []).some((workspace) => sameWorkspace(workspace, cwd))) return undefined
    return { cwd, name: null }
  }
  for (const line of lines) {
    if (line.root === sid || (Array.isArray(line.members) && line.members.includes(sid))) {
      return { cwd, name: line.name || 'line' }
    }
  }
  if (lines.length === 1 && lines[0].autoJoin === true) return { cwd, name: lines[0].name || 'line' }
  return false
}

export function personalWorkspace(cfg, cwd) {
  return cfg.enabled === true && cfg.scope === 'personal' && typeof cwd === 'string' && isAbsolute(cwd)
    && Array.isArray(cfg.lines) && !cfg.lines.some(line => line?.cwd && sameWorkspace(line.cwd, cwd))
}

// 每个工作区（或每条线）一个库：目录名可读（用文件夹名/线名），后缀用路径哈希，避免同名撞车
export function workspaceDir(cwd, lineName) {
  const full = normPath(cwd) + (lineName ? '::' + lineName : '')
  const hash = createHash('sha1').update(full).digest('hex').slice(0, 8)
  const baseRaw = lineName || full.split('::')[0].split('\\').filter(Boolean).pop() || 'root'
  const base = baseRaw.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 40) || 'ws'
  return join(HOME, `${base}-${hash}`)
}
