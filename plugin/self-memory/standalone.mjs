// The installed bundle is also the Node worker. Load the ledger after maintenance selects its root.
import { fileURLToPath } from 'node:url'
import { setupMemory } from '../../tools/mem-plugin.mjs'

const file = fileURLToPath(import.meta.url)
if (process.argv[1] === file) {
  if (process.argv[2] === '--sync') await import('../../tools/memory-case-index.mjs')
  else await import('../../tools/mem-maintenance.mjs')
}

export async function setup(ctx) {
  try {
    return await setupMemory(ctx, await import('../../tools/mem-runtime.mjs'), file)
  } catch (error) {
    console.error('[self-memory] 载入失败：' + error.message)
  }
}
