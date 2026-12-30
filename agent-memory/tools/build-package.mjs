import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const require = createRequire(import.meta.url)
export const canBundle = fs.existsSync(new URL('../node_modules/esbuild/package.json', import.meta.url))
const options = {
  platform: 'node', format: 'esm', target: 'es2022', charset: 'utf8',
  minify: true, lineLimit: 160,
}

export const caseReaders = ['background', 'memory-cards', 'memory-case-index', 'memory-case-source',
  'memory-case-prompt', 'memory-case-tools', 'memory-method-recall', 'tokenize']
const shared = [...caseReaders, 'assemble', 'config-files', 'episode-segments', 'evidence-files', 'ledger-base',
  'ledger-records', 'maintenance-files', 'mem-recall', 'memory-method-tools', 'memory-regression', 'memory-text', 'retrieve', 'signal']
  .map((name) => `lib/${name}.mjs`)

// Windows can keep a newly written directory open briefly. Retry the rename only,
// never the builder, and stop if another installer has populated the destination.
function renamePackage(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.renameSync(from, to)
    } catch (error) {
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || fs.existsSync(to)) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1))
    }
  }
}

// Build beside the installed package so a failed copy leaves the previous version usable.
export function replacePackage(destination, populate) {
  const target = path.resolve(destination)
  const parent = path.dirname(target)
  if (target === parent) throw new Error('Cannot replace a filesystem root')
  fs.mkdirSync(parent, { recursive: true })
  const existing = fs.lstatSync(target, { throwIfNoEntry: false })
  const resolvedParent = fs.realpathSync(parent)
  const expected = path.join(resolvedParent, path.basename(target))
  if (existing && (!existing.isDirectory() || fs.realpathSync(target) !== expected)) {
    throw new Error(`Invalid installed package directory: ${target}`)
  }
  const staging = fs.mkdtempSync(path.join(resolvedParent, '.memory-package-'))
  const next = path.join(staging, 'next')
  const previous = path.join(staging, 'previous')
  let preserveBackup = false
  try {
    fs.mkdirSync(next)
    populate(next)
    if (existing) renamePackage(expected, previous)
    try {
      renamePackage(next, expected)
    } catch (error) {
      if (existing) {
        preserveBackup = true
        renamePackage(previous, expected)
        preserveBackup = false
      }
      throw error
    }
  } finally {
    if (!preserveBackup) fs.rmSync(staging, { recursive: true, force: true })
  }
}

export function copyPackageFiles(staging, repo, files, { fromRepo = false } = {}) {
  const directories = new Set()
  const compiler = !fromRepo && canBundle && require('esbuild')
  for (const file of files) {
    const [source, target] = Array.isArray(file) ? file : [file, file]
    const destination = path.join(staging, target)
    const dir = path.dirname(destination)
    if (!directories.has(dir)) {
      fs.mkdirSync(dir, { recursive: true })
      directories.add(dir)
    }
    const original = path.join(repo, source)
    if (fromRepo && /\.m?js$/.test(target)) {
      // Resolve only installer-owned paths. Never look for a checkout in the caller's cwd.
      const entry = fs.realpathSync.native(original)
      let prelude = ''
      if (['recall.mjs', 'backfill.mjs', 'memory-case-index.mjs'].includes(path.basename(target))) {
        // These modules also export APIs. Set argv only for direct execution, before ESM evaluates them.
        fs.writeFileSync(destination + '.main.mjs',
          `// agent-memory --from-repo\nif (process.argv[1] + '.main.mjs' === import.meta.filename) process.argv[1] = ${JSON.stringify(entry)}\n`)
        prelude = `import ${JSON.stringify('./' + path.basename(target) + '.main.mjs')}\n`
      }
      fs.writeFileSync(destination, prelude + `export * from ${JSON.stringify(pathToFileURL(entry).href)}\n`)
    } else if (compiler && /\.m?js$/.test(target)) {
      const { code } = compiler.transformSync(fs.readFileSync(original, 'utf8'), { ...options, sourcefile: source })
      fs.writeFileSync(destination, code)
    } else fs.copyFileSync(original, destination)
  }
}

