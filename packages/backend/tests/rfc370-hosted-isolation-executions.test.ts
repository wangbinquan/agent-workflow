// RFC-370 §9.2 V1 — what Source Control is told about a run's execution before it makes or removes the run's isolated
// workspace. The two answers differ on purpose: only a run that will adopt its execution goes on in the old workspace,
// but the workspace of any process that has not been settled stays where it is.
//
// And what is done with a process nobody goes on with before others work where it does: until 2026-12 the merge agent of
// a service that had ended wrote into the same directory as the one the next service started.
import { expect, test } from 'bun:test'
import { createHostedWorkspaceLocations } from '@/modules/source-control/infrastructure/crewstation/workspaceLocations'
import { hostedWorkspaceReference } from '@/modules/source-control/infrastructure/crewstation/workspaceReference'
import { createDatabaseHostedExecutionControl } from '@/modules/system-operations/infrastructure/hostedExecutionControl'
import {
  HostedExecutionDetachedError,
  HostedExecutionUnknownError,
  type HostedExecutionResult,
} from '@/modules/task-execution/infrastructure/crewstation/execution'
import { createHostedExecutionStore } from '@/modules/task-execution/infrastructure/crewstation/executionStore'
import { createHostedIsolationExecutions } from '@/modules/task-execution/infrastructure/crewstation/isolationExecutions'
import type { CrewStationMutationFence } from '@/platform/crewstation/mutationFence'
import { describeEachProvider } from './helpers/eachProvider'
import { nodeRunFixture, patchNodeRunFixture, taskFixture, workflowFixture } from './helpers/model'

const lease = { epoch: 1, leaseId: 'lease', instanceId: 'daemon' }
const base = 'a'.repeat(40)
const submoduleBase = 'b'.repeat(40)
const workspace = (runId: string) => hostedWorkspaceReference('task', `/work/iso/task/${runId}`)

