import { testExecutionPermits } from './executionPermits'
import { localWorkspaceGitOperations } from './workspaceGitOperations'
import { testReviewMutationQueue } from './reviewMutationQueue'
import { composeTaskMemorySnapshotPort } from '@/modules/memory/composition'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
// RFC-395 II-b package O2: tests explicitly inject the same owner adapters as bootstrap.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeCrossContextClosure } from '@/bootstrap/crossContextClosure'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { Paths } from '@/platform/configuration/installationPaths'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { QUIET_MEMBERSHIP_REALTIME } from './webSocketRevalidation'
import { composeTaskMembershipOperations } from '@/modules/collaboration/composition'
import { createAccountDirectoryReads } from '@/modules/identity-access/composition/accountDirectoryReads'

export const o2Ports = (db: PersistenceDb) =>
  composeCrossContextClosure(
    db,
    testExecutionPermits,
    createFileWorkspacePresenceQueries(),
    neverPruneTerminalWorkspaces,
    // RFC-711: the legacy fixtures' shared review mutation queue (production: the application's).
    testReviewMutationQueue,
    // RFC-725: the standalone deployment's workspace git operations.
    localWorkspaceGitOperations,
  )

/**
 * RFC-649: task membership as the daemon composes it (no WebSocket here, so the membership revalidation is quiet).
 * RFC-674: with identity-access's account reads on the same handle, as bootstrap binds them.
 */
export function o2TaskMembership(
  db: PersistenceDb,
  ports: ReturnType<typeof o2Ports> = o2Ports(db),
) {
  return composeTaskMembershipOperations(
    db,
    ports.taskRolePolicy,
    ports.taskExecutionParticipants,
    QUIET_MEMBERSHIP_REALTIME,
    createAccountDirectoryReads(db),
  )
}

export function withO2Closure<T extends { readonly db: PersistenceDb }>(input: T) {
  const ports = o2Ports(input.db)
  // RFC-526: the review dispatch's port artifact reader is required; this is the local reader it used to build from the
  // review's own app home when none was given (a case that gives one keeps it — `...input` comes last).
  const appHome = (input as { readonly appHome?: string }).appHome ?? Paths.root
  return {
    ...epoch2RuntimeTestPorts(input.db),
    executionPermits: testExecutionPermits,
    taskRolePolicy: ports.taskRolePolicy,
    humanGateOpen: ports.humanGateOpen,
    taskMembership: o2TaskMembership(input.db, ports),
    memorySnapshots: composeTaskMemorySnapshotPort(),
    taskLock: ports.taskLock,
    taskExecutionParticipants: ports.taskExecutionParticipants,
    upstreamAgents: ports.upstreamAgents,
    clarifyNav: ports.collaborationReads.clarifyNav,
    archiveCollaboration: ports.collaborationReads.archive,
    // RFC-665: system operations' recovery event rows (the archive's task section), as the closure hands them over.
    archiveRecoveryEvents: ports.recoveryEvents,
    portArtifactReader: composePortArtifactOperations(createFilePortArtifactContent(appHome)),
    ...input,
  }
}
