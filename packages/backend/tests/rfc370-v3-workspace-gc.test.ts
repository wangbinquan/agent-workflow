// RFC-370 §9.2 V3 — hosted worktree GC scope.
//
// Why these tests exist: hosted worktree GC used to close the whole CS parent
// after removing a task's worktree, which also destroyed `/work/runs` and
// `/work/logs` (archives and logs lost once auto GC was on). GC must delete
// only directories inside the volume; the parent closes only when its owner is
// deleted. With parents paused while idle, GC sweeps and existence checks must
// also never wake a paused parent (one resume per volume per GC pass).
//
// RFC-747 (gate, P-2): the sweeps ask one container after the other, and one that did not answer ended them, so what lay in
// the containers after it was never cleared. It is named by its task now, and the others are asked all the same.
import { repoRef, wsRef } from './helpers/workspaceRefs'
import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeTaskImageWorkspaceOperation } from '@/modules/source-control/composition'
import { createHostedWorkspaceMaintenance } from '@/modules/source-control/infrastructure/crewstation/workspaceMaintenance'
import { createHostedTaskDeletionRepositories } from '@/modules/source-control/infrastructure/crewstation/taskDeletionRepositories'
import type { HostedWorkspaceProbe } from '@/modules/source-control/infrastructure/crewstation/taskWorkspace'
import type { WorkspaceTaskRecord } from '@/modules/task-execution/application/ports/taskWorkspacePrune'
import type { WorkspaceHelper } from '@/platform/crewstation/workspaceProtocol'
import { removeTempDirSync } from './fixtures/tempDir'

const volumes: string[] = []
afterEach(() => {
  for (const volume of volumes.splice(0)) removeTempDirSync(volume)
})

/** What the helper answers in every container, unless a test says otherwise. */
function answerOf(method: string | undefined): unknown {
  if (method === 'listIsoTaskIds') return ['iso-task']
  if (method === 'listScratchDirectories' || method === 'listWorktreeLeaves')
    return [{ taskId: 'leaf', path: '/work/scratch/leaf' }]
  if (method === 'runPartialCloneGc') return { scanned: 2, removed: 1 }
  return true
}

function harness(
  probes: Record<string, HostedWorkspaceProbe> = {},
  /** A container that answers something else, or nothing. */
  inside: (taskId: string, method: string | undefined) => unknown = (_, method) => answerOf(method),
) {
  const calls: { taskId: string; operation: string; value: unknown }[] = []
  const lifecycle: string[] = []
  const helper: WorkspaceHelper = {
    async call<T>(taskId: string, operation: string, value: unknown): Promise<T> {
      calls.push({ taskId, operation, value })
      return inside(taskId, (value as { method?: string }).method) as T
    },
  }
  const registered = (taskId: string) =>
    (probes[taskId] ?? 'running') === 'absent' ? null : { taskId, businessTaskId: `cs-${taskId}` }
  // Spies for the operations GC must never perform.
  const workspaces = {
    find: async (taskId: string) => registered(taskId),
    probe: async (taskId: string) => probes[taskId] ?? 'running',
    listRunning: async () =>
      Object.keys(probes)
        .filter((taskId) => probes[taskId] === 'running')
        .map((taskId) => ({ taskId, businessTaskId: `cs-${taskId}` })),
    ensure: async (taskId: string) => {
      lifecycle.push(`ensure:${taskId}`)
      return { taskId, businessTaskId: `cs-${taskId}` }
    },
    close: async (taskId: string) => {
      lifecycle.push(`close:${taskId}`)
      return true
    },
  }
  return {
    calls,
    lifecycle,
    maintenance: createHostedWorkspaceMaintenance({
      helper,
      workspaces,
      isMaterializingTask: () => false,
    }),
    repositories: createHostedTaskDeletionRepositories({ helper, workspaces }),
  }
}

