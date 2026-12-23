import { createMaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import { withLocalRepositoryPreparation } from './helpers/sourceControlTaskPorts'
// RFC-370: selected upload ACKs must precede the real journal receipt and Task admission in both providers.
import { readTaskFixtures, workflowFixture } from './helpers/model'
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'
import ts from 'typescript'
import { StartTaskSchema, WorkflowDefinitionSchema } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  admitDaemonIdentity,
  actorOfDirectAuthority,
} from '@/modules/identity-access/composition/authentication'
import { createIdentityAccessRuntime } from '@/modules/identity-access/composition'
import { composeRepositoryPreparation } from '@/modules/source-control/composition/repositoryPreparation'
import { composeTaskExecutionResourceBinding } from '@/modules/resource-catalog/composition/taskExecution'
import { createTaskExecutionResourceBinding } from '@/modules/task-execution/infrastructure/taskExecutionResourceSnapshots'
import { taskExecutionResourceDependencies } from '@/bootstrap/taskExecutionResourceDependencies'
import { createRootTaskLaunchKernelPorts } from '@/modules/task-execution/composition/taskRouteLaunch'
import { createTaskRouteWorkspaceParticipant } from '@/modules/task-execution/infrastructure/taskRouteWorkspaceParticipant'
import { createRootTaskLaunchKernel } from '@/modules/task-execution/application/launch/rootTaskLaunch'
import { applyTaskWorkspaceUploads } from '@/modules/task-execution/infrastructure/taskWorkspaceUploads'
import { createWorkspacePreparationJournal } from '@/modules/task-execution/infrastructure/workspacePreparationJournal'
import type { UploadPlan } from '@/modules/task-execution/infrastructure/local/nativeWorkspaceUploads'
import { describeEachProvider } from './helpers/eachProvider'
import { createProviderHttpApplication } from './helpers/providerHttpApplication'
import { held } from './helpers/portArtifactContent'
import {
  MemoryWorkspaceUploadContent,
  MemoryWorkspaceUploadFactory,
} from './helpers/workspaceUploadContent'
import { TEST_MEMBER_ADMISSION } from './helpers/memberAdmission'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
function plan(workspaceRef = 'opaque:prepared'): UploadPlan {
  return {
    worktreePath: workspaceRef,
    defs: new Map([['refs', { key: 'refs', targetDir: 'inputs' }]]),
    files: [
      { inputKey: 'refs', filename: 'a.txt', declaredMime: 'text/plain', bytes: Uint8Array.of(65) },
    ],
    limits: { perFile: 100, perRequest: 200, perCount: 2 },
  }
}
async function preparedJournal(db: PersistenceDb) {
  const taskId = ulid(),
    journal = createWorkspacePreparationJournal(db)
  const initial = await journal.prepare({
    id: taskId,
    admissionKey: taskId,
    requestDigest: 'preparation',
    lane: 'pre-materialized',
    operationRef: null,
    ownerFence: 7,
    now: Date.now(),
  })
  const saved = await journal.advance({
    id: taskId,
    expectedVersion: initial.version,
    ownerFence: 7,
    from: 'preparing',
    to: 'prepared',
    artifactJson: '{}',
    now: Date.now(),
  })
  if (saved === null) throw new Error('fixture preparation failed')
  return { taskId, journal, saved }
}

