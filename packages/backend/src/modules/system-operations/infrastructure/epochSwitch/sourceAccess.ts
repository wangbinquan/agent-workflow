// RFC-739: how a switch reaches the database it converts — the source itself, the scratch database in which a PostgreSQL
// source is brought to the last epoch-1 structure, and the released structures the source is compared with.
import { closeAfter } from '@/platform/contracts/closing'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { measureMigrationCapacity } from '@/platform/persistence/migration/freeze/capacity'
import { openPostgresqlScratch } from '@/platform/persistence/migration/freeze/postgresqlDatabases'
import { loadOperationSourceManifest } from '@/platform/persistence/migration/freeze/sourceManifest'
import type { SourceWatch } from '@/platform/persistence/migration/freeze/sourceWatch'
import type { SupportedSourceManifest } from '@/platform/persistence/migration/supportedSources'
import type { EpochSwitchDependencies } from '../../application/epochSwitch/session'
import type {
  EpochSourcePort,
  EpochSwitchJournalPort,
  FrozenSourceHandle,
} from '../../application/ports/epochSwitch'
import { EpochSwitchError, type EpochSwitchJournal } from '../../domain/epochSwitch/model'
import { createEpochSourceAdapter } from './sourceAdapter'
import { handedOver, type SwitchDatabase, type SwitchDatabases } from './switchDatabases'
import type { TargetCatalogs } from './targetCatalogs'

export type SourceManifestLoader = () => Promise<SupportedSourceManifest>

/** Where an operation keeps the released PostgreSQL structures that were compiled for it. */
export interface CompiledStructures {
  read(name: string): Promise<Uint8Array | null>
  writeOnce(name: string, bytes: Uint8Array): Promise<unknown>
}

/** They lie among the operation's own files; a hosted job has `createHostedReferenceCache`. */
export function createLocalReferenceCache(
  journal: Pick<EpochSwitchJournalPort, 'readArtifact' | 'writeOnce'>,
  operationId: string,
): CompiledStructures {
  return {
    read: (name) => journal.readArtifact(operationId, name),
    writeOnce: (name, bytes) => journal.writeOnce(operationId, name, bytes),
  }
}

type SourceAccess = Required<EpochSourcePort>

/** The source of an operation; without one, the source as it is before an operation exists. */
export function createEpochSourceAccess(input: {
  readonly databases: SwitchDatabases
  readonly catalogs: Pick<TargetCatalogs, 'majors'>
  /** The released SQLite structures. */
  readonly packagedManifest: SourceManifestLoader
  readonly compiledStructures: (operationId: string) => CompiledStructures
  /** Replaces the released structures, whatever the source: fixtures have structures of their own. Null: the released ones. */
  readonly manifest: SourceManifestLoader | null
  /** RFC-626 §4.1: borrowed by every handle of the session, closed by none of them. Null: no session holds the source. */
  readonly watch: SourceWatch | null
}): (operation?: EpochSwitchJournal) => SourceAccess {
  const { databases, catalogs } = input
  return (operation) => {
    /** One opening of the source. What it opened is closed with the handle, or at once when no handle came of it. */
    const opening = () => {
      let source: SwitchDatabase | null = null
      const adapter = createEpochSourceAdapter({
        async resolve(request) {
          source = databases.source(request.location)
          const sourceFingerprint = (await source?.fingerprint()) ?? null
          const kept = operation?.payload.inputs.scratchProfileRef
          const scratch = kept ?? request.scratchProfileRef
          const operationId = operation?.payload.operationId ?? request.scratchOwner
          if (!input.manifest && request.location.kind === 'postgresql-database' && !scratch)
            throw new EpochSwitchError('v3-scratch-required', { category: 'scratch-required' })
          const scratchDatabase = (profileRef: string) => ({
            runtime: handedOver(databases.open(profileRef)),
            profileRef,
            sourceFingerprint,
            supportedMajors: catalogs.majors(),
          })
          const manifest = input.manifest
            ? await input.manifest()
            : scratch && operationId
              ? await loadOperationSourceManifest({
                  ...scratchDatabase(scratch),
                  cache: input.compiledStructures(operationId),
                })
              : await input.packagedManifest()
          return {
            manifest,
            ...runtimeOf(source),
            ...(kept
              ? {
                  openScratchPostgresql: () =>
                    openPostgresqlScratch({ ...scratchDatabase(kept), requireEmpty: false }),
                }
              : {}),
            ...(input.watch ? { watch: input.watch } : {}),
          }
        },
        // RFC-626 §3.5: the check before an automatic session is recorded creates nothing. A
        // PostgreSQL source has no scratch database yet and may not get one here — compiling
        // the catalogs of the released versions fills the scratch and stores them under the
        // operation directory — so its structure is left to the freeze (`manifest: null`) and
        // the check reports whether the database can be read, its server version and its size.
        async resolvePrecheck(request) {
          source = databases.source(request.location)
          const majors = source ? catalogs.majors() : []
          return {
            manifest: input.manifest
              ? await input.manifest()
              : source
                ? null
                : await input.packagedManifest(),
            ...runtimeOf(source),
            ...(majors.length ? { supportedPostgresqlMajors: majors } : {}),
          }
        },
      })
      return { adapter, closeSource: async () => await source?.close() }
    }
    const open = async (
      take: (adapter: SourceAccess) => Promise<FrozenSourceHandle>,
    ): Promise<FrozenSourceHandle> => {
      const { adapter, closeSource } = opening()
      try {
        const handle = await take(adapter)
        const close = handle.close.bind(handle)
        handle.close = async () => {
          try {
            await close()
          } finally {
            await closeSource()
          }
        }
        return handle
      } catch (error) {
        await closeSource()
        throw error
      }
    }
    return {
      discover: (request) => open((adapter) => adapter.discover(request)),
      freeze: (request) => open((adapter) => adapter.freeze(request)),
      // RFC-626 §3.5: read-only. It returns no handle, so what it opened is closed here.
      async precheck(request) {
        const { adapter, closeSource } = opening()
        try {
          return await adapter.precheck(request)
        } finally {
          await closeSource()
        }
      },
    }
  }
}

const runtimeOf = (
  source: SwitchDatabase | null,
): { readonly postgresql?: () => PostgresqlDatabaseRuntime } =>
  source ? { postgresql: () => source.runtime } : {}

/** The size of the source, asked of its server when it lives in one, and the free space of the operation's directory. */
export function createCapacityMeasurement(
  databases: Pick<SwitchDatabases, 'source'>,
): NonNullable<EpochSwitchDependencies['measureCapacity']> {
  return (source, operationRoot) =>
    measureMigrationCapacity(source, operationRoot, async () => {
      const database = databases.source(source)
      if (!database) throw new Error('postgresql-source-required')
      return await closeAfter(database, async ({ runtime }) => {
        const rows = await runtime
          .providerPool('migration')
          .unsafe('SELECT pg_database_size(current_database()) AS bytes')
        return Number(rows[0]!.bytes)
      })
    })
}
