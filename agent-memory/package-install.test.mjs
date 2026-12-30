import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { caseRef, digest } from '../dsh-memory/lib/memory-cards.mjs'
import { caseSource, mapRow } from '../dsh-memory/lib/memory-case-source.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-install-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, env: { ...process.env, USERPROFILE: dir, HOME: dir, DSH_HOME: '', DSH_MEMORY_HOME: '', ZCODE_MARKET_HOME: path.join(dir, 'market') } }
}

function run(binary, args, env) {
  const result = spawnSync(binary, args, { cwd: repo, env, encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, result.error?.message || result.stdout + result.stderr)
  return result.stdout
}

test('安装遇到短暂占用时完成切换，持续失败时恢复旧包', async t => {
  const { replacePackage } = await import('./tools/build-package.mjs')
  const { dir } = fixture(t)
  const target = path.join(dir, 'package')
  const install = version => replacePackage(target, staging => fs.writeFileSync(path.join(staging, 'version'), version))
  const installed = () => fs.readFileSync(path.join(target, 'version'), 'utf8')
  install('one')
  const rename = fs.renameSync
  let blocked = 2
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(from) === 'next' && to === target && blocked > 0) {
      blocked--
      throw Object.assign(new Error('busy package'), { code: 'EPERM' })
    }
    rename(from, to)
  })
  install('two')
  assert.equal(installed(), 'two')
  blocked = Infinity
  assert.throws(() => install('three'), { code: 'EPERM' })
  assert.equal(installed(), 'two')
  assert.deepEqual(fs.readdirSync(dir), ['package'])
})

test('五端显式 --from-repo 直连仓库，常规重装恢复独立入口', async t => {
  const { dir, env } = fixture(t)
  const { planInstall, parseArgs } = await import('./install.mjs')
  const { buildMarketplace } = await import('../codex-memory/install.mjs')
  const { buildPackage } = await import('./tools/build-package.mjs')
  const args = parseArgs(['--from-repo'])
  assert.equal(args.fromRepo, true)
  assert.throws(() => parseArgs(['--workspace', '--dry-run']), /--workspace/)
  const plan = id => planInstall({ id }, { home: dir, ...args })
  for (const id of ['workbuddy', 'zcode', 'dsh', 'codex']) {
    assert.equal(plan(id).command.at(-1), id === 'dsh' ? '-FromRepo' : '--from-repo')
  }
  const oc = plan('opencode')
  fs.mkdirSync(path.dirname(oc.config), { recursive: true })
  fs.writeFileSync(oc.config, JSON.stringify({ plugins: [oc.installed, 'other'] }))
  const install = ['agent-memory/install.mjs', '--harness', 'opencode', '--from-repo']
  const preview = run(process.execPath, [...install, '--dry-run'], env)
  assert.match(preview, /开发模式/)
  assert.doesNotMatch(preview, /构建独立包/)
  assert.deepEqual(json(oc.config).plugins, [oc.installed, 'other'])
  const typo = spawnSync(process.execPath, [...install, '--dry-ru'], { cwd: repo, env, encoding: 'utf8', windowsHide: true })
  assert.notEqual(typo.status, 0)
  assert.match(typo.stderr, /--dry-ru/)
  assert.deepEqual(json(oc.config).plugins, [oc.installed, 'other'])
  run(process.execPath, install, env)
  assert.deepEqual(json(oc.config).plugins, [oc.adapter.replaceAll('\\', '/'), 'other'])
  const url = file => pathToFileURL(path.join(repo, file)).href
  for (const fromRepo of [true, false]) {
    const check = (target, file) => assert.equal(fs.readFileSync(target, 'utf8').includes(url(file)), fromRepo, file)
    const co = path.join(buildMarketplace(path.join(dir, 'marketplace'), { fromRepo }), 'plugins/codex-memory')
    for (const file of ['codex-memory/hook.mjs', 'agent-memory/recall.mjs']) check(path.join(co, file), file)
    const recall = path.join(co, 'agent-memory/recall.mjs')
    assert.equal(JSON.parse(run(process.execPath, [recall, 'methods', 'show', 'unauthorized', 'ref'],
      { ...env, MEMORY_CASE_RECALL: 'auto', MEMORY_CASE_SOURCES: '{}' })).state, 'denied')
    if (fromRepo) {
      const ledger = path.join(dir, 'synthetic ledger')
      fs.mkdirSync(ledger)
      const row = { id: 1, kind: 'decision', text: 'wavelamp', ws: repo }
      fs.writeFileSync(path.join(ledger, 'stream.jsonl'), JSON.stringify(row) + '\n')
      const settings = { ...env, CODEX_MEMORY_HOME: ledger, MEMORY_CASE_RECALL: 'manual' }
      run(process.execPath, [path.join(co, 'dsh-memory/lib/memory-case-index.mjs'), '--sync', 'codex', ledger], settings)
      const result = JSON.parse(run(process.execPath, [recall, 'recall', 'wavelamp', '--cases'], settings))
      assert.equal(result.cards.length, 1)
    }
    for (const [id, files] of [['dsh', ['index.js', 'cli.mjs']], ['zcode', ['bin/hook.mjs', 'bin/mcp.mjs', 'bin/cli.mjs']]]) {
      const root = path.join(dir, id)
      buildPackage(id, root, { fromRepo })
      for (const file of files) check(path.join(root, file), id + '-memory/' + file)
      if (id === 'dsh' && fromRepo) {
        const loaded = await import(pathToFileURL(path.join(root, 'index.js')).href)
        assert.equal(loaded.apply, (await import('../dsh-memory/index.js')).apply)
      }
    }
    run(process.execPath, ['workbuddy-memory/install.mjs', ...(fromRepo ? ['--from-repo'] : [])], env)
    check(path.join(dir, '.workbuddy/skills/self-memory/bin/mem.mjs'), 'workbuddy-memory/bin/mem.mjs')
    const worker = path.join(dir, '.workbuddy/skills/self-memory/bin/memory-case-index.mjs.main.mjs')
    assert.equal(fs.existsSync(worker), fromRepo)
  }
})

