import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { withLocalRepositoryPreparation } from './sourceControlTaskPorts'
// Real repository-group launch fixture shared by the 9956ce39d checkpoint
// regression and the 2026-10-21 single non-root workspace discriminator fix.
import { agentFixture, workflowFixture } from './model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect } from 'bun:test'
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDefinition } from '@agent-workflow/shared'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import {
  composeRepositoryWorkspaceStore,
  createFileWorkspaceUploadContentFactory,
} from '@/modules/source-control/composition'
import { composeRepositoryPreparation } from '@/modules/source-control/composition/repositoryPreparation'
import { createRootTaskLaunchKernel } from '@/modules/task-execution/application/launch/rootTaskLaunch'
import { createTaskRouteWorkspaceParticipant } from '@/modules/task-execution/infrastructure/taskRouteWorkspaceParticipant'
import { rememberVolatileRepoUrl } from '@/modules/source-control/infrastructure/repositoryUrlSealing'
import { createRepoGroup } from '@/modules/source-control/application/repositoryGroups'
import { runGit } from '@/platform/execution/local/gitProcess'
import type { ProviderHarness } from './eachProvider'
import { createEachProviderTaskExecution } from './eachProviderTaskExecution'
import { remoteUrlFor } from './gitHttpRemote'
import { repoGroupNodesFromAttachments } from './repoGroupFixture'
import { createRootTaskLaunchKernelPorts } from '@/modules/task-execution/composition/taskRouteLaunch'
import { TEST_MEMBER_ADMISSION } from './memberAdmission'

export async function workspaceGit(cwd: string, args: string[]): Promise<string> {
  const result = await runGit(cwd, args)
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

const templateRepoState: { promise: Promise<string> | null; dir: string | null } = {
  promise: null,
  dir: null,
}

export function disposeSingleMemberTemplateRepo(): void {
  const dir = templateRepoState.dir
  templateRepoState.dir = null
  templateRepoState.promise = null
  if (dir !== null) rmSync(dir, { recursive: true, force: true })
}

async function getSingleMemberTemplateRepo(): Promise<string> {
  if (templateRepoState.promise === null) {
    templateRepoState.promise = (async () => {
      const dir = mkdtempSync(join(tmpdir(), 'aw-single-member-tpl-'))
      templateRepoState.dir = dir
      await workspaceGit(dir, ['init', '-q', '-b', 'main'])
      await workspaceGit(dir, ['config', 'gc.auto', '0'])
      await workspaceGit(dir, ['config', 'maintenance.auto', 'false'])
      await workspaceGit(dir, ['config', 'user.name', 'iso-regression'])
      await workspaceGit(dir, ['config', 'user.email', 'iso@test.local'])
      writeFileSync(join(dir, 'base.txt'), 'base\n')
      mkdirSync(join(dir, 'src'))
      writeFileSync(join(dir, 'src', 'a.ts'), 'export function value() { return 1 }\n')
      await workspaceGit(dir, ['add', '.'])
      await workspaceGit(dir, [
        '-c',
        'gc.auto=0',
        '-c',
        'maintenance.auto=false',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--no-verify',
        '-qm',
        'base',
      ])
      return dir
    })()
  }
  return templateRepoState.promise
}

export async function singleMemberWorkspaceFixture(
  harness: ProviderHarness,
  options: {
    tmp: string
    appHome: string
    mounts: readonly string[]
    subdir?: string
    directories?: readonly string[]
    cleanup: Array<() => void | Promise<void>>
  },
) {
  const { tmp, appHome, mounts, cleanup } = options
  const db = harness.db
  const userId = ulid(),
    agentId = ulid(),
    workflowId = ulid()
  const { users, cachedRepos } = tablesOf(db)
  await insertOne(db, users, {
    id: userId,
    username: userId,
    displayName: userId,
    gitName: 'iso-regression',
    email: `${userId}@test.local`,
    role: 'admin',
    status: 'active',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await agentFixture(db, { id: agentId, name: agentId, outputs: '["summary"]' })
  const definition: WorkflowDefinition = {
    $schema_version: WORKFLOW_SCHEMA_VERSION,
    inputs: [],
    nodes: [{ id: 'A', kind: 'agent-single', agentId, agentName: agentId }],
    edges: [],
  }
  await workflowFixture(db, {
    id: workflowId,
    name: workflowId,
    definition: JSON.stringify(definition),
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
  })
  const templateRepo = await getSingleMemberTemplateRepo()
  const attachments = []
  for (const [index, mountPath] of mounts.entries()) {
    const repoPath = join(tmp, `src-${index}`)
    cpSync(templateRepo, repoPath, { recursive: true })
    const id = ulid(),
      url = remoteUrlFor(repoPath)
    await insertOne(db, cachedRepos, {
      id,
      urlHash: id,
      urlRedacted: url,
      localPath: repoPath,
      defaultBranch: 'main',
      lastFetchedAt: Date.now(),
      createdAt: Date.now(),
    })
    rememberVolatileRepoUrl(db, id, url)
    attachments.push({
      kind: 'repo' as const,
      cachedRepoId: id,
      mountPath,
      ref: '',
      subdir: options.subdir ?? '',
      readonly: false,
    })
  }
  const group = await createRepoGroup(
    { store: composeRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)) },
    {
      name: ulid(),
      description: '',
      nodes: [
        ...repoGroupNodesFromAttachments(attachments),
        ...(options.directories ?? []).map((path) => ({ path, attachment: null })),
      ],
    },
    null,
  )
  const execution = await createEachProviderTaskExecution(harness, { appHome }, userId)
  cleanup.push(() => execution.shutdown())
  const submitted: string[] = []
  const kernel = createRootTaskLaunchKernel({
    ...createRootTaskLaunchKernelPorts({
      memberAdmission: TEST_MEMBER_ADMISSION,
      workspaceUploads: createFileWorkspaceUploadContentFactory(),
      inputFiles: null,
      db,
    }),
    gitCommitIdentity: execution.identityAccess.getUserGitCommitIdentity,
    workspace: createTaskRouteWorkspaceParticipant({
      db,
      appHome,
      // RFC-710: the harness's lease table (its route workspace and binding share it, as the host does).
      materializingSpaces: execution.materializingSpaces,
      sourceContexts: execution.identityAccess.taskPreparationContext,
      repositoryPreparation: composeRepositoryPreparation(
        withLocalRepositoryPreparation({
          db,
          appHome,
          materializingSpaces: execution.materializingSpaces,
        }),
      ),
    }),
    coordinator: {
      async submit(request) {
        submitted.push(request.taskId)
        return { kind: 'accepted', taskId: request.taskId }
      },
    },
  })
  const task = await kernel.launch({
    actor: execution.actor,
    resourceAuthority: execution.launchResources,
    invoker: { type: 'user', launchKind: 'direct-json' },
    task: { name: 'iso regression', inputs: {}, repoGroupId: group.id },
    subject: {
      subject: { kind: 'workflow' as const, sourceId: workflowId },
      workflowName: workflowId,
      workflowVersion: 1,
      workflowSnapshot: definition,
      builtin: false,
    },
  })
  expect(submitted).toEqual([task.id])
  expect(task.status).toBe('pending')
  expect(task.repoCount).toBe(mounts.length)
  expect(task.repos.map((repo) => repo.mountPath)).toEqual([...mounts])
  expect(task.repos.map((repo) => repo.worktreeDirName)).toEqual([...mounts])
  return { task, definition, execution }
}
