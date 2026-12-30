import { findPublishedMethods, readPublishedMethod } from './memory-method-recall.mjs'
import { objectToolSchema } from './mem-recall.mjs'
export { objectToolSchema }
export { methodGuide } from './memory-method-recall.mjs'

const field = { type: 'string', maxLength: 256 }
export const methodTools = [
  { name: 'find', description: '查授权方法。用原词概括代码操作与条件。仅候选才调 read，空则不重查。',
    properties: { mechanism: field, symptom: field }, required: ['mechanism'], execute: findPublishedMethods },
  { name: 'read', description: '逐字回读已授权方法的证据及出处。',
    properties: { source: field, ref: field }, required: ['source', 'ref'], execute: readPublishedMethod },
]

export function addOpenCodeMethods(editor, run) {
  editor.namespace({ name: 'method', description: '已授权的验证方法。' })
  for (const { name, description, properties, required, execute } of methodTools) editor.add({
    name, description, options: { namespace: 'method', codemode: true },
    input: objectToolSchema(properties, required, false),
    execute: async input => ({ content: await run(name, input, execute) }),
  })
}