test('直引在新进程中跟随已登记的文件，工作目录中的同名文件不生效', async t => {
  const { dir, env } = fixture(t)
  const { copyPackageFiles } = await import('./tools/build-package.mjs')
  const checkout = path.join(dir, '合成仓库 #1')
  const installed = path.join(dir, 'installed')
  const entry = path.join(installed, 'recall.mjs')
  fs.mkdirSync(checkout)
  fs.writeFileSync(path.join(dir, 'recall.mjs'), 'throw Error("unexpected cwd")')
  const source = path.join(checkout, 'recall.mjs')
  fs.writeFileSync(source, 'console.log("before")')
  copyPackageFiles(installed, checkout, ['recall.mjs'], { fromRepo: true })
  const read = () => spawnSync(process.execPath, [entry], { cwd: dir, env, encoding: 'utf8', windowsHide: true }).stdout.trim()
  assert.equal(read(), 'before')
  fs.writeFileSync(source, 'console.log("after")')
  assert.equal(read(), 'after')
})

test('DSH 适配器识别桌面接线缺失，并修复 DSH_HOME 下选定的 profile', { skip: process.platform !== 'win32' }, (t) => {
  const { dir, env } = fixture(t)
  const dshHome = path.join(dir, 'custom dsh')
  const desktop = path.join(dshHome, 'profiles', 'desktop', 'package.json')
  const web = path.join(dshHome, 'profiles', 'web', 'package.json')
  const installed = path.join(dshHome, 'profiles', 'node_modules', 'dsh-memory')
  const memory = path.join(dir, 'selected ledger')
  const config = path.join(memory, 'config.json')
  const configText = '{"enabled":true,"workspaces":["synthetic-project"],"backfillOnMount":false}'
  const webText = '{"dsh":{"profile":{"bundles":["dsh-memory"]}}}'
  const desktopText = '{"dependencies":{"other":"1.0.0"},"dsh":{"profile":{"bundles":["existing"]}}}'
  for (const [file, text] of [[desktop, desktopText], [web, webText], [config, configText]]) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  const testEnv = { ...env, DSH_HOME: dshHome, DSH_MEMORY_HOME: memory }
  run(process.execPath, ['agent-memory/tools/build-package.mjs', 'dsh', installed], testEnv)
  const install = ['agent-memory/install.mjs', '--harness', 'dsh', '--profile', 'desktop']
  const detect = () => JSON.parse(run(process.execPath, [...install, '--json'], testEnv)).choice.harness
  const before = detect()
  assert.equal(before.installed, true)
  assert.deepEqual(before.profiles.map(({ id, registered, packageAvailable }) => [id, registered, packageAvailable]),
    [['desktop', false, true], ['web', true, true]])
  const pointsToRepo = () => fs.readFileSync(path.join(installed, 'index.js'), 'utf8')
    .includes(pathToFileURL(path.join(repo, 'dsh-memory/index.js')).href)
  run(process.execPath, [...install, '--from-repo'], testEnv)
  assert.equal(pointsToRepo(), true)
  run(process.execPath, install, testEnv)
  assert.equal(pointsToRepo(), false)
  assert.deepEqual(json(desktop), {
    dependencies: { other: '1.0.0' }, dsh: { profile: { bundles: ['existing', 'dsh-memory'] } },
  })
  assert.deepEqual(detect().profiles.map(({ id, registered, packageAvailable }) => [id, registered, packageAvailable]),
    [['desktop', true, true], ['web', true, true]])
  assert.equal(fs.readFileSync(web, 'utf8'), webText)
  assert.equal(fs.readFileSync(config, 'utf8'), configText)
  assert.equal(fs.existsSync(path.join(dshHome, 'dsh-memory')), false)
  const repairedDesktop = fs.readFileSync(desktop, 'utf8')
  fs.writeFileSync(web, desktopText)
  run(process.execPath, ['agent-memory/install.mjs', '--harness', 'dsh', '--profile', 'web'], testEnv)
  assert.deepEqual(json(web).dsh.profile.bundles, ['existing', 'dsh-memory'])
  assert.equal(fs.readFileSync(desktop, 'utf8'), repairedDesktop)
})

