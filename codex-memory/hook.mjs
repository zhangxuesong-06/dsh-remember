import fs from 'node:fs'
import { capture, captureError } from './capture.mjs'

let output
try {
  output = await capture(JSON.parse(fs.readFileSync(0, 'utf8')), {
    testEvidence: process.argv[2] === '--test-evidence',
    stdio: process.argv.includes('--stdio'),
  })
} catch (error) {
  output = captureError(error)
}
process.stdout.write(JSON.stringify(output))
