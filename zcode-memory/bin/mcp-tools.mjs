// MCP tool descriptions are kept in a dependency-free module so that the
// protocol handshake can answer without loading the ledger or search code.
function objectToolSchema(properties = {}, required, additionalProperties) {
  const schema = { type: 'object', properties }
  if (required) schema.required = required
  if (additionalProperties !== undefined) schema.additionalProperties = additionalProperties
  return schema
}

function toolSchema({ name, description, properties, required, additionalProperties }) {
  return { name, description, inputSchema: objectToolSchema(properties, required, additionalProperties) }
}

const BASE_DESCRIPTORS = [
  {
    name: 'recall',
    description: '按意思回看以前的事。返回段落标题、日期和原话摘录；要更完整就带 full。',
    properties: {
      query: { type: 'string', description: '要回想的事，用你记得的字眼写。' },
      episode: { type: 'integer', description: '已知段号时直接取那一段。' },
      full: { type: 'boolean', description: 'true 时展开该段更多原文。' },
      passage: { type: 'boolean', description: '按原文窗口排名，返回紧凑摘录。' },
      compact: { type: 'boolean', description: '只返回限量摘录、角色和原文位置。' },
      cases: { type: 'boolean', description: '查询当前项目的短条目。' },
    },
    required: ['query'],
  },
  {
    name: 'trace',
    description: '按字核对「这句话到底说不说过」。返回确切出处（会话、行号）；说没有就是没有，不要拿相似段落顶上。',
    properties: {
      query: { type: 'string', description: '要一字不差核对的原话片段。' },
      max: { type: 'integer', description: '最多给几个例子，默认 3。' },
    },
    required: ['query'],
  },
  {
    name: 'remember',
    description: '显式记下一条：约定、偏好、结论。key 相同的后一条取代前一条（旧的仍留在账本里）。',
    properties: {
      text: { type: 'string', description: '要记住的内容。' },
      key: { type: 'string', description: '可选的归类键，如 constraint、preference。' },
      weight: { type: 'number', description: '分量，默认 1；重要的写大一点。' },
    },
    required: ['text'],
  },
  { name: 'memory_stats', description: '库的体检数字：条数、段数、工作区、账本状态。' },
  {
    name: 'memory_read',
    description: '按 case: 引用、行号或证据哈希回读原文/完整工具输出。',
    properties: {
      id: { type: 'string', description: '完整 case: 引用、记录行号（从 0 开始）或 64 位 sha256。' },
      range: { type: 'string', description: '摘录的 UTF-16 start:end，原样回读。' },
    },
    required: ['id'],
  },
]

export const BASE_TOOLS = BASE_DESCRIPTORS.map(toolSchema)

export function buildTools(methodTools = []) {
  const methods = methodTools.map(({ name, description, properties, required }) =>
    toolSchema({ name: 'memory_method_' + name, description, properties, required, additionalProperties: false }))
  return [...methods, ...BASE_TOOLS]
}
