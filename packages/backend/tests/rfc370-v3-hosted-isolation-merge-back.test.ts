// RFC-370 v3 — a hosted agent node's isolation snapshot and merge-back cross
// the task-volume command channel as JSON.
//
// WHY THIS FILE EXISTS (regression intent): the first hosted M1 run whose agent
// changed files failed its git wrapper with `merge-back-failed: null is not an
// object (evaluating 'e.length')`. The control plane sent the snapshot's
// optional forced-path list as a positional `undefined`, the JSON command
// request carried it as `null`, and the task image handed that `null` to the
// standalone snapshot, which only treats `undefined` as "no extra paths".
import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeWorkspaceTaskImageOperation } from '@/bootstrap/workspaceTaskImage'
import type { IsolationWorkspace } from '@/modules/source-control/application/ports/isolationWorkspace'
import type { OpenIsolationScene } from '@/modules/source-control/application/ports/isolationExecutions'
import { createHostedIsolationWorkspaces } from '@/modules/source-control/infrastructure/crewstation/isolationWorkspace'
import {
  hostedWorkspaceReference,
  parseHostedWorkspaceReference,
} from '@/modules/source-control/infrastructure/crewstation/workspaceReference'
import type { WorkspaceHelper } from '@/platform/crewstation/workspaceProtocol'
import { runGit } from '@/platform/execution/local/gitProcess'
import { repoRef } from './helpers/workspaceRefs'
import { noOpenIsolationExecutions } from './helpers/isolationExecutions'
import { useScopedEnv } from './helpers/scopedEnv'

const scopedEnv = useScopedEnv()

const volume = mkdtempSync(join(tmpdir(), 'aw-hosted-iso-'))
afterAll(() => rmSync(volume, { recursive: true, force: true }))