describeEachProvider('RFC-370 the executions behind isolated workspaces', (harness) => {
  async function fixture() {
    const { db } = harness
    const snapshot = '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}'
    await workflowFixture(db, { id: 'workflow', name: 'hosted', definition: snapshot })
    await taskFixture(db, {
      id: 'task',
      name: 'hosted',
      workflowId: 'workflow',
      workflowSnapshot: snapshot,
      repoPath: 'cs-workspace:task/repos/repo',
      worktreePath: 'cs-workspace:task/worktrees/task',
      baseBranch: 'main',
      branch: 'aw/task',
      status: 'running',
      inputs: '{}',
      startedAt: 1,
    })
    await nodeRunFixture(
      db,
      ['first', 'second', 'in-place'].map((id, retryIndex) => ({
        id,
        taskId: 'task',
        nodeId: 'writer',
        status: 'running' as const,
        retryIndex,
        startedAt: 1,
        ...(id === 'in-place'
          ? {}
          : {
              // The second attempt goes on in the first one's workspace.
              isoWorktreePath: workspace('first'),
              mergeState: 'isolating',
              checkpoints: [
                {
                  mountPath: '',
                  isolationBase: base,
                  submodules: {
                    subBases: { lib: submoduleBase },
                    poolDirs: { lib: 'cs-workspace:task/repos/pool/lib' },
                  },
                },
              ],
            }),
      })),
    )
    const control = createDatabaseHostedExecutionControl({ db })
    for (const phase of ['preparing', 'active'] as const)
      await control.write({
        epoch: lease.epoch,
        owner: lease.instanceId,
        leaseId: lease.leaseId,
        phase,
        expiresAt: Date.now() + 60_000,
      })
    const fence: CrewStationMutationFence = {
      current: () => lease,
      assertHeld: (tx, value) => control.assertHeld(tx, value),
    }
    const store = createHostedExecutionStore({ db, fence })
    const observed = new Set<string>()
    const adopted: string[] = []
    /** The platform ends what it is asked to end, unless a case says otherwise. */
    const platform = {
      async end(executionId: string, _signal?: AbortSignal): Promise<void> {
        await store.abandon(executionId, 'cancelled')
      },
    }
    return {
      store,
      observed,
      adopted,
      platform,
      executions: createHostedIsolationExecutions({
        db,
        store,
        executions: {
          observing: (executionId) => observed.has(executionId),
          async adopt(executionId, _sink, signal) {
            adopted.push(executionId)
            await platform.end(executionId, signal)
            return { settle: async () => undefined } as HostedExecutionResult
          },
        },
        locations: createHostedWorkspaceLocations(),
      }),
      start: (executionId: string, nodeRunId?: string, cwd = '/work', taskId = 'task') =>
        store.prepare({
          executionId,
          taskId,
          ...(nodeRunId === undefined ? {} : { nodeRunId }),
          businessTaskId: 'parent',
          requestKey: executionId,
          request: { kind: 'command', name: executionId, cwd, argv: ['true'] },
        }),
    }
  }

  const place = hostedWorkspaceReference('task', '/work/iso/task/first/resolve-repo')

  test('whatever is at work in a directory is ended before others work there, and nothing beside it', async () => {
    const f = await fixture()
    expect(await f.executions.clear('task', place)).toBe(true)
    expect(f.adopted).toEqual([])

    await f.start('there', undefined, '/work/iso/task/first/resolve-repo')
    await f.start('below', undefined, '/work/iso/task/first/resolve-repo/packages/a')
    await f.start('beside', undefined, '/work/iso/task/first/resolve-repo-2')
    await f.start('above', 'first', '/work/iso/task/first')
    await f.start('anywhere')
    expect(await f.executions.clear('task', place)).toBe(true)
    expect([...f.adopted].sort()).toEqual(['below', 'there'])
    for (const [executionId, state, cancelReason] of [
      ['there', 'settled', 'user'],
      ['below', 'settled', 'user'],
      ['beside', 'submitting', null],
      ['above', 'submitting', null],
      ['anywhere', 'submitting', null],
    ] as const)
      expect(await f.store.get(executionId)).toMatchObject({ state, cancelReason })
  })

  test('a process that has ended is not in the way, although nobody has read its end yet', async () => {
    const f = await fixture()
    await f.start('there', undefined, '/work/iso/task/first/resolve-repo')
    await f.store.record('there', {
      taskId: 'parent',
      subtaskId: 'subtask',
      attempt: 1,
      cursor: 'end',
      sourceEventId: 'end',
      occurredAt: new Date(1).toISOString(),
      type: 'result',
      data: {
        exitCode: 0,
        reason: 'exited',
        stdout: '',
        stderr: '',
        truncated: false,
        finalCursor: 'end',
      },
    })
    expect(await f.executions.clear('task', place)).toBe(true)
    expect(f.adopted).toEqual([])
    expect(await f.store.get('there')).toMatchObject({
      state: 'submitting',
      cancelRequested: false,
      result: { exitCode: 0 },
    })
  })

  test('the end is waited for, also while another part of the service watches it', async () => {
    const f = await fixture()
    await f.start('there', undefined, '/work/iso/task/first/resolve-repo')
    f.observed.add('there')
    let cleared = false
    const clearing = f.executions.clear('task', place).then((result) => (cleared = result))
    await Bun.sleep(400)
    expect(cleared).toBe(false)
    expect(await f.store.get('there')).toMatchObject({
      cancelRequested: true,
      cancelReason: 'user',
    })
    await f.store.abandon('there', 'cancelled')
    expect(await clearing).toBe(true)
    expect(f.adopted).toEqual([])
  })

  test('nobody waits longer than the one who asked: a person cancels', async () => {
    const f = await fixture()
    await f.start('there', undefined, '/work/iso/task/first/resolve-repo')
    const watched = Promise.withResolvers<void>()
    // As the real one does: only a service that stops does not wait for the end.
    f.platform.end = async (executionId, signal) => {
      const left = Promise.withResolvers<void>()
      signal?.addEventListener('abort', () => {
        if (signal.reason === 'daemon-shutdown') left.resolve()
      })
      watched.resolve()
      await left.promise
      throw new HostedExecutionDetachedError(executionId)
    }
    const cancel = new AbortController()
    const clearing = f.executions.clear('task', place, cancel.signal)
    await watched.promise
    cancel.abort('user')
    expect(await clearing).toBe(false)
    expect(await f.store.get('there')).toMatchObject({ cancelRequested: true, result: null })
  })

  test('nobody works there as long as the end is unknown: the service stops or loses its lease', async () => {
    const f = await fixture()
    await f.start('there', undefined, '/work/iso/task/first/resolve-repo')
    f.observed.add('there')
    const stop = new AbortController()
    const clearing = f.executions.clear('task', place, stop.signal)
    stop.abort('daemon-shutdown')
    expect(await clearing).toBe(false)

    await f.start('agent:first', 'first')
    f.observed.add('agent:first')
    expect(await f.executions.end('task', 'first', stop.signal)).toBe(false)

    f.observed.clear()
    f.platform.end = async (executionId) => {
      throw new HostedExecutionDetachedError(executionId)
    }
    expect(await f.executions.clear('task', place)).toBe(false)
  })

  test('a process the platform has forgotten is not in the way; any other failure is told', async () => {
    const f = await fixture()
    await f.start('there', undefined, '/work/iso/task/first/resolve-repo')
    f.platform.end = async (executionId) => {
      await f.store.abandon(executionId, 'expired')
      throw new HostedExecutionUnknownError(executionId, 'expired')
    }
    expect(await f.executions.clear('task', place)).toBe(true)

    await f.start('again', undefined, '/work/iso/task/first/resolve-repo')
    f.platform.end = async () => {
      throw new Error('the database is gone')
    }
    await expect(f.executions.clear('task', place)).rejects.toThrow('the database is gone')
  })

  test('the process of a run that starts over is ended, whether or not its end was read', async () => {
    const f = await fixture()
    expect(await f.executions.end('task', 'first')).toBe(true)
    await f.start('agent:first', 'first')
    await f.start('agent:second', 'second')
    expect(await f.executions.end('task', 'first')).toBe(true)
    expect(f.adopted).toEqual(['agent:first'])
    expect(await f.store.get('agent:first')).toMatchObject({ state: 'settled' })
    expect(await f.store.get('agent:second')).toMatchObject({
      state: 'submitting',
      cancelRequested: false,
    })
  })

  test('a run with an open execution goes on in the workspace its row records', async () => {
    const f = await fixture()
    expect(await f.executions.openScene('task', 'second')).toBeNull()
    expect(await f.executions.inUse('task', workspace('first'))).toBe(false)

    await f.start('agent:second', 'second')
    const scene = {
      workspaceRef: workspace('first'),
      baseSnapshots: { '': base },
      submodules: {
        '': {
          submoduleBases: { lib: submoduleBase },
          poolRefs: { lib: 'cs-workspace:task/repos/pool/lib' },
          pendingSubResolutions: [],
        },
      },
    }
    expect(await f.executions.openScene('task', 'second')).toEqual(scene)
    // As boot recovery leaves it for the scheduler.
    await patchNodeRunFixture(harness.db, { id: 'second' }, { status: 'pending' })
    expect(await f.executions.openScene('task', 'second')).toEqual(scene)
    // The first attempt has no execution of its own any more, but its directory is in use.
    expect(await f.executions.openScene('task', 'first')).toBeNull()
    expect(await f.executions.inUse('task', workspace('first'))).toBe(true)
    expect(await f.executions.inUse('task', workspace('second'))).toBe(false)
    expect(await f.executions.inUse('another-task', workspace('first'))).toBe(false)

    await f.store.abandon('agent:second', 'the platform forgot it')
    expect(await f.executions.openScene('task', 'second')).toBeNull()
    expect(await f.executions.inUse('task', workspace('first'))).toBe(false)
  })

  test('a run that has ended takes nothing over, but its process keeps its directory until it is settled', async () => {
    const f = await fixture()
    await f.start('agent:first', 'first')
    await patchNodeRunFixture(harness.db, { id: 'first' }, { status: 'interrupted' })
    expect(await f.executions.openScene('task', 'first')).toBeNull()
    expect(await f.executions.inUse('task', workspace('first'))).toBe(true)
  })

  test('an execution restored from a database snapshot is not taken over', async () => {
    const f = await fixture()
    await f.start('agent:first', 'first')
    await f.store.requestCancel('agent:first', 'restored')
    expect(await f.executions.openScene('task', 'first')).toBeNull()
    expect(await f.executions.inUse('task', workspace('first'))).toBe(true)
  })

  test('a run in place and a command of no run have no workspace of their own', async () => {
    const f = await fixture()
    await f.start('agent:in-place', 'in-place')
    await f.start('helper')
    expect(await f.executions.openScene('task', 'in-place')).toBeNull()
    expect(await f.executions.inUse('task', workspace('first'))).toBe(false)
  })
})
