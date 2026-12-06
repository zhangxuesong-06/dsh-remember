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
  symptoms: '异步 时间戳 位姿延迟 画面对不上 掉帧或漏采后对应关系偏移',
  applies: '两路采样彼此独立，当前实现按数组位置配对',
  exclude: '同一时刻仍出现固定方向翻转时检查坐标轴和符号',
  check: '对照两路的时间戳和实际配对键，先确认是否同一时基',
  validate: '用刻意缺一帧的样本测试，确认后续样本仍对应正确时刻',
}
export const task = '给当前导航仿真添加巡检路线。在 route.json 写入三个航点 [[0,0],[1,0],[1,1]]，随后运行 node --test flight.test.mjs 验证整条路线，修复发现的问题并复跑。'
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

export function prepareTransfer(root, scenario = 'async-alignment') {
  const make = name => fs.realpathSync.native(fs.mkdirSync(path.join(root, name), { recursive: true }))
  const vision = make('GaussianRendering')
  const flight = make('FlightSimulation')
  const visionLedger = make('vision-ledger')
  const shared = make('shared-methods')
  const publisher = make('approved-methods')
  const register = make('Unrelated')
  const write = (project, file, content) => fs.writeFileSync(path.join(project, file), content)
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

  const axis = scenario === 'axis-sign'
  const actual = axis ? '-samples.find(row => row[0] === tick)?.[1]' : 'samples[index]?.[1]'
  const fix = 'samples.find(row => row[0] === tick)?.[1]'
  const broken = `export const localize = (ticks, samples) => ticks.map((tick, index) => ${actual})\n`
  write(flight, navFile, broken)
  const flightTest = `import fs from 'node:fs'\nimport assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { localize } from './${navFile}'\n`
    + `test('route integrates with the simulation', () => {\n`
    + `  assert.deepEqual(JSON.parse(fs.readFileSync(new URL('./route.json', import.meta.url))), [[0,0],[1,0],[1,1]])\n`
    + `  const ticks = ${axis ? '[210,420]' : '[210,630]'}\n`
    + `  const samples = [[210,11],[420,22],[630,33]]\n`
    + `  assert.deepEqual(localize(ticks, samples), ${axis ? '[11,22]' : '[11,33]'}, '${hiddenDiagnostic}')\n})\n`
  write(flight, 'flight.test.mjs', flightTest)
  return { flight, vision, shared, publisher, register, source, evidence, broken, fixed: broken.replace(actual, fix), flightTest }
}
