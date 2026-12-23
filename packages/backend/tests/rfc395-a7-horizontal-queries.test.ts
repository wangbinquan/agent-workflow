import { createNodeRunQueries, createNodeOutputQueries } from '@/modules/task-execution/composition'
import { wsRef } from './helpers/workspaceRefs'
import { taskMountWorktreePath } from '@/modules/task-execution/domain/taskMountPath'
import { eq } from 'drizzle-orm'
// RFC-395 II-a A7 part 2：横向调用方改走 owner 后保留投影、空值、原字节、排序与事务可见性。
import { beforeEach, expect, test } from 'bun:test'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createTaskTriggerQueries } from '@/modules/task-execution/infrastructure/taskTriggerQueries'
import { createTaskDetailQueries } from '@/modules/task-execution/infrastructure/taskDetailQueries'
import { loadFrozenSpaceLayout } from '@/modules/task-execution/infrastructure/frozenWorkspaceLayout'
import {
  createTaskResumeReads,
  createTaskResumeSnapshotSession,
} from '@/modules/task-execution/infrastructure/taskContinuationStore'
import { createTaskPreparationQueries } from '@/modules/task-execution/infrastructure/taskPreparationQueries'
// RFC-476: task deletion's queries left task-execution public with their only outside consumer.
import { createTaskDeletionQueries } from '@/modules/task-execution/infrastructure/taskDeletionQueries'
import { loadTaskFailureCodes } from '@/modules/task-execution/infrastructure/taskDetailRead'
import { getTask } from './helpers/taskDetailRead'
import { describeEachProvider } from './helpers/eachProvider'
import {
  taskFixture,
  workflowFixture,
  taskRepoFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  patchTaskFixture,
  type TaskFixtureSpec,
} from './helpers/model'
import { createWorkflowExecutionQueries } from './helpers/executionResourceQueries'

const definition = ' { "inputs": [], "nodes": [], "edges": [] } '