const git = async (cwd: string, args: string[]) => {
  const result = await runGit(cwd, args)
  if (result.exitCode !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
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

// The task container mounts the volume at /work and reads each request from a
// JSON file; the outcome comes back as JSON as well.
const helper: WorkspaceHelper = {
  async call<T>(_taskId: string, operation: string, input: unknown): Promise<T> {
    const request = relocate(JSON.parse(JSON.stringify(input)), '/work', volume)
    const result = await executeWorkspaceTaskImageOperation(operation, request, undefined, volume)
    return (
      result === undefined
        ? undefined
        : JSON.parse(JSON.stringify(relocate(result, volume, '/work')))
    ) as T
  },
}

const onVolume = (reference: string) =>
  join(volume, parseHostedWorkspaceReference(reference).relative)

async function canonicalWorkspace(name: string, submodule?: string) {
  const repo = join(volume, 'repos', name)
  mkdirSync(join(repo, 'src'), { recursive: true })
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.name', 'Fixture'])
  await git(repo, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(repo, 'NOTES.md'), '# notes\n')
  writeFileSync(join(repo, 'src', 'greeting.js'), 'export const greeting = (n) => `hi, ${n}`\n')
  await git(repo, ['add', '--', 'NOTES.md', 'src/greeting.js'])
  if (submodule !== undefined) await git(repo, ['submodule', 'add', submodule, 'lib'])
  await git(repo, ['commit', '-m', 'fixture'])
  const worktree = join(volume, 'worktrees', name)
  await git(repo, ['worktree', 'add', '-b', `aw/${name}`, worktree])
  await git(worktree, ['submodule', 'update', '--init'])
  return { repo, worktree }
}

test('an agent change is snapshotted and merged back through the hosted command channel', async () => {
  const { worktree } = await canonicalWorkspace('task')
  const scope = await createHostedIsolationWorkspaces(helper, noOpenIsolationExecutions).bind({
    taskId: 'task',
    repositories: [
      {
        repositoryRef: repoRef(hostedWorkspaceReference('task', '/work/repos/task')),
        workspaceRef: hostedWorkspaceReference('task', '/work/worktrees/task'),
        mount: '',
        baseBranch: 'main',
      },
    ],
  })
  const workspace = await scope.create({ key: 'writer', dbNodeRunId: 'writer' })
  expect(workspace.passthrough).toBe(false)
  const iso = onVolume(workspace.workspaceRef)
  writeFileSync(join(iso, 'NOTES.md'), '# notes\n- hosted run\n')
  writeFileSync(join(iso, 'src', 'farewell.js'), 'export const farewell = (n) => `bye, ${n}`\n')
  expect(readFileSync(join(worktree, 'NOTES.md'), 'utf8')).toBe('# notes\n')

  // The merge-back assembly snapshots without extra forced paths.
  const captured = await scope.snapshot(workspace)
  expect(Object.keys(captured.trees)).toEqual([''])
  const merged = await scope.merge(captured.workspace, captured.trees, undefined, async () => ({
    resolved: false,
  }))
  expect(merged.clean).toBe(true)
  expect(merged.conflicts).toEqual([])
  expect(readFileSync(join(worktree, 'NOTES.md'), 'utf8')).toBe('# notes\n- hosted run\n')
  expect(readFileSync(join(worktree, 'src', 'farewell.js'), 'utf8')).toContain('bye')
  await scope.discard(merged.workspace)
})

// Until 2026-12 a service that stopped removed the workspace under the process it left running, and the next one, asked
// for the run's workspace, reclaimed what lay at the path and made a fresh tree there. The whole path between two
// services is in rfc370-hosted-restart-keeps-agent-work.test.ts; here a submodule goes along.
test('the workspace of a process that goes on is left alone and taken over as it is', async () => {
  const gitConfig = join(volume, 'gitconfig')
  writeFileSync(gitConfig, '[protocol "file"]\n\tallow = always\n')
  scopedEnv.set('GIT_CONFIG_GLOBAL', gitConfig)
  const library = join(volume, 'repos', 'library')
  mkdirSync(library, { recursive: true })
  await git(library, ['init', '-b', 'main'])
  await git(library, ['config', 'user.name', 'Fixture'])
  await git(library, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(library, 'lib.js'), 'export const lib = 1\n')
  await git(library, ['add', '--', 'lib.js'])
  await git(library, ['commit', '-m', 'library'])
  const { worktree } = await canonicalWorkspace('adopted', library)

  let open: OpenIsolationScene | null = null
  let running = false
  const executions = {
    ...noOpenIsolationExecutions,
    openScene: async (taskId: string, nodeRunId: string) =>
      taskId === 'adopted' && nodeRunId === 'writer' ? open : null,
    inUse: async (taskId: string, workspaceRef: string) =>
      running && taskId === 'adopted' && workspaceRef === workspace.workspaceRef,
  }
  const service = () =>
    createHostedIsolationWorkspaces(helper, executions).bind({
      taskId: 'adopted',
      repositories: [
        {
          repositoryRef: repoRef(hostedWorkspaceReference('adopted', '/work/repos/adopted')),
          workspaceRef: hostedWorkspaceReference('adopted', '/work/worktrees/adopted'),
          mount: '',
          baseBranch: 'main',
        },
      ],
    })

  // A file an earlier node handed over; Git ignores it, the run carries it along all the same.
  const forcedContainerPaths = ['out/report.txt']
  const first = await service()
  const { key } = await first.chooseGeneration('writer')
  const workspace: IsolationWorkspace = await first.create({
    key,
    dbNodeRunId: 'writer',
    forcedContainerPaths,
  })
  expect(Object.keys(workspace.repositories[0]!.poolRefs)).toEqual(['lib'])
  const iso = onVolume(workspace.workspaceRef)
  writeFileSync(join(iso, 'NOTES.md'), '# notes\n- before the restart\n')
  writeFileSync(join(iso, 'lib', 'lib.js'), 'export const lib = 2\n')
  running = true
  expect(await first.discard(workspace)).toEqual({ retained: true })
  writeFileSync(join(iso, 'src', 'later.js'), 'export const later = true\n')
  writeFileSync(join(iso, '.gitignore'), 'out/\n')
  mkdirSync(join(iso, 'out'))
  writeFileSync(join(iso, 'out', 'report.txt'), 'revised\n')

  // What the run's row says about the workspace.
  open = {
    workspaceRef: workspace.workspaceRef,
    baseSnapshots: Object.fromEntries(
      workspace.repositories.map((repository) => [repository.mount, repository.baseSnapshot]),
    ),
    submodules: Object.fromEntries(
      workspace.repositories.map((repository) => [
        repository.mount,
        { submoduleBases: repository.submoduleBases, poolRefs: repository.poolRefs },
      ]),
    ),
  }
  const second = await service()
  expect(await second.chooseGeneration('writer')).toEqual({ key, generation: 0, reclaimed: 0 })
  const adopted = await second.create({ key, dbNodeRunId: 'writer', forcedContainerPaths })
  expect(adopted).toMatchObject({
    workspaceRef: workspace.workspaceRef,
    passthrough: false,
    adoptedExecution: true,
  })
  expect(adopted.repositories).toEqual(workspace.repositories)

  running = false
  const captured = await second.snapshot(adopted)
  const merged = await second.merge(captured.workspace, captured.trees, undefined, async () => ({
    resolved: false,
  }))
  expect(merged).toMatchObject({ clean: true, conflicts: [] })
  const inTask = (...path: string[]) => readFileSync(join(worktree, ...path), 'utf8')
  expect(inTask('NOTES.md')).toBe('# notes\n- before the restart\n')
  expect(inTask('src', 'later.js')).toBe('export const later = true\n')
  expect(inTask('lib', 'lib.js')).toBe('export const lib = 2\n')
  expect(inTask('out', 'report.txt')).toBe('revised\n')
  await second.discard(merged.workspace)
  expect(existsSync(iso)).toBe(false)
})

test('the task image reads a forced-path list sent as null as no extra paths', async () => {
  // A control plane released before the fix still sends `[workspace, null, null]`.
  const { repo, worktree } = await canonicalWorkspace('older')
  const binding = {
    taskId: 'older',
    storageRootRef: volume,
    repositories: [{ repositoryRef: repo, workspaceRef: worktree, mount: '', baseBranch: 'main' }],
  }
  const workspace = (await executeWorkspaceTaskImageOperation(
    'isolation',
    { binding, method: 'create', args: [{ key: 'writer', dbNodeRunId: 'writer' }] },
    undefined,
    volume,
  )) as IsolationWorkspace
  writeFileSync(join(workspace.workspaceRef, 'NOTES.md'), '# notes\n- older sender\n')
  const captured = (await executeWorkspaceTaskImageOperation(
    'isolation',
    { binding, method: 'snapshot', args: JSON.parse(JSON.stringify([workspace, null, undefined])) },
    undefined,
    volume,
  )) as { trees: Record<string, string>; workspace: IsolationWorkspace }
  expect(captured.trees['']).toMatch(/^[0-9a-f]{40}$/)
})
