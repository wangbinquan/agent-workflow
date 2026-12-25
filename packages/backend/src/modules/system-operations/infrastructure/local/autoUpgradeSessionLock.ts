import {
  existsSync,
  unlinkSync,
  openSync,
  closeSync,
  fsyncSync,
  writeFileSync,
  renameSync,
} from 'node:fs'
import { join } from 'node:path'
import { startMaintenanceTicker } from '@/platform/background/maintenanceTicker'
import {
  acquireLock,
  adoptCurrentProcessLock,
  readPidFromLock,
  readDaemonLockOwner,
  isDaemonLockOwnerAlive,
  sameDaemonLockOwner,
  createCurrentProcessLockOwner,
  serializeDaemonLockOwner,
  type DaemonLockOwner,
  DaemonLockHeldError,
  type Lock,
} from '@/platform/execution/local/daemonLock'
import type { SessionLockPort } from '../../application/ports/epochSwitch'
import { writeEpochFile, syncEpochDirectory } from '../epochSwitch/fileJournal'
import { autoUpgradeRoot, liveAutoUpgrade, readActiveAutoUpgrade } from './autoUpgradeState'
import { autoUpgradeTestCheckpoint } from './autoUpgradeTestHooks'

/** Every 200 ms, and for as long as the session lasts: the process may have nothing else that keeps it alive. */
export function startSessionLockMonitor(onTick: () => Promise<void>): { stop(): void } {
  return startMaintenanceTicker({
    job: 'auto-upgrade-lock',
    intervalMs: 200,
    phaseOffsetMs: 200,
    keepAlive: true,
    onTick,
  })
}

export function createAutoUpgradeSessionLock(input: {
  appHome: string
  delegation?: string
  readonly startMonitor: (onTick: () => Promise<void>) => { stop(): void }
}): SessionLockPort {
  const lockPath = join(input.appHome, '.daemon.lock')
  const activePath = join(autoUpgradeRoot(input.appHome), 'active.json')
  let own: Lock | null = null
  let acquired = false
  let parent: number | null = null
  let parentOwner: DaemonLockOwner | null = null
  let operationId: string | null = null
  let monitor: { stop(): void } | undefined
  let takingOver: Promise<void> | null = null
  let takeoverError: unknown
  const writeActive = () =>
    writeEpochFile(
      activePath,
      Buffer.from(JSON.stringify({ pid: process.pid, parent, operationId })),
      false,
    )
  const takeover = async () => {
    if (own || parent === null || (parentOwner && isDaemonLockOwnerAlive(parentOwner))) return
    await autoUpgradeTestCheckpoint('parent-gone')
    for (;;) {
      const owner = readDaemonLockOwner(lockPath)
      const pid = owner?.pid ?? null
      if (pid === process.pid && owner && isDaemonLockOwnerAlive(owner)) {
        own = adoptCurrentProcessLock(lockPath)
        const active = liveAutoUpgrade(input.appHome)
        if (active && active.pid !== process.pid) {
          own.release()
          own = null
          await Bun.sleep(200)
          continue
        }
        return
      }
      if (owner === null ? !existsSync(lockPath) : !isDaemonLockOwnerAlive(owner)) {
        const temporary = `${lockPath}.${process.pid}.${crypto.randomUUID()}.tmp`
        const fd = openSync(temporary, 'wx')
        try {
          writeFileSync(fd, serializeDaemonLockOwner(createCurrentProcessLockOwner()))
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        try {
          await autoUpgradeTestCheckpoint('takeover-before-rename')
          // Re-read after any suspension. Fully written temporary file + rename never exposes
          // an empty PID. Every contender rechecks active.json immediately after acquisition.
          const current = readDaemonLockOwner(lockPath)
          if (current === null ? existsSync(lockPath) : isDaemonLockOwnerAlive(current)) continue
          renameSync(temporary, lockPath)
          syncEpochDirectory(input.appHome)
        } finally {
          if (existsSync(temporary)) unlinkSync(temporary)
        }
        own = adoptCurrentProcessLock(lockPath)
        const active = liveAutoUpgrade(input.appHome)
        if (active && active.pid !== process.pid) {
          own.release()
          own = null
          await Bun.sleep(200)
          continue
        }
        await autoUpgradeTestCheckpoint('takeover-acquired')
        return
      }
      await Bun.sleep(200)
    }
  }
  const ensure = async () => {
    if (takeoverError) throw takeoverError
    if (!takingOver)
      takingOver = takeover().finally(() => {
        takingOver = null
      })
    await takingOver
  }
  return {
    async acquire() {
      if (acquired) return
      for (;;) {
        const active = liveAutoUpgrade(input.appHome)
        if (active && active.pid !== process.pid) {
          await Bun.sleep(200)
          continue
        }
        if (input.delegation !== undefined) {
          parent = Number(input.delegation)
          writeActive() // The child publishes its liveness before checking delegation.
          parentOwner = readDaemonLockOwner(lockPath)
          if (
            !/^\d+$/.test(input.delegation) ||
            !Number.isSafeInteger(parent) ||
            parent <= 0 ||
            String(parent) !== input.delegation ||
            process.ppid !== parent ||
            parentOwner?.pid !== parent
          ) {
            if (readActiveAutoUpgrade(input.appHome)?.pid === process.pid) unlinkSync(activePath)
            throw new Error('auto-upgrade-lock-delegation-invalid')
          }
          await autoUpgradeTestCheckpoint('delegated')
          await ensure()
          monitor = input.startMonitor(() =>
            ensure().catch((error: unknown) => {
              takeoverError = error
            }),
          )
          acquired = true
          break
        }
        try {
          own = acquireLock(lockPath)
        } catch (error) {
          if (error instanceof DaemonLockHeldError && liveAutoUpgrade(input.appHome)) {
            await Bun.sleep(200)
            continue
          }
          throw error
        }
        const after = liveAutoUpgrade(input.appHome)
        if (after && after.pid !== process.pid) {
          own.release()
          own = null
          await Bun.sleep(200)
          continue
        }
        writeActive()
        acquired = true
        break
      }
    },
    async bind(id) {
      operationId = id
      writeActive()
    },
    async assertHeld() {
      await ensure()
      if (
        own
          ? own.isHeld?.() === false || readPidFromLock(lockPath) !== process.pid
          : parentOwner === null ||
            !isDaemonLockOwnerAlive(parentOwner) ||
            !sameDaemonLockOwner(parentOwner, readDaemonLockOwner(lockPath))
      )
        throw new Error('auto-upgrade-session-lock-lost')
    },
    async release() {
      if (!acquired) return
      monitor?.stop()
      await ensure()
      own?.release()
      own = null
      await autoUpgradeTestCheckpoint('lock-released-before-active-remove')
      if (existsSync(activePath) && readActiveAutoUpgrade(input.appHome)?.pid === process.pid)
        unlinkSync(activePath)
      acquired = false
    },
  }
}
