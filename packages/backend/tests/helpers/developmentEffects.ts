import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createMissionReadModelQueries } from '@/modules/development-automation/infrastructure/missionReadModels'

/** The state of one of a mission's effects, as the mission's effect list shows it. */
export async function missionEffectState(
  db: PersistenceDb,
  missionId: string,
  effectId: string,
): Promise<string | undefined> {
  const queries = createMissionReadModelQueries(db, {
    redactedUrl: () => Promise.reject(new Error('the effect list reads no repository')),
  })
  const effects = (await queries.effects(missionId)) as readonly {
    readonly id: string
    readonly state: string
  }[]
  return effects.find((effect) => effect.id === effectId)?.state
}
