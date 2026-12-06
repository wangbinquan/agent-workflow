// RFC-664 (RFC-294 S17 batch 8) — development automation's employee stores, assembled from their owners.
//
// The digital employee workspace, platform work items and graph delivery read and write four digital employee tables (case
// workspaces, round workspace states, approval sagas, change candidates) and locate the repository's checkout in source
// control's `cached_repos`. Development automation declares the ports (`DevelopmentEmployeeStorePorts`); digital employee
// and source control implement the reads and writes on their own tables. The three contexts import none of each other —
// bootstrap binds them here, on the root handle, and the daemon's digital employee bundle (and every test that composes
// those use cases) takes the record from this one function. The return type is where digital employee's inferred row types
// meet development automation's port types.
import type { composeDevelopmentEmployeePlatformWorkItems } from '@/modules/development-automation/composition/digitalEmployeePlatformWorkItems'
import {
  createEmployeeCaseWorkspaceRows,
  createEmployeePlatformWorkItemRows,
} from '@/modules/digital-employee/composition'
import { createRepositoryIdentityQueries } from '@/modules/source-control/composition'
import type { ProcessFactChangeSink } from '@/platform/contracts/processFactChanges'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

/** Development automation's port record, read off its composition (RFC-495: the composition offers only its three names). */
type DevelopmentEmployeeStorePorts = Parameters<
  typeof composeDevelopmentEmployeePlatformWorkItems
>[0]['stores']

export function composeDevelopmentEmployeeStores(
  db: PersistenceDb,
  /**
   * RFC-633 §2.3 / D7: told when a case's approval saga was submitted or observed (the daemon's session sink).
   * Required to state: a caller without a session passes `undefined` explicitly (RFC-664).
   */
  processFactChanges: ProcessFactChangeSink | undefined,
): DevelopmentEmployeeStorePorts {
  return Object.freeze({
    caseWorkspaces: createEmployeeCaseWorkspaceRows(db),
    platformWorkItems: createEmployeePlatformWorkItemRows(db, processFactChanges),
    repositories: createRepositoryIdentityQueries(db),
  })
}
