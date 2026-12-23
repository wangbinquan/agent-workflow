import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import { composeTaskMemorySnapshotPort } from '@/modules/memory/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { readReviewFixture } from './helpers/model/content'
import { nodeRunFixtureColumns } from './helpers/model/nodeRun'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { o2Ports } from './helpers/o2Closure'
import {
  nodeRunFixture,
  nodeRunOutputFixture,
  patchNodeRunFixture,
  patchTaskFixture,
  readNodeRunOutputFixtures,
  readTaskFixtures,
  readNodeRunFixtures,
} from './helpers/model'

import { first } from '@/platform/persistence/queryHelpers'
import { expectNoDeploymentSelection } from './helpers/deploymentSelectionSource'
import { readDaemonGraphSource } from './helpers/daemonGraphSource'
// RFC-370: the actual runner, collaboration factory and provider HTTP roots await selected artifact ACKs.
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import ts from 'typescript'
import {
  WORKFLOW_SCHEMA_VERSION,
  WORKTREE_FILE_MAX_BYTES,
  WorkflowDefinitionSchema,
  type Agent,
} from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composePortArtifactOperations } from '@/modules/task-execution/composition/portArtifacts'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { chosenTaskRuns } from './helpers/taskRunSelection'
import { parseArchiveJson } from '@/modules/task-execution/domain/portArtifacts'
import { createCollaborationRuntimeMechanics } from '@/modules/collaboration/infrastructure/collaborationRuntimeMechanics'
import { describeEachProvider } from './helpers/eachProvider'
import { createProviderHttpApplication } from './helpers/providerHttpApplication'
import { DESIGNER, freshTaskId, seedTask } from './helpers/questionDispatchFixture'
import { held, callablePromise, MemoryPortArtifactContent } from './helpers/portArtifactContent'
import { runNode } from './helpers/runner'
import { testTaskRealtimeTopic } from './helpers/realtimeTopics'
import { withScopedEnv as withEnv } from './helpers/scopedEnv'
import { wsRef } from './helpers/workspaceRefs'

async function fixture(db: PersistenceDb) {
  const taskId = freshTaskId(),
    root = mkdtempSync(join(tmpdir(), 'aw-port-binding-'))
  try {
    await seedTask(db, taskId)
    const worktreePath = join(root, 'wt')
    mkdirSync(worktreePath)
    await patchTaskFixture(db, { id: taskId }, { status: 'running', worktreePath })
    const nodeRunId = ulid()
    await nodeRunFixture(db, {
      id: nodeRunId,
      taskId,
      nodeId: DESIGNER,
      status: 'pending',
      iteration: 0,
      retryIndex: 0,
      reviewIteration: 0,
    })
    return { taskId, nodeRunId, root, worktreePath }
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}
function agent(): Agent {
  return {
    id: ulid(),
    name: 'archive-binding',
    description: '',
    outputs: ['report'],
    outputKinds: { report: 'path<md>' },
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: { outputKinds: { report: 'path<md>' } },
    bodyMd: 'Produce a report.',
    schemaVersion: 1,
    createdAt: 1,
    updatedAt: 1,
  }
}
const usageEvent = {
  type: 'step_finish',
  sessionID: 'artifact-session',
  part: {
    id: 'artifact-step',
    tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 20, write: 0 } },
  },
}

function invoke(
  db: PersistenceDb,
  h: Awaited<ReturnType<typeof fixture>>,
  content: Readonly<MemoryPortArtifactContent>,
) {
  return runNode({
    memorySnapshots: composeTaskMemorySnapshotPort(),
    taskId: h.taskId,
    nodeRunId: h.nodeRunId,
    nodeId: DESIGNER,
    agent: agent(),
    inputs: {},
    worktreePath: h.worktreePath,
    templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
    skills: [],
    appHome: h.root,
    db,
    portArtifacts: composePortArtifactOperations(content),
    binaryOverride: ['bun', 'run', resolve(import.meta.dir, 'fixtures/mock-opencode.ts')],
  })
}

