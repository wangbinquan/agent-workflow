import { withLocalRepositoryPreparation } from '../helpers/sourceControlTaskPorts'
import { createMaterializingSpaces } from '@/platform/workspace/materializingSpaces'
// Hosted real-process oracle: kill a production Task launch before its row is committed.

import { readTaskFixtures, workflowFixture } from '../helpers/model'
import { applyUploadsToWorktree } from '../helpers/nativeWorkspaceUploads'
import { applyTaskWorkspaceUploads } from '@/modules/task-execution/infrastructure/taskWorkspaceUploads'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import {
  WorkflowDefinitionSchema,
  StartTaskSchema,
  type DatabaseConfig,
  SYSTEM_USER_ID,
} from '@agent-workflow/shared'
import { openDb } from '../helpers/sqliteDatabase'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import { createIdentityAccessRuntime } from '@/modules/identity-access/composition'
import {
  actorOfDirectAuthority,
  admitDaemonIdentity,
} from '@/modules/identity-access/composition/authentication'
import { composeRepositoryPreparation } from '@/modules/source-control/composition/repositoryPreparation'
import { createRootTaskLaunchKernelPorts } from '@/modules/task-execution/composition/taskRouteLaunch'
import { createTaskRouteWorkspaceParticipant } from '@/modules/task-execution/infrastructure/taskRouteWorkspaceParticipant'
import { createRootTaskLaunchKernel } from '@/modules/task-execution/application/launch/rootTaskLaunch'
import { createWorkspacePreparationJournal } from '@/modules/task-execution/infrastructure/workspacePreparationJournal'
import { compensatePreMaterializedRepository } from '@/modules/task-execution/infrastructure/preMaterializedRepositoryWorkspace'
import { compensateScratchWorkspace } from '@/modules/task-execution/infrastructure/scratchWorkspacePreparation'
import { createTaskExecutionResourceBinding } from '@/modules/task-execution/infrastructure/taskExecutionResourceSnapshots'
import { composeTaskExecutionResourceBinding } from '@/modules/resource-catalog/composition/taskExecution'
import { taskExecutionResourceDependencies } from '@/bootstrap/taskExecutionResourceDependencies'
import { createFileWorkspaceUploadContentFactory } from '@/modules/source-control/composition'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { TEST_MEMBER_ADMISSION } from '../helpers/memberAdmission'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
interface Input {
  root: string
  taskId: string
  workflowId: string
  remote: string
  scratch: boolean
  provider:
    | { kind: 'sqlite' }
    | {
        kind: 'postgresql'
        config: Extract<DatabaseConfig, { provider: 'postgresql' }>
        generationId: string
      }
}
const file = process.argv[2]
if (file === undefined) throw new Error('missing worker input')
const input = JSON.parse(readFileSync(file, 'utf8')) as Input
let db: PersistenceDb
let close: () => Promise<void>
if (input.provider.kind === 'sqlite') {
  const opened = openDb({
    path: join(input.root, 'db.sqlite'),
  })
  db = opened
  close = async () => {
    opened.$client.close()
  }
} else {
  const runtime = createPostgresqlDatabaseRuntime({
    config: input.provider.config,
    generationId: input.provider.generationId,
  })
  db = createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding })
  close = () => runtime.close()
}
function checkpoint(stage: string, worktreePath: string, baseCommit: string | null) {
  if (process.env.RFC363_TASK_CRASH_POINT !== stage) return
  writeFileSync(join(worktreePath, 'preserve.txt'), 'physical preparation survived')
  writeFileSync(join(input.root, 'ready.tmp'), JSON.stringify({ stage, worktreePath, baseCommit }))
  renameSync(join(input.root, 'ready.tmp'), join(input.root, 'ready.json'))
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  throw new Error('crash latch unexpectedly released')
}
try {
  const identityAccess = createIdentityAccessRuntime({
    runtimeTests: composeDisabledOwnerRuntimeTests(),
    db,
  })
  const identity = await admitDaemonIdentity(identityAccess)
  if (identity === null) throw new Error('daemon identity missing')
  const actor = actorOfDirectAuthority(identity)
  const appHome = join(input.root, 'home')
  // RFC-710: this process's lease table — the participant and its binding share it, as one daemon's host does.
  const materializingSpaces = createMaterializingSpaces()
  const binding = composeRepositoryPreparation(
    withLocalRepositoryPreparation({ db, appHome, materializingSpaces }),
  )
  const participant = createTaskRouteWorkspaceParticipant({
    db,
    appHome,
    materializingSpaces,
    sourceContexts: identityAccess.taskPreparationContext,
    repositoryPreparation: {
      ...binding,
      async prepareScratch(request) {
        const space = await binding.prepareScratch(request)
        checkpoint('scratch-root-before-artifact', space.worktreePath, space.baseCommit)
        return space
      },
    },
  })
  const definition = WorkflowDefinitionSchema.parse({
    $schema_version: 1,
    inputs: [],
    nodes: [],
    edges: [],
  })
  await workflowFixture(
    db,
    {
      id: input.workflowId,
      name: input.workflowId,
      definition: JSON.stringify(definition),
    },
    { onConflict: 'ignore' },
  )
  if (
    ['upload-reserved-before-file', 'uploaded-file-before-receipt'].includes(
      process.env.RFC363_TASK_CRASH_POINT ?? '',
    )
  ) {
    const prepared = await participant.prepare({
      actor,
      authority: identity.authority,
      taskId: input.taskId,
      task: StartTaskSchema.parse({
        workflowId: input.workflowId,
        name: 'crash recovery',
        inputs: {},
        ...(input.scratch ? { scratch: true } : { repoUrl: input.remote }),
      }),
      gitCommitIdentity:
        actor.user.id === SYSTEM_USER_ID
          ? null
          : await identityAccess.getUserGitCommitIdentity.execute(actor.user.id),
    })
    // RFC-527: the whole-writer substitution is this oracle's one writer (it replaces the upload content).
    await applyTaskWorkspaceUploads({
      inputFiles: null,
      db,
      taskId: input.taskId,
      plan: {
        worktreePath: prepared.worktreePath,
        files: [
          {
            inputKey: 'refs',
            filename: 'attachment.txt',
            declaredMime: 'text/plain',
            bytes: new TextEncoder().encode('durable upload'),
          },
        ],
        defs: new Map([['refs', { key: 'refs', targetDir: 'inputs' }]]),
        limits: { perFile: 1024, perRequest: 1024, perCount: 1 },
      },
      async write(plan) {
        const recovery = plan.recovery!
        const result = await applyUploadsToWorktree({
          ...plan,
          recovery: {
            ...recovery,
            async reserve(index, filename) {
              await recovery.reserve(index, filename)
              checkpoint('upload-reserved-before-file', prepared.worktreePath, prepared.baseCommit)
            },
          },
        })
        checkpoint('uploaded-file-before-receipt', prepared.worktreePath, prepared.baseCommit)
        return result
      },
    })
  }
  const kernel = createRootTaskLaunchKernel({
    ...createRootTaskLaunchKernelPorts({
      memberAdmission: TEST_MEMBER_ADMISSION,
      workspaceUploads: createFileWorkspaceUploadContentFactory(),
      inputFiles: null,
      db,
    }),
    id: () => input.taskId,
    gitCommitIdentity: identityAccess.getUserGitCommitIdentity,
    workspace: {
      async prepare(request) {
        const space = await participant.prepare(request)
        checkpoint('prepared-before-upload', space.worktreePath, space.baseCommit)
        return {
          ...space,
          async admit(tx) {
            checkpoint('uploaded-before-admit', space.worktreePath, space.baseCommit)
            return space.admit(tx)
          },
        }
      },
    },
    coordinator: {
      async submit(request) {
        return { kind: 'accepted', taskId: request.taskId }
      },
    },
  })
  const task = await kernel.launch({
    actor,
    resourceAuthority: {
      actor,
      authority: identity.authority,
      resources: createTaskExecutionResourceBinding(
        db,
        composeTaskExecutionResourceBinding(taskExecutionResourceDependencies),
      ),
    },
    invoker: { type: 'user', launchKind: 'direct-json' },
    task: StartTaskSchema.parse({
      workflowId: input.workflowId,
      name: 'crash recovery',
      inputs: {},
      ...(input.scratch ? { scratch: true } : { repoUrl: input.remote }),
    }),
    subject: {
      subject: { kind: 'workflow' as const, sourceId: input.workflowId },
      workflowName: input.workflowId,
      workflowVersion: 1,
      workflowSnapshot: definition,
      builtin: false,
    },
    uploads: {
      parts: [
        {
          inputKey: 'refs',
          filename: 'attachment.txt',
          declaredMime: 'text/plain',
          blob: new Blob(['durable upload']),
        },
      ],
      definitions: new Map([['refs', { key: 'refs', targetDir: 'inputs' }]]),
      limits: { perFile: 1024, perRequest: 1024, perCount: 1 },
    },
  })
  let cleanupRejected = false
  try {
    await (input.scratch ? compensateScratchWorkspace : compensatePreMaterializedRepository)({
      db,
      binding,
      taskId: task.id,
    })
  } catch {
    cleanupRejected = true
  }
  writeFileSync(
    join(input.root, 'result.json'),
    JSON.stringify({
      task,
      rows: await readTaskFixtures(db, { id: input.taskId }).then((rows) =>
        rows.map((row) => ({ id: row.id })),
      ),
      plan: await createWorkspacePreparationJournal(db).forTask(input.taskId),
      cleanupRejected,
    }),
  )
} finally {
  await close()
}
