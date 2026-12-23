// RFC-527 — 源代码管理的选择助手、镜像两支与候选 effect（RFC-294 S12 第八步）。
//
// 行为：选择助手只核对、原样交出，缺了或不全就报错；镜像两支的登记方式与手动刷新按 `kind` 分支；本机候选推送打开夹具会话、步骤替身不带；
// 没有作用域时预览要求给出索引；单机排除档案按应用根目录绑定。
// 选项必填：composition 与 bootstrap 里的替身由 rfc521、rfc431 两条守卫管。任务差异、任务修复与上传的选择又变回可选、带一条“没接上”的分支时能过
// 编译，也没有别的守卫或行为用例会说（RFC-735 植入过；差异会悄悄变空），所以由类型在编译期锁住。技能目录的六个内容存储与资源包导出读技能
// 文件的那一个（RFC-525）也一样：少给一个，`infrastructure/` 里的缺省就悄悄读写守护进程本机的磁盘，不管部署选了哪个存储。
import { wsRef } from './helpers/workspaceRefs'
import { bindRepositoryCommitParticipant } from '@/modules/source-control/application/repositoryCommitParticipant'
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { describe, expect, test } from 'bun:test'
import { createRepoImportRealtimeTopic } from '@/modules/source-control/composition'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  selectIsolationWorkspaceFactory,
  selectRepositoryGitWorkspaceFactory,
  selectWorkspaceUploadContentFactory,
} from '@/modules/source-control/public/participants'
import { selectRepositoryWorkspaceReadQueries } from '@/modules/source-control/public/queries'
import {
  bindCandidateDeliveryParticipant,
  bindChangeCandidateParticipant,
  bindConflictMergeParticipant,
  composeCachedRepositoryOperations,
  composeLocalRepositoryMirrors,
  createRepositoryBatchImports,
  composeLocalWorkspaceExcludeProfiles,
  composeRemoteRepositoryMirrors,
  createLocalRepositoryCandidateEffects,
} from '@/modules/source-control/composition'
import type { composeResourcePackageProvider } from '@/modules/resource-catalog/composition/resourcePackageProvider'
import type { SkillCatalogCompositionDependencies } from '@/modules/resource-catalog/composition/skillOperations'
import type { TaskRepairDependencies } from '@/modules/task-execution/application/taskRepair'
import type { taskDiffProjection } from '@/modules/task-execution/application/taskRoutes/taskRouteQueries'
import type {
  applyTaskWorkspaceUploads,
  createTaskLaunchUploads,
} from '@/modules/task-execution/infrastructure/taskWorkspaceUploads'

/** Selections the caller has to give: not one of `K` is optional or `undefined`. */
type Stated<T, K extends keyof T> = undefined extends T[K] ? never : true
type DiffReads = Parameters<typeof taskDiffProjection>[0]
type LaunchUploads = Parameters<typeof createTaskLaunchUploads>[0]
type ApplyUploads = Parameters<typeof applyTaskWorkspaceUploads>[0]
type PackageReads = Parameters<typeof composeResourcePackageProvider>[0]
/** RFC-525: where a skill's files live is the deployment's choice, store by store. */
type SkillStore =
  | 'content'
  | 'versionReader'
  | 'lifecycleContent'
  | 'deletionContent'
  | 'versionContent'
  | 'creationContent'

test('RFC-527 — 任务差异、修复与上传的选择必给，可空的输入文件也要明说（编译期）', () => {
  const diff: Stated<DiffReads, 'workspaceReads'> = true
  const repair: Stated<TaskRepairDependencies, 'workspaceReads'> = true
  const launch: Stated<LaunchUploads, 'workspaceUploads' | 'inputFiles'> = true
  const apply: Stated<ApplyUploads, 'inputFiles'> = true
  // @ts-expect-error 负对照：可选的选择过不了编译
  const control: Stated<{ readonly reads?: object }, 'reads'> = true
  expect([diff, repair, launch, apply, control]).toEqual([true, true, true, true, true])
})

test('RFC-525 — 技能目录的六个内容存储与资源包导出读技能文件的那一个，逐个必给（编译期）', () => {
  const stores: Stated<SkillCatalogCompositionDependencies, SkillStore> = true
  const packages: Stated<PackageReads, 'skillPackageContent'> = true
  // @ts-expect-error 负对照：几个里只要有一个可选，就过不了编译
  const control: Stated<{ readonly a: object; readonly b?: object }, 'a' | 'b'> = true
  expect([stores, packages, control]).toEqual([true, true, true])
})