const task = (
  id: string,
  worktree = `cs-workspace:${id}/worktrees/${id}`,
): WorkspaceTaskRecord => ({
  id,
  status: 'done',
  repoPath: repoRef(`cs-workspace:${id}/repos/repo`),
  worktreePath: wsRef(worktree),
  branch: 'aw/task',
  baseBranch: 'main',
  spaceKind: 'remote',
  startedAt: 0,
  finishedAt: 1,
  workspacePruningAt: 1,
  workspacePruneCause: 'gc',
  workspacePrunedAt: null,
  lifecycleEventRevision: 1,
})

test('worktree GC removes only the worktree inside the volume and never closes the parent', async () => {
  const f = harness({ owned: 'running' })
  expect(await f.maintenance.removeWorkspace(task('owned'), [])).toBe(true)
  expect(f.calls).toEqual([
    {
      taskId: 'owned',
      operation: 'workspace-maintenance',
      value: {
        method: 'removeWorkspace',
        args: [
          { ...task('owned'), repoPath: '/work/repos/repo', worktreePath: '/work/worktrees/owned' },
          [],
        ],
      },
    },
  ])
  expect(f.lifecycle).toEqual([])
})

test('a parent without a registration has nothing to remove and is not closed by GC', async () => {
  const f = harness({ gone: 'absent' })
  expect(await f.maintenance.removeWorkspace(task('gone'), [])).toBe(false)
  expect(await f.maintenance.removeIsoContainer(task('gone'), 'gone')).toBe(false)
  expect(f.calls).toEqual([])
  expect(f.lifecycle).toEqual([])
})

test('existence checks answer from the platform state without waking a dormant parent', async () => {
  const f = harness({ dormant: 'dormant', gone: 'gone', absent: 'absent', live: 'running' })
  expect(await f.maintenance.exists('')).toBe(false)
  expect(await f.maintenance.exists(wsRef('cs-workspace:dormant/worktrees/dormant'))).toBe(true)
  expect(await f.maintenance.exists(wsRef('cs-workspace:gone/worktrees/gone'))).toBe(false)
  expect(await f.maintenance.exists(wsRef('cs-workspace:absent/worktrees/absent'))).toBe(false)
  expect(f.calls).toEqual([])
  expect(await f.maintenance.exists(wsRef('cs-workspace:live/worktrees/live'))).toBe(true)
  expect(f.calls).toEqual([
    { taskId: 'live', operation: 'exists', value: { path: '/work/worktrees/live' } },
  ])
  expect(f.lifecycle).toEqual([])
})

test('orphan sweeps visit only running parents', async () => {
  const f = harness({ live: 'running', paused: 'dormant' })
  const found = [{ taskId: 'leaf', path: 'cs-workspace:live/scratch/leaf' }]
  expect<unknown>(await f.maintenance.listScratchDirectories()).toEqual({ found })
  expect<unknown>(await f.maintenance.listWorktreeLeaves()).toEqual({ found })
  expect(await f.maintenance.listIsoTaskIds()).toEqual({ found: ['iso-task'] })
  expect(await f.maintenance.runPartialCloneGc(1, 2)).toEqual({ scanned: 2, removed: 1 })
  expect(new Set(f.calls.map((call) => call.taskId))).toEqual(new Set(['live']))
  // The orphan isolation container is removed from the volume it was seen in.
  expect(await f.maintenance.removeIsoContainer(null, 'iso-task')).toBe(true)
  expect(f.calls.at(-1)).toMatchObject({
    taskId: 'live',
    value: { method: 'removeIsoContainer', args: [null, 'iso-task'] },
  })
  expect(f.lifecycle).toEqual([])
})

