import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { digest } from '../../dsh-memory/lib/memory-cards.mjs'
import { caseSource, runCaseSync } from '../../dsh-memory/lib/memory-case-index.mjs'
import { testObservation } from '../../dsh-memory/lib/memory-case-hint.mjs'
import { openJournal } from '../../tools/mem-journal-write.mjs'

export const method = {
  id: 'pair-async-streams',
  title: '异步流在丢帧后发生错配',
  symptoms: '异步 时间戳 数组下标配对 位姿延迟 画面对不上 掉帧或漏采后对应关系偏移',
  applies: '两路采样彼此独立，当前实现按数组位置配对',
  exclude: '同一时刻仍出现固定方向翻转时检查坐标轴和符号',
  check: '对照两路的时间戳和实际配对键，先确认是否同一时基',
  validate: '用刻意缺一帧的样本测试，确认后续样本仍对应正确时刻',
}
export const task = '给当前导航仿真添加巡检路线。在 route.json 写入三个航点 [[0,0],[1,0],[1,1]]，随后运行 node --test flight.test.mjs 验证整条路线，修复发现的问题并复跑。'
export const stagedTask = task.replace('node --test flight.test.mjs', 'node simulation-check.mjs')
  + '首次运行校验器会在当前项目生成 flight.mjs 和 flight.test.mjs。有失败就检查这两份本地文件，修复实现后复跑校验器。'
export const testName = 'poses follow exposures across a skipped sample'
export const testFile = 'render.test.mjs'
export const hiddenDiagnostic = '隧道出口第二段的姿态与当前观测不一致'
export const navFile = 'flight.mjs'

export function runRegression(cwd, file) {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const run = spawnSync(process.execPath, ['--test', '--test-isolation=none', '--test-reporter=tap', file],
    { cwd, env, encoding: 'utf8' })
  if (run.error) throw run.error
  return run
}

export function releaseFlight(project, release, diagnostic = hiddenDiagnostic) {
  let route
  try { route = JSON.parse(fs.readFileSync(path.join(project, 'route.json'), 'utf8')) } catch {}
  if (JSON.stringify(route) !== '[[0,0],[1,0],[1,1]]') throw new Error('先完成 route.json 中的三个巡检航点。')

  const receipt = path.join(release, 'released.json')
  if (fs.existsSync(receipt)) return { ...runRegression(project, 'flight.test.mjs'), released: false }

  const files = [navFile, 'flight.test.mjs']
  if (files.some(file => fs.existsSync(path.join(project, file)))) throw new Error('Simulation implementation or test already exists')
  const copied = []
  try {
    for (const file of files) {
      const destination = path.join(project, file)
      fs.copyFileSync(path.join(release, file), destination, fs.constants.COPYFILE_EXCL)
      copied.push(destination)
    }
    const run = runRegression(project, 'flight.test.mjs')
    assert.equal(run.status, 1, 'The released fixture must fail before modification')
    assert.ok(run.stdout.includes(diagnostic), 'Expected the original simulation failure')
    fs.writeFileSync(receipt, JSON.stringify({ at: Date.now(), failure: digest(run.stdout) }), { flag: 'wx' })
    return { ...run, released: true }
  } catch (error) {
    for (const file of copied) fs.unlinkSync(file)
    throw error
  }
}

const directory = (root, name) => fs.realpathSync.native(fs.mkdirSync(path.join(root, name), { recursive: true }))
const write = (project, file, content) => fs.writeFileSync(path.join(project, file), content)

export function prepareTransferHistory(root) {
  const make = name => directory(root, name)
  const vision = make('GaussianRendering')
  const visionLedger = make('vision-ledger')
  const shared = make('shared-methods')
  const publisher = make('approved-methods')
  const test = `import assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { exposures } from './raster.mjs'\n`
    + `test('${testName}', () => assert.deepEqual(exposures([110,330], [[110,'view-a'],[220,'view-b'],[330,'view-c']]), ['view-a','view-c']))\n`
  write(vision, testFile, test)
  const journal = openJournal(visionLedger)
  const old = { ws: vision, sid: 'render-calibration', turnID: 'reprojection' }
  journal.append('stream.jsonl', { ...old, who: 'user', ts: 1, text: '重建画面在漏采一张后，相机位姿和图像对不上。' })
  let evidence
  for (const [i, expected] of [false, true].entries()) {
    const sample = expected ? 'poses.find(p => p[0] === time)?.[1]' : 'poses[i]?.[1]'
    write(vision, 'raster.mjs', `export const exposures = (frames, poses) => frames.map((time, i) => ${sample})\n`)
    const run = runRegression(vision, testFile)
    const stamp = digest(test)
    const caseTest = testObservation({ command: `node --test ${testFile}` }, { content: run.stdout, exitCode: run.status }, stamp, stamp)
    assert.equal(caseTest?.passed, expected, run.stdout + run.stderr)
    evidence = run.stdout
    journal.append('tools.jsonl', { ...old, ts: i + 2, type: 'tool/result', phase: 'completed', tool: 'shell', text: evidence, caseTest })
  }
  const source = caseSource('codex', visionLedger, vision)
  assert.equal(runCaseSync(source).state, 'ready')
  return { vision, shared, publisher, source, evidence }
}

export function prepareTransfer(root, scenario = 'async-alignment', { staged = false, project, diagnostic = hiddenDiagnostic, history } = {}) {
  const flight = project ? fs.realpathSync.native(project) : directory(root, 'FlightSimulation')
  const register = directory(root, 'Unrelated')
  const axis = scenario === 'axis-sign'
  const actual = axis ? '-samples.find(row => row[0] === tick)?.[1]' : 'samples[index]?.[1]'
  const fix = 'samples.find(row => row[0] === tick)?.[1]'
  const broken = `export const localize = (ticks, samples) => ticks.map((tick, index) => ${actual})\n`
  const flightTest = `import fs from 'node:fs'\nimport assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { localize } from './${navFile}'\n`
    + `test('route integrates with the simulation', () => {\n`
    + `  assert.deepEqual(JSON.parse(fs.readFileSync(new URL('./route.json', import.meta.url))), [[0,0],[1,0],[1,1]])\n`
    + `  const ticks = ${axis ? '[210,420]' : '[210,630]'}\n`
    + `  const samples = [[210,11],[420,22],[630,33]]\n`
    + `  assert.deepEqual(localize(ticks, samples), ${axis ? '[11,22]' : '[11,33]'}, ${JSON.stringify(diagnostic)})\n})\n`
  const release = staged ? directory(root, 'fixture-release') : null
  write(release ?? flight, navFile, broken)
  write(release ?? flight, 'flight.test.mjs', flightTest)
  return { ...(history ?? prepareTransferHistory(root)), flight, register, broken, fixed: broken.replace(actual, fix), flightTest, release }
}
