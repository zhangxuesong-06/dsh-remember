import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_INTERVAL_MS = 5
const DEFAULT_STALE_MS = 30000
const DEFAULT_BUSY_MESSAGE = 'Lock is busy'
const PROBE_INTERVAL_MS = 200
const MAX_TRANSIENT_EPERM = 8

export function pause(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.trunc(ms))
}

function statId(stat) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`
}

function readOwnerPid(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, 'owner.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed.pid : undefined
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error instanceof SyntaxError)) {
      return undefined
    }
    throw error
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error && error.code === 'ESRCH') return false
    return true
  }
}

function removeLockDir(dir, ownerFile) {
  try {
    fs.rmSync(ownerFile, { force: true })
  } catch {
    // Ignore cleanup errors before rmdir retries below.
  }

  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.rmdirSync(dir)
      return
    } catch (error) {
      if (error && error.code === 'ENOENT') return
      if (error && (error.code === 'EPERM' || error.code === 'EBUSY' || error.code === 'ENOTEMPTY')) {
        pause(3)
        try {
          fs.rmSync(ownerFile, { force: true })
        } catch {
          // Ignore cleanup errors.
        }
        continue
      }
      return
    }
  }
}

function tryReclaimOwnerLock(rootDir, lockName, staleMs, reclaimTimeoutMs = 1000) {
  const dir = path.join(rootDir, lockName)
  const observed = fs.statSync(dir, { throwIfNoEntry: false })
  if (!observed) return false

  const pid = readOwnerPid(dir)
  if (Number.isInteger(pid) && pid > 0) {
    if (isPidAlive(pid)) return false
  } else if (Date.now() - observed.mtimeMs <= staleMs) {
    return false
  }

  const performReclaim = () => {
    const current = fs.statSync(dir, { throwIfNoEntry: false })
    if (
      !current ||
      statId(current) !== statId(observed) ||
      current.mtimeMs !== observed.mtimeMs ||
      readOwnerPid(dir) !== pid
    ) {
      return false
    }
    fs.rmSync(path.join(dir, 'owner.json'), { force: true })
    try {
      fs.rmdirSync(dir)
    } catch (error) {
      if (error && error.code === 'ENOENT') return false
      throw error
    }
    return true
  }

  // Prevent recursive .reclaim.reclaim nesting if a reclaim lock itself was orphaned.
  if (lockName.endsWith('.reclaim')) {
    try {
      return performReclaim()
    } catch {
      return false
    }
  }

  try {
    return withOwnerLock(
      rootDir,
      `${lockName}.reclaim`,
      {
        timeoutMs: Math.min(1000, Math.max(50, reclaimTimeoutMs)),
        intervalMs: DEFAULT_INTERVAL_MS,
        staleMs,
        busyMessage: 'Lock recovery is busy',
      },
      performReclaim,
    )
  } catch (error) {
    if (error && error.code === 'ELOCKED') return false
    throw error
  }
}

export function withOwnerLock(rootDir, lockName, opts = {}, run) {
  let options = opts
  let fn = run
  if (typeof opts === 'function' && run === undefined) {
    fn = opts
    options = {}
  }

  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new Error('rootDir must be a non-empty string')
  }
  if (typeof lockName !== 'string' || !lockName.trim()) {
    throw new Error('lockName must be a non-empty string')
  }
  if (typeof fn !== 'function') {
    throw new Error('run must be a function')
  }

  const cfg = options && typeof options === 'object' ? options : {}
  const timeoutMs = Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs >= 0 ? cfg.timeoutMs : DEFAULT_TIMEOUT_MS
  const intervalMs = Number.isFinite(cfg.intervalMs) && cfg.intervalMs > 0 ? cfg.intervalMs : DEFAULT_INTERVAL_MS
  const staleMs = Number.isFinite(cfg.staleMs) && cfg.staleMs > 0 ? cfg.staleMs : DEFAULT_STALE_MS
  const busyMessage = typeof cfg.busyMessage === 'string' && cfg.busyMessage ? cfg.busyMessage : DEFAULT_BUSY_MESSAGE

  const dir = path.join(rootDir, lockName)
  const ownerFile = path.join(dir, 'owner.json')
  const waitingDir = `${dir}.waiting`

  fs.mkdirSync(rootDir, { recursive: true })

  const started = Date.now()
  let denied = 0
  let probe = 0

  for (;;) {
    try {
      try {
        fs.mkdirSync(dir)
        break
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw error
      }

      if (Date.now() >= probe) {
        if (tryReclaimOwnerLock(rootDir, lockName, staleMs, timeoutMs)) {
          denied = 0
          continue
        }
        if (probe && !fs.existsSync(waitingDir)) {
          try {
            fs.mkdirSync(waitingDir)
          } catch {
            // Hint directory creation is best-effort only.
          }
        }
        probe = Date.now() + PROBE_INTERVAL_MS
      }
      denied = 0
    } catch (error) {
      // Windows can briefly return EPERM while a departing holder removes the lock dir.
      // Only retry acquisition — never re-run the caller's critical section.
      if (!error || error.code !== 'EPERM' || ++denied > MAX_TRANSIENT_EPERM || Date.now() - started >= timeoutMs) {
        throw error
      }
    }

    if (Date.now() - started >= timeoutMs) {
      throw Object.assign(new Error(busyMessage), { code: 'ELOCKED' })
    }
    pause(intervalMs)
  }

  try {
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8')
    return fn()
  } finally {
    removeLockDir(dir, ownerFile)
    if (fs.existsSync(waitingDir)) {
      try {
        fs.rmdirSync(waitingDir)
      } catch {
        // Ignore hint cleanup errors.
      }
      pause(intervalMs)
    }
  }
}
