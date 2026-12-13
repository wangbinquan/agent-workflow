// RFC-700 T2a / T3a: Pure read-only V2 fixture helpers split out of `rfc395V2Harness.ts` so
// pure unit and code-capability tests never transitively import `rfc395V1Harness`,
// `sourceManifest`, or PG harness machinery.
import type { ContentInventory } from '@/platform/persistence/migration/conversion/content'
import type { ConversionContribution } from '@/platform/persistence/migration/conversion/rule'
import type { LookupBuilder, LookupKey } from '@/platform/persistence/migration/conversion/lookups'
import {
  TASK_FACTS,
  TASK_MOUNTS,
  RUN_FRAMES,
  type TaskFacts,
  type TaskMountFacts,
  type RunFrame,
} from '@/platform/persistence/migration/conversion/lookups/keys'

export const emptyV2Content: ContentInventory = {
  async stat() {
    return {
      state: 'absent',
      cause: 'originally-absent',
      evidence: 'fixture deliberately supplied no content',
    }
  },
  async read() {
    throw new Error('No fixture content')
  },
}

export interface V2LookupFixtures {
  readonly taskFacts?: readonly TaskFacts[]
  readonly taskMounts?: readonly TaskMountFacts[]
  readonly runFrames?: readonly RunFrame[]
}

export function fixtureLookup<V>(
  key: LookupKey<V>,
  entries: readonly (readonly [string, V])[],
): LookupBuilder<V> {
  return {
    key,
    sources: [],
    build(_staged, put) {
      for (const [id, value] of entries) put(id, value)
    },
  }
}

export function v2LookupFixtures(fixtures: V2LookupFixtures): ConversionContribution {
  const lookups: LookupBuilder<unknown>[] = []
  if (fixtures.taskFacts)
    lookups.push(
      fixtureLookup(
        TASK_FACTS,
        fixtures.taskFacts.map((value) => [value.taskId, value]),
      ),
    )
  if (fixtures.taskMounts)
    lookups.push(
      fixtureLookup(
        TASK_MOUNTS,
        fixtures.taskMounts.map((value) => [value.taskId, value]),
      ),
    )
  if (fixtures.runFrames)
    lookups.push(
      fixtureLookup(
        RUN_FRAMES,
        fixtures.runFrames.map((value) => [value.runId, value]),
      ),
    )
  return { rules: [], validators: [], lookups }
}
