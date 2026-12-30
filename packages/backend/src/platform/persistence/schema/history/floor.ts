// The oldest installed version this binary brings up to its head. The number comes with the schema history; which release it
// stands for, and what a person is told, is System Operations' (`domain/epochSwitch/upgradeFloor.ts`).
import type { SchemaHistoryRuntime } from './runtime'
import { SchemaHistoryError } from './types'

/** A database this binary does not bring up; `installed` is null for one without a schema history. */
export class SchemaBelowFloorError extends SchemaHistoryError {
  constructor(readonly installed: number | null) {
    super(
      installed === null ? 'not-epoch-2-database' : 'source-version-unsupported',
      installed === null
        ? 'schema-history metadata is absent'
        : `this binary does not upgrade schema version ${installed}`,
    )
    this.name = 'SchemaBelowFloorError'
  }
}

/**
 * The version pending versions are applied from. Whoever applies them, or takes a backup that would need them, asks this
 * first: before a lock, a copy or a write.
 */
export function upgradableFrom(
  runtime: Pick<SchemaHistoryRuntime, 'floor'>,
  installed: number | null,
): number {
  const floor = runtime.floor()
  if (installed === null || (floor !== null && installed < floor))
    throw new SchemaBelowFloorError(installed)
  return installed
}
