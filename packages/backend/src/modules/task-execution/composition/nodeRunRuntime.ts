import { isKnownRuntimeKind } from '@/modules/runtime-management/public/queries'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  selectNodeRunRuntime,
  type RuntimeSelectionBinding,
} from '../application/nodeRunRuntimeSelection'
import { DrizzleNodeRunRuntimePersistence } from '../infrastructure/nodeRunRuntimePersistence'

/** Composition-only binding; bootstrap supplies RM's factory, the Task adapter consumes its offered participant. */
type BindRuntimeSelection = (
  transaction: PersistenceDb,
  assertTaskScope: () => void,
) => RuntimeSelectionBinding

/** Task adapter consumes RM's offered participant on the exact live owner transaction. */
export function composeNodeRunRuntimePersistence(
  db: PersistenceDb,
  bindSelection: BindRuntimeSelection,
) {
  return new DrizzleNodeRunRuntimePersistence(
    db,
    isKnownRuntimeKind,
    (transaction, assertTaskScope) =>
      selectNodeRunRuntime(bindSelection(transaction, assertTaskScope)),
  )
}
