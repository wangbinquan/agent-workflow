// The hosted side of `restartScene.ts`: the agents and scripts of the task run on the platform and outlive the service
// that started them. Real are the hosted execution owner, its boot recovery and settlement, the scheduler, the isolation
// adapter and git. Only the platform is a fake, and the task volume (`/work` in the container) is a directory here.
import { uncheckedRounds } from './jobOutcomes'
import { expect } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeWorkspaceTaskImageOperation } from '@/bootstrap/workspaceTaskImage'
import { composeLocalTaskAgentRuntimeBindings } from '@/modules/runtime-management/composition/taskAgentRuntimeBindings'
import { runtimeCapabilityFacts } from '@/modules/runtime-management/composition/runtimeDrivers'
import { createHostedIsolationWorkspaces } from '@/modules/source-control/infrastructure/crewstation/isolationWorkspace'
import { createHostedWorkspaceLocations } from '@/modules/source-control/infrastructure/crewstation/workspaceLocations'
import {
  hostedWorkspaceReference,
  parseHostedWorkspaceReference,
} from '@/modules/source-control/infrastructure/crewstation/workspaceReference'
import type { HostedWorkspaceCommands } from '@/modules/source-control/public/participants'
import type { WorkspaceExcludeProfileReceipt } from '@/modules/source-control/public/types'
import {
  createDatabaseHostedExecutionControl,
  HostedExecutionLeaseLostError,
} from '@/modules/system-operations/infrastructure/hostedExecutionControl'
import { composeCrewStationExecutionOwner } from '@/modules/task-execution/composition/crewstationExecution'
import type {
  BusinessEvent,
  CrewStationBusinessExecution,
  SubmitBusinessSubtask,
} from '@/platform/crewstation/businessExecution'
import type { CrewStationMutationFence } from '@/platform/crewstation/mutationFence'
import type { CrewStationObjectStorage } from '@/platform/crewstation/objectStorage'
import { CrewStationApiError } from '@/platform/crewstation/platformApi'
import { writeWorkspaceHelperOutcome } from '@/platform/crewstation/workspaceHelper'
import { decodeWorkspaceHelperArguments } from '@/platform/crewstation/workspaceProtocol'
import { createLogger } from '@/platform/logging/logger'
import { inheritDatabaseHandle } from '@/platform/persistence/sessionTables'
import type { ProviderHarness } from './eachProvider'
import { createEachProviderTaskExecution } from './eachProviderTaskExecution'
import { eventually } from './eventually'
import { driveTaskWithLease } from './leasedTaskDrive'
import {
  answerEnvelope,
  promptNonce,
  questionEnvelope,
  recoverExecutions,
  stopDrives,
  taskActions,
  type RestartDeployment,
  type RestartDeploymentScene,
  type RestartService,
} from './restartScene'

export interface HostedRestartService extends RestartService {
  /** What a daemon does between taking the lease and serving; the tasks it goes on with by itself. */
  recover(): Promise<readonly string[]>
  /** The daemon goes on with the task. */
  resume(): Promise<void>
  /** The daemon takes the request that a person's act has left, and drives the task until it has settled. */
  takeRequest(): Promise<void>
  /** The service is gone without a stop: it crashed, or a new release took over. It writes nothing any more. */
  loseLease(): void
}

/** The next service leaves the task to a person, who lets it go on. */
export async function goesOnByHand(service: RestartService): Promise<void> {
  expect(await (service as HostedRestartService).recover()).toEqual([])
  await service.resumeByHand()
}

export interface HostedRestartScene extends RestartDeploymentScene {
  /** The session an agent works in: the one it was told to go on in, or else one of its own. A script has none. */
  sessionOf(index: number): string | null
  /** An agent says at once which session it works in. From now on those that start keep it to themselves. */
  holdSessions(): void
  /** … until this one says it. */
  saysItsSession(index: number): void
  /** An agent says something that is no answer. */
  says(index: number, words: string): void
  /** What the platform was asked to end. */
  readonly cancelled: readonly string[]
  /** The platform ends an execution on its own account; without a reason, those it was asked to end and has not yet. */
  end(index?: number, reason?: string): void
  /** From now on what the platform is asked to end goes on until `end` is called. */
  holdEnds(): void
  /** Holds the first command that matches, just before it is carried out. */
  holdCommand(name: RegExp): { readonly reached: Promise<void>; release(): void }
  /** From now on the platform answers every request for a file of the volume with this. */
  refuseFiles(error: Error | null): void
  /** How often it has done so. */
  refused(): number
  service(): Promise<HostedRestartService>
}

