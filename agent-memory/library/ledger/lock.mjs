import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_INTERVAL_MS = 5
const DEFAULT_STALE_MS = 30000
const DEFAULT_BUSY_MESSAGE = 'Lock is busy'
const PROBE_INTERVAL_MS = 200
const MAX_TRANSIENT_ERRORS = 8
const MAX_RECLAIM_TIMEOUT_MS = 1000
const MAX_DIR_REMOVE_ATTEMPTS = 12
const DIR_REMOVE_RETRY_MS = 3

export function pause(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.trunc(ms))
}

function statId(stat) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`
}

function isTransientAcquireError(error) {
  return Boolean(error && (error.code === 'EPERM' || error.code === 'EBUSY'))
}

function isTransientDirRemoveError(error) {
  return Boolean(error && (error.code === 'EPERM' || error.code === 'EBUSY' || error.code === 'ENOTEMPTY'))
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
  let removedOwner = false

  for (let attempt = 0; attempt < MAX_DIR_REMOVE_ATTEMPTS; attempt++) {
    try {
      fs.rmSync(ownerFile, { force: true })
      removedOwner = true
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        removedOwner = true
      } else if (!isTransientDirRemoveError(error) && attempt > 0) {
        return { removed: false, existed: true, removedOwner, error }
      }
    }

    try {
      fs.rmdirSync(dir)
      return { removed: true, existed: true, removedOwner }
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return { removed: false, existed: false, removedOwner }
      }
      if (isTransientDirRemoveError(error)) {
        if (attempt + 1 < MAX_DIR_REMOVE_ATTEMPTS) {
          pause(DIR_REMOVE_RETRY_MS)
        }
        continue
      }
      return { removed: false, existed: true, removedOwner, error }
    }
  }

  return { removed: false, existed: true, removedOwner }
}

function tryReclaimOwnerLock(rootDir, lockName, staleMs, remainingMs = MAX_RECLAIM_TIMEOUT_MS) {
  const dir = path.join(rootDir, lockName)
  const observed = fs.statSync(dir, { throwIfNoEntry: false })
  if (!observed) return false

  const pid = readOwnerPid(dir)
  if (Number.isInteger(pid) && pid > 0) {
    if (isPidAlive(pid)) return false
  } else if (Date.now() - observed.mtimeMs <= staleMs) {
    return false
  }

  const ownerFile = path.join(dir, 'owner.json')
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

    const result = removeLockDir(dir, ownerFile)
    if (result.removed) return true

    if (result.existed && result.removedOwner) {
      // If owner.json was unlinked while rmdirSync stayed transiently blocked on Windows,
      // backdate dir mtime so the dead lock is never stranded as fresh for staleMs.
      const staleTime = new Date(Math.max(0, Date.now() - staleMs - 1000))
      try {
        fs.utimesSync(dir, staleTime, staleTime)
      } catch {
        // Best-effort safeguard only.
      }
    }
    return false
  }

  // Prevent recursive .reclaim.reclaim nesting if a reclaim lock itself was orphaned.
  if (lockName.endsWith('.reclaim')) {
    try {
      return performReclaim()
    } catch {
      return false
    }
  }

  const nestedTimeoutMs = Math.min(MAX_RECLAIM_TIMEOUT_MS, Math.max(0, remainingMs))
  try {
    return withOwnerLock(
      rootDir,
      `${lockName}.reclaim`,
      {
        timeoutMs: nestedTimeoutMs,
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

      const now = Date.now()
      if (now >= probe) {
        const remainingMs = Math.max(0, timeoutMs - (now - started))
        if (tryReclaimOwnerLock(rootDir, lockName, staleMs, remainingMs)) {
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
      // Windows can briefly return EPERM/EBUSY while a departing holder removes the lock dir.
      // Only retry acquisition — never re-run the caller's critical section.
      if (!isTransientAcquireError(error)) {
        throw error
      }
      if (Date.now() - started >= timeoutMs) {
        throw Object.assign(new Error(busyMessage), { code: 'ELOCKED' })
      }
      if (++denied > MAX_TRANSIENT_ERRORS) {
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
