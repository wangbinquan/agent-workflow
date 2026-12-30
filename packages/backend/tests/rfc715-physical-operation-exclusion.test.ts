// RFC-715 design §0 3 — one physical recovery operation per installation: the epoch-switch discovery (every plan and
// `restore-backup`) asks the physical-operation view first and refuses with `recovery-operation-open` naming the open
// restore; the view lists open restores, provider moves and epoch switches from their own files. The provider-move
// start is exercised on real processes (rfc715-restore-kill-matrix-postgresql, migration tier).
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import { discoverEpochOperation } from '@/modules/system-operations/application/epochSwitch/planner'
import type { EpochSwitchDependencies } from '@/modules/system-operations/application/epochSwitch/session'
import { assertNoConflictingPhysicalOperation } from '@/modules/system-operations/application/physicalOperations'
import { epochSwitchOpen } from '@/modules/system-operations/domain/epochSwitch/transitions'
import { newRestoreOperation } from '@/modules/system-operations/domain/restoreOperation'
import {
  createFileRestoreOperationJournal,
  restoreArtifactFacts,
} from '@/modules/system-operations/infrastructure/local/fileRestoreOperationJournal'
import {
  createFilePhysicalOperationsView,
  providerMoveOpen,
} from '@/modules/system-operations/infrastructure/local/filePhysicalOperationsView'
import { createDatabaseMigrationControlPlane } from '@/modules/system-operations/application/databaseMigrationControlPlane'
import { createFileDatabaseMigrationStore } from '@/modules/system-operations/infrastructure/fileDatabaseMigrationStore'
import { getLogicalSchemaContract } from '@/bootstrap/persistenceSchema'
import { localEpochSwitch } from './helpers/epochSwitchProgram'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

async function homeWithOpenRestore() {
  const appHome = mkdtempSync(join(tmpdir(), 'rfc715-exclusion-'))
  homes.push(appHome)
  const artifact = join(appHome, 'backup.tar.gz')
  writeFileSync(artifact, 'backup bytes')
  const facts = await restoreArtifactFacts(artifact)
  const operation = newRestoreOperation({
    mode: 'staged',
    provider: 'sqlite',
    artifactDigest: facts.digest,
    artifactBytes: facts.bytes,
    boundGenerationId: 'dbg_live_000001',
    boundPointerDigest: `sha256:${'c'.repeat(64)}`,
    options: { noSafetyBackup: false, noMigrate: false, skipIntegrityCheck: false },
    owner: { pid: process.pid, host: 'h', nonce: 'n', at: 1 },
    now: 1,
  })
  await createFileRestoreOperationJournal({ appHome }).accept(operation, artifact)
  return { appHome, operationId: operation.payload.operationId }
}