describeEachProvider('RFC-370 real port artifact consumers', (harness) => {
  test('real runner waits for copy ACK before outputs, roster and opaque reference persistence', async () => {
    const db = harness.db,
      h = await fixture(db),
      entered = held<void>(),
      ack = held<void>()
    const bytes = Buffer.from('# durable selected report\n内容')
    writeFileSync(join(h.worktreePath, 'report.md'), bytes)
    const content = Object.freeze(
      new MemoryPortArtifactContent({
        copy: () => {
          entered.resolve(undefined)
          return callablePromise(ack.promise)
        },
      }),
    )
    content.put({ workspaceRef: h.worktreePath, relativePath: 'report.md' }, bytes)
    let settled = false
    const pending = withEnv(
      {
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ report: './report.md' }),
        MOCK_OPENCODE_EVENTS: JSON.stringify([usageEvent]),
      },
      () => invoke(db, h, content),
    ).then((result) => {
      settled = true
      return result
    })
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('runner ended before selected copy')
        }),
      ])
      expect(settled).toBe(false)
      const { nodeRuns } = tablesOf(db)
      expect(await readNodeRunOutputFixtures(db, { nodeRunId: h.nodeRunId })).toEqual([])
      expect(
        (
          await first(
            db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.id, h.nodeRunId)),
          )
        )?.status,
      ).toBe('running')
      expect(content.archives.size).toBe(0)
      ack.resolve(undefined)
      const result = await pending
      expect(result).toMatchObject({
        status: 'done',
        exitCode: 0,
        outputs: { report: 'report.md' },
        portFilePaths: ['report.md'],
        tokenUsage: { input: 100, output: 10, cacheRead: 20 },
      })
      const rows = await readNodeRunOutputFixtures(db, { nodeRunId: h.nodeRunId })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ portName: 'report', content: 'report.md', kind: 'path<md>' })
      expect(parseArchiveJson(rows[0]!.archiveJson)!.items[0]).toMatchObject({
        path: 'report.md',
        file: 'object:' + h.taskId + '/' + h.nodeRunId + '/report/0.md',
        size: bytes.length,
        truncated: false,
      })
      expect(content.calls.indexOf('copy-ack')).toBeLessThan(
        content.calls.indexOf('link:report.md'),
      )
      expect((await readNodeRunFixtures(db, { id: h.nodeRunId }))[0]?.tokInput).toBe(100)
    } finally {
      ack.resolve(undefined)
      await pending
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  for (const variant of ['copy', 'write', 'error-message'] as const) {
    test(
      'real runner preserves environment failure, exitCode and usage for arbitrary ' +
        variant +
        ' rejection',
      async () => {
        const db = harness.db,
          h = await fixture(db)
        const reason =
          variant === 'copy'
            ? Object.create(null)
            : variant === 'write'
              ? {
                  [Symbol.toPrimitive]() {
                    throw new Error('description unavailable')
                  },
                }
              : Object.defineProperty(new Error('archive transport failure'), 'message', {
                  value: {
                    [Symbol.toPrimitive]() {
                      throw new Error('message description unavailable')
                    },
                  },
                })
        const bytes =
          variant !== 'write'
            ? Buffer.from('small report')
            : Buffer.alloc(WORKTREE_FILE_MAX_BYTES + 1, 120)
        writeFileSync(join(h.worktreePath, 'report.md'), bytes)
        const content = Object.freeze(
          new MemoryPortArtifactContent(
            variant !== 'write'
              ? { copy: () => Promise.reject(reason) }
              : { write: () => Promise.reject(reason) },
          ),
        )
        content.put({ workspaceRef: h.worktreePath, relativePath: 'report.md' }, bytes)
        try {
          const result = await withEnv(
            {
              MOCK_OPENCODE_OUTPUTS: JSON.stringify({ report: './report.md' }),
              MOCK_OPENCODE_EVENTS: JSON.stringify([usageEvent]),
            },
            () => invoke(db, h, content),
          )
          expect(result).toMatchObject({
            status: 'failed',
            exitCode: 0,
            errorMessage: 'port-artifact-archive-failed: unavailable error description',
            tokenUsage: { input: 100, output: 10, cacheRead: 20 },
          })
          expect(result.failureCode).toBeUndefined()
          expect(result.errorMessage).not.toContain('runtime-spawn-failed')
          expect(await readNodeRunOutputFixtures(db, { nodeRunId: h.nodeRunId })).toEqual([])
          expect((await readNodeRunFixtures(db, { id: h.nodeRunId }))[0]).toMatchObject({
            status: 'failed',
            exitCode: 0,
            failureCode: null,
            tokInput: 100,
            tokOutput: 10,
            tokCacheRead: 20,
            tokTotal: result.tokenUsage.total,
          })
          expect(content.archives.size).toBe(0)
          expect(content.calls).toContain(variant !== 'write' ? 'copy:report.md' : 'write')
        } finally {
          rmSync(h.root, { recursive: true, force: true })
        }
      },
    )
  }

  test('selected collaboration reader ACK precedes doc versions and review park', async () => {
    const db = harness.db,
      h = await fixture(db),
      entered = held<void>(),
      ack = held<void>()
    const definition = WorkflowDefinitionSchema.parse({
      $schema_version: WORKFLOW_SCHEMA_VERSION,
      inputs: [],
      nodes: [
        { id: DESIGNER, kind: 'agent-single', agentName: 'writer' },
        { id: 'review', kind: 'review' },
      ],
      edges: [
        {
          id: 'review-edge',
          source: { nodeId: DESIGNER, portName: 'report' },
          target: { nodeId: 'review', portName: '__review_input__' },
        },
      ],
      outputs: [],
    })
    const reviewNode = definition.nodes.find((node) => node.id === 'review')
    if (reviewNode === undefined) throw new Error('fixture review node missing')
    const { nodeRuns, docVersions } = tablesOf(db)
    await patchTaskFixture(db, { id: h.taskId }, { workflowSnapshot: JSON.stringify(definition) })
    await patchNodeRunFixture(db, { id: h.nodeRunId }, { status: 'done' })
    const archiveJson = JSON.stringify({
      v: 1,
      items: [{ path: 'repo/report.md', file: 'object:review-source', size: 28, truncated: false }],
    })
    await nodeRunOutputFixture(db, {
      nodeRunId: h.nodeRunId,
      portName: 'report',
      content: 'report.md',
      kind: 'path<md>',
      archiveJson,
    })
    const content = Object.freeze(
      new MemoryPortArtifactContent({
        read: () => {
          entered.resolve(undefined)
          return ack.promise
        },
      }),
    )
    content.archives.set('object:review-source', Buffer.from('# selected review body'))
    const operations = composePortArtifactOperations(content),
      selectedHomes: string[] = []
    const collaboration = createCollaborationRuntimeMechanics(db, {
      taskExecutionParticipants,
      taskRolePolicy: composeCollaborationTaskRolePolicy(),
      ...epoch2RuntimeTestPorts(db),
      taskLock: o2Ports(db).taskLock,
      ...{
        upstreamAgents: o2Ports(db).upstreamAgents,
        ...{
          portArtifactReaderFor: (appHome) => {
            selectedHomes.push(appHome)
            return operations
          },
        },
      },
      realtime: testTaskRealtimeTopic(),
    })
    let settled = false
    const pending = collaboration
      .dispatchReviewNode({
        taskId: h.taskId,
        appHome: h.root,
        definition,
        node: reviewNode,
        iteration: 0,
        scopeRoot: wsRef('workspace:containing-scope'),
        repoDirName: 'repo',
        containerRunId: null,
      })
      .then((result) => {
        settled = true
        return result
      })
    try {
      await Promise.race([
        entered.promise,
        pending.then((result) => {
          throw new Error('review ended before read ACK: ' + result.message)
        }),
      ])
      expect(settled).toBe(false)
      expect(selectedHomes).toEqual([h.root])
      expect(await db.select().from(docVersions).where(eq(docVersions.taskId, h.taskId))).toEqual(
        [],
      )
      expect(
        await readNodeRunFixtures(db, { $and: [{ taskId: h.taskId }, { nodeId: 'review' }] }),
      ).toEqual([])
      expect((await readTaskFixtures(db, { id: h.taskId }))[0]?.status).toBe('running')
      ack.resolve(undefined)
      expect((await pending).kind).toBe('awaiting_review')
      const docs = await db.select().from(docVersions).where(eq(docVersions.taskId, h.taskId))
      expect(docs).toHaveLength(1)
      expect(
        await readReviewFixture(db, h.root, docs[0]!, epoch2RuntimeTestPorts(db).content),
      ).toBe('# selected review body')
      expect(docs[0]!.sourceFilePath).toBe('report.md')
      expect(
        (
          await first(
            db
              .select(nodeRunFixtureColumns(db))
              .from(nodeRuns)
              .where(and(eq(nodeRuns.taskId, h.taskId), eq(nodeRuns.nodeId, 'review'))),
          )
        )?.status,
      ).toBe('awaiting_review')
      expect(content.sources).toEqual([])
    } finally {
      ack.resolve(undefined)
      await pending
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test('real provider HTTP root waits for selected download ACK and uses selected meta queries', async () => {
    const db = harness.db,
      h = await fixture(db),
      entered = held<void>(),
      ack = held<void>()
    const content = Object.freeze(
      new MemoryPortArtifactContent({
        read: () => {
          entered.resolve(undefined)
          return callablePromise(ack.promise)
        },
      }),
    )
    const bytes = Buffer.from('# remote download\n内容'),
      archiveJson = JSON.stringify({
        v: 1,
        items: [
          { path: 'report.md', file: 'object:download', size: bytes.length, truncated: true },
        ],
      })
    content.archives.set('object:download', bytes)
    await nodeRunOutputFixture(db, {
      nodeRunId: h.nodeRunId,
      portName: 'report',
      content: 'report.md',
      kind: 'path<md>',
      archiveJson,
    })
    const application = await createProviderHttpApplication(harness, {
      token: 'tok',
      configPath: join(h.root, 'config.json'),
      appHome: h.root,
      opencodeVersion: '1.14.25',
      dbVersion: 17,
      // RFC-428: only a selected task-run root carries non-file artifact content in production.
      taskRunSelection: chosenTaskRuns({
        nodeRunPrompts: composeNodeRunPromptOperations(
          createFileNodeRunPromptContent(join(h.root, 'runs')),
        ),
        portArtifacts: composePortArtifactOperations(content),
      }).selection,
    })
    const headers = { Authorization: 'Bearer tok' },
      path = '/api/tasks/' + h.taskId + '/port-artifacts/' + h.nodeRunId + '/report'
    let settled = false
    const pending = Promise.resolve(application.app.request(path + '?item=0', { headers })).then(
      (response) => {
        settled = true
        return response
      },
    )
    try {
      await Promise.race([
        entered.promise,
        pending.then((response) => {
          throw new Error('HTTP ended before selected read: ' + response.status)
        }),
      ])
      expect(settled).toBe(false)
      expect(content.calls).toEqual(['read:object:download'])
      ack.resolve(undefined)
      const response = await pending
      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toBe('text/markdown; charset=utf-8')
      expect(response.headers.get('X-AW-Artifact-Truncated')).toBe('1')
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes)
      content.calls.length = 0
      const meta = await application.app.request(path, { headers })
      expect(meta.status).toBe(200)
      expect(await meta.json()).toEqual({
        items: [{ path: 'report.md', size: bytes.length, truncated: true, source: 'archive' }],
      })
      expect(content.calls).toEqual(['exists:object:download'])
    } finally {
      ack.resolve(undefined)
      await pending
      await application.dispose()
      rmSync(h.root, { recursive: true, force: true })
    }
  })
})

function source(path: string) {
  return ts.createSourceFile(
    path,
    /(?:^|\/)bootstrap\/daemonStart\.ts$/.test(path)
      ? readDaemonGraphSource()
      : readFileSync(new URL('../src/' + path, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
}
function calls(root: ts.Node, sf: ts.SourceFile, name: string): ts.CallExpression[] {
  const found: ts.CallExpression[] = []
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.expression.getText(sf) === name) found.push(node)
    ts.forEachChild(node, visit)
  }
  visit(root)
  return found
}
function objectFields(node: ts.Node, sf: ts.SourceFile) {
  if (!ts.isObjectLiteralExpression(node)) throw new Error('actual object literal required')
  const values = new Map<string, string>()
  for (const field of node.properties) {
    if (ts.isPropertyAssignment(field))
      values.set(field.name.getText(sf), field.initializer.getText(sf))
    else if (ts.isShorthandPropertyAssignment(field))
      values.set(field.name.getText(sf), field.name.getText(sf))
  }
  return values
}

test('every actual runNode launch site binds the same artifact operations as its runtime', () => {
  // RFC-405 / RFC-406: both agent-executor lanes (DAG body and workgroup host) launch through the
  // agent binding's one runner call.
  const agent = source('modules/task-execution/composition/agentNodeExecution.ts'),
    agentCalls = calls(agent, agent, 'runTaskAgentWithFamily')
  expect(agentCalls.map((call) => call.arguments[0]!.getText(agent))).toEqual([
    'opts.taskAgentRuns',
  ])
  const merge = source('modules/task-execution/composition/mergeConflictResolution.ts')
  const mergeCalls = calls(merge, merge, 'runTaskAgentWithFamily')
  expect(mergeCalls).toHaveLength(1)
  expect(mergeCalls[0]!.arguments[0]!.getText(merge)).toBe('state.opts.taskAgentRuns')
})

test('both real fanout shard and aggregator launch sites retain the same selected artifact operations', () => {
  // RFC-407: the two lines moved to engine/node/agent-single/ and launch through the agent ports'
  // `runtime.runAgent`, which the binding sends to `runTaskAgentWithFamily(opts.taskAgentRuns, …)`
  // (asserted above) — the same selected family the former direct `runNode(opts.taskAgentRuns, …)` used.
  for (const [path, runId] of [
    ['modules/task-execution/engine/node/agent-single/runFanoutShard.ts', 'shardRunId'],
    ['modules/task-execution/engine/node/agent-single/runFanoutAggregator.ts', 'aggRunId'],
  ] as const) {
    const sf = source(path),
      found = calls(sf, sf, 'ports.runtime.runAgent')
    expect(found, path).toHaveLength(1)
    expect(objectFields(found[0]!.arguments[0]!, sf).get('nodeRunId'), path).toBe(runId)
    expect(calls(sf, sf, 'runTaskAgentWithFamily'), path).toHaveLength(0)
  }
  const wrapper = source('modules/task-execution/composition/wrapperMechanics.ts')
  expect(calls(wrapper, wrapper, 'runNode')).toHaveLength(0)
  expect(calls(wrapper, wrapper, 'runTaskAgentWithFamily')).toHaveLength(0)
})

// RFC-370 binds the original selected artifact receiver once into the complete
// family; each launch above uses that family instead of a native options member.
test('the real drive binds its exact selected artifact receiver into the family, which archives through it', () => {
  const drive = source('modules/task-execution/composition/localTaskRunSelection.ts')
  const selected = calls(drive, drive, 'input.taskAgentRunsFor')
  expect(selected).toHaveLength(1)
  expect(objectFields(selected[0]!.arguments[0]!, drive).get('portArtifacts')).toBe(
    'binding.portArtifacts',
  )
  // RFC-613: the per-drive archive owner of the legacy direct binding moved with it into the test helper.
  expect(
    readFileSync(new URL('./helpers/legacyTaskRunDriveBinding.ts', import.meta.url), 'utf8'),
  ).toContain('const portArtifacts = input.portArtifactsFor(request.appHome)')
  // RFC-422: the port artifact mapping is built by the opener in infrastructure/local/taskAgentRunFamily.ts.
  const local = source('modules/task-execution/infrastructure/local/taskAgentRunFamily.ts')
  expect(calls(local, local, 'input.portArtifacts.archive')).toHaveLength(1)
  expect(local.text).toContain(
    'workspaceRef: workspaces.workingDirectory(item.source.workspaceRef)',
  )
  // RFC-733: a run archives what it declared and never reads an artifact back, so its purpose carries the archive only;
  // the artifact route and the review dispatch read through the selected reader, with Source Control's reference.
  expect(calls(local, local, 'input.portArtifacts.read')).toHaveLength(0)
  const run = source('modules/task-execution/application/taskAgentRun.ts')
  expect(calls(run, run, 'portArtifacts.archive')).toHaveLength(1)
  expect(calls(run, run, 'portArtifacts.read')).toHaveLength(0)
})

test('CLI initial and replacement sessions carry raw content selection into the real SQLite and PG composers', () => {
  const sf = source('bootstrap/daemonStart.ts')
  // RFC-428: no deployment selects artifact content. RFC-431: the standalone profile composes the module's
  // file default inside its task-run selection; the daemon graph binds whichever selection it is given.
  // RFC-526: the composer takes the artifact content it is given; standalone names the file content explicitly.
  expect(calls(sf, sf, 'composePortArtifactOperations')).toHaveLength(0)
  const standalone = source('bootstrap/standalone.ts')
  const local = calls(standalone, standalone, 'composePortArtifactOperations')
  expect(local).toHaveLength(1)
  expect(local[0]!.arguments.map((arg) => arg.getText(standalone))).toEqual([
    'createFilePortArtifactContent(appHome)',
  ])
  const pg = calls(sf, sf, 'composeDaemonApplication')
  expect(pg).toHaveLength(1)
  expect(pg[0]!.arguments[0]!.getText(sf)).toContain('...deploymentSelectionsOf(input)')
  const sqliteDeps = calls(sf, sf, 'composeProviderAppComposition')
  expect(sqliteDeps).toHaveLength(1)
  expect(objectFields(sqliteDeps[0]!.arguments[0]!, sf).get('portArtifacts')).toBe('portArtifacts')
  expectNoDeploymentSelection('portArtifactContentEffects')
})

test('PG and HTTP roots share one selected service between runtime, review and the real artifact route', () => {
  const pg = source('bootstrap/daemonApplication.ts'),
    server = source('bootstrap/httpRoutes.ts'),
    owner = source('bootstrap/daemonHttpComposition.ts')
  // RFC-431: the application binds the deployment's task-run selection and takes its artifact receiver.
  expect(calls(pg, pg, 'composePortArtifactOperations')).toHaveLength(0)
  expect(pg.text).toContain('const taskRunRoot = bindTaskRunRootSelection(input.taskRunSelection)')
  expect(pg.text).toContain('const { nodeRunPrompts, portArtifacts } = taskRunRoot')
  expect(pg.text).toContain('taskRunBinding: taskRunRoot.drive')
  const bundle = source('bootstrap/daemonModules/taskExecution.ts')
  const pgBundle = calls(pg, pg, 'composeDaemonTaskExecutionModules')
  expect(pgBundle).toHaveLength(1)
  expect(pgBundle[0]!.arguments[0]!.getText(pg)).toMatch(/selection:\s*\{[\s\S]*?\bportArtifacts,/)
  expect(pg.text).toContain('portArtifacts,')
  expect(owner.text).toMatch(
    /portArtifacts:\s*Object\.freeze\(\{\s*taskExecutionReadModels: [^,]+,\s*portArtifacts,\s*\}\)/,
  )
  expect(
    bundle.text.match(/portArtifactReaderFor: \(\) => selection\.portArtifacts/g),
  ).toHaveLength(1)
  expect(bundle.text).toContain('collaborationRuntime: createCollaborationRuntimeMechanics(db, {')
  expect(bundle.text).toContain('reviewArtifacts: selection.reviewArtifacts,')
  expect(
    calls(server, server, 'mountPortArtifactRoutes').map((call) =>
      call.arguments[1]!.getText(server),
    ),
  ).toEqual(['input.taskExecution.portArtifacts'])
})

test('ordinary scheduler and repair dispatch use the selected factory; body read stays inside the original lock', () => {
  const scheduler = source('modules/task-execution/composition/humanGateNodeExecution.ts'),
    repair = source('modules/task-execution/application/taskRepair.ts'),
    factory = source('modules/collaboration/infrastructure/collaborationRuntimeMechanics.ts'),
    // RFC-687: the dispatch is application's use case; the reader selection is its store's dependency.
    review = source('modules/collaboration/application/review/reviewDispatch.ts'),
    store = source('modules/collaboration/infrastructure/review/reviewDispatchStore.ts')
  expect(
    calls(scheduler, scheduler, 'state.opts.collaborationRuntime.dispatchReviewNode'),
  ).toHaveLength(1)
  expect(
    calls(repair, repair, 'dependencies.collaborationRuntime.dispatchReviewNode'),
  ).toHaveLength(1)
  expect(factory.text).toContain('dependencies.portArtifactReaderFor(input.appHome)')
  expect(review.text.replace(/\s+/g, ' ')).toContain(
    'return dependencies.lock.serialize(args.taskId, () => dispatchReviewNodeUnlocked(dependencies, args), )',
  )
  // RFC-711: the lock enters the application's queue from the participant bindings.
  expect(store.text).toContain(
    'lock: createTaskReviewMutationLock(input.taskExecutionParticipants.reviewMutationQueue),',
  )
  // RFC-526: the reader is a required selection — validated, never replaced by a local default.
  expect(store.text).toContain(
    'return selectPortArtifactReader(input.portArtifactReader).read(request)',
  )
  expect(review.text).toContain('const artifactRead = await dependencies.readArtifacts({')
  expect(review.text).toContain('fallbackWorkspaceRef: scopeRoot')
})
