import { findPublishedMethods, readPublishedMethod } from './memory-method-recall.mjs'

const field = { type: 'string', maxLength: 256 }
export const methodTools = [
  { name: 'find', description: '开发遇到异常时查已授权的验证方法。提供当前代码中的操作，可附简短现象。',
    properties: { mechanism: field, symptom: field }, required: ['mechanism'], execute: findPublishedMethods },
  { name: 'read', description: '逐字回读已授权方法的证据及出处。',
    properties: { source: field, ref: field }, required: ['source', 'ref'], execute: readPublishedMethod },
]
