// RFC-749: for the tests whose subject is older than the oldest installation or backup this release takes: the converter of the
// previous format, and the steps between the first versions of the schema. Each of them hands this in where a release hands in
// its own history, or puts the file below where the program it starts looks for it. Whoever does neither runs with the floor in
// force, so no test passes because a refusal was skipped by accident.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import type { RuntimeSchemaBinding } from '@/platform/persistence/schema/tables'

export const withoutFloor = (history: SchemaHistoryRuntime): SchemaHistoryRuntime => ({
  ...history,
  floor: () => null,
})

/** The schema this program opens its database with, whatever version the database stands at. */
export const schemaWithoutFloor = (): RuntimeSchemaBinding => ({
  ...persistenceSchemaBinding,
  history: withoutFloor(persistenceSchemaBinding.history),
})

/**
 * For a program started as a child: `hooks` is the folder its `AGENT_WORKFLOW_TEST_EPOCH_UPGRADE` names. The folder alone
 * leaves the floor in force.
 */
export function takeUpgradeFloorAway(hooks: string): void {
  writeFileSync(join(hooks, 'no-upgrade-floor'), '')
}
