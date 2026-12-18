// RFC-346 — verifies the compatibility adapter preserves the established
// backup effect order without moving RFC-213 mechanics.
// RFC-715: the adapter is backup-only (`createLegacyPlatformBackupAdapter`); the stage / cold-restore half became the
// restore operation coordinator (`infrastructure/local/restoreOperationCoordinator.ts`) over the restore use cases. The
// established effect order is kept there: options reach the operation unchanged, a refusal stages nothing, the daemon
// lock is held around a cold restore and released on failure, a live daemon or a lock race never starts one.
// RFC-716: the legacy adapter is gone; the backup coordinator is `createLocalBackupCoordinator` over the backup use
// case — the same effect order (preparation exactly once, before exactly one snapshot; a failed preparation takes none).

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalBackupCoordinator } from '../src/modules/system-operations/application/backupOperations'
import type { BackupSnapshotPort } from '../src/modules/system-operations/application/ports/backupOperations'
import { createLocalBackupOperations } from '../src/modules/system-operations/infrastructure/local/localBackupOperations'
import { createRestoreOperationCoordinator } from '../src/modules/system-operations/infrastructure/local/restoreOperationCoordinator'
import type {
  RestoreOperationsApplication,
  RestoreRequestOutcome,
} from '../src/modules/system-operations/application/restoreOperations'
import type { RestoreRequest } from '../src/modules/system-operations/application/ports/restoreOperations'
import {
  newRestoreOperation,
  type RestoreOperation,
} from '../src/modules/system-operations/domain/restoreOperation'
import {
  createLiveRestoreStageInputCodec,
  createRestoreArtifactIngress,
} from '../src/modules/system-operations/infrastructure/restoreArtifactIngress'
import { removeTempDirSync } from './fixtures/tempDir'

const tmps: string[] = []
function tmp(): string {
  const path = mkdtempSync(join(tmpdir(), 'rfc346-'))
  tmps.push(path)
  return path
}

function backupCoordinatorFor(input: {
  readonly home: string
  readonly prepare: () => Promise<void>
  readonly snapshot: BackupSnapshotPort
}) {
  return createLocalBackupCoordinator(
    createLocalBackupOperations({
      appHome: input.home,
      snapshot: () => input.snapshot,
      prepare: input.prepare,
      checkpoint: async () => undefined,
    }),
    { scheduledPreparation: false },
  )
}

function snapshotLogging(log: string[], home: string): BackupSnapshotPort {
  return {
    provider: 'sqlite',
    source: () => ({ generationId: null, pointerDigest: null }),
    async assemble(root, request) {
      log.push(`backup:${request.includeWorktrees}:${root.startsWith(join(home, 'backups'))}`)
      writeFileSync(join(root, 'db.sqlite'), 'fixture')
      return {
        manifest: null,
        members: { db: true, config: false, skillsFiles: 0, workflows: 0, worktrees: null },
        snapshotAt: null,
        sourceIntegrity: null,
        source: null,
        migration: null,
        pairedWith: null,
      }
    },
  }
}

function operationFor(mode: 'cold' | 'staged'): RestoreOperation {
  return newRestoreOperation({
    mode,
    provider: 'sqlite',
    artifactDigest: `sha256:${'a'.repeat(64)}`,
    artifactBytes: 3,
    boundGenerationId: 'dbg_live_generation',
    boundPointerDigest: `sha256:${'b'.repeat(64)}`,
    options: { noSafetyBackup: false, noMigrate: false, skipIntegrityCheck: false },
    owner: { pid: 1, host: 'test', nonce: 'n', at: 1 },
    now: 1,
  })
}

/** The restore use cases as the coordinator sees them; only `request` is exercised here. */
function operationsStub(
  request: (input: RestoreRequest) => Promise<RestoreRequestOutcome>,
): () => RestoreOperationsApplication {
  const unused = async (): Promise<never> => {
    throw new Error('unexpected restore operation call')
  }
  const application: RestoreOperationsApplication = {
    request,
    duplicateOf: unused,
    operationIdFor: unused,
    applyDue: unused,
    resume: unused,
    cancel: unused,
    rollback: unused,
    status: unused,
  }
  return () => application
}

function coordinatorFor(
  home: string,
  artifacts: ReturnType<typeof createRestoreArtifactIngress>,
  operations: () => RestoreOperationsApplication,
  mechanisms?: Parameters<typeof createRestoreOperationCoordinator>[0]['mechanisms'],
) {
  return createRestoreOperationCoordinator({
    operations,
    plan: async () => {
      throw new Error('unexpected plan')
    },
    artifacts,
    appHome: home,
    lockPath: join(home, '.daemon.lock'),
    ...(mechanisms === undefined ? {} : { mechanisms }),
  })
}

afterEach(() => {
  for (const path of tmps.splice(0)) removeTempDirSync(path)
})