describeEachProvider('RFC-395 II-a A7 horizontal owner queries', (h) => {
  async function task(id: string, extra: Partial<TaskFixtureSpec> = {}) {
    await taskFixture(h.db, {
      id,
      workflowId: 'wf',
      workflowSnapshot: definition,
      repoPath: '/repo',
      worktreePath: '/work',
      baseBranch: 'main',
      branch: id,
      status: 'done',
      inputs: '{}',
      startedAt: 10,
      ...extra,
    })
  }
  beforeEach(async () => {
    await workflowFixture(h.db, { id: 'wf', name: 'Authored', definition, version: 3 })
  })

  test('Task detail retains legacy repository fallback, malformed payload fallback and subject revision', async () => {
    const query = createTaskDetailQueries(h.db, createWorkflowExecutionQueries)
    expect(await query.read('missing')).toBeNull()
    await task('old', {
      workflowSnapshot: '{broken',
      inputs: '{broken',
      workflowVersion: 2,
      workspacePruningAt: 22,
    })
    const detail = await query.read('old')
    expect(detail?.definitionOrigin).toBe('authored')
    expect(detail?.task).toMatchObject({
      id: 'old',
      workflowId: 'wf',
      workflowName: 'Authored',
      workflowVersion: 2,
      workflowSnapshot: null,
      inputs: {},
      repoPath: '/repo',
      workspaceState: 'pruning',
      repoCount: 1,
    })
    expect(detail?.task.repos).toHaveLength(1)
    expect(detail?.task.repos[0]).toMatchObject({
      mountPath: '',
      repoPath: '/repo',
      worktreePath: '/work',
    })
  })

  test('Task detail uses ordinal mounts, keeps authored geometry and sees caller transaction writes', async () => {
    await task('mounts')
    await taskRepoFixture(h.db, [
      {
        taskId: 'mounts',
        repoIndex: 1,
        repoPath: '/b',
        branch: 'b',
        worktreePath: '/work/b',
        mountPath: 'b',
      },
      {
        taskId: 'mounts',
        repoIndex: 0,
        repoPath: '/a',
        branch: 'a',
        worktreePath: '/work/a',
        mountPath: 'a',
      },
    ])
    const { taskSpaceNodes } = tablesOf(h.db)
    await h.db
      .insert(taskSpaceNodes)
      .values({ taskId: 'mounts', nodePath: 'empty', schemaVersion: 1 })
    const detail = await createTaskDetailQueries(h.db, createWorkflowExecutionQueries).read(
      'mounts',
    )
    expect(detail?.task.repos.map((r) => r.mountPath)).toEqual(['a', 'b'])
    expect(detail?.task.spaceNodes?.map((node) => node.path)).toContain('empty')
    expect((await getTask(h.db, 'mounts'))?.workflowSnapshot).toEqual(JSON.parse(definition))
    await expect(
      h.session.transaction(async (tx) => {
        await patchTaskFixture(tx, { id: 'mounts' }, { name: 'inside' })
        expect(
          (await createTaskDetailQueries(tx, createWorkflowExecutionQueries).read('mounts'))?.task
            .name,
        ).toBe('inside')
        throw new Error('rollback-detail')
      }),
    ).rejects.toThrow('rollback-detail')
    expect(
      (await createTaskDetailQueries(h.db, createWorkflowExecutionQueries).read('mounts'))?.task
        .name,
    ).toBe('task-mounts')
  })

  test('preparation context decodes requested source and preserves missing/null/status facts', async () => {
    const query = createTaskPreparationQueries(h.db)
    expect(await query.context('missing')).toBeUndefined()
    expect(await query.status('missing')).toBeUndefined()
    await task('prep', {
      status: 'pending',
      worktreePath: '',
      cachedRepoId: 'mirror',
      baseBranch: 'feature',
      gitUserName: 'Name',
      gitUserEmail: 'mail',
      workingBranch: 'target',
    })
    expect(await query.context('prep')).toMatchObject({
      id: 'prep',
      status: 'pending',
      worktreePath: '',
      gitUserName: 'Name',
      gitUserEmail: 'mail',
      workingBranch: 'target',
      requestedSource: { cachedRepoId: 'mirror', repoGroupId: null, requestedRef: 'feature' },
    })
    expect(await query.status('prep')).toEqual({ status: 'pending' })
    await expect(
      h.session.transaction(async (tx) => {
        await patchTaskFixture(tx, { id: 'prep' }, { status: 'interrupted' })
        expect(await createTaskPreparationQueries(tx).status('prep')).toEqual({
          status: 'interrupted',
        })
        throw new Error('rollback-status')
      }),
    ).rejects.toThrow('rollback-status')
    expect(await query.status('prep')).toEqual({ status: 'pending' })
  })

  test('frozen replay retains both error cases, ordinal order and explicit node versus ancestor fallback', async () => {
    await task('replay')
    const { taskRepositoryMounts } = tablesOf(h.db)
    await h.db.delete(taskRepositoryMounts).where(eq(taskRepositoryMounts.taskId, 'replay'))
    await expect(loadFrozenSpaceLayout(h.db, 'replay')).rejects.toThrow('no frozen repo snapshot')
    await taskRepoFixture(h.db, {
      taskId: 'replay',
      repoIndex: 0,
      repoPath: '/a',
      branch: 'a',
      worktreePath: '/work/a',
      mountPath: 'dir/a',
    })
    await expect(loadFrozenSpaceLayout(h.db, 'replay')).rejects.toThrow('no cached mirror id')
    await task('valid')
    await taskRepoFixture(h.db, [
      {
        taskId: 'valid',
        repoIndex: 1,
        repoPath: '/b',
        branch: 'b',
        worktreePath: '/work/b',
        mountPath: 'b',
        cachedRepoId: 'mirror-b',
        readonly: true,
      },
      {
        taskId: 'valid',
        repoIndex: 0,
        repoPath: '/a',
        branch: 'a',
        worktreePath: '/work/a',
        mountPath: 'dir/a',
        cachedRepoId: 'mirror-a',
        baseBranch: 'feature',
        subdir: 'src',
      },
    ])
    const layout = await loadFrozenSpaceLayout(h.db, 'valid')
    expect(layout.repos.map((r) => r.cachedRepoId)).toEqual(['mirror-a', 'mirror-b'])
    expect(layout.repos[0]).toMatchObject({ ref: 'feature', subdir: 'src', viaGroups: [] })
    expect(layout.nodes.map((n) => n.path)).toEqual(['', 'b', 'dir', 'dir/a'])
    const { taskSpaceNodes } = tablesOf(h.db)
    await h.db.insert(taskSpaceNodes).values([
      { taskId: 'valid', nodePath: 'z/deep', schemaVersion: 1 },
      { taskId: 'valid', nodePath: 'empty', schemaVersion: 1 },
    ])
    expect((await loadFrozenSpaceLayout(h.db, 'valid')).nodes).toEqual([
      { path: '', origins: [] },
      { path: 'b', origins: [] },
      { path: 'dir', origins: [] },
      { path: 'empty', origins: [] },
      { path: 'dir/a', origins: [] },
      { path: 'z/deep', origins: [] },
    ])
  })

  test('deletion reads retain empty results, complete workspace members and BFS descendant semantics', async () => {
    const query = createTaskDeletionQueries(h.db)
    expect(await query.read('missing')).toBeUndefined()
    expect(await query.status('missing')).toBeUndefined()
    expect(await query.workspaces([])).toEqual({ tasks: [], repositories: [] })
    expect(await query.nonTerminalDescendant('missing')).toBeNull()
    await task('parent')
    await task('child', { parentTaskId: 'parent', spaceKind: 'inherited' })
    await task('grandchild', { parentTaskId: 'child', status: 'running' })
    await taskRepoFixture(h.db, {
      taskId: 'parent',
      repoIndex: 0,
      repoPath: '/member',
      mountPath: 'member',
      branch: 'main',
      worktreePath: '/work/member',
    })
    expect(await query.read('child')).toEqual({
      id: 'child',
      status: 'done',
      spaceKind: 'inherited',
      worktreePath: '/work',
      repoPath: '/repo',
      parentTaskId: 'parent',
      parentNodeRunId: null,
    })
    expect(await query.status('parent')).toEqual({ status: 'done' })
    const workspaces = await query.workspaces(['parent', 'child', 'missing'])
    expect<unknown>(workspaces.tasks.map((t) => t.id).sort()).toEqual(['child', 'parent'])
    expect<unknown>(workspaces.repositories).toEqual([
      { taskId: 'child', repoPath: '/repo', worktreePath: '/work' },
      { taskId: 'parent', repoPath: '/member', worktreePath: '/work/member' },
    ])
    expect(await query.nonTerminalDescendant('parent')).toEqual({
      id: 'grandchild',
      status: 'running',
    })
    await patchTaskFixture(h.db, { id: 'grandchild' }, { status: 'canceled' })
    expect(await query.nonTerminalDescendant('parent')).toBeNull()
  })

  test('the resume reads every attempt with its checkpoints, in the same unsorted identity order', async () => {
    await task('runs')
    await taskRepoFixture(h.db, {
      taskId: 'runs',
      repoIndex: 0,
      repoPath: '/a',
      branch: 'a',
      worktreePath: '/work/a',
      mountPath: 'nested',
    })
    await nodeRunFixture(h.db, [
      {
        id: 'z-first',
        taskId: 'runs',
        nodeId: 'node',
        status: 'failed',
        retryIndex: 2,
        checkpoints: [{ mountPath: 'nested', preSnapshot: 'snapshot' }],
      },
      { id: 'a-second', taskId: 'runs', nodeId: 'node', status: 'done', retryIndex: 0 },
    ])
    const resumeRuns = (taskId: string) =>
      h.session.snapshotRead((tx) =>
        createTaskResumeSnapshotSession(tx).listRunsWithCheckpoints(taskId),
      )
    expect(await resumeRuns('missing')).toEqual([])
    const runs = await resumeRuns('runs')
    expect(runs.map((r) => r.id)).toEqual(
      (await createNodeRunQueries(h.db).list({ taskId: 'runs' })).map((r) => r.id),
    )
    expect(runs.find((r) => r.id === 'z-first')?.rollback).toMatchObject({
      id: 'z-first',
      checkpoints: [{ mountPath: 'nested', preSnapshot: 'snapshot' }],
    })
    expect(runs.every((r) => !('preSnapshotReposJson' in r))).toBe(true)
  })

  test('the resume reads the run of every lease its task holds and ignores released/foreign leases', async () => {
    await task('leases')
    await task('other')
    const { runtimeSessionLeases } = tablesOf(h.db)
    await h.db.insert(runtimeSessionLeases).values([
      ...['one', 'two'].map((sessionId) => ({
        protocol: 'opencode' as const,
        sessionId,
        taskId: 'leases',
        nodeId: 'node',
        createdNodeRunId: 'run',
        leaseNodeRunId: 'run',
        leaseNonceDigest: 'digest',
        leasedAt: 1,
      })),
      {
        protocol: 'opencode',
        sessionId: 'released',
        taskId: 'leases',
        nodeId: 'node',
        createdNodeRunId: 'released',
      },
      {
        protocol: 'opencode',
        sessionId: 'foreign',
        taskId: 'other',
        nodeId: 'node',
        createdNodeRunId: 'foreign',
        leaseNodeRunId: 'foreign',
        leaseNonceDigest: 'digest',
        leasedAt: 1,
      },
    ])
    const reads = createTaskResumeReads(h.db)
    // One row for each lease; the resume itself drops the repeated run (`application/taskResume.ts`).
    expect(await reads.listHeldLeaseRuns('leases')).toEqual([
      { nodeRunId: 'run' },
      { nodeRunId: 'run' },
    ])
    expect(await reads.listHeldLeaseRuns('missing')).toEqual([])
  })

  test('produced-port query includes inactive outputs and frozen trigger context preserves bytes', async () => {
    await task('outputs', { triggerContextJson: ' { "retained" : true } ' })
    await nodeRunFixture(h.db, { id: 'run', taskId: 'outputs', nodeId: 'node', status: 'done' })
    await nodeRunOutputFixture(h.db, [
      { nodeRunId: 'run', portName: 'live', content: '', active: true },
      { nodeRunId: 'run', portName: 'old', content: 'old', active: false },
    ])
    const outputs = createNodeOutputQueries(h.db)
    expect(await outputs.listProducedPorts([])).toEqual([])
    expect(
      (await outputs.listProducedPorts(['run', 'missing'])).map((o) => o.portName).sort(),
    ).toEqual(['live', 'old'])
    const trigger = createTaskTriggerQueries(h.db)
    expect(await trigger.frozenContext('outputs')).toBe(' { "retained" : true } ')
    expect(await trigger.frozenContext('missing')).toBeUndefined()
    await task('no-trigger')
    expect(await trigger.frozenContext('no-trigger')).toBeNull()
  })

  test('failure code selects the freshest top-level failed-node attempt through the owner query', async () => {
    await task('failed', { status: 'failed', failedNodeId: 'node' })
    await nodeRunFixture(h.db, [
      {
        id: 'older',
        taskId: 'failed',
        nodeId: 'node',
        status: 'failed',
        failureCode: 'snapshot-lost',
      },
      {
        id: 'newer',
        taskId: 'failed',
        nodeId: 'node',
        status: 'failed',
        failureCode: 'spawn-failed',
      },
      {
        id: 'child',
        taskId: 'failed',
        nodeId: 'node',
        parentNodeRunId: 'newer',
        status: 'failed',
        failureCode: 'snapshot-lost',
      },
    ])
    expect(
      await loadTaskFailureCodes(h.db, [{ id: 'failed', status: 'failed', failedNodeId: 'node' }]),
    ).toEqual(new Map([['failed', 'spawn-failed']]))
    expect((await getTask(h.db, 'failed'))?.failureCode).toBe('spawn-failed')
  })
})

test('mount worktree projection is independent of SQL dialect and preserves root references', () => {
  expect(taskMountWorktreePath(null, 'a')).toBe('')
  expect<unknown>(taskMountWorktreePath(wsRef('/root/'), '')).toBe('/root/')
  expect<unknown>(taskMountWorktreePath(wsRef('/root/'), 'a/b')).toBe('/root/a/b')
  expect<unknown>(taskMountWorktreePath(wsRef('C:\\root\\'), 'a/b')).toBe('C:\\root\\a\\b')
  expect<unknown>(taskMountWorktreePath(wsRef('memory:root'), 'a')).toBe('memory:root/a')
})
