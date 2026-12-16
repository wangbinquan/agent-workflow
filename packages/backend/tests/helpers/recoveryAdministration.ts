import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { o2Ports } from './o2Closure'

export function recoveryPersistence(db: PersistenceDb) {
  const ports = o2Ports(db)
  return createTaskExecutionPersistence(db, {
    workspacePresence: createFileWorkspacePresenceQueries(),
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    collaborationReads: ports.collaborationReads,
    activeUsers: ports.memberAdmission.activeUsers,
    recoveryEvents: ports.recoveryEvents,
  })
}

export function recovery(db: PersistenceDb) {
  return recoveryPersistence(db).recoveryAdministration
}
