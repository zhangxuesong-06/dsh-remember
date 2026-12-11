export { createIntegrity, atomicWrite, putBlob, readBlob, scan, sha256, verifyBlobs } from './evidence-files.mjs'
import { snapshot as captureSnapshot } from './evidence-files.mjs'
export { artifactPaths } from './evidence-files.mjs'

export function snapshot(root, file, maxBytes) {
  return captureSnapshot(root, file, maxBytes)
}
