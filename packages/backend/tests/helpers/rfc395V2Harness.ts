import { describeV1Providers, type V1FixtureOptions, type V1Harness } from './rfc395V1Harness'
import { writeV2SourceRows } from './rfc395V2SourceRows'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import type { ConversionInput } from '@/platform/persistence/migration/conversion/plan'
import type { ConversionContribution } from '@/platform/persistence/migration/conversion/rule'
import type { VersionedSourceReader } from '@/platform/persistence/migration/sourceTypes'
import { join } from 'node:path'
import {
  emptyV2Content,
  fixtureLookup,
  v2LookupFixtures,
  type V2LookupFixtures,
} from './rfc395V2PureFixtures'

export { emptyV2Content, fixtureLookup, v2LookupFixtures, type V2LookupFixtures }
export interface V2Harness {
  readonly sourceHarness: V1Harness
  install: V1Harness['install']
  write(table: string, rows: Parameters<typeof writeV2SourceRows>[2]): Promise<void>
  input(
    contributions: readonly ConversionContribution[],
    options?: Partial<Omit<ConversionInput, 'source' | 'preflight' | 'contributions'>> & {
      readonly source?: VersionedSourceReader
      readonly fixtures?: V2LookupFixtures
    },
  ): Promise<ConversionInput>
}
/** V1 delegates to the canonical dual-provider harness and installs only frozen SQL/history plans. */
export function describeV2Providers(
  name: string,
  body: (h: V2Harness) => void,
  options?: V1FixtureOptions,
): void {
  const sourceMode = options?.sourceMode ?? 'eager'
  describeV1Providers(
    name,
    (h) => {
      if (sourceMode === 'none') {
        const disabledAsync = (member: string): Promise<never> =>
          Promise.reject(
            new Error(
              `V2 source fixture is disabled (sourceMode: 'none'); cannot call '${member}'`,
            ),
          )
        body({
          sourceHarness: h,
          install: () => disabledAsync('install'),
          write: () => disabledAsync('write'),
          input: () => disabledAsync('input'),
        })
        return
      }
      body({
        sourceHarness: h,
        install: h.install,
        write: (table, rows) => writeV2SourceRows(h, table, rows),
        async input(contributions, options = {}) {
          const { fixtures, source = await h.source(), ...overrides } = options
          const preflight = await source.preflight()
          return {
            source,
            preflight,
            target: persistenceSchema,
            contributions: [...contributions, v2LookupFixtures(fixtures ?? {})],
            content: emptyV2Content,
            scratchRoot: join(h.operationRoot, 'v2-scratch'),
            planTime: 123,
            chunkLimit: 3,
            targetGeneration: 'dbg_rfc395_v2_fixture',
            candidateBuild: 'v2-core-a-fixture',
            sourceBackupId: null,
            contentManifestDigest: 'fixture:no-content',
            sourceScope: [
              ...new Set(
                contributions.flatMap((contribution) =>
                  contribution.rules.flatMap((rule) => rule.claims),
                ),
              ),
            ],
            ...overrides,
          }
        },
      })
    },
    options,
  )
}
