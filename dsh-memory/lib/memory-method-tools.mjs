import { findPublishedMethods, readPublishedMethod } from './memory-method-recall.mjs'

const field = { type: 'string', maxLength: 256 }
export const methodTools = [
  { name: 'find', description: '意外失败时，修改前查已授权方法。用中文概括操作对象和判断条件，保留关键原词或错误码。核对适用和排除条件。',
    properties: { mechanism: field, symptom: field }, required: ['mechanism'], execute: findPublishedMethods },
  { name: 'read', description: '逐字回读已授权方法的证据及出处。',
    properties: { source: field, ref: field }, required: ['source', 'ref'], execute: readPublishedMethod },
]

export function objectToolSchema(properties = {}, required, additionalProperties) {
  const schema = { type: 'object', properties }
  if (required) schema.required = required
  if (additionalProperties !== undefined) schema.additionalProperties = additionalProperties
  return schema
}

export function addOpenCodeMethods(editor, run) {
  editor.namespace({ name: 'method', description: '已授权的验证方法。' })
  for (const { name, description, properties, required, execute } of methodTools) editor.add({
    name, description, options: { namespace: 'method', codemode: true },
    input: objectToolSchema(properties, required, false),
    execute: async input => ({ content: await run(name, input, execute) }),
  })
}
