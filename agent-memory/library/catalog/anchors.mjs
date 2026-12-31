import path from 'node:path'

const WEIGHTS = { file: 1, basename: 0.55, dir: 0.65, symbol: 0.85, cmd: 0.9, error: 1 }
const ABSOLUTE = /^(?:[a-z]:)?\//i
const slash = text => text.replaceAll('\\', '/').toLowerCase()

function relativePath(value, cwd) {
  let file = path.posix.normalize(slash(value)).replace(/\/$/, '')
  const root = path.posix.normalize(slash(cwd)).replace(/\/$/, '')
  if (ABSOLUTE.test(file)) {
    if (!ABSOLUTE.test(root + '/')) return file.split('/').filter(Boolean).slice(-3).join('/')
    if (!file.startsWith(root + '/')) return ''
    file = file.slice(root.length + 1)
  }
  if (file === '.' || file === '..' || file.startsWith('../')) return ''
  return file
}

function commandKey(value) {
  const [command, subcommand, script] = slash(value).replace(/^&\s+/, '').split(/\s+/)
  const name = path.posix.basename(command).replace(/\.exe$/, '')
  if (/^(?:npm|pnpm|yarn|bun)$/.test(name) && subcommand === 'run' && script) {
    return name + ' run ' + script
  }
  if (/^(?:node|bun|deno|npm|pnpm|yarn|git|cargo|go|python3?|dotnet|npx)$/.test(name) && subcommand) {
    return name + ' ' + subcommand
  }
  return command
}

function errorKey(text) {
  return text.split(/\r?\n/)[0]
    .replace(/\d{4}-\d\d-\d\d[t ]\d\d:\d\d:\d\d(?:\.\d+)?(?:z|[+-]\d\d:\d\d)?/gi, '')
    .replace(/(?:[a-z]:)?[\\/][^\s'"()]+/gi, '')
    .replace(/:\d+(?::\d+)?\b|\bline\s+\d+\b/gi, '')
    .replace(/\s+/g, ' ').trim().toLowerCase()
}

export function normalizeAnchor(type, raw, { cwd = '' } = {}) {
  if (typeof raw !== 'string' || !Object.hasOwn(WEIGHTS, type)) return ''
  const value = raw.trim().replace(/^[`'"]|[`'"]$/g, '').trim()
  if (!value) return ''
  switch (type) {
    case 'file':
    case 'dir': return relativePath(value, cwd)
    case 'basename': return path.posix.basename(slash(value))
    case 'cmd': return commandKey(value)
    case 'error': return errorKey(value)
    case 'symbol': return value.toLowerCase()
  }
}

export function expandCardAnchors(input = {}, opts = {}) {
  const unique = new Map()
  function add(type, raw) {
    const key = normalizeAnchor(type, raw, opts)
    if (!key || key.length > 1024) return
    unique.set(type + ':' + key, { type, key, weight: WEIGHTS[type] })
    if (type === 'file') {
      add('basename', key)
      add('dir', path.posix.dirname(key))
    }
  }
  if (Array.isArray(input)) {
    for (const { type, key } of input) add(type, key)
  } else {
    for (const [type, values] of Object.entries(input)) {
      for (const value of Array.isArray(values) ? values : [values]) add(type, value)
    }
  }
  return [...unique.values()]
}

export function extractAnchorsFromText(text = '', opts = {}) {
  const file = [], symbol = [], cmd = [], error = []
  const input = String(text).slice(0, 8192)
  // Tokenize each path once. A nested path regex starting at every character
  // turns an extensionless word (for example a data URI) into quadratic work.
  for (const [word] of input.matchAll(/(?:[A-Za-z]:)?[\w@./\\-]+/g)) {
    const item = word.replace(/\.$/, '')
    if (item.length <= 1024 && /\.[a-zA-Z][a-zA-Z0-9]{0,12}$/.test(item)) file.push(item)
  }
  for (const [, item] of input.matchAll(/`([^`\n]+)`/g)) {
    if (/^[\w$.-]+$/.test(item)) symbol.push(item)
    if (/[/\\]/.test(item)) file.push(item)
  }
  for (const [item] of input.matchAll(/\b[a-zA-Z_$][\w$-]*\b/g)) {
    if (/[a-z][A-Z]|\w[_-]\w/.test(item)) symbol.push(item)
    if (/^[A-Z][A-Z0-9]+_[A-Z0-9_]+$/.test(item)) error.push(item)
  }
  for (const [item] of input.matchAll(/\b(?:node|npm|pnpm|yarn|bun|deno|git|cargo|go|python3?|dotnet|npx)\s+(?:run\s+)?[\w./-]+/gi)) {
    cmd.push(item)
  }
  return expandCardAnchors({ file, symbol, cmd, error }, opts)
}

export function extractAnchorsFromTool(tool = {}, opts = {}) {
  const query = String(tool.query ?? '').trim()
  const errors = String(tool.errorText ?? tool.error ?? '')
  const anchors = expandCardAnchors({
    file: [...(Array.isArray(tool.paths) ? tool.paths : []), tool.testPath],
    symbol: /^[\w$.-]+$/.test(query) ? [query] : [],
    cmd: tool.command ?? tool.testCommand,
    error: [errors, ...(errors.match(/\b[A-Z][A-Z0-9]+_[A-Z0-9_]+\b/g) ?? [])],
  }, opts)
  return query ? expandCardAnchors([...anchors, ...extractAnchorsFromText(query, opts)], opts) : anchors
}
