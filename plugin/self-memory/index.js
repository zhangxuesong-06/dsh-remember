// OpenCode entrypoint. Capture and retrieval stay testable without a running server.
import { Plugin } from '@opencode/plugin'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TOOLS = path.resolve(HERE, '../../tools')

export default Plugin.define({
  id: 'self-memory',
  async setup(ctx) {
    try {
      // Real versioned paths also refresh transitive imports. URL query strings alone
      // do not reliably invalidate the desktop server's transformed module cache.
      // OpenCode imports transformed modules from the cache. The separate Node
      // maintenance process can run the existing script directly from the checkout.
      const RUNTIME = [
        'mem-runtime.mjs', 'mem-journal-write.mjs', 'mem-journal-files.mjs', 'mem-journal-state.mjs',
        'mem-artifacts.mjs', 'mem-facets.mjs', 'mem-assoc.mjs', 'mem-stream.mjs',
        'mem-tokenize.mjs', 'mem-recall.mjs', 'mem-capture.mjs', 'mem-context.mjs', 'mem-plugin.mjs',
      ]
      const maintenance = 'mem-maintenance.mjs'
      const shared = ['background.mjs', 'memory-cards.mjs', 'memory-case-source.mjs', 'tokenize.mjs']
      const caseModules = ['memory-case-index.mjs', 'memory-case-hint.mjs', 'memory-case-prompt.mjs', 'memory-regression.mjs']
      const methodModules = ['memory-method-recall.mjs', 'memory-method-tools.mjs']
      const methods = process.env.MEMORY_CASE_SOURCES !== undefined && ctx.location?.directory && !ctx.location?.workspaceID
      const cases = ['manual', 'auto'].includes(process.env.MEMORY_CASE_RECALL)
      if (cases) shared.push(...caseModules)
      else if (methods) shared.push('memory-case-index.mjs')
      if (methods) shared.push(...methodModules)
      const names = [...RUNTIME, ...shared].sort()
      const cliOnly = [maintenance, 'mem-core.mjs', 'mem-journal.mjs', 'mem-verify-blobs.mjs']
      const available = fs.readdirSync(TOOLS)
      if (!available.includes(maintenance)) throw new Error('Runtime module missing: ' + maintenance)
      const unlisted = available.filter((n) => /^mem-.*\.mjs$/.test(n) && !cliOnly.includes(n) && !RUNTIME.includes(n))
      if (unlisted.length) throw new Error('Runtime module not listed: ' + unlisted.join(', '))
      const files = await Promise.all(names.map(async name => {
        const dir = name === 'mem-recall.mjs' || shared.includes(name) ? path.resolve(TOOLS, '../dsh-memory/lib') : TOOLS
        return [name, await fs.promises.readFile(path.join(dir, name))]
      }))
      const digest = createHash('sha256')
      for (const [name, bytes] of files) digest.update(name).update('\0').update(bytes).update('\0')
      const version = digest.digest('hex')
      const cache = path.join(process.env.OPENCODE_MEM_HOME || path.join(os.homedir(), '.opencode-mem'), 'runtime')
      const bundle = path.join(cache, version)
      fs.mkdirSync(cache, { recursive: true })
      if (!fs.existsSync(bundle)) {
        const staging = fs.mkdtempSync(path.join(cache, 'loading-'))
        try {
          // Finish every write before renaming or cleaning up this private directory.
          const writes = await Promise.allSettled(files.map(([name, bytes]) => fs.promises.writeFile(path.join(staging, name), bytes)))
          const failed = writes.find(write => write.status === 'rejected')
          if (failed) throw failed.reason
          try { fs.renameSync(staging, bundle) } catch (error) { if (!fs.existsSync(bundle)) throw error }
        } finally { fs.rmSync(staging, { recursive: true, force: true }) }
      }
      await Promise.all(files.map(async ([name, bytes]) => {
        const copy = await fs.promises.readFile(path.join(bundle, name))
        if (!copy.equals(bytes)) throw new Error('Runtime bundle differs: ' + name)
      }))
      const load = name => import(pathToFileURL(path.join(bundle, name)).href)
      const [core, { setupMemory }, caseTools] = await Promise.all([
        load('mem-runtime.mjs'), load('mem-plugin.mjs'), cases && load('memory-case-hint.mjs'),
      ])
      return await setupMemory(ctx, core, path.join(TOOLS, maintenance), caseTools)
    } catch (error) {
      console.error('[self-memory] 载入失败：' + error.message)
    }
  },
})
