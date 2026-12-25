// RFC-739: what this release brings to a database switch — the schema it converts into, the history and the catalogs it can
// prove, and the conversion rules every module declares. Bootstrap collects it; an assembly of a switch takes it as one part.
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type { PostgresqlCatalogArtifact } from '@/platform/persistence/schema/history/catalog'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import type { SchemaRegistry } from '@/platform/persistence/schema/registry'
import type { ConversionInput } from '@/platform/persistence/migration/conversion/plan'
import type { ConversionContribution } from '@/platform/persistence/migration/conversion/rule'
import type { BootUpgradeEnvironmentPort } from '@/platform/persistence/migration/freeze/bootUpgradeEnvironment'
import type { ReadOnlyProbe } from '@/platform/persistence/migration/run/types'

/** Where the key that seals repository addresses lies: beside the data on this machine, or with the platform. */
export interface RepositoryUrlKeySource {
  /** The installation whose key is taken for a backup that carries none; null where there is no home directory. */
  readonly installationRoot: string | null
  /** The key the platform kept; null on an installation, whose key lies beside its data. */
  readonly hostedKey: (() => Uint8Array | null) | null
}

export interface EpochSwitchMaterial {
  readonly schema: SchemaRegistry
  readonly logicalContract: () => LogicalSchemaContract
  /** This release's versions; its head is the version a switch converts into. */
  readonly schemaHistory: SchemaHistoryRuntime
  /** Every PostgreSQL catalog this release carries, one per version and server major. */
  readonly postgresqlCatalogs: () => readonly PostgresqlCatalogArtifact[]
  readonly contributions: readonly ConversionContribution[]
  /** A frozen source as the converter takes it: with this release's target and rules. */
  conversionInput(
    source: Omit<ConversionInput, 'target' | 'targetRoster' | 'contributions'>,
  ): ConversionInput
  readonly probes: readonly ReadOnlyProbe[]
  /** What the first start of the source's own release would have changed, captured from the source. */
  bootUpgradeEnvironment(keys: RepositoryUrlKeySource): BootUpgradeEnvironmentPort
}
