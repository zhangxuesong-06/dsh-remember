import { artifactPaths as collectPaths, createIntegrity as checkpoint } from './evidence-files.mjs'
export { atomicWrite, putBlob, readBlob, scan, sha256, snapshot, verifyBlobs } from './evidence-files.mjs'

export function createIntegrity(root, names) {
  return checkpoint(root, names, { acceptEmpty: false })
}

export function artifactPaths(tool, input, directory) {
  return collectPaths(tool, input, directory, true)
}