const unused = (name: string) => (): never => {
  throw new Error(`unexpected use of ${name}`)
}

/** Strings naming `from` or a path below it are moved under `to`. */
const relocate = (value: unknown, from: string, to: string): unknown => {
  if (typeof value === 'string')
    return value === from || value.startsWith(`${from}/`) ? to + value.slice(from.length) : value
  if (Array.isArray(value)) return value.map((item) => relocate(item, from, to))
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, relocate(item, from, to)]),
    )
  return value
}

/** The commands the services run in the task container; `before` may keep one waiting. */
const volumeCommands = (
  root: string,
  before: (operation: string, input: unknown) => Promise<void>,
): HostedWorkspaceCommands => ({
  async call<T>(_taskId: string, operation: string, input: unknown): Promise<T> {
    await before(operation, input)
    const request = relocate(JSON.parse(JSON.stringify(input)), '/work', root)
    const result = await executeWorkspaceTaskImageOperation(operation, request, undefined, root)
    return (
      result === undefined ? undefined : JSON.parse(JSON.stringify(relocate(result, root, '/work')))
    ) as T
  },
  recover: async () => null,
  hasUnsettledCommands: async () => false,
  reconcile: async () => undefined,
})

/** The platform: it runs what it is given across the services, and each execution ends when the test says so. */
function fakePlatform(root: string) {
  const executions: {
    readonly request: SubmitBusinessSubtask
    readonly events: BusinessEvent[]
  }[] = []
  const cancelled: string[] = []
  let holdsSessions = false
  let holdsEnds = false
  let refusal: Error | null = null
  let refused = 0
  let changed = Promise.withResolvers<void>()
  const indexOf = (subtaskId: string) => Number(subtaskId.split('-')[1])
  const subtask = (index: number) => ({
    id: `subtask-${index}`,
    taskId: 'parent',
    kind: executions[index]!.request.kind,
    attempt: 1,
    state: 'running',
    executionId: `platform-execution-${index}`,
  })
  const publish = (index: number, type: string, data: (cursor: string) => unknown) => {
    const { events } = executions[index]!
    const cursor = `subtask-${index}:${events.length + 1}`
    events.push({
      taskId: 'parent',
      subtaskId: `subtask-${index}`,
      attempt: 1,
      cursor,
      sourceEventId: cursor,
      occurredAt: new Date().toISOString(),
      type,
      data: data(cursor),
    } as BusinessEvent)
    changed.resolve()
    changed = Promise.withResolvers<void>()
  }
  const over = (index: number) => executions[index]!.events.some(({ type }) => type === 'result')
  const result = (index: number, reason: string) =>
    publish(index, 'result', (finalCursor) => ({
      exitCode: reason === 'completed' ? 0 : null,
      reason,
      stdout: '',
      stderr: '',
      truncated: false,
      finalCursor,
    }))
  const sessionOf = (index: number) => {
    const { request } = executions[index]!
    return request.kind === 'agent' ? (request.resumeSessionId ?? `ses_${index}`) : null
  }
  const saysItsSession = (index: number) =>
    publish(index, 'session', () => ({ sessionId: sessionOf(index) }))
  const endCancelled = () => {
    for (const index of new Set(cancelled.map(indexOf)))
      if (!over(index)) result(index, 'cancelled')
  }
  const since = (query: { readonly subtaskId?: string }, after: string | undefined) => {
    const { events } = executions[indexOf(query.subtaskId!)]!
    return events.slice(events.findIndex((event) => event.cursor === after) + 1)
  }
  const api: CrewStationBusinessExecution = {
    createTask: unused('createTask'),
    getTask: unused('getTask'),
    closeTask: unused('closeTask'),
    finalizeTask: unused('finalizeTask'),
    pauseTask: unused('pauseTask'),
    resumeTask: unused('resumeTask'),
    listSubtasks: unused('listSubtasks'),
    listFiles: unused('listFiles'),
    async readFile(_taskId, { path }) {
      if (refusal !== null) {
        refused += 1
        throw refusal
      }
      const file = join(root, path)
      if (!existsSync(file)) throw new CrewStationApiError(404, 'not_found', 'no such file', {})
      return {
        path,
        version: '1',
        size: statSync(file).size,
        offset: 0,
        contentBase64: readFileSync(file).toString('base64'),
        nextOffset: null,
      }
    },
    createMaterial: async () => ({ materialId: 'material', digest: 'digest', sizeBytes: 1 }),
    getSubtask: async (_taskId, subtaskId) => subtask(indexOf(subtaskId)),
    async submitSubtask(_taskId, request) {
      // A repeated request key names the execution that is already there.
      const known = executions.findIndex((e) => e.request.requestKey === request.requestKey)
      if (known >= 0) return subtask(known)
      const index = executions.push({ request, events: [] }) - 1
      publish(index, 'execution-state', () => ({ state: 'running', process: 'live' }))
      if (request.kind === 'agent' && !holdsSessions) saysItsSession(index)
      return subtask(index)
    },
    async cancelSubtask(_taskId, subtaskId) {
      cancelled.push(subtaskId)
      if (!holdsEnds) endCancelled()
    },
    async events(_taskId, query) {
      const items = since(query, query.after)
      return { items, hasMore: false, nextCursor: items.at(-1)?.cursor ?? null }
    },
    async *streamEvents(_taskId, query, signal) {
      const stopped = Promise.withResolvers<void>()
      const stop = () => stopped.resolve()
      signal?.addEventListener('abort', stop, { once: true })
      try {
        let { after } = query
        while (signal?.aborted !== true) {
          const next = changed.promise
          for (const event of since(query, after)) {
            yield event
            after = event.cursor
          }
          await Promise.race([next, stopped.promise])
        }
      } finally {
        signal?.removeEventListener('abort', stop)
      }
    },
  }
  const inVolume = (path: string) => join(root, path.replace(/^\/work\/?/, ''))
  /** What the helper in the container was given: the script and where its result goes. */
  const scriptOf = (index: number) => {
    const { request } = executions[index]!
    if (request.kind !== 'command') throw new Error(`execution ${index} is an agent`)
    const { input, resultPath } = decodeWorkspaceHelperArguments(request.argv.slice(2))
    return { worktreePath: (input as { worktreePath: string }).worktreePath, resultPath }
  }
  const say = (index: number, words: (nonce: string) => string) => {
    const { request } = executions[index]!
    if (request.kind !== 'agent') throw new Error(`execution ${index} is a script`)
    publish(index, 'text', () => ({ text: words(promptNonce(request.prompt)) }))
  }
  return {
    api,
    sessionOf,
    holdSessions() {
      holdsSessions = true
    },
    saysItsSession,
    says: (index: number, words: string) => say(index, () => words),
    cancelled,
    end(index?: number, reason = 'cancelled') {
      if (index === undefined) endCancelled()
      else result(index, reason)
    },
    holdEnds() {
      holdsEnds = true
    },
    refuseFiles(error: Error | null) {
      refusal = error
    },
    refused: () => refused,
    work: {
      count: () => executions.length,
      async started(index: number) {
        await eventually(
          async () => executions.length,
          (count) => count > index,
          { what: `execution ${index} runs on the platform`, timeoutMs: 20_000 },
        )
        const { request } = executions[index]!
        return request.kind === 'agent'
          ? { prompt: request.prompt, directory: inVolume(request.cwd!) }
          : { prompt: '', directory: inVolume(scriptOf(index).worktreePath) }
      },
      /** The process ends, whoever is listening. */
      finish(index: number, ports: Readonly<Record<string, string>> | null) {
        const { request } = executions[index]!
        if (request.kind === 'agent') {
          if (ports !== null) say(index, (nonce) => answerEnvelope(nonce, ports))
        } else {
          writeWorkspaceHelperOutcome(
            inVolume(scriptOf(index).resultPath),
            {
              ok: true,
              value: {
                result: {
                  outcome: 'exited',
                  exitCode: ports === null ? 1 : 0,
                  stderrTail: '',
                  truncated: { stdout: false, stderr: false },
                },
                failureCode: ports === null ? 'script-nonzero-exit' : null,
              },
            },
            root,
          )
        }
        result(index, 'completed')
      },
      ask(index: number, questions: readonly unknown[]) {
        say(index, (nonce) => questionEnvelope(nonce, questions))
        result(index, 'completed')
      },
    },
  }
}

