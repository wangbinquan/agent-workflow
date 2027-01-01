// One life of a service that has a task, for the tests about what is left when it is killed.
//
// Why this file exists: whether a task goes on rightly depends on what each write has left in the database and in the
// folders. So the service has to be killed between two of them, and the next one may know nothing but what is there. A
// life does with the task what the daemon does: it recovers what the life before it left, takes the request that a person's
// act has left or else resumes the task, and drives it until it comes to rest. A service that was killed while a folder was
// being made or merged does not resume by itself, since it cannot know how far that went: there a person does it. Where a
// life is to die is found in the statements that it sends and in its calls of the workspace port; the product knows nothing
// of it. Run as a program, this file is such a life.
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ulid } from 'ulid'

import { taskMembershipSubquery } from '@/modules/collaboration/infrastructure/taskMembershipSubquery'
import { createLocalIsolationWorkspaceFactory } from '@/modules/source-control/composition'
import type { IsolationWorkspaceFactory } from '@/modules/source-control/public/types'
import { bindTaskGateQueries } from '@/modules/task-execution/composition'
import {
  createDaemonRecoveryAuthorityProof,
  runTaskExecutionBootRecovery,
} from '@/modules/task-execution/composition/bootRecovery'
import { createLocalBootExecutionRecoveryFactory } from '@/modules/task-execution/composition/localBootExecutionRecovery'
import { createRuntimeSessionLeaseOperations } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { configureLogger, createLogger } from '@/platform/logging/logger'
import { engineOf } from '@/platform/persistence/databaseTransaction'

import { NO_CODE_HOST_ANSWER } from './driveParticipants'
import { createEachProviderTaskExecution } from './eachProviderTaskExecution'
import { eventually } from './eventually'
import { driveTaskWithLease, pendingRequest } from './leasedTaskDrive'
import { readTaskFixtures } from './model'
import { stopDrives } from './restartScene'
import { openSharedDatabase, type SharedDatabase, type StatementHearer } from './sharedDatabase'
import { testTaskCommandContext } from './taskCommandContext'
import { makesWrite, type WriteTarget } from './transactionFaults'

export interface ServiceWrite extends WriteTarget {
  /** Some of the values it binds, in their order: the new state of a run comes before its id, the one it had after it. */
  readonly values?: readonly string[]
  /** What is written in one of them. */
  readonly text?: string
}

/** Right before the last of these writes, made in this order; or as the folder of a run is to be made or merged. */
export type Death =
  | { readonly before: readonly ServiceWrite[] }
  | { readonly at: 'create' | 'merge'; readonly run: string }

export interface TaskLife {
  readonly shared: SharedDatabase
  readonly taskId: string
  /** Who resumes the task. */
  readonly userId: string
  /** The service's home; the folder of the task is in it. */
  readonly root: string
  readonly agentCommand: readonly string[]
  readonly death?: Death
  /** It goes on until somebody kills it, although the task waits for a person: nodes beside may still be at work. */
  readonly staysOn?: boolean
}

const LIFE = 'AW_TASK_LIFE'
const logOf = (root: string) => `${root}/service.log`

/** Starts a life in a process of its own. */
export function startTaskLife(life: TaskLife) {
  const child = Bun.spawn([process.execPath, fileURLToPath(import.meta.url)], {
    env: { ...(process.env as Record<string, string>), [LIFE]: JSON.stringify(life) },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'inherit',
  })
  return {
    kill: async () => {
      child.kill('SIGKILL')
      await child.exited
    },
    /** Waits for its end: it was killed, or the task had come to rest. */
    ended: async (): Promise<'killed' | 'at rest'> => {
      await child.exited
      if (child.signalCode === 'SIGKILL') return 'killed'
      if (child.exitCode === 0) return 'at rest'
      const log = existsSync(logOf(life.root)) ? readFileSync(logOf(life.root), 'utf8') : ''
      throw new Error(
        `a life of the service ended with an error; its log ends:\n${log.slice(-4000)}`,
      )
    },
  }
}

/** What is not written by now never will be. */
function die(): never {
  for (;;) process.kill(process.pid, 'SIGKILL')
}