test('OpenCode 从源码运行维护，运行时缓存只保存宿主模块', (t) => {
  const { dir, env } = fixture(t)
  const entry = pathToFileURL(path.join(repo, 'plugin', 'self-memory', 'index.js')).href
  const row = { kind: 'decision', text: '原文\n逐字回读', ws: dir, id: 'old' }
  const line = JSON.stringify(row)
  const source = caseSource('opencode', dir, dir)
  const ref = caseRef(mapRow(source, row, 'stream', 0, digest(line), Buffer.byteLength(line)).ref)
  fs.writeFileSync(path.join(dir, 'stream.jsonl'), line + '\n')
  const code = `
    import { registerHooks } from 'node:module'
    import fs from 'node:fs'
    import path from 'node:path'
    import { setTimeout } from 'node:timers/promises'
    registerHooks({ resolve(name, context, next) {
      return name === '@opencode/plugin'
        ? { url: 'data:text/javascript,export const Plugin={define:value=>value}', shortCircuit: true }
        : next(name, context)
    } })
    const { default: plugin } = await import(${JSON.stringify(entry)})
    const root = process.env.OPENCODE_MEM_HOME
    const hooks = new Map()
    const tools = new Map()
    const hook = async (name, handler) => { hooks.set(name, handler); return () => {} }
    const transform = callback => callback({ namespace() {}, add: tool => tools.set(tool.options.namespace + '.' + tool.name, tool) })
    const cleanup = await plugin.setup({
      location: { directory: root }, session: { hook, context: () => [] }, tool: { hook, transform }, event: {}, command: {},
    })
    if (typeof cleanup !== 'function') throw new Error('Plugin setup failed')
    const proof = await tools.get('mem.read').execute({ ref: ${JSON.stringify(ref)} })
    const file = path.join(root, 'maintenance.json')
    const lock = path.join(root, '.maintenance-lock')
    if (fs.existsSync(file) || fs.existsSync(lock)) throw new Error('Maintenance ran during setup')
    await hooks.get('experimental.idle')({ sessionID: 'synthetic' })
    const finished = () => fs.existsSync(file) && !fs.existsSync(lock)
    for (let i = 0; !finished() && i < 100; i++) await setTimeout(50)
    if (!finished()) throw new Error('Maintenance did not finish')
    const cache = path.join(root, 'runtime')
    const bundles = fs.readdirSync(cache, { recursive: true, withFileTypes: true })
    const cacheBytes = bundles.filter(item => item.isFile()).reduce((total, item) => {
      const text = fs.readFileSync(path.join(item.parentPath, item.name), 'utf8')
      return total + Buffer.byteLength(text.replace(/\\r?\\n/g, '\\r\\n'))
    }, 0)
    console.log(JSON.stringify({
      proof: JSON.parse(proof.content),
      tools: [...tools.keys()],
      maintenance: JSON.parse(fs.readFileSync(file, 'utf8')),
      cacheBytes,
      cacheFiles: fs.readdirSync(cache, { recursive: true }).map(name => path.basename(name)),
    }))
    await cleanup()
  `
  const config = { ...env, OPENCODE_MEM_HOME: dir, MEMORY_CASE_RECALL: 'off', MEMORY_DISABLE_MAINTENANCE: '0' }
  delete config.MEMORY_CASE_SOURCES
  const result = JSON.parse(run(process.execPath, ['--input-type=module', '-e', code], config))
  assert.deepEqual(result.proof, { state: 'exact', text: row.text })
  assert.ok(!result.tools.includes('method.find'))
  assert.equal(result.maintenance.root, dir)
  assert.ok(result.maintenance.snapshot)
  assert.ok(result.cacheFiles.includes('mem-plugin.mjs'))
  assert.ok(!result.cacheFiles.includes('mem-maintenance.mjs'))
  assert.ok(!result.cacheFiles.includes('mem-core.mjs'))
  assert.ok(!result.cacheFiles.includes('mem-journal.mjs'))
  assert.ok(result.cacheFiles.includes('memory-case-source.mjs'))
  assert.ok(!result.cacheFiles.includes('memory-case-index.mjs'))
  assert.ok(!result.cacheFiles.includes('memory-case-hint.mjs'))
  assert.ok(!result.cacheFiles.includes('memory-method-recall.mjs'))
  assert.ok(result.cacheFiles.includes('mem-runtime.mjs'))
  const baselineBytes = 87_469 // ccfde0f, CRLF runtime bytes
  assert.ok(result.cacheBytes - baselineBytes <= 32 * 1024, `OpenCode runtime growth: ${result.cacheBytes - baselineBytes} B`)
  const methods = path.join(dir, 'methods')
  fs.mkdirSync(methods)
  const active = JSON.parse(run(process.execPath, ['--input-type=module', '-e', code], {
    ...config, OPENCODE_MEM_HOME: methods, MEMORY_CASE_SOURCES: '{}',
  }))
  assert.equal(active.proof.state, 'denied')
  assert.ok(active.tools.includes('method.find') && active.tools.includes('method.read'))
  assert.ok(active.cacheFiles.includes('memory-case-index.mjs'))
  assert.ok(!active.cacheFiles.includes('memory-case-hint.mjs'))
})