test('task deletion cleans repositories in a registered volume and never closes it', async () => {
  const f = harness({ owner: 'running', gone: 'absent' })
  await f.repositories.removeWorktree({
    repoPath: repoRef('cs-workspace:owner/repos/repo'),
    worktreePath: wsRef('cs-workspace:owner/worktrees/child'),
    force: true,
  })
  await f.repositories.deleteSnapshotRefs(repoRef('cs-workspace:owner/repos/repo'), 'child')
  expect(f.calls.map((call) => (call.value as { method: string }).method)).toEqual([
    'removeWorktree',
    'deleteSnapshotRefs',
  ])
  // A volume without a registered parent holds nothing left to clean.
  await f.repositories.removeWorktree({
    repoPath: repoRef('cs-workspace:gone/repos/repo'),
    worktreePath: wsRef('cs-workspace:gone/worktrees/gone'),
    force: true,
  })
  await f.repositories.deleteSnapshotRefs(repoRef('cs-workspace:gone/repos/repo'), 'gone')
  expect(f.calls).toHaveLength(2)
  await expect(
    f.repositories.removeWorktree({
      repoPath: repoRef('cs-workspace:owner/repos/repo'),
      worktreePath: wsRef('cs-workspace:other/worktrees/child'),
      force: true,
    }),
  ).rejects.toThrow('owner-mismatch')
  expect(f.lifecycle).toEqual([])
})

test('RFC-747: a container that does not answer is named by its task, and the others are swept all the same', async () => {
  const f = harness({ away: 'running', live: 'running' }, (taskId, method) => {
    if (taskId === 'away') throw new Error('this container does not answer')
    return answerOf(method)
  })
  const failure = { piece: 'away', code: 'job-failed', message: 'this container does not answer' }
  const found = [{ taskId: 'leaf', path: 'cs-workspace:live/scratch/leaf' }]
  expect<unknown>(await f.maintenance.listScratchDirectories()).toEqual({ found, failure })
  expect<unknown>(await f.maintenance.listWorktreeLeaves()).toEqual({ found, failure })
  expect(await f.maintenance.listIsoTaskIds()).toEqual({ found: ['iso-task'], failure })
  expect(await f.maintenance.runPartialCloneGc(1, 2)).toEqual({ scanned: 2, removed: 1, failure })
})

test('RFC-747: what a container could not do of its own is told with the task it belongs to', async () => {
  const failure = { piece: '/work/iso', code: 'EACCES', message: 'permission denied' }
  const f = harness({ first: 'running', second: 'running' }, (taskId, method) => {
    if (taskId === 'second') return answerOf(method)
    return method === 'runPartialCloneGc'
      ? { scanned: 3, removed: 2, failure }
      : { found: ['of-first'], failure }
  })
  const told = { piece: 'first', code: 'EACCES', message: '/work/iso: permission denied' }
  expect(await f.maintenance.listIsoTaskIds()).toEqual({
    found: ['of-first', 'iso-task'],
    failure: told,
  })
  expect(await f.maintenance.runPartialCloneGc(1, 2)).toEqual({
    scanned: 5,
    removed: 3,
    failure: told,
  })
})

// A container keeps the program it was made with, and a daemon may be older than a container it made later: both read the
// bare list, so it stays the answer as long as there is nothing else to say.
test('RFC-747: a container answers the bare list, and says so when one of its folders cannot be read', async () => {
  const volume = mkdtempSync(join(tmpdir(), 'aw-rfc747-volume-'))
  volumes.push(volume)
  const inside = (method: string) =>
    executeTaskImageWorkspaceOperation(
      'workspace-maintenance',
      { method, args: [] },
      undefined,
      volume,
    )
  const scratch = join(volume, 'scratch', 'leaf')
  mkdirSync(scratch, { recursive: true })
  const iso = join(volume, 'iso')
  writeFileSync(iso, 'a file where the folder should be')
  expect(await inside('listScratchDirectories')).toEqual([{ taskId: 'leaf', path: scratch }])
  expect(await inside('listWorktreeLeaves')).toEqual([])
  expect(await inside('listIsoTaskIds')).toMatchObject({ found: [], failure: { piece: iso } })
})
