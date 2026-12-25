// RFC-739: the archive a PostgreSQL source is converted with. RFC-349 moved an installation from SQLite to PostgreSQL and kept
// the tables that have no place there in an archive; an installation born on PostgreSQL never had them.
import { frozenSourceDetails } from '@/platform/persistence/migration/freeze/sourceAccess'
import type {
  FrozenSourceHandle,
  SourceArchiveInput,
} from '@/platform/persistence/migration/run/types'
import { persistenceDialect } from '@/platform/persistence/nativeDialect'
import { EpochSwitchError } from '../../domain/epochSwitch/model'

/** The assembly supplies provenance; the exact frozen catalog supplies the absence proof. */
export function epochSourceArchiveInput(
  source: FrozenSourceHandle,
  input: {
    /** The one that an earlier move of the installation kept; null where no move is known, or the source is not asked for one. */
    readonly retained: Extract<SourceArchiveInput, { kind: 'retained-epoch1-archive' }> | null
    readonly bornOnPostgresql: boolean
  },
): SourceArchiveInput {
  if (input.retained) return input.retained
  const preflight = frozenSourceDetails(source).originalPreflight
  const tables =
    preflight.contract?.tables
      .filter((t) => t.disposition === 'ARCHIVE_THEN_OMIT')
      .map((t) => t.id) ?? []
  if (
    !input.bornOnPostgresql ||
    !persistenceDialect(preflight.fingerprint.provider).externalArchive ||
    tables.length !== 6 ||
    tables.some(
      (name) =>
        !preflight.expectedAbsent.includes(name) ||
        Object.hasOwn(preflight.fingerprint.tableRows, name),
    )
  )
    throw new EpochSwitchError('v3-postgresql-archive-required', { category: 'backup-failed' })
  return {
    kind: 'never-installed',
    evidence: {
      sourceBornOn: 'postgresql',
      sourceGenerationId: preflight.sourceGenerationId,
      sourceWatermark: preflight.watermark,
      catalogDigest: preflight.fingerprint.catalogDigest,
      expectedAbsent: [...tables].sort(),
    },
  }
}