describeEachProvider('RFC-370 selected upload journal and launch bindings', (harness) => {
  test('held write sees its durable reservation but no receipt or Task, then receipt bypasses bind', async () => {
    const f = await preparedJournal(harness.db),
      entered = held<void>(),
      release = held<void>()
    const content = Object.freeze(
      new MemoryWorkspaceUploadContent(async (method) => {
        if (method === 'write') {
          const row = await f.journal.read(f.taskId),
            receipt = JSON.parse(row!.artifactJson!)
          expect(receipt.uploadPlan.placements).toEqual(['a.txt'])
          expect(receipt.uploads).toBeUndefined()
          expect(await readTaskFixtures(harness.db)).toEqual([])
          entered.resolve()
          await release.promise
        }
      }),
    )
    const factory = Object.freeze(new MemoryWorkspaceUploadFactory(content))
    const pending = applyTaskWorkspaceUploads({
      inputFiles: null,
      db: harness.db,
      taskId: f.taskId,
      plan: plan(),
      workspaceUploads: factory,
    })
    await entered.promise
    expect<unknown>(factory.bindings).toEqual([
      { workspaceRef: 'opaque:prepared', generation: '7', version: String(f.saved.version) },
    ])
    expect(content.entries.size).toBe(0)
    release.resolve()
    const result = await pending,
      row = await f.journal.read(f.taskId),
      receipt = JSON.parse(row!.artifactJson!)
    expect(receipt.uploads.packedByKey).toEqual([['refs', ['inputs/a.txt']]])
    expect(row!.state).toBe('prepared')
    expect(result.packedByKey.get('refs')).toEqual(['inputs/a.txt'])
    const invalidFactory = null as unknown as MemoryWorkspaceUploadFactory
    expect(
      (
        await applyTaskWorkspaceUploads({
          inputFiles: null,
          db: harness.db,
          taskId: f.taskId,
          plan: plan(),
          workspaceUploads: invalidFactory,
        })
      ).packedByKey.get('refs'),
    ).toEqual(['inputs/a.txt'])
    expect(factory.bindings).toHaveLength(1)
    await expect(
      applyTaskWorkspaceUploads({
        inputFiles: null,
        db: harness.db,
        taskId: f.taskId,
        plan: { ...plan(), files: [{ ...plan().files[0]!, bytes: Uint8Array.of(66) }] },
        workspaceUploads: factory,
      }),
    ).rejects.toMatchObject({ code: 'workspace-upload-request-mismatch' })
    expect(factory.bindings).toHaveLength(1)
  })

  test('commit-then-reject uses the same reserved placement on retry and compares the complete bytes', async () => {
    const f = await preparedJournal(harness.db),
      reason = new Error('lost write ACK')
    class CommitThenReject extends MemoryWorkspaceUploadContent {
      #lost = false
      override async write(fileRef: string, bytes: Uint8Array) {
        await super.write(fileRef, bytes)
        if (!this.#lost) {
          this.#lost = true
          throw reason
        }
      }
    }
    const content = Object.freeze(new CommitThenReject()),
      factory = Object.freeze(new MemoryWorkspaceUploadFactory(content))
    const input = {
      db: harness.db,
      taskId: f.taskId,
      plan: plan(),
      workspaceUploads: factory,
      inputFiles: null,
    }
    await expect(applyTaskWorkspaceUploads(input)).rejects.toBe(reason)
    expect(JSON.parse((await f.journal.read(f.taskId))!.artifactJson!).uploads).toBeUndefined()
    expect(content.entries.has(content.key('inputs', 'a.txt'))).toBe(true)
    expect((await applyTaskWorkspaceUploads(input)).packedByKey.get('refs')).toEqual([
      'inputs/a.txt',
    ])
    expect(content.calls.filter((x) => x.startsWith('write:'))).toHaveLength(1)
    expect(content.calls.filter((x) => x.startsWith('read:'))).toHaveLength(1)
    expect(content.entries.size).toBe(1)
    expect(factory.bindings).toHaveLength(2)
  })

  test('the original whole-writer interruption seam remains and simultaneous selection is explicit', async () => {
    const f = await preparedJournal(harness.db),
      factory = new MemoryWorkspaceUploadFactory(new MemoryWorkspaceUploadContent())
    let calls = 0
    const result = { packedByKey: new Map([['refs', ['inputs/a.txt']]]) }
    const write = async (request: UploadPlan) => {
      calls++
      await request.recovery!.reserve(0, 'a.txt')
      return result
    }
    const base = () => ({ inputFiles: null, db: harness.db, taskId: f.taskId, plan: plan() })
    const both = { workspaceUploads: factory, write }
    await expect(
      // @ts-expect-error RFC-527: the writer is one explicit choice; the type rejects both, the runtime check an unchecked caller
      applyTaskWorkspaceUploads({ ...base(), ...both }),
    ).rejects.toThrow('whole writer override')
    expect(calls).toBe(0)
    expect(factory.bindings).toHaveLength(0)
    expect(await applyTaskWorkspaceUploads({ ...base(), write })).toBe(result)
    expect(calls).toBe(1)
    expect(JSON.parse((await f.journal.read(f.taskId))!.artifactJson!).uploads.packedByKey).toEqual(
      [['refs', ['inputs/a.txt']]],
    )
  })

  test('the real shared Task kernel waits for selected bytes before admission and coordinator submission', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'aw-upload-launch-'))),
      entered = held<void>(),
      release = held<void>()
    try {
      const identityAccess = createIdentityAccessRuntime({
          runtimeTests: composeDisabledOwnerRuntimeTests(),
          db: harness.db,
        }),
        identity = await admitDaemonIdentity(identityAccess)
      if (identity === null) throw new Error('fixture identity missing')
      const actor = actorOfDirectAuthority(identity),
        workflowId = ulid()
      const definition = WorkflowDefinitionSchema.parse({
        $schema_version: 1,
        inputs: [],
        nodes: [],
        edges: [],
      })
      await workflowFixture(harness.db, {
        id: workflowId,
        name: workflowId,
        definition: JSON.stringify(definition),
      })
      // RFC-710: one lease table for the participant and its binding (as one host's).
      const materializingSpaces = createMaterializingSpaces()
      const workspace = createTaskRouteWorkspaceParticipant({
        db: harness.db,
        appHome: home,
        materializingSpaces,
        sourceContexts: identityAccess.taskPreparationContext,
        repositoryPreparation: composeRepositoryPreparation(
          withLocalRepositoryPreparation({ db: harness.db, appHome: home, materializingSpaces }),
        ),
      })
      const content = Object.freeze(
          new MemoryWorkspaceUploadContent((method) => {
            if (method === 'write') {
              entered.resolve()
              return release.promise
            }
          }),
        ),
        factory = Object.freeze(new MemoryWorkspaceUploadFactory(content))
      const submitted: string[] = []
      const kernel = createRootTaskLaunchKernel({
        ...createRootTaskLaunchKernelPorts({
          memberAdmission: TEST_MEMBER_ADMISSION,
          inputFiles: null,
          db: harness.db,
          workspaceUploads: factory,
        }),
        workspace,
        gitCommitIdentity: identityAccess.getUserGitCommitIdentity,
        coordinator: {
          async submit(request) {
            submitted.push(request.taskId)
            return { kind: 'accepted', taskId: request.taskId }
          },
        },
      })
      const pending = kernel.launch({
        actor,
        resourceAuthority: {
          actor,
          authority: identity.authority,
          resources: createTaskExecutionResourceBinding(
            harness.db,
            composeTaskExecutionResourceBinding(taskExecutionResourceDependencies),
          ),
        },
        invoker: { type: 'user', launchKind: 'direct-json' },
        task: StartTaskSchema.parse({
          workflowId,
          name: 'selected upload',
          scratch: true,
          inputs: {},
        }),
        subject: {
          subject: { kind: 'workflow' as const, sourceId: workflowId },
          workflowName: workflowId,
          workflowVersion: 1,
          workflowSnapshot: definition,
          builtin: false,
        },
        uploads: {
          parts: [
            {
              inputKey: 'refs',
              filename: 'a.txt',
              declaredMime: 'text/plain',
              blob: new Blob([Uint8Array.of(65)]),
            },
          ],
          definitions: new Map(plan().defs),
          limits: plan().limits,
        },
      })
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('kernel completed before write ACK')
        }),
      ])
      expect(await readTaskFixtures(harness.db)).toEqual([])
      expect(submitted).toEqual([])
      const binding = factory.bindings[0]!
      expect(existsSync(binding.workspaceRef)).toBe(true)
      expect(existsSync(join(binding.workspaceRef, 'inputs', 'a.txt'))).toBe(false)
      release.resolve()
      const result = await pending
      expect(result.inputs.refs).toBe('inputs/a.txt')
      expect(submitted).toEqual([result.id])
      expect((await createWorkspacePreparationJournal(harness.db).forTask(result.id))?.state).toBe(
        'admitted',
      )
      expect((await readTaskFixtures(harness.db, { id: result.id }))[0]?.inputs).toBe(
        JSON.stringify({ refs: 'inputs/a.txt' }),
      )
      expect(content.entries.get(content.key('inputs', 'a.txt'))).toEqual({
        kind: 'file',
        bytes: Uint8Array.of(65),
      })
      expect(factory.bindings).toHaveLength(1)
    } finally {
      release.resolve()
      rmSync(home, { recursive: true, force: true })
    }
  }, 60_000)
  test('standalone provider HTTP multipart uses the selected receiver and waits before its 201 response', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'aw-upload-http-'))),
      entered = held<void>(),
      release = held<void>()
    const content = Object.freeze(
        new MemoryWorkspaceUploadContent((method) => {
          if (method === 'write') {
            entered.resolve()
            return release.promise
          }
        }),
      ),
      factory = Object.freeze(new MemoryWorkspaceUploadFactory(content))
    const application = await createProviderHttpApplication(harness, {
      appHome: home,
      configPath: join(home, 'config.json'),
      token: 'tok',
      dbVersion: 17,
      opencodeVersion: '1.14.25',
      workspaceUploads: factory,
    })
    let pending: Promise<Response> | undefined
    try {
      const workflowId = ulid(),
        definition = WorkflowDefinitionSchema.parse({
          $schema_version: 1,
          inputs: [{ kind: 'upload', key: 'refs', label: 'References', targetDir: 'inputs' }],
          nodes: [],
          edges: [],
        })
      await workflowFixture(harness.db, {
        id: workflowId,
        name: workflowId,
        definition: JSON.stringify(definition),
      })
      const form = new FormData()
      form.set(
        'payload',
        new Blob([JSON.stringify({ workflowId, name: 'HTTP upload', scratch: true, inputs: {} })], {
          type: 'application/json',
        }),
      )
      form.append('files[refs][]', new Blob(['A']), 'a.txt')
      let completed = false
      pending = Promise.resolve(
        application.app.request('/api/tasks', {
          method: 'POST',
          body: form,
          headers: { Authorization: 'Bearer tok' },
        }),
      ).then((response) => {
        completed = true
        return response
      })
      await Promise.race([
        entered.promise,
        pending.then((response) => {
          throw new Error('HTTP completed before selected write: ' + response.status)
        }),
      ])
      expect(completed).toBe(false)
      expect(await readTaskFixtures(harness.db)).toEqual([])
      expect(factory.bindings).toHaveLength(1)
      expect(existsSync(join(factory.bindings[0]!.workspaceRef, 'inputs', 'a.txt'))).toBe(false)
      release.resolve()
      const response = await pending
      expect(response.status).toBe(201)
      const result = (await response.json()) as { id: string; inputs: Record<string, string> }
      expect(result.inputs.refs).toBe('inputs/a.txt')
      expect(content.entries.get(content.key('inputs', 'a.txt'))).toEqual({
        kind: 'file',
        bytes: Uint8Array.of(65),
      })
      expect((await createWorkspacePreparationJournal(harness.db).forTask(result.id))?.state).toBe(
        'admitted',
      )
      expect(factory.bindings).toHaveLength(1)
    } finally {
      release.resolve()
      await pending?.catch(() => {})
      await application.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }, 60_000)
})