function diesBefore(writes: readonly ServiceWrite[]): StatementHearer {
  let made = 0
  return ({ sql, values }) => {
    const next = writes[made]!
    if (!makesWrite(sql, next)) return
    let from = 0
    for (const value of next.values ?? []) {
      from = values.indexOf(value, from) + 1
      if (from === 0) return
    }
    const { text } = next
    if (text !== undefined && !values.some((v) => typeof v === 'string' && v.includes(text))) return
    made += 1
    if (made === writes.length) die()
  }
}

/** The workspaces of a standalone deployment, where the service may die as it turns to one. */
function workspacesOf({ root, death }: TaskLife): IsolationWorkspaceFactory {
  const workspaces = createLocalIsolationWorkspaceFactory({ appHome: root })
  if (death === undefined || !('run' in death)) return workspaces
  const due = (at: typeof death.at, run: string) => {
    if (at === death.at && run === death.run) die()
  }
  return {
    bind: async (binding) => {
      const scope = await workspaces.bind(binding)
      return {
        ...scope,
        create: (input) => {
          due('create', input.dbNodeRunId)
          return scope.create(input)
        },
        merge: (workspace, ...rest) => {
          due('merge', workspace.dbNodeRunId)
          return scope.merge(workspace, ...rest)
        },
      }
    },
  }
}

async function live(life: TaskLife): Promise<void> {
  const { shared, taskId, userId, root, agentCommand, death } = life
  configureLogger({ jsonMode: true, logFile: logOf(root) })
  const { binding, close } = openSharedDatabase(
    shared,
    death !== undefined && 'before' in death ? diesBefore(death.before) : undefined,
  )
  const { db } = binding
  const runConfig = {
    appHome: root,
    binaryOverride: [...agentCommand],
    defaultNodeRetries: 0,
    sessionRestartBudget: 0,
  }
  const execution = await createEachProviderTaskExecution(
    { db, capabilities: engineOf(db) },
    runConfig,
    userId,
    { ownExecutionModule: true, isolationWorkspaces: workspacesOf(life) },
  )
  await runTaskExecutionBootRecovery({
    recoveryEffects: createLocalBootExecutionRecoveryFactory(),
    persistence: execution.persistence,
    runtimeSessionLeases: createRuntimeSessionLeaseOperations(db),
    codeHostProbe: NO_CODE_HOST_ANSWER,
    lockProof: createDaemonRecoveryAuthorityProof({
      daemonGeneration: ulid(),
      acquiredAt: Date.now(),
      receiptDigest: 'startup-lease-receipt',
    }),
    log: createLogger('task-service-life'),
  })
  if ((await pendingRequest(db, taskId)) !== undefined)
    await driveTaskWithLease(execution.provider, db, taskId, runConfig)
  else {
    const { resumed } = await execution.provider.autoResume.run({
      taskIds: [taskId],
      // Every life counts as one more attempt, and here they are killed on purpose.
      breaker: { maxPerWindow: 100, windowMs: 60_000 },
    })
    if (!resumed.includes(taskId))
      await execution.provider.routes.tasks.resume({
        actor: execution.actor,
        taskId,
        context: testTaskCommandContext(),
      })
  }
  if (life.staysOn === true) await new Promise(() => {})
  const gates = bindTaskGateQueries(taskMembershipSubquery)(db)
  await eventually(
    async () => ({
      status: (await readTaskFixtures(db, { id: taskId }))[0]!.status,
      // The task waits for a person as soon as a question is stored, and the agent that has asked ends after that.
      isDriven: await gates.isDriven(taskId),
    }),
    ({ status, isDriven }) => !isDriven && !['pending', 'running', 'interrupted'].includes(status),
    { what: 'the task comes to rest', timeoutMs: 120_000 },
  )
  await stopDrives(execution)
  await execution.shutdown()
  await close()
}

if (import.meta.main) {
  const life = JSON.parse(process.env[LIFE]!) as TaskLife
  try {
    await live(life)
    process.exit(0)
  } catch (error) {
    createLogger('task-service-life').error('this life failed', {
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    })
    process.exit(1)
  }
}
