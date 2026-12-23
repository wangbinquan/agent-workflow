// RFC-370: installation orchestration must await host metadata and lock effects.
// Existing RFC-359 generation/PG-upgrade suites exercise the real file adapter,
// historical databases and interrupted copy recovery through the same application.
import { buildFrozenEpoch1LogicalSchemaContract } from '@/platform/persistence/migration/epoch1/contract'
import { describe, expect, test } from 'bun:test'
import { prepareDatabaseInstallation } from '@/modules/system-operations/application/prepareDatabaseInstallation'
import type { DatabaseInstallationPort } from '@/modules/system-operations/application/ports/databaseInstallation'
import { prepareDatabaseProviderForBoot } from '@/modules/system-operations/composition'
import {
  digestGenerationPayload,
  type DatabaseGenerationBootstrapCandidate,
  type DatabaseGenerationPayload,
} from '@/platform/persistence/generationValidation'
import { loadPostgresqlMigrationHistory } from '@/platform/persistence/migration/legacy/postgresqlMigrationHistory'

const history = await loadPostgresqlMigrationHistory({
  headContract: buildFrozenEpoch1LogicalSchemaContract(),
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function fixture(current = false, entry: 'application' | 'boot-composition' = 'application') {
  const calls: string[] = []
  const payload: DatabaseGenerationPayload = {
    version: 1,
    generationId: 'dbg_installation_fixture',
    provider: 'sqlite',
    operationId: null,
    schemaDigest: current ? history.head.contract.digest : history.root.contract.digest,
    manifestDigest: null,
    activatedAt: 1,
  }
  const candidate: DatabaseGenerationBootstrapCandidate = current
    ? { kind: 'current', generation: { source: 'verified-pointer', payload } }
    : { kind: 'schema-upgrade', payload, pointerDigest: digestGenerationPayload(payload) }
  const effects: DatabaseInstallationPort<string> = {
    async readGeneration() {
      calls.push('read')
      return candidate
    },
    async resolveRecoverySource() {
      throw new Error('no recovery expected')
    },
    async listMigrations() {
      return []
    },
    async readMigration() {
      throw new Error('no migration expected')
    },
    async requireUpgradeLock() {
      calls.push('lock')
    },
    async releaseUpgradeLock() {
      calls.push('release')
    },
    async resumeMigration() {
      throw new Error('no recovery expected')
    },
    async prepareProvider() {
      calls.push('prepare')
      return 'prepared'
    },
  }
  const run = () => {
    const input = {
      config: { provider: 'sqlite' },
      contract: history.head.contract,
      configuration: {
        read: () => {
          throw new Error('no copy recovery: retain initial config')
        },
        write: () => {
          throw new Error('no copy recovery: retain initial config')
        },
      },
    } as const
    return entry === 'boot-composition'
      ? prepareDatabaseProviderForBoot({ ...input, installation: effects })
      : prepareDatabaseInstallation({ ...input, effects })
  }
  return { calls, effects, run }
}

describe.each(['application', 'boot-composition'] as const)(
  'RFC-370 installation host effects through %s',
  (entry) => {
    test('a current generation does not take an upgrade lock', async () => {
      const f = fixture(true, entry)
      expect(await f.run()).toBe('prepared')
      expect(f.calls).toEqual(['read', 'prepare', 'release'])
    })

    test('awaits the lock before preparing and the preparation before release', async () => {
      const f = fixture(false, entry)
      const locked = deferred()
      const lockEntered = deferred()
      const prepared = deferred()
      const prepareEntered = deferred()
      f.effects.requireUpgradeLock = async () => {
        f.calls.push('lock-start')
        lockEntered.resolve()
        await locked.promise
        f.calls.push('locked')
      }
      f.effects.prepareProvider = async () => {
        f.calls.push('prepare')
        prepareEntered.resolve()
        await prepared.promise
        f.calls.push('admit')
        return 'prepared'
      }
      const result = f.run()
      await lockEntered.promise
      expect(f.calls).not.toContain('prepare')
      locked.resolve()
      await prepareEntered.promise
      expect(f.calls).not.toContain('release')
      prepared.resolve()
      expect(await result).toBe('prepared')
      expect(f.calls).toEqual(['read', 'lock-start', 'locked', 'prepare', 'admit', 'release'])
    })

    test.each(['lock', 'prepare'] as const)(
      '%s failure releases the owned preparation boundary',
      async (stage) => {
        const f = fixture(false, entry)
        const failure = new Error(`${stage} failed`)
        if (stage === 'lock')
          f.effects.requireUpgradeLock = async () => {
            throw failure
          }
        if (stage === 'prepare')
          f.effects.prepareProvider = async () => {
            throw failure
          }
        await expect(f.run()).rejects.toBe(failure)
        expect(f.calls.at(-1)).toBe('release')
      },
    )
  },
)