test('real roots, provider reassembly, SQLite arms and PG preselection preserve the same complete factory', () => {
  const root = resolve(import.meta.dir, '../src')
  const source = (path: string) => readFileSync(join(root, path), 'utf8')
  const cli = source('bootstrap/daemonStart.ts'),
    session = source('bootstrap/daemonSession.ts'),
    pg = source('bootstrap/daemonApplication.ts'),
    http = source('bootstrap/daemonHttpComposition.ts')
  function values(text: string, property: string) {
    const sf = ts.createSourceFile('root.ts', text, ts.ScriptTarget.Latest, true),
      result: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isPropertyAssignment(node) && node.name.getText(sf) === property)
        result.push(node.initializer.getText(sf))
      if (ts.isShorthandPropertyAssignment(node) && node.name.getText(sf) === property)
        result.push(node.name.getText(sf))
      ts.forEachChild(node, visit)
    }
    visit(sf)
    return result
  }
  // RFC-431: the profile states the factory (standalone: the local files); startup forwards it unchanged.
  expect(values(cli, 'workspaceUploads')).toEqual([])
  expect(cli).toContain('...profile.selections,')
  expect(session).toContain('...deploymentSelectionsOf(input)')
  expect(values(pg, 'workspaceUploads')).toEqual(['workspaceUploads'])
  // RFC-382 shares the selected receiver with the bundle and the HTTP dependency record.
  expect(http).toContain('taskLaunch: taskExecutionProvider.routeLaunch.agent')
  expect(http).toContain('taskLaunch: taskExecutionProvider.routeLaunch.workgroup')
  expect(http).toContain('operations: taskExecutionProvider.routes.tasks')
  expect(http).not.toContain('createSqliteTaskExecutionLaunchParticipant(')
  expect(source('bootstrap/daemonModules/taskExecution.ts')).toContain(
    'workspaceUploads: selection.workspaceUploads,',
  )
  const providers = source('modules/task-execution/composition/providerRuntime.ts')
  expect(providers).toContain('createTaskExecutionLaunchParticipant(routeLaunchDependencies)')
  expect(providers).toContain('workspace: routeWorkspace,\n    ...routeLaunchInput,')
  // RFC-486: the provider assembly builds the launch ports from the selected upload bindings.
  // RFC-658: and the member admission ports bootstrap hands over; RFC-676: and Collaboration's member task ids subquery.
  expect(providers).toContain(
    'createRootTaskLaunchPorts({\n      db,\n      configPath,\n      workspaceUploads,\n      inputFiles,\n      memberAdmission: dependencies.memberAdmission,\n      memberTaskIds: dependencies.memberTaskIds,\n    })',
  )
  expect(providers).toContain('createRootTaskLaunchKernel(routeLaunchDependencies)')
  expect(providers).toContain('createTaskRouteLaunchOperations(routeLaunchDependencies)')
  expect(
    values(source('modules/task-execution/composition/taskRouteLaunch.ts'), 'workspaceUploads'),
  ).toEqual(['input.workspaceUploads'])
  expect(
    values(
      source('modules/task-execution/infrastructure/taskWorkspaceUploads.ts'),
      'workspaceUploads',
    ),
  ).toEqual(['dependencies.workspaceUploads'])
})