test('OpenCode 独立安装替换源码登记，版本化模块能执行后台索引和维护', {
  skip: !fs.existsSync(new URL('./node_modules/esbuild', import.meta.url)),
}, t => {
  const { dir, env } = fixture(t)
  const config = path.join(dir, '.config', 'opencode')
  const file = path.join(config, 'opencode.json')
  const installed = path.join(dir, '.config', 'agent-memory', 'plugin', 'self-memory')
  const ledger = path.join(dir, 'ledger')
  fs.mkdirSync(config, { recursive: true })
  fs.mkdirSync(ledger)
  const source = path.join(repo, 'plugin', 'self-memory')
  fs.writeFileSync(file, JSON.stringify({ plugins: ['other', source, source + path.sep, installed] }))
  const install = ['agent-memory/install.mjs', '--harness', 'opencode']
  run(process.execPath, [...install, '--dry-run'], env)
  assert.equal(fs.existsSync(installed), false)
  for (let i = 0; i < 2; i++) run(process.execPath, install, env)
  assert.deepEqual(json(file).plugins, ['other', installed.replaceAll('\\', '/')])
  const files = fs.readdirSync(installed)
  const worker = path.join(installed, files.find(name => /^runtime-.*\.mjs$/.test(name)))
  assert.equal(files.length, 3)
  const row = JSON.stringify({ id: 'one', kind: 'decision', text: '合成回读', ws: dir }) + '\n'
  fs.writeFileSync(path.join(ledger, 'stream.jsonl'), row)
  run(process.execPath, [worker, '--sync', 'opencode', ledger], env)
  assert.ok(fs.readdirSync(ledger).some(name => name.endsWith('.sqlite')))
  run(process.execPath, [worker, '--root', ledger, '--due', '--replay-projections'], env)
  assert.ok(json(path.join(ledger, 'maintenance.json')).snapshot)
  assert.equal(fs.readFileSync(path.join(ledger, 'stream.jsonl'), 'utf8'), row)
  // The host can inspect the entry well before setup. Keep load errors until then.
  fs.renameSync(worker, worker + '.missing')
  run(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { registerHooks } from 'node:module'
    registerHooks({resolve: (name, ctx, next) => name === '@opencode/plugin'
      ? { url: 'data:text/javascript,export const Plugin={define:value=>value}', shortCircuit: true }
      : next(name, ctx)})
    const { default: plugin } = await import(${JSON.stringify(pathToFileURL(path.join(installed, 'index.js')).href)})
    await new Promise(resolve => setImmediate(resolve))
    await assert.rejects(plugin.setup({}), { code: 'ERR_MODULE_NOT_FOUND' })
  `], { ...env, OPENCODE_MEM_HOME: ledger })
})

test('Windows DSH 安装复用发布清单，升级移除开发文件并保留现有配置', { skip: process.platform !== 'win32' }, async (t) => {
  const { dir, env } = fixture(t)
  const dsh = path.join(dir, '.dsh')
  const profile = path.join(dsh, 'profiles', 'desktop')
  const installed = path.join(dsh, 'profiles', 'node_modules', 'dsh-memory')
  const config = path.join(dsh, 'dsh-memory', 'config.json')
  fs.mkdirSync(profile, { recursive: true })
  fs.mkdirSync(installed, { recursive: true })
  fs.mkdirSync(path.dirname(config), { recursive: true })
  fs.writeFileSync(path.join(profile, 'package.json'), '{"dsh":{"profile":{"bundles":["existing"]}}}')
  fs.writeFileSync(path.join(installed, 'package.json'), '{"name":"dsh-memory"}')
  fs.writeFileSync(path.join(installed, 'selftest.mjs'), 'old test')
  fs.writeFileSync(config, '{"workspaces":[],"enabled":false}')
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(repo, 'dsh-memory/install.ps1')]
  run('powershell.exe', args, env)
  run('powershell.exe', args, env)
  const actual = fs.readdirSync(installed, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(installed, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
  const listed = json(path.join(repo, 'dsh-memory/package.json')).files
  assert.deepEqual(actual.toSorted(), ['package.json', ...listed].toSorted())
  assert.ok(!actual.some((file) => /selftest|smoke|\.test\.|验-/.test(file)))
  assert.deepEqual(json(path.join(profile, 'package.json')).dsh.profile.bundles, ['existing', 'dsh-memory'])
  assert.deepEqual(json(config), { workspaces: [], enabled: false })
  const help = run(process.execPath, [path.join(installed, 'cli.mjs'), '--help'], env)
  for (const entry of ['--cases', 'case-index-sync', 'show', 'verify', 'lines']) assert.ok(help.includes(entry), entry)
  assert.equal(typeof (await import(pathToFileURL(path.join(installed, 'index.js')))).apply, 'function')
})

test('DSH 桌面通过 pnpm 登记依赖、幂等升级并在卸载时同步移除', {
  skip: process.platform !== 'win32' || !process.env.DSH_TEST_PNPM_ENTRY,
}, (t) => {
  const { dir, env } = fixture(t)
  const desktop = path.join(dir, '.dsh', 'profiles', 'desktop')
  const manifest = path.join(desktop, 'package.json')
  const lock = path.join(desktop, 'pnpm-lock.yaml')
  const linked = path.join(desktop, 'node_modules', 'dsh-memory')
  const shared = path.join(desktop, '..', 'node_modules', 'dsh-memory')
  fs.mkdirSync(desktop, { recursive: true })
  fs.writeFileSync(manifest, JSON.stringify({ name: 'dsh-profile-desktop', private: true,
    dsh: { profile: { bundles: ['existing'] } } }))
  fs.writeFileSync(path.join(desktop, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  const pnpm = path.join(dir, '临时 pnpm')
  const testEnv = { ...env, DSH_PNPM_ENTRY: process.env.DSH_TEST_PNPM_ENTRY, PNPM_HOME: pnpm,
    LOCALAPPDATA: dir, APPDATA: dir, npm_config_store_dir: path.join(pnpm, 'store') }
  const install = ['agent-memory/install.mjs', '--harness', 'dsh', '--profile', 'desktop']
  run(process.execPath, install, testEnv)
  assert.equal(json(manifest).dependencies?.['dsh-memory'], 'link:../node_modules/dsh-memory')
  assert.equal(fs.realpathSync(linked), fs.realpathSync(shared))
  assert.match(fs.readFileSync(lock, 'utf8'), /dsh-memory:\r?\n\s+specifier: link:\.\.\/node_modules\/dsh-memory/)
  const first = [manifest, lock].map(file => fs.readFileSync(file, 'utf8'))
  run(process.execPath, install, testEnv)
  assert.deepEqual([manifest, lock].map(file => fs.readFileSync(file, 'utf8')), first)
  assert.equal(fs.realpathSync(linked), fs.realpathSync(shared))

  const uninstall = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(repo, 'dsh-memory/uninstall.ps1'), '-Profile', 'desktop']
  const aborted = spawnSync('powershell.exe', [...uninstall, '-PnpmEntry', path.join(dir, 'missing-pnpm.cjs')],
    { cwd: repo, env: testEnv, encoding: 'utf8', windowsHide: true })
  assert.equal(aborted.status, 1, aborted.error?.message)
  assert.match(aborted.stderr, /missing-pnpm\.cjs/)
  assert.deepEqual([manifest, lock].map(file => fs.readFileSync(file, 'utf8')), first)
  assert.equal(fs.realpathSync(linked), fs.realpathSync(shared))

  run('powershell.exe', uninstall, testEnv)
  assert.equal(json(manifest).dependencies?.['dsh-memory'], undefined)
  assert.deepEqual(json(manifest).dsh.profile.bundles, ['existing'])
  assert.equal(fs.existsSync(linked), false)
  assert.equal(fs.existsSync(shared), false)
  assert.doesNotMatch(fs.readFileSync(lock, 'utf8'), /dsh-memory:/)
})

test('WorkBuddy 只更新 Magpie 的 self-memory，保留链接并拒绝其他技能', t => {
  const { dir, env } = fixture(t)
  const link = path.join(dir, '.workbuddy/skills/self-memory')
  const skills = path.join(dir, '.config/magpie/library/skills')
  const target = path.join(skills, 'self-memory')
  const other = path.join(skills, 'other')
  for (const folder of [path.dirname(link), target, other]) fs.mkdirSync(folder, { recursive: true })
  const args = ['workbuddy-memory/install.mjs', '--from-repo']
  fs.symlinkSync(target, link, 'junction')
  run(process.execPath, args, { ...env, WORKBUDDY_SKILL_DIR: other })
  assert.ok(fs.lstatSync(link).isSymbolicLink())
  assert.ok(fs.existsSync(path.join(target, 'bin/mem.mjs')))
  fs.unlinkSync(link)
  fs.symlinkSync(other, link, 'junction')
  const blocked = spawnSync(process.execPath, args, { cwd: repo, env, encoding: 'utf8', windowsHide: true })
  assert.match(blocked.stderr, /非预期的 self-memory/)
  assert.deepEqual(fs.readdirSync(other), [])
})

test('WorkBuddy 升级保留自定义文件，安装中途失败仍能使用旧版', t => {
  const { dir, env } = fixture(t)
  const bin = path.join(dir, '.workbuddy/skills/self-memory/bin')
  const prior = path.join(bin, 'artifact-files.mjs')
  const conflict = path.join(bin, 'mem.mjs')
  const args = ['workbuddy-memory/install.mjs']
  fs.mkdirSync(conflict, { recursive: true })
  fs.writeFileSync(prior, 'previous')
  const failed = spawnSync(process.execPath, args, { cwd: repo, env, windowsHide: true })
  assert.notEqual(failed.status, 0)
  assert.equal(fs.readFileSync(prior, 'utf8'), 'previous')
  fs.rmdirSync(conflict)
  fs.writeFileSync(path.join(bin, 'custom'), 'keep')
  run(process.execPath, args, env)
  assert.notEqual(fs.readFileSync(prior, 'utf8'), 'previous')
  assert.equal(fs.readFileSync(path.join(bin, 'custom'), 'utf8'), 'keep')
  const worker = path.join(bin, 'memory-case-index.mjs.main.mjs')
  const installed = fs.readFileSync(conflict)
  fs.writeFileSync(worker, 'custom worker')
  const blocked = spawnSync(process.execPath, [...args, '--from-repo'], { cwd: repo, env, encoding: 'utf8', windowsHide: true })
  assert.notEqual(blocked.status, 0)
  assert.match(blocked.stderr, /已有自定义文件/)
  assert.equal(fs.readFileSync(worker, 'utf8'), 'custom worker')
  assert.deepEqual(fs.readFileSync(conflict), installed)
})

test('独立包构建保护已经存在的无关目录', (t) => {
  const { dir, env } = fixture(t)
  const destination = path.join(dir, 'unrelated')
  fs.mkdirSync(destination)
  const original = path.join(destination, 'keep.txt')
  fs.writeFileSync(original, 'keep')
  const result = spawnSync(process.execPath,
    [path.join(repo, 'agent-memory/tools/build-package.mjs'), 'dsh', destination], { cwd: repo, env, encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.equal(fs.readFileSync(original, 'utf8'), 'keep')
})

test('ZCode 默认只安装记忆，保留已有市场和 Superpowers，并可独立加载核心', (t) => {
  const { dir, env } = fixture(t)
  const source = path.join(env.ZCODE_MARKET_HOME, 'plugins', 'superpowers')
  const cli = path.join(dir, '.zcode', 'cli')
  fs.mkdirSync(source, { recursive: true })
  fs.mkdirSync(cli, { recursive: true })
  fs.writeFileSync(path.join(source, 'owned.txt'), 'keep')
  fs.writeFileSync(path.join(env.ZCODE_MARKET_HOME, 'marketplace.json'), JSON.stringify({
    name: 'hx-local', plugins: [{ name: 'superpowers', source: './plugins/superpowers', version: '1.0.0' }],
  }))
  fs.writeFileSync(path.join(cli, 'config.json'), '{"plugins":{"enabledPlugins":{"superpowers@hx-local":false}}}')
  run(process.execPath, [path.join(repo, 'agent-memory/tools/zcode-market.mjs')], env)
  const db = json(path.join(cli, 'plugins', 'installed_plugins.json'))
  assert.deepEqual(db.plugins.map((item) => item.id), ['zcode-memory@hx-local'])
  assert.deepEqual(json(path.join(cli, 'config.json')).plugins.enabledPlugins,
    { 'superpowers@hx-local': false, 'zcode-memory@hx-local': true })
  assert.equal(fs.readFileSync(path.join(source, 'owned.txt'), 'utf8'), 'keep')
  assert.deepEqual(json(path.join(env.ZCODE_MARKET_HOME, 'marketplace.json')).plugins.map((item) => item.name),
    ['superpowers', 'zcode-memory'])
  assert.equal(fs.existsSync(path.join(db.plugins[0].installPath, 'test.mjs')), false)
  const installedReadme = path.join(db.plugins[0].installPath, 'README.md')
  assert.equal(fs.existsSync(installedReadme), false)
  fs.writeFileSync(installedReadme, 'old installed README')
  run(process.execPath, [path.join(repo, 'agent-memory/tools/zcode-market.mjs')], env)
  assert.equal(fs.existsSync(installedReadme), false)
  const help = run(process.execPath, [path.join(db.plugins[0].installPath, 'bin', 'cli.mjs'), '--help'], env)
  for (const entry of ['--cases', 'case-index-sync', 'backfill --subagents', 'maint <参数>']) assert.ok(help.includes(entry), entry)
  const code = `import { tokenize } from ${JSON.stringify(pathToFileURL(path.join(db.plugins[0].installPath, 'lib', 'tokenize.mjs')).href)}; console.log(tokenize('check').length)`
  assert.equal(run(process.execPath, ['--input-type=module', '-e', code], env).trim(), '1')
})
