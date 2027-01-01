// One task under several services in a row, as after a restart: one database, one repository, real git and the real
// scheduler. The agents and scripts of the task are held: each ends when the test says so, whichever service is there.
//
// A deployment says how a service is composed and what a stop does to the work under way: on a standalone deployment the
// process ends with its service and the next one starts it again; on a hosted one it goes on (`hostedRestartScene.ts`).
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import {
  DAEMON_RESTART_ERROR_SUMMARY,
  DAEMON_SHUTDOWN_ABORT_REASON,
  PROVIDER_SESSION_PAUSE_ABORT_REASON,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { createExclusiveDaemonLockProof } from '@/modules/task-execution/domain/ownership'
import { createLocalBootExecutionRecoveryFactory } from '@/modules/task-execution/composition/localBootExecutionRecovery'
import { createRuntimeSessionLeaseOperations } from '@/modules/task-execution/composition/taskExecutionPersistence'
import type { BootExecutionRecoveryFactory } from '@/modules/task-execution/application/ports/bootExecutionRecovery'
import { createLogger } from '@/platform/logging/logger'
import { createClarifyDecisionCommand } from '@/modules/collaboration/infrastructure/clarifyDecisionCommand'
import { createClarifyFollowupActivity } from '@/modules/collaboration/infrastructure/clarifyFollowupActivity'
import { createReviewDecisionCommand } from '@/modules/collaboration/infrastructure/reviewDecisionCommand'
import { runGit } from '@/platform/execution/local/gitProcess'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { buildActor } from './auth/actor'
import { NO_CODE_HOST_ANSWER } from './driveParticipants'
import type { ProviderHarness } from './eachProvider'
import { createEachProviderTaskExecution } from './eachProviderTaskExecution'
import { eventually } from './eventually'
import { createSqliteMemoryDistillEnqueuer } from './memoryDistill'
import {
  agentFixture,
  patchWorkflowFixture,
  readNodeRunFixtures,
  readTaskFixtures,
  readWorkflowFixtures,
  taskFixture,
  workflowFixture,
} from './model'
import { withO2Closure } from './o2Closure'
import { captureTaskFrames } from './realtimeTopics'
import { seedBuiltinRuntimes } from './runtimeRegistryApplication'
import { runtimeRegistryPersistence } from './runtimeRegistryPersistence'
import { testTaskCommandContext } from './taskCommandContext'
import { createTestRepositoryPublicationTransport } from './taskExecutionTestTopology'

/** The agents and scripts of the task, in the order the services started them. */
export interface HeldWork {
  count(): number
  /** Waits until this one is at work; what it was asked (nothing for a script) and the directory it works in. */
  started(index: number): Promise<{
    readonly prompt: string
    readonly directory: string
    /** What OpenCode was configured with, of an agent on a standalone deployment. */
    readonly config?: string
  }>
  /** An agent answers with these ports, a script ends well. With `null` the agent ends without a word, the script fails. */
  finish(index: number, ports: Readonly<Record<string, string>> | null): void
  /** An agent ends with questions to a person. */
  ask(index: number, questions: readonly unknown[]): void
}

export interface RestartService {
  /** Takes over what the service before it left, and resumes the task. */
  start(): Promise<void>
  /** Takes over what the service before it left, and no more: the task stays as it is. */
  boots(): Promise<void>
  /** Ends the drives the way a stopping daemon does, and waits for them; `told` hears when they know that they shall end. */
  stop(told?: () => void): Promise<void>
  /** Ends the drives before the database is switched, and waits for them; the service itself goes on. */
  pause(): Promise<void>
  /** A person resumes the task. */
  resumeByHand(): Promise<void>
  /** A person cancels the task; `told` hears when its drive knows that it shall end. */
  cancel(told?: () => void): Promise<void>
  /** A person repeats one of the task's nodes, by its run. */
  repeat(nodeRunId: string): Promise<void>
  /** A person brings the task up to date with its workflow, which has this version now; the task goes on. */
  sync(expectedVersion: number): Promise<void>
  /** A person answers `question` for the last time (the node shall not ask again), by the run of its clarify node. */
  answer(nodeRunId: string): Promise<void>
  /** A person approves what a review shows, by the run of the review node. */
  approve(nodeRunId: string): Promise<void>
  /** A person returns it to its writer, with a comment on a part of the text. */
  sendBack(nodeRunId: string, quote: string, comment: string): Promise<void>
  /** From now on the service carries accepted answers and decisions on, as a daemon does; until then they wait. */
  carriesOn(): void
  /** What went wrong when it carried one on. */
  carryingOnFailed(): readonly unknown[]
  /** What it has told the pages about the runs of a node, in this order. */
  told(nodeId: string): string[]
}

export interface RestartDeploymentScene {
  /** How the task names a directory below the scene's root. */
  reference(directory: string): string
  /** The bash text of a script that is held like an agent. */
  readonly heldScript: string
  readonly work: HeldWork
  service(): Promise<RestartService>
}

/** What the installation allows a node; without a limit it may take as long as it likes, and it has one attempt. */
export interface RestartSceneLimits {
  readonly defaultNodeRetries?: number
  readonly defaultPerNodeTimeoutMs?: number
}

export interface RestartDeployment<Scene extends RestartDeploymentScene = RestartDeploymentScene> {
  readonly name: string
  /** Whether an agent or a script goes on while no service is there. */
  readonly workOutlivesService: boolean
  open(input: {
    readonly harness: ProviderHarness
    readonly root: string
    readonly taskId: string
    readonly userId: string
    readonly limits: RestartSceneLimits
    readonly network?: typeof runGit
    readonly cleanups: (() => unknown)[]
  }): Scene
}

export type SceneAgent = (name: string) => { readonly agentId: string; readonly agentName: string }

export interface RestartSceneSpec extends RestartSceneLimits {
  /** The agents by name, each with what differs from a writer that answers `summary`. */
  readonly agents: Readonly<Record<string, Partial<Parameters<typeof agentFixture>[1]>>>
  definition(agent: SceneAgent, heldScript: string): WorkflowDefinition
  task?(agent: SceneAgent): Partial<Parameters<typeof taskFixture>[1]>
  seed?(scene: {
    readonly db: ProviderHarness['db']
    readonly taskId: string
    readonly agent: SceneAgent
  }): Promise<void>
  /** The repositories of the task, each by the directory it has in the task; without it there is one, the task's own. */
  readonly mounts?: readonly string[]
  /** Runs the git commands that reach a remote, on a standalone deployment; without it they run as they are. */
  readonly network?: typeof runGit
  /** Adds to a repository before the task gets its worktree. */
  repository?(directory: string, git: (args: string[]) => Promise<unknown>): Promise<void>
}

/** The last nonce a prompt names: the envelope of the answer must carry it. */
export const promptNonce = (prompt: string): string =>
  [...prompt.matchAll(/\bnonce="([^"]+)"/g)].at(-1)?.[1] ?? ''

export const answerEnvelope = (nonce: string, ports: Readonly<Record<string, string>>): string =>
  `<workflow-output nonce="${nonce}">${Object.entries(ports)
    .map(([name, value]) => `<port name="${name}">${value}</port>`)
    .join('')}</workflow-output>`

export const questionEnvelope = (nonce: string, questions: readonly unknown[]): string =>
  `<workflow-clarify nonce="${nonce}">${JSON.stringify({ questions })}</workflow-clarify>`

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await runGit(cwd, args)
  if (result.exitCode !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}

export async function openRestartScene<Deployed extends RestartDeploymentScene>(
  harness: ProviderHarness,
  deployment: RestartDeployment<Deployed>,
  spec: RestartSceneSpec,
  cleanups: (() => unknown)[],
) {
  const { db } = harness
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aw-restart-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const [userId, workflowId, taskId] = [ulid(), ulid(), ulid()]
  const worktree = join(root, 'worktrees', taskId)
  const branch = `agent-workflow/${taskId}`
  const repositories: {
    mount: string
    repository: string
    worktree: string
    /** What the workspace began with. */
    baseCommit: string
  }[] = []
  for (const mount of spec.mounts ?? ['']) {
    const repository = join(root, 'repos', mount === '' ? 'repo' : mount)
    const checkout = join(worktree, mount)
    mkdirSync(repository, { recursive: true })
    await git(repository, ['init', '-q', '-b', 'main'])
    await git(repository, ['config', 'user.name', 'Fixture'])
    await git(repository, ['config', 'user.email', 'fixture@example.test'])
    writeFileSync(join(repository, 'notes.md'), '# notes\n')
    await git(repository, ['add', '.'])
    await git(repository, ['commit', '-q', '-m', 'fixture'])
    await spec.repository?.(repository, (args) => git(repository, args))
    await git(repository, ['worktree', 'add', '-q', '-b', branch, checkout])
    await git(checkout, ['submodule', 'update', '--init', '-q'])
    const baseCommit = await git(checkout, ['rev-parse', 'HEAD'])
    repositories.push({ mount, repository, worktree: checkout, baseCommit })
  }

  await insertOne(db, tablesOf(db).users, {
    id: userId,
    username: userId,
    displayName: userId,
    role: 'admin',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  })
  await seedBuiltinRuntimes(runtimeRegistryPersistence(db))
  const agentIds = new Map<string, string>()
  for (const [name, patch] of Object.entries(spec.agents)) {
    const id = ulid()
    agentIds.set(name, id)
    await agentFixture(db, {
      id,
      name,
      outputs: '["summary"]',
      bodyMd: 'Write the notes.',
      runtime: 'opencode',
      ...patch,
    })
  }
  const agent: SceneAgent = (name) => ({ agentId: agentIds.get(name)!, agentName: name })
  const deployed = deployment.open({
    harness,
    root,
    taskId,
    userId,
    limits: {
      defaultNodeRetries: spec.defaultNodeRetries ?? 0,
      ...(spec.defaultPerNodeTimeoutMs === undefined
        ? {}
        : { defaultPerNodeTimeoutMs: spec.defaultPerNodeTimeoutMs }),
    },
    ...(spec.network === undefined ? {} : { network: spec.network }),
    cleanups,
  })
  const definition = JSON.stringify(spec.definition(agent, deployed.heldScript))
  await workflowFixture(db, { id: workflowId, name: workflowId, definition })
  await taskFixture(db, {
    id: taskId,
    name: taskId,
    ownerUserId: userId,
    workflowId,
    workflowSnapshot: definition,
    repoPath: deployed.reference(repositories[0]!.repository),
    worktreePath: deployed.reference(worktree),
    baseBranch: 'main',
    baseCommit: repositories[0]!.baseCommit,
    branch,
    ...(spec.mounts === undefined
      ? {}
      : {
          repos: repositories.map((each, repoIndex) => ({
            repoIndex,
            repoPath: deployed.reference(each.repository),
            branch,
            baseBranch: 'main',
            baseCommit: each.baseCommit,
            worktreePath: deployed.reference(each.worktree),
            mountPath: each.mount,
          })),
        }),
    // As a task waits for the service that takes it up.
    status: 'interrupted',
    errorSummary: DAEMON_RESTART_ERROR_SUMMARY,
    inputs: '{}',
    startedAt: Date.now(),
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    ...spec.task?.(agent),
  })
  await spec.seed?.({ db, taskId, agent })

  const task = async () => (await readTaskFixtures(db, { id: taskId }))[0]!
  /** Somebody changes the task's workflow; the task keeps its own copy until it is synced. */
  const changeWorkflow = async (change: (from: WorkflowDefinition) => WorkflowDefinition) => {
    const { version, definition: from } = (await readWorkflowFixtures(db, { id: workflowId }))[0]!
    const next = { version: version + 1, definition: JSON.stringify(change(JSON.parse(from))) }
    await patchWorkflowFixture(db, { id: workflowId }, next)
    return next.version
  }
  return {
    db,
    root,
    taskId,
    branch,
    /** What this deployment has besides: the platform of a hosted one. */
    deployed,
    work: deployed.work,
    service: () => deployed.service() as ReturnType<Deployed['service']>,
    task,
    changeWorkflow,
    /** The runs of the task, or of one of its nodes, in the order they were minted. */
    runs: async (nodeId?: string) =>
      (await readNodeRunFixtures(db, { taskId, ...(nodeId === undefined ? {} : { nodeId }) })).sort(
        (a, b) => (a.id < b.id ? -1 : 1),
      ),
    inTask: (file: string) =>
      existsSync(join(worktree, file)) ? readFileSync(join(worktree, file), 'utf8') : null,
    /** Waits until the task has settled; its status. */
    settled: () =>
      eventually(
        async () => (await task()).status,
        (status) => !['pending', 'running', 'interrupted'].includes(status),
        { what: 'the task settles', timeoutMs: 30_000 },
      ),
  }
}

export type RestartScene<Deployed extends RestartDeploymentScene = RestartDeploymentScene> =
  Awaited<ReturnType<typeof openRestartScene<Deployed>>>

/** Runs a case and ends its services before it returns, while the database is still open. */
export async function withRestartScene<Deployed extends RestartDeploymentScene>(
  harness: ProviderHarness,
  deployment: RestartDeployment<Deployed>,
  spec: RestartSceneSpec,
  run: (scene: RestartScene<Deployed>) => Promise<void>,
): Promise<void> {
  const cleanups: (() => unknown)[] = []
  try {
    await run(await openRestartScene(harness, deployment, spec, cleanups))
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
  }
}

type Execution = Awaited<ReturnType<typeof createEachProviderTaskExecution>>

/** Stops the drives of an execution composition, the way a stopping daemon does if not said otherwise. */
export async function stopDrives(
  { provider, decisionWorker }: Execution,
  reason: string = DAEMON_SHUTDOWN_ABORT_REASON,
  told?: () => void,
): Promise<void> {
  await decisionWorker.stop()
  const tickets = await provider.executionModule.pause(reason)
  told?.()
  await Promise.all(
    tickets.map((ticket) => provider.executionModule.runtimeRegistry.awaitStopped(ticket)),
  )
}

/** What a daemon does with the tasks before it serves: it ends what the one before it left at work. */
export async function recoverExecutions(
  execution: Execution,
  recovery: BootExecutionRecoveryFactory,
  daemonGeneration: string,
): Promise<void> {
  const steps = recovery.create({
    persistence: execution.persistence,
    lockProof: createExclusiveDaemonLockProof({
      daemonGeneration,
      acquiredAt: Date.now(),
      lockReceiptDigest: 'a'.repeat(64),
    }),
    runtimeSessionLeases: createRuntimeSessionLeaseOperations(execution.db),
    codeHostProbe: NO_CODE_HOST_ANSWER,
    log: createLogger('restart-scene'),
  })
  await steps.prepare()
  const { reapRef } = await steps.reap()
  const { finalizationRef } = await steps.repair(reapRef)
  await steps.finalize(finalizationRef)
}

/** What a service does with a task the same way on every deployment. */
export function taskActions(execution: Execution, taskId: string, userId: string) {
  const { db, appHome, decisionWorker } = execution
  const { autoResume, routes, executionModule } = execution.provider
  const { messages } = captureTaskFrames(execution.realtime, taskId)
  const person = () =>
    buildActor({
      user: {
        id: userId,
        username: userId,
        displayName: userId,
        role: 'admin',
        status: 'active',
      },
      source: 'session',
    })
  const reviews = createReviewDecisionCommand(withO2Closure({ db, appHome }))
  const decide = async (
    nodeRunId: string,
    said: Pick<Parameters<typeof reviews.submit>[0], 'decision' | 'comments'>,
  ): Promise<void> => {
    const [run] = await readNodeRunFixtures(db, { id: nodeRunId })
    await reviews.submit({
      actor: person(),
      authorRole: 'owner',
      nodeRunId,
      expectedReviewIteration: run!.reviewIteration,
      ...said,
    })
  }
  return {
    told: (nodeId: string) =>
      messages.flatMap((message) =>
        message.type === 'node.status' && message.nodeId === nodeId ? [message.status] : [],
      ),
    /** The daemon goes on with the task. */
    async resume(): Promise<void> {
      const { resumed } = await autoResume.run({
        taskIds: [taskId],
        breaker: { maxPerWindow: 10, windowMs: 60_000 },
      })
      if (!resumed.includes(taskId)) throw new Error('the task was not resumed')
    },
    async resumeByHand(): Promise<void> {
      await routes.tasks.resume({ actor: person(), taskId, context: null })
    },
    async repeat(nodeRunId: string): Promise<void> {
      await routes.tasks.retry({
        actor: person(),
        taskId,
        nodeRunId,
        cascade: true,
        context: testTaskCommandContext(),
      })
    },
    async cancel(told?: () => void): Promise<void> {
      const { runtimeRegistry } = executionModule
      const drive = runtimeRegistry.tokenForTask(taskId)
      const signal = drive === null ? undefined : runtimeRegistry.controllerFor(drive)?.signal
      if (told !== undefined) signal?.addEventListener('abort', told, { once: true })
      await routes.tasks.cancel(taskId, null)
    },
    async sync(expectedVersion: number): Promise<void> {
      await routes.tasks.syncWorkflow({
        actor: person(),
        taskId,
        expectedVersion,
        context: testTaskCommandContext(),
      })
    },
    async answer(nodeRunId: string): Promise<void> {
      const { taskLock, ...ports } = withO2Closure({ db })
      await createClarifyDecisionCommand(db, createSqliteMemoryDistillEnqueuer(db), taskLock, {
        ...ports,
        clarifyFollowups: createClarifyFollowupActivity(),
      }).submit({
        actor: person(),
        actorRole: 'owner',
        nodeRunId,
        answers: [
          {
            questionId: 'q1',
            selectedOptionIndices: [0],
            selectedOptionLabels: ['Postgres'],
            customText: '',
          },
        ],
        directive: 'stop',
      })
    },
    approve: (nodeRunId: string) => decide(nodeRunId, { decision: 'approved' }),
    sendBack: (nodeRunId: string, quote: string, comment: string) =>
      decide(nodeRunId, {
        decision: 'iterated',
        comments: [{ commentText: comment, anchorRequest: { quote } }],
      }),
    carriesOn: () => decisionWorker.start(),
    carryingOnFailed: () => decisionWorker.failures,
    pause: () => stopDrives(execution, PROVIDER_SESSION_PAUSE_ABORT_REASON),
  }
}

/** The program that stands in for a model or a script: it says that it is there and waits for `<number>.end`. */
const heldProgram = (directory: string) => `
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const at = (name) => join(${JSON.stringify(directory)}, name)
const args = process.argv.slice(2)
const script = args[0] === 'script'
const prompt = script ? '' : args.includes('--') ? args.slice(args.indexOf('--') + 1).join(' ') : (args[1] ?? '')
let number = 0
for (;;) {
  try {
    writeFileSync(at(number + '.taken'), '', { flag: 'wx' })
    break
  } catch {
    number += 1
  }
}
const config = process.env.OPENCODE_CONFIG_CONTENT
const sessionID = args.includes('--session') ? args[args.indexOf('--session') + 1] : 'ses_' + number
const say = (type, part) => console.log(JSON.stringify({ type, timestamp: Date.now(), sessionID, part }))
if (!script) say('step_start', { type: 'step-start' })
writeFileSync(at(number + '.new'), JSON.stringify({ prompt, directory: process.cwd(), config }))
renameSync(at(number + '.new'), at(number + '.started'))
while (!existsSync(at(number + '.end'))) await Bun.sleep(10)
const text = readFileSync(at(number + '.end'), 'utf8')
if (script) process.exit(text === '' ? 1 : 0)
if (text !== '') say('text', { type: 'text', text })
`

/** One process, local worktrees, and agents that are children of the service. */
export const standaloneDeployment: RestartDeployment = {
  name: 'standalone',
  workOutlivesService: false,
  open({ harness, root, taskId, userId, limits, network, cleanups }) {
    const held = join(root, 'held')
    mkdirSync(held)
    const program = join(root, 'held-program.ts')
    writeFileSync(program, heldProgram(held))
    const count = () => readdirSync(held).filter((name) => name.endsWith('.started')).length
    const read = (index: number) =>
      JSON.parse(readFileSync(join(held, `${index}.started`), 'utf8')) as Awaited<
        ReturnType<HeldWork['started']>
      >
    const end = (index: number, words: string) => {
      writeFileSync(join(held, `${index}.answer`), words)
      renameSync(join(held, `${index}.answer`), join(held, `${index}.end`))
    }
    return {
      reference: (directory) => directory,
      heldScript: `exec '${process.execPath}' run '${program}' script`,
      work: {
        count,
        async started(index) {
          await eventually(
            async () => count(),
            (number) => number > index,
            { what: `agent ${index} is at work`, timeoutMs: 20_000 },
          )
          return read(index)
        },
        finish: (index, ports) =>
          end(index, ports === null ? '' : answerEnvelope(promptNonce(read(index).prompt), ports)),
        ask: (index, questions) =>
          end(index, questionEnvelope(promptNonce(read(index).prompt), questions)),
      },
      async service() {
        const execution = await createEachProviderTaskExecution(
          harness,
          {
            // The task's worktree lies in the platform's home.
            appHome: root,
            binaryOverride: [process.execPath, 'run', program],
            defaultRuntime: 'opencode',
            ...limits,
            sessionRestartBudget: 0,
          },
          userId,
          {
            ownExecutionModule: true,
            repositoryPublicationTransport: createTestRepositoryPublicationTransport(network),
          },
        )
        cleanups.push(async () => {
          await stopDrives(execution)
          await execution.shutdown()
        })
        const { resume, ...actions } = taskActions(execution, taskId, userId)
        return {
          ...actions,
          boots: () =>
            recoverExecutions(execution, createLocalBootExecutionRecoveryFactory(), ulid()),
          start: resume,
          stop: (told) => stopDrives(execution, DAEMON_SHUTDOWN_ABORT_REASON, told),
        }
      },
    }
  },
}
