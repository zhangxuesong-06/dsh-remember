import fs from 'node:fs'

let output
let runtime
try {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'))
  if (!/^(UserPromptSubmit|Stop|PostToolUse|PreToolUse)$/.test(event.hook_event_name)) {
    process.stdout.write('{}')
    process.exit()
  }
  runtime = await import('./capture.mjs')
  output = await runtime.capture(event, {
    testEvidence: process.argv[2],
    stdio: process.argv.at(-1) === '--stdio',
  })
} catch (error) {
  output = runtime?.captureError?.(error) ?? { systemMessage: 'Codex memory could not save this event. See the hook error.' }
}
process.stdout.write(JSON.stringify(output))