describe('RFC-527 — 行为', () => {
  test('选择助手只核对、原样交出；缺了或不全就报错', () => {
    const factory = { bind: () => ({}) }
    expect(selectIsolationWorkspaceFactory(factory as never)).toBe(factory as never)
    expect(selectRepositoryGitWorkspaceFactory(factory as never)).toBe(factory as never)
    expect(selectWorkspaceUploadContentFactory(factory as never)).toBe(factory as never)
    const reads = {
      exists: () => false,
      isGitWorkTree: () => false,
      gitDiffSnapshot: () => null,
      worktreeDiff: () => null,
      isolationRoot: () => '',
    }
    expect(selectRepositoryWorkspaceReadQueries(reads as never)).toBe(reads as never)
    const selects: ((selected: never) => unknown)[] = [
      selectIsolationWorkspaceFactory,
      selectRepositoryGitWorkspaceFactory,
      selectWorkspaceUploadContentFactory,
      selectRepositoryWorkspaceReadQueries,
    ]
    for (const select of selects) {
      expect(() => select(undefined as never)).toThrow(TypeError)
      expect(() => select({} as never)).toThrow(TypeError)
    }
    expect(() => bindConflictMergeParticipant({ effects: undefined as never })).toThrow(
      'conflict-merge-workspace-effects-incomplete',
    )
    expect(() => bindChangeCandidateParticipant({ candidateEffects: undefined as never })).toThrow(
      'repository-candidate-effects-incomplete',
    )
    expect(() => bindCandidateDeliveryParticipant({ candidateEffects: {} as never })).toThrow(
      'repository-candidate-effects-incomplete',
    )
  })

  test('镜像两支各自声明登记方式；手动刷新按 kind 分支', async () => {
    const store = {
      runtimeIdentity: {},
      invalidateCachedRepoFacets() {},
      listKnownRepositoryPaths: () => [],
      findCachedRepoById: async () => {
        throw new Error('mirror-cache-store')
      },
    }
    expect(composeLocalRepositoryMirrors({ store: store as never }).registration).toEqual({
      kind: 'mirror-cache',
    })
    const remote = composeRemoteRepositoryMirrors({ store: store as never, remote: {} as never })
    expect(remote.registration.kind).toBe('remote')
    let reads = 0
    const configuration = {
      read: () => {
        reads++
        return {}
      },
    }
    const refreshed = { fetchOk: true, fetchError: null }
    const registered = composeCachedRepositoryOperations({
      work: openApplicationWork(),
      realtime: createRepoImportRealtimeTopic(),
      store: store as never,
      mirrors: {
        registration: {
          kind: 'remote',
          register: async () => ({ cachedRepoId: 'r1', created: true }),
          refresh: async (id: string) => ({ ...refreshed, id }),
        },
      } as never,
      configuration,
      batchImports: createRepositoryBatchImports(),
    })
    expect(await registered.refresh('r1')).toEqual({ ...refreshed, id: 'r1' } as never)
    expect(reads).toBe(0)
    const cached = composeCachedRepositoryOperations({
      work: openApplicationWork(),
      realtime: createRepoImportRealtimeTopic(),
      store: store as never,
      mirrors: { registration: { kind: 'mirror-cache' } } as never,
      configuration,
      batchImports: createRepositoryBatchImports(),
    })
    // The mirror cache reads the clone time limit, then fetches its own clone.
    await expect(cached.refresh('r1')).rejects.toThrow('mirror-cache-store')
    expect(reads).toBe(1)
  })

  test('本机候选 effect 带夹具会话，推送打开它；步骤替身不带', async () => {
    const request = {
      baselineRepoPath: '/baseline',
      commitSha: 'c'.repeat(40),
      remoteUrl: '/srv/remote.git',
      branch: 'feature/x',
      expectedRemoteSha: null,
      expectedTreeOid: 't'.repeat(40),
      baselineSha: 'b'.repeat(40),
    }
    const unavailable = {
      ok: false,
      code: 'publication-transport-unavailable',
      detail: 'a managed publication transport and persisted subject are required',
    }
    const opened: string[] = []
    const withSession = {
      acquire: () => {
        throw new Error('not reached')
      },
      localFixtureSession: (remoteUrl: string) => {
        opened.push(remoteUrl)
        return null
      },
    }
    expect(
      await bindCandidateDeliveryParticipant({ candidateEffects: withSession }).push(request),
    ).toEqual(unavailable as never)
    expect(opened).toEqual(['/srv/remote.git'])
    const stand = {
      acquire: () => {
        throw new Error('not reached')
      },
    }
    expect(
      await bindCandidateDeliveryParticipant({ candidateEffects: stand }).push(request),
    ).toEqual(unavailable as never)
    expect(opened).toEqual(['/srv/remote.git'])

    const calls: string[][] = []
    const local = createLocalRepositoryCandidateEffects({
      runGit: async (repoPath, args) => {
        calls.push([repoPath, ...args])
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })
    expect(typeof local.acquire).toBe('function')
    expect(local.localFixtureSession?.('https://example.invalid/r.git')).toBeNull()
    const session = local.localFixtureSession?.('/srv/remote.git')
    expect(session?.receipt.endpointSource).toBe('local-fixture')
    await session?.runNetwork(wsRef('/baseline'), ['ls-remote', '/srv/remote.git'])
    expect(calls).toEqual([['/baseline', 'ls-remote', '/srv/remote.git']])
  })

  test('没有作用域时提交预览要求给出索引；绑定本身不报错', async () => {
    const unscoped = bindRepositoryCommitParticipant({ repoPath: '/no/such/repository' })
    expect(() => unscoped.preview()).toThrow(
      'Repository commit preview requires a workspace scope or a preview index',
    )
    const given = bindRepositoryCommitParticipant({
      repoPath: '/no/such/repository',
      runGit: async () => ({ stdout: '', stderr: 'no repository', exitCode: 128 }),
      previewIndex: {
        withIndex: async () => {
          throw new Error('preview-index-used')
        },
      },
    })
    const outcome = await Promise.resolve()
      .then(() => given.preview())
      .then(
        () => 'resolved',
        (error: Error) => error.message,
      )
    expect(outcome).not.toContain('requires a workspace scope')
  })

  test('单机排除档案按应用根目录绑定', () => {
    const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc527-exclude-'))
    try {
      const participant = composeLocalWorkspaceExcludeProfiles({ appHome }).bind({
        workspaceRef: wsRef(join(appHome, 'worktree')),
      })
      expect(typeof participant.ensure).toBe('function')
    } finally {
      rmSync(appHome, { recursive: true, force: true })
    }
  })
})
