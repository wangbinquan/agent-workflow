// RFC-668 (RFC-294 S18 step 1) — the daemon application's realtime topics. `composeDaemonApplication` calls this once,
// beside `createWebSocketConnections()`, and hands each topic to its owner's publishers and to the channel table
// (`buildRealtimeWebSocketChannels`): a frame published anywhere in the application reaches exactly that application's
// sockets. Each topic is built by its owner's factory (the owner declares the key and the message / context types).
// RFC-669 (S18 step 2, part one) adds Task Execution's task channel the same way; RFC-671 (part two) its task list channel.
import { createIntentSessionsRealtimeTopic } from '@/modules/intent/composition/apply'
import { createScheduledTasksRealtimeTopic } from '@/modules/integration/composition/scheduledTasks'
import {
  createMemoriesRealtimeTopic,
  createMemoryDistillJobsRealtimeTopic,
} from '@/modules/memory/composition'
import {
  createMcpRuntimeTestsRealtimeTopic,
  createWorkflowsRealtimeTopic,
  createWorkgroupsRealtimeTopic,
} from '@/modules/resource-catalog/composition'
import {
  createAuthorityRealtimeTopic,
  createObservationRealtimeTopic,
  createPresenceRealtimeTopic,
  type RealtimeWebSocketTopics,
} from '@/modules/runtime-management/composition'
import { createRepoImportRealtimeTopic } from '@/modules/source-control/composition'
import {
  createTaskRealtimeTopic,
  createTasksListRealtimeTopic,
} from '@/modules/task-execution/composition'

export function createRealtimeTopics(): RealtimeWebSocketTopics {
  return Object.freeze({
    authority: createAuthorityRealtimeTopic(),
    workflows: createWorkflowsRealtimeTopic(),
    workgroups: createWorkgroupsRealtimeTopic(),
    repoImport: createRepoImportRealtimeTopic(),
    memories: createMemoriesRealtimeTopic(),
    memoryDistillJobs: createMemoryDistillJobsRealtimeTopic(),
    scheduledTasks: createScheduledTasksRealtimeTopic(),
    intentSessions: createIntentSessionsRealtimeTopic(),
    mcpRuntimeTests: createMcpRuntimeTestsRealtimeTopic(),
    presence: createPresenceRealtimeTopic(),
    observation: createObservationRealtimeTopic(),
    task: createTaskRealtimeTopic(),
    tasksList: createTasksListRealtimeTopic(),
  })
}