export function bundleEntries(staging, entryPoints, external = []) {
  require('esbuild').buildSync({
    // Keep generated chunks compact while retaining line breaks for diagnostics.
    ...options, lineLimit: 2048, absWorkingDir: repo, bundle: true, splitting: true, entryPoints, external,
    // Keep the shared index worker beside its public --sync entry.
    outbase: repo, outdir: path.resolve(staging), outExtension: { '.js': '.mjs' }, chunkNames: 'dsh-memory/lib/[name]-[hash]',
  })
}

function bundleOpenCode(staging, manifest) {
  if (!canBundle) throw new Error('Install the agent-memory build dependency before packaging OpenCode')
  // The host caches transformed imports by path. Give each build a content-addressed module.
  const { outputFiles: [runtime] } = require('esbuild').buildSync({
    ...options, bundle: true, write: false, entryPoints: [path.join(repo, 'plugin/self-memory/standalone.mjs')],
    outdir: staging, entryNames: 'runtime-[hash]', outExtension: { '.js': '.mjs' },
  })
  fs.writeFileSync(runtime.path, runtime.contents)
  fs.writeFileSync(path.join(staging, 'package.json'), JSON.stringify(manifest))
  // Overlap the immutable runtime import with host initialization. Await it before registering hooks.
  fs.writeFileSync(path.join(staging, 'index.js'), `import { Plugin } from '@opencode/plugin'
const ready = import(new URL('./${path.basename(runtime.path)}', import.meta.url).href)
ready.catch(() => {}) // setup reports any failure, even when called on a later tick
export default Plugin.define({ id: 'self-memory', async setup(ctx) { return (await ready).setup(ctx) } })
`)
}

export function buildPackage(adapter, destination, { fromRepo = false } = {}) {
  if (!['dsh', 'zcode', 'opencode'].includes(adapter)) throw new Error(`Unknown package: ${adapter}`)
  const opencode = adapter === 'opencode'
  const src = path.join(repo, opencode ? 'plugin/self-memory' : `${adapter}-memory`)
  const manifest = opencode ? { name: 'opencode-self-memory', type: 'module', main: 'index.js' }
    : JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'))
  if (fs.existsSync(destination)) {
    const target = fs.realpathSync(destination)
    if (target === fs.realpathSync(src)) throw new Error(`Package output would replace its source: ${target}`)
    const previousManifest = path.join(target, 'package.json')
    if (fs.readdirSync(target).length && (!fs.existsSync(previousManifest)
      || JSON.parse(fs.readFileSync(previousManifest, 'utf8')).name !== manifest.name)) {
      throw new Error(`Package output would replace an unrelated directory: ${target}`)
    }
  }
  if (opencode) return replacePackage(destination, staging => bundleOpenCode(staging, manifest))
  const files = ['package.json', ...manifest.files].map(file => {
    if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(file) || file.split('/').some(part => part === '..')) {
      throw new Error(`Expected an explicit package file: ${file}`)
    }
    if (file === 'lib/artifact-files.mjs') return ['tools/mem-artifacts.mjs', file]
    if (file === 'lib/mem-journal-files.mjs') return ['tools/mem-journal-files.mjs', file]
    const canonical = adapter === 'zcode' && shared.includes(file) ? 'dsh' : adapter
    return [`${canonical}-memory/${file}`, file]
  })
  replacePackage(destination, staging => copyPackageFiles(staging, repo, files, { fromRepo }))
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [adapter, destination] = process.argv.slice(2)
  if (!destination) throw new Error('Usage: build-package.mjs <dsh|zcode|opencode> <destination>')
  buildPackage(adapter, destination, { fromRepo: process.argv.includes('--from-repo') })
}
