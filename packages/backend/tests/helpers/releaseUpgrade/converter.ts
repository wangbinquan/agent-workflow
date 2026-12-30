// RFC-749: nobody reaches the converter any more, and it is still in the program: until it is deleted, a new schema version
// needs its mapping and its seeds. This is where a missing one shows: the newest release with the previous format, every row
// against the independent mapping. It goes when the converter goes.
import { test } from 'bun:test'
import { readRegistry } from '../../../../../scripts/release-upgrade/lib/io'
import { resolveTestProviders, type TestProvider } from '../eachProvider'
import { buildExpectedCurrent, buildReleaseHome } from './build'
import { invariant } from './data'
import { checkEpoch1 } from './oracle'
import { automaticUpgrade } from './upgrade'

export function registerConverterCase(provider: TestProvider): void {
  const release = readRegistry()
    .releases.filter((entry) => entry.epoch1)
    .at(-1)
  invariant(release, 'no release with the previous format is registered')
  const enabled = resolveTestProviders(process.env).includes(provider)
  ;(enabled ? test : test.skip)(
    `converts every row of ${release.tag} as the mapping says / ${provider}`,
    async () => {
      const built = await buildReleaseHome(release, provider)
      try {
        const expected = await buildExpectedCurrent(built)
        const { census } = await automaticUpgrade(built, expected)
        await checkEpoch1(built, census, await built.snapshotTarget())
      } finally {
        await built.close()
      }
    },
    240_000,
  )
}