describe('RFC-346 backup coordinator (RFC-716 use case) and the RFC-715 restore coordinator', () => {
  test('backup prepares credentials exactly once before exactly one snapshot', async () => {
    const home = tmp()
    const log: string[] = []
    const coordinator = backupCoordinatorFor({
      home,
      prepare: async () => {
        log.push('prepare:true')
      },
      snapshot: snapshotLogging(log, home),
    })

    const receipt = await coordinator.backup.request({ includeWorktrees: true })
    expect(receipt.contents.db).toBe(true)
    expect(receipt.backupId).toMatch(/^bkp_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(log).toEqual(['prepare:true', 'backup:true:true'])
  })

  test('backup preparation failure prevents the snapshot effect', async () => {
    const home = tmp()
    const log: string[] = []
    const coordinator = backupCoordinatorFor({
      home,
      prepare: async () => {
        throw new Error('credential preparation failed')
      },
      snapshot: snapshotLogging(log, home),
    })

    await expect(coordinator.backup.request({ includeWorktrees: false })).rejects.toThrow(
      'credential preparation failed',
    )
    expect(log).toEqual([])
  })

  test('the SQLite scheduled backup skips the manual preparation participant (RFC-426)', async () => {
    const home = tmp()
    const log: string[] = []
    const coordinator = backupCoordinatorFor({
      home,
      prepare: async () => {
        log.push('prepare')
      },
      snapshot: snapshotLogging(log, home),
    })
    await coordinator.scheduledBackup()
    expect(log).toEqual(['backup:false:true'])
  })

  test('stage requests a staged operation with every established restore option', async () => {
    const home = tmp()
    const log: string[] = []
    const artifacts = createRestoreArtifactIngress({ uploadRoot: join(home, 'uploads') })
    const ref = artifacts.ingestLocalPath('/input/backup.tar.gz')
    const operation = operationFor('staged')
    const coordinator = coordinatorFor(
      home,
      artifacts,
      operationsStub(async (input) => {
        log.push(
          `request:${input.mode}:${input.artifactPath}:${input.options.noSafetyBackup}:${input.options.noMigrate}:${input.options.skipIntegrityCheck}`,
        )
        return { kind: 'accepted', operation, direction: 'forward' }
      }),
    )

    await expect(
      coordinator.stage(ref, {
        noSafetyBackup: true,
        noMigrate: true,
        skipIntegrityCheck: true,
      }),
    ).resolves.toEqual({
      direction: 'forward',
      operationId: operation.payload.operationId,
      outcome: 'accepted',
    })
    expect(log).toEqual(['request:staged:/input/backup.tar.gz:true:true:true'])
  })

  test('stage reports a duplicate as already restored, not as staged', async () => {
    const home = tmp()
    const artifacts = createRestoreArtifactIngress({ uploadRoot: join(home, 'uploads') })
    const ref = artifacts.ingestLocalPath('/input/backup.tar.gz')
    const operation = operationFor('cold')
    const coordinator = coordinatorFor(
      home,
      artifacts,
      operationsStub(async () => ({ kind: 'duplicate', operation })),
    )
    await expect(
      coordinator.stage(ref, {
        noSafetyBackup: false,
        noMigrate: false,
        skipIntegrityCheck: false,
      }),
    ).resolves.toMatchObject({ operationId: operation.payload.operationId, outcome: 'duplicate' })
  })

  test('a refused stage surfaces the refusal unchanged', async () => {
    const home = tmp()
    const artifacts = createRestoreArtifactIngress({ uploadRoot: join(home, 'uploads') })
    const ref = artifacts.ingestLocalPath('/input/invalid.tar.gz')
    const coordinator = coordinatorFor(
      home,
      artifacts,
      operationsStub(async () => {
        throw new Error('invalid restore package')
      }),
    )

    await expect(
      coordinator.stage(ref, {
        noSafetyBackup: false,
        noMigrate: false,
        skipIntegrityCheck: false,
      }),
    ).rejects.toThrow('invalid restore package')
  })

  test('cold activation holds and releases the daemon lock around the operation', async () => {
    const home = tmp()
    const log: string[] = []
    const artifacts = createRestoreArtifactIngress({ uploadRoot: join(home, 'uploads') })
    const ref = artifacts.ingestLocalPath('/input/backup.tar.gz')
    const operation = operationFor('cold')
    const coordinator = coordinatorFor(
      home,
      artifacts,
      operationsStub(async (input) => {
        log.push(
          `restore:${input.mode}:${input.artifactPath}:${input.options.noSafetyBackup}:${input.options.noMigrate}:${input.options.skipIntegrityCheck}`,
        )
        return { kind: 'completed', operation }
      }),
      {
        readPidFromLock() {
          log.push('read-pid')
          return null
        },
        acquireLock() {
          log.push('lock')
          return { pid: 1, path: '/lock', release: () => log.push('release') }
        },
      },
    )

    await expect(
      coordinator.activateLocal(ref, {
        noSafetyBackup: true,
        noMigrate: false,
        skipIntegrityCheck: true,
      }),
    ).resolves.toMatchObject({
      status: 'completed',
      direction: 'same',
      operationId: operation.payload.operationId,
      outcome: 'completed',
      generationId: operation.payload.generationId,
      previousGenerationId: 'dbg_live_generation',
    })
    expect(log).toEqual([
      'read-pid',
      'lock',
      'restore:cold:/input/backup.tar.gz:true:false:true',
      'release',
    ])
  })

  test('cold activation releases the daemon lock when the operation throws', async () => {
    const home = tmp()
    const log: string[] = []
    const artifacts = createRestoreArtifactIngress({ uploadRoot: join(home, 'uploads') })
    const ref = artifacts.ingestLocalPath('/input/backup.tar.gz')
    const coordinator = coordinatorFor(
      home,
      artifacts,
      operationsStub(async () => {
        log.push('restore')
        throw new Error('verification failed')
      }),
      {
        readPidFromLock: () => null,
        acquireLock() {
          log.push('lock')
          return { pid: 1, path: '/lock', release: () => log.push('release') }
        },
      },
    )

    await expect(
      coordinator.activateLocal(ref, {
        noSafetyBackup: false,
        noMigrate: false,
        skipIntegrityCheck: false,
      }),
    ).rejects.toThrow('verification failed')
    expect(log).toEqual(['lock', 'restore', 'release'])
  })

  test('live-daemon and lock-race outcomes do not start an operation', async () => {
    const home = tmp()
    const artifacts = createRestoreArtifactIngress({ uploadRoot: join(home, 'uploads') })
    const ref = artifacts.ingestLocalPath('/input/backup.tar.gz')
    let requests = 0
    const operations = operationsStub(async () => {
      requests += 1
      throw new Error('must not run')
    })
    const live = coordinatorFor(home, artifacts, operations, {
      readPidFromLock: () => 321,
      isProcessAlive: () => true,
    })
    await expect(
      live.activateLocal(ref, {
        noSafetyBackup: false,
        noMigrate: false,
        skipIntegrityCheck: false,
      }),
    ).resolves.toEqual({ status: 'daemon-running', pid: 321 })

    const lockRace = coordinatorFor(home, artifacts, operations, {
      readPidFromLock: () => null,
      acquireLock: () => {
        throw new Error('race')
      },
    })
    await expect(
      lockRace.activateLocal(ref, {
        noSafetyBackup: false,
        noMigrate: false,
        skipIntegrityCheck: false,
      }),
    ).resolves.toEqual({ status: 'lock-unavailable' })
    expect(requests).toBe(0)
  })

  test('HTTP ingress owns and removes its temporary upload; local path is untouched', async () => {
    const home = tmp()
    const ingress = createRestoreArtifactIngress({
      uploadRoot: join(home, 'uploads'),
      id: () => 'fixed',
    })
    const uploaded = await ingress.ingestHttpUpload({
      async arrayBuffer() {
        return Uint8Array.from([1, 2, 3]).buffer
      },
    })
    const codec = createLiveRestoreStageInputCodec(ingress)
    const input = {
      artifactRef: uploaded,
      noSafetyBackup: false,
      noMigrate: false,
      skipIntegrityCheck: false,
    }
    const parsed = codec.parse(input)
    expect(parsed).toEqual(input)
    expect(parsed.artifactRef).toBe(uploaded)
    expect(() => codec.parse({ ...input, artifactRef: Object.freeze({}) })).toThrow(
      'restore artifact ref is not live',
    )
    const uploadPath = ingress.pathOf(uploaded)
    expect(readFileSync(uploadPath)).toEqual(Buffer.from([1, 2, 3]))
    ingress.release(uploaded)
    expect(existsSync(uploadPath)).toBe(false)
    expect(() => codec.parse(input)).toThrow('restore artifact ref is not live')

    const localPath = join(home, 'local.tar.gz')
    const local = ingress.ingestLocalPath(localPath)
    expect(ingress.pathOf(local)).toBe(localPath)
    ingress.release(local)
    expect(() => ingress.pathOf(local)).toThrow('no longer available')
  })

  test('HTTP ingress removes the reserved path when upload decoding fails', async () => {
    const home = tmp()
    const uploadRoot = join(home, 'uploads')
    const ingress = createRestoreArtifactIngress({ uploadRoot, id: () => 'failed' })

    await expect(
      ingress.ingestHttpUpload({
        async arrayBuffer() {
          throw new Error('decode failed')
        },
      }),
    ).rejects.toThrow('decode failed')
    expect(existsSync(join(uploadRoot, 'upload-failed.tar.gz'))).toBe(false)
  })
})