describe('RFC-715 physical operation exclusion', () => {
  test('the epoch-switch discovery refuses while a restore is open, before it probes the installation', async () => {
    const { appHome, operationId } = await homeWithOpenRestore()
    let probed = false
    const deps = {
      journal: { lockOperation: async () => ({ release() {} }) },
      physicalOperations: createFilePhysicalOperationsView({ appHome, restores: true }),
      installation: async () => {
        probed = true
        throw new Error('the installation must not be probed')
      },
    } as unknown as EpochSwitchDependencies
    await expect(discoverEpochOperation(deps, {} as never)).rejects.toMatchObject({
      code: 'recovery-operation-open',
      category: 'conflict',
      details: { kind: 'restore', operationId, phase: 'accepted' },
    })
    expect(probed).toBeFalse()
  })

  // RFC-739 implementation gate: the case above hands the view in, so it cannot see an assembly that leaves restores out.
  test('`db migration plan` refuses the same way as it is assembled for this machine', async () => {
    const { appHome, operationId } = await homeWithOpenRestore()
    await expect(
      localEpochSwitch({ appHome, config: DEFAULT_CONFIG, env: {} }).plan({
        target: { provider: 'sqlite' },
      }),
    ).rejects.toMatchObject({
      code: 'recovery-operation-open',
      details: { kind: 'restore', operationId },
    })
  })

  test('the view lists provider moves and epoch switches for the restore; each kind ignores its own', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'rfc715-exclusion-'))
    homes.push(appHome)
    const view = createFilePhysicalOperationsView({ appHome, restores: true })
    expect(await view.open()).toEqual([])
    await assertNoConflictingPhysicalOperation({ kind: 'restore', view })
    const { appHome: withRestore } = await homeWithOpenRestore()
    const restoreView = createFilePhysicalOperationsView({ appHome: withRestore, restores: true })
    await assertNoConflictingPhysicalOperation({ kind: 'restore', view: restoreView })
    await expect(
      assertNoConflictingPhysicalOperation({ kind: 'provider-move', view: restoreView }),
    ).rejects.toMatchObject({ code: 'recovery-operation-open' })
    // An unreadable migration directory is not an open operation.
    mkdirSync(join(withRestore, 'database-migrations', 'dbm_not_an_operation'), { recursive: true })
    expect((await restoreView.open()).map((operation) => operation.kind)).toEqual(['restore'])
  })

  // RFC-715 implementation gate: proposal §4 item 1 (confirmed by the user) — a restore refused by an open provider
  // move names `db migration finalize|rollback <op>`; the view used to point at `db migration status` only.
  test('an open provider move is listed with the commands that end it; a restore refuses on it', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'rfc715-exclusion-'))
    homes.push(appHome)
    const contract = getLogicalSchemaContract()
    createDatabaseMigrationControlPlane({
      store: createFileDatabaseMigrationStore({ root: join(appHome, 'database-migrations') }),
      newOperationId: () => 'dbm_operation_0715',
      newOwnerId: () => 'dbo_owner_0715',
    }).start({
      idempotencyKey: 'rfc715-exclusion-0001', // gitleaks:allow
      sourceGenerationId: 'dbg_live_000001',
      sourceSchemaDigest: contract.digest,
      sourceDatabaseFingerprint: 'sqlite:fixture',
      target: {
        provider: 'postgresql',
        urlEnv: 'RFC715_EXCLUSION_UNUSED_URL',
        poolMax: 4,
        connectTimeoutMs: 10_000,
        statementTimeoutMs: 60_000,
        idleTimeoutMs: 30_000,
      },
      tableCounts: {
        source: contract.tables.length,
        active: contract.activeTableCount,
        archiveOnly: contract.archiveOnlyTableCount,
      },
      ownerLeaseMs: 30_000,
      now: 1_000,
    })
    const view = createFilePhysicalOperationsView({ appHome, restores: true })
    const [move] = await view.open()
    expect(move).toMatchObject({ kind: 'provider-move', operationId: 'dbm_operation_0715' })
    expect(move!.next).toContain('agent-workflow db migration finalize|rollback dbm_operation_0715')
    await expect(
      assertNoConflictingPhysicalOperation({ kind: 'restore', view }),
    ).rejects.toMatchObject({
      code: 'recovery-operation-open',
      details: { kind: 'provider-move', operationId: 'dbm_operation_0715' },
    })
    await assertNoConflictingPhysicalOperation({ kind: 'provider-move', view })
  })
})

// Implementation gate (mutations M31 / M32 survived): which provider moves and epoch switches count as open — the
// three refusals the user confirmed (proposal §4) depend on it.
describe('RFC-715 what counts as an open provider move or epoch switch', () => {
  test('a provider move is open until finalized, rolled back or canceled', () => {
    const open = { phase: 'accepting-writes', rolledBackAt: null, cancelledAt: null }
    expect(providerMoveOpen(open)).toBeTrue()
    expect(providerMoveOpen({ ...open, phase: 'copying' })).toBeTrue()
    expect(providerMoveOpen({ ...open, phase: 'finalized' })).toBeFalse()
    expect(providerMoveOpen({ ...open, rolledBackAt: 5 })).toBeFalse()
    expect(providerMoveOpen({ ...open, cancelledAt: 5 })).toBeFalse()
  })

  test('an epoch switch is open until completed, rolled back or abandoned', () => {
    for (const status of ['running', 'awaiting-approval', 'failed'])
      expect(epochSwitchOpen({ status }), status).toBeTrue()
    for (const status of ['completed', 'rolled-back', 'abandoned'])
      expect(epochSwitchOpen({ status }), status).toBeFalse()
  })
})
