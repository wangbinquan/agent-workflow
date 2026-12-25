// RFC-739: opening a PostgreSQL target and judging it before it is used.
import type {
  EpochSourceLocation,
  TargetPreflight,
} from '@/platform/persistence/migration/run/types'
import { openConversionTarget } from '@/platform/persistence/migration/target/connection'
import { createExternalTargetPreflight } from '@/platform/persistence/migration/target/preflightAdapter'
import { closeAfter } from '@/platform/contracts/closing'
import { handedOver, type SwitchDatabases } from './switchDatabases'
import type { TargetCatalogs } from './targetCatalogs'
import type { TargetGenerationOptions } from './targetGeneration'

export function createExternalTargets(input: {
  readonly databases: SwitchDatabases
  readonly catalogs: TargetCatalogs
  /** The source of this installation: a target must be another database. */
  readonly source: EpochSourceLocation
  /** What a deployment makes of the check of a target it knows better, by the target's profile reference. Null: it stands. */
  readonly judge:
    | ((profileRef: string, checked: TargetPreflight) => Promise<TargetPreflight>)
    | null
}): NonNullable<TargetGenerationOptions['postgresql']> {
  const { databases, catalogs } = input
  const check = createExternalTargetPreflight({
    runtime: (profileRef) => handedOver(databases.open(profileRef)),
    catalogArtifacts: catalogs.released,
  })
  const sourceIdentity = async (): Promise<string | null> => {
    const source = databases.source(input.source)
    return source === null ? null : await closeAfter(source, () => source.fingerprint())
  }
  return {
    async open({ profileRef }) {
      catalogs.follow(profileRef)
      const database = databases.open(profileRef)
      const connection = openConversionTarget({ runtime: database.runtime })
      return {
        ...connection,
        async close() {
          try {
            await connection.close()
          } finally {
            await database.close()
          }
        },
      }
    },
    async preflight(request) {
      const { location } = request
      if (location.kind === 'postgresql-target') catalogs.follow(location.profileRef)
      const checked = await check.preflight({
        ...request,
        sourceFingerprint: (await sourceIdentity()) ?? request.sourceFingerprint,
      })
      return location.kind === 'postgresql-target' && input.judge
        ? await input.judge(location.profileRef, checked)
        : checked
    },
  }
}