const WRITES = new Set<PropertyKey>(['transaction', 'insert', 'update', 'delete', 'run', 'execute'])

/**
 * What one service has of the database. A hosted service that has lost its lease writes nothing any more
 * (`databaseWriteBarrier.ts`), so that the next one finds what a crash would have left; only a transaction that is
 * already open ends.
 */
function databaseOfService(db: ProviderHarness['db'], holdsLease: () => boolean) {
  const { $client } = db as { $client?: { readonly inTransaction?: boolean } }
  const own = new Proxy(db, {
    get(target, name) {
      const member = Reflect.get(target, name) as unknown
      if (typeof member !== 'function') return member
      return (...args: unknown[]) => {
        if (WRITES.has(name) && !holdsLease() && $client?.inTransaction !== true)
          throw new HostedExecutionLeaseLostError('lease lost')
        return member.apply(target, args) as unknown
      }
    },
  })
  return inheritDatabaseHandle(own, db)
}

export const hostedDeployment: RestartDeployment<HostedRestartScene> = {
  name: 'hosted',
  workOutlivesService: true,
  open({ harness, root, taskId, userId, limits, cleanups }) {
    const remote = fakePlatform(root)
    let beforeCommand = async (_operation: string, _input: unknown): Promise<void> => undefined
    const commands = volumeCommands(root, (operation, input) => beforeCommand(operation, input))
    const log = createLogger('hosted-restart-test')
    let epoch = 0
    return {
      reference: (directory) =>
        hostedWorkspaceReference(taskId, `/work${directory.slice(root.length)}`),
      heldScript: 'true',
      work: remote.work,
      sessionOf: remote.sessionOf,
      holdSessions: remote.holdSessions,
      saysItsSession: remote.saysItsSession,
      says: remote.says,
      cancelled: remote.cancelled,
      end: remote.end,
      holdEnds: remote.holdEnds,
      holdCommand(name) {
        const reached = Promise.withResolvers<void>()
        const released = Promise.withResolvers<void>()
        beforeCommand = async (operation, input) => {
          const { action, method, kind } = input as Record<string, unknown>
          if (!name.test(String(action ?? method ?? kind ?? operation))) return
          beforeCommand = async () => undefined
          reached.resolve()
          await released.promise
        }
        cleanups.push(() => released.resolve())
        return { reached: reached.promise, release: () => released.resolve() }
      },
      refuseFiles: remote.refuseFiles,
      refused: remote.refused,
      async service() {
        epoch += 1
        const lease = { epoch, leaseId: `lease-${epoch}`, instanceId: `daemon-${epoch}` }
        const control = createDatabaseHostedExecutionControl({ db: harness.db })
        for (const phase of ['preparing', 'active'] as const)
          await control.write({
            epoch: lease.epoch,
            owner: lease.instanceId,
            leaseId: lease.leaseId,
            phase,
            expiresAt: Date.now() + 60_000,
          })
        let holdsLease = true
        const db = databaseOfService(harness.db, () => holdsLease)
        const fence: CrewStationMutationFence = {
          current() {
            if (!holdsLease) throw new Error('execution authority lost')
            return lease
          },
          assertHeld: (tx, value) => control.assertHeld(tx, value),
        }
        const parent = { taskId, businessTaskId: 'parent' }
        const capabilities = {
          protocolVersion: 3,
          releaseId: 'release',
          agentProfiles: [],
        } as const
        const owner = composeCrewStationExecutionOwner({
          db,
          fence,
          api: remote.api,
          objects: {} as CrewStationObjectStorage,
          publications: {} as never,
          initialCapabilities: capabilities,
          capabilities: async () => capabilities,
          commands,
          taskDeletionRepositories: () => ({}) as never,
          log,
          profiles: [{ protocol: 'opencode', model: null, agentProfileId: 'profile' }],
          runtimes: runtimeCapabilityFacts,
          skills: { readTree: unused('managed skills') } as never,
          runtimeBindingsFor: (binding) =>
            composeLocalTaskAgentRuntimeBindings({
              persistence: binding.nodeRunRuntime,
              registry: binding.runtimeRegistry,
              readBinaryConfiguration: async () => undefined,
            }).bindings,
          workspaces: {
            ensure: async () => parent,
            find: async () => parent,
            open: async () => parent,
            close: async () => true,
          },
          locations: createHostedWorkspaceLocations(),
        })
        const appHome = mkdtempSync(join(tmpdir(), 'aw-hosted-restart-home-'))
        cleanups.push(() => rmSync(appHome, { recursive: true, force: true }))
        const runConfig = {
          appHome,
          defaultRuntime: 'opencode',
          ...limits,
          sessionRestartBudget: 0,
        } as const
        const execution = await createEachProviderTaskExecution(
          { ...harness, db },
          runConfig,
          userId,
          {
            ownExecutionModule: true,
            taskRunSelection: owner.selections.taskRunSelection,
            isolationWorkspaces: createHostedIsolationWorkspaces(
              owner.helper,
              owner.isolationExecutions,
            ),
            workspacePresence: { exists: () => true },
            workspaceExcludeProfiles: {
              bind: ({ workspaceRef }) => ({
                ensure: (request = {}) =>
                  owner.helper.call<WorkspaceExcludeProfileReceipt>(
                    taskId,
                    'workspace-exclude-profile',
                    {
                      path: parseHostedWorkspaceReference(workspaceRef).path,
                      directChildMounts: request.directChildMounts ?? [],
                    },
                  ),
              }),
            },
          },
        )
        // Once a service has taken over, it ends what nobody waits for any more, as in production.
        const settling = new AbortController()
        let settled: Promise<unknown> = Promise.resolve()
        cleanups.push(async () => {
          settling.abort()
          await settled
          await stopDrives(execution)
          await execution.shutdown()
        })
        const { resume, ...actions } = taskActions(execution, taskId, userId)
        const service: HostedRestartService = {
          ...actions,
          resume,
          async takeRequest() {
            const { runtimeRegistry } = execution.provider.executionModule
            // The drive before may still be on its way out when the task has come to rest already.
            await eventually(
              async () => runtimeRegistry.hasTask(taskId),
              (driven) => !driven,
              { what: 'the drive before lets the task go', timeoutMs: 20_000 },
            )
            await runtimeRegistry.awaitReleasedSettled(taskId)
            await driveTaskWithLease(execution.provider, db, taskId, runConfig)
          },
          async recover() {
            await recoverExecutions(
              execution,
              owner.selections.bootExecutionRecovery,
              lease.instanceId,
            )
            settled = Promise.allSettled(
              owner.backgroundOwners.map(({ run }) => run(settling.signal, uncheckedRounds())),
            )
            return owner.selections.recoveredExecutionTaskIds()
          },
          async boots() {
            await service.recover()
          },
          async start() {
            const goesOn = await service.recover()
            // The first service finds a task that nobody has worked on yet.
            if (lease.epoch > 1 && !goesOn.includes(taskId))
              throw new Error('this daemon leaves the task to a person')
            await resume()
          },
          async stop() {
            settling.abort()
            await stopDrives(execution)
          },
          loseLease() {
            settling.abort()
            holdsLease = false
          },
        }
        return service
      },
    }
  },
}
