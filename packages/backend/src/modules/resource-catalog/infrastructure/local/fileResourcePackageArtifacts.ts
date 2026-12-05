import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { currentFileSkillReference, readFileSkillReference } from './fileSkillReferences'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import {
  BundlePluginPayloadSchema,
  BundleSkillPayloadSchema,
  isProtectedSkillMainFile,
} from '@agent-workflow/shared'
import { renderResourcePackageSkillMarkdown as skillMarkdown } from '../resourcePackageSkillDocument'
import { eq } from 'drizzle-orm'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { resourcePackageSkillRecoveryDisposition } from '../../domain/resourcePackageSkillRecovery'

import { ValidationError } from '@/platform/errors/domainErrors'
import { safeJoin } from '@/platform/workspace/local/safePath'
import { assertRegularDirectory, SKILL_MAIN } from '../packageSkillTree'
import {
  cleanupOpDirs,
  opCandidateDir,
  opStagedDir,
  restoreFromBackup,
  swapInStaged,
} from '../legacy/skillFsPublish'
import { hashRegularFileTree } from '../legacy/skillHash'
import { skillBootAvailabilityOf } from '../legacy/skillBootVerify'
import {
  skillFilesAbs,
  skillFilesRel,
  skillVersionAbs,
  skillVersionRelPath,
} from '../legacy/skillIdentityPaths'
import type {
  ResourcePackageArtifactReceipt,
  ResourcePackageArtifactContext,
  ResourcePackagePluginArtifact,
  ResourcePackagePluginArtifactOwner,
  ResourcePackageSkillArtifact,
  ResourcePackageSkillArtifactOwner,
} from '../../application/package/artifactOwners'
import type { SkillPackageMutation } from '../../application/package/preparedMutations'

function pathInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function assertPathInside(root: string, target: string, code: string): void {
  if (pathInside(root, target)) return
  throw new ValidationError(code, 'resource package filesystem path escaped its managed root')
}

function copyRegularTree(source: string, target: string): void {
  assertRegularDirectory(source, 'resource-package-skill-tree-invalid')
  mkdirSync(target, { recursive: true, mode: 0o700 })
  for (const entry of readdirSync(source, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const sourcePath = join(source, entry.name)
    const targetPath = join(target, entry.name)
    const stat = lstatSync(sourcePath)
    if (stat.isSymbolicLink()) {
      throw new ValidationError(
        'resource-package-skill-tree-invalid',
        `skill tree contains a symbolic link: ${sourcePath}`,
      )
    }
    if (stat.isDirectory()) {
      copyRegularTree(sourcePath, targetPath)
      continue
    }
    if (!stat.isFile()) {
      throw new ValidationError(
        'resource-package-skill-tree-invalid',
        `skill tree contains a non-regular entry: ${sourcePath}`,
      )
    }
    writeFileSync(targetPath, readFileSync(sourcePath), { mode: 0o600 })
  }
}

function writeSkillTree(
  root: string,
  mutation: SkillPackageMutation,
  readSkillFile: (ref: string) => Uint8Array,
): void {
  const payload = BundleSkillPayloadSchema.parse(mutation.payload)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  // RFC-401 T5：当前版本的 SKILL.md 与新内容解析等价时保留原字节（design §2.3）。
  const main = join(root, SKILL_MAIN)
  const previous = existsSync(main) ? readFileSync(main, 'utf8') : null
  writeFileSync(main, skillMarkdown(payload, previous), { mode: 0o600 })
  for (const file of payload.files) {
    if (isProtectedSkillMainFile(file.path)) {
      throw new ValidationError(
        'package-invalid',
        'a resource package skill file cannot replace its generated SKILL.md',
      )
    }
    const absolute = safeJoin(root, file.path)
    mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 })
    writeFileSync(absolute, readSkillFile(file.ref), { mode: 0o600 })
  }
}

function candidateVersionDirectory(
  appHome: string,
  skillId: string,
  version: number,
  operationId: string,
): string {
  return opCandidateDir(skillVersionAbs(appHome, skillId, version), operationId)
}

interface SkillPlanState {
  readonly artifact: ResourcePackageSkillArtifact
  readonly version: number
  readonly liveDirectory: string
  readonly versionDirectory: string
  readonly candidateDirectory: string
  publication?: Readonly<{
    managedPath: string
    filesPath: string
    contentHash: string
  }>
  finalized: boolean
}

function contextPlans<T>(
  plans: WeakMap<ResourcePackageArtifactContext, Map<string, T>>,
  context: ResourcePackageArtifactContext,
): Map<string, T> {
  const existing = plans.get(context)
  if (existing !== undefined) return existing
  const created = new Map<string, T>()
  plans.set(context, created)
  return created
}

function verifyReceiptArtifact(
  receipt: ResourcePackageArtifactReceipt,
  artifact: ResourcePackageSkillArtifact | ResourcePackagePluginArtifact,
): void {
  if (receipt.applied.some((entry) => entry.operationId === artifact.operationId)) return
  throw new Error(`resource-package-artifact-receipt-missing:${artifact.operationId}`)
}

function publishImmutableVersion(state: SkillPlanState): void {
  const publication = state.publication
  if (publication === undefined) throw new Error('resource-package-skill-publication-missing')
  if (existsSync(state.versionDirectory)) {
    if (hashRegularFileTree(state.versionDirectory) !== publication.contentHash) {
      throw new Error('resource-package-skill-version-collision')
    }
    rmSync(state.candidateDirectory, { recursive: true, force: true })
    return
  }
  if (!existsSync(state.candidateDirectory)) {
    throw new Error('resource-package-skill-version-candidate-missing')
  }
  mkdirSync(dirname(state.versionDirectory), { recursive: true, mode: 0o700 })
  renameSync(state.candidateDirectory, state.versionDirectory)
}

function finalizeSkillPlan(db: PersistenceDb, state: SkillPlanState): void {
  if (state.finalized) return
  const publication = state.publication
  if (publication === undefined) throw new Error('resource-package-skill-publication-missing')
  publishImmutableVersion(state)
  swapInStaged(state.liveDirectory, state.artifact.operationId)
  if (hashRegularFileTree(state.liveDirectory) !== publication.contentHash) {
    throw new Error('resource-package-skill-live-hash-mismatch')
  }
  cleanupOpDirs(state.liveDirectory, state.artifact.operationId)
  // RFC-170 §invariant④ —— 刚刚**在本进程里**把内容发布到位并逐字节校验过的快照，就是
  // 「这一 boot 验过」的定义（RFC-652 起是会话实例的 `markVerified`；原 `markSkillBootVerified` 的文档原话：a just-written /
  // freshly-verified managed snapshot is available immediately）。不打这个标记，行虽然
  // 落库了，但每一个读面（列表 / 详情 / 运行时注入）都会把它当成「本 boot 未复核」而
  // 隐藏，直到下次重启——用户看到的是「导入成功了，但技能不见了」。
  //
  // RFC-359（两台 apply 引擎合一）实测出来的缺陷：legacy SQLite 那条路径经
  // `commitSkillVersion` 顺带打了标记（`legacy/skillVersion.ts:269`），这台引擎自己写
  // 版本行、于是一直漏打。也就是说**PostgreSQL 部署上导入的技能一直到重启才可见**，
  // 而那一侧没有任何 e2e 打到过。合一把这条路径搬到 SQLite 上，`config-package-import`
  // 的 e2e 当场把它照出来。恢复路径上的同一标记早就在（`postgresqlResourcePackageMaintenance.ts`
  // 与 `sqliteResourcePackageMaintenance.ts` 的 roll-forward 各一处）。
  // 2026-10-22 RFC-395 II-a A6：旧 SQLite 格式恢复现迁至 resourcePackageLegacyRecovery.ts，两个 provider 共用。
  skillBootAvailabilityOf(db).markVerified(state.artifact.skillId)
  state.finalized = true
}

/**
 * Filesystem owner for package skill mutations shared by both providers. It stages both the
 * live tree and an immutable version candidate before the database transaction,
 * then performs only idempotent rename/verification work after commit.
 */
export function createFileResourcePackageSkillArtifactOwner(input: {
  readonly db: PersistenceDb
  readonly appHome: string
}): ResourcePackageSkillArtifactOwner {
  const plans = new WeakMap<ResourcePackageArtifactContext, Map<string, SkillPlanState>>()

  const plan = (
    context: ResourcePackageArtifactContext,
    mutation: SkillPackageMutation,
    skillId: string,
    version: number,
    artifact: ResourcePackageSkillArtifact,
    copyCurrent: boolean,
  ) => {
    BundleSkillPayloadSchema.parse(mutation.payload)
    const liveDirectory = skillFilesAbs(input.appHome, skillId)
    const versionDirectory = skillVersionAbs(input.appHome, skillId, version)
    const candidateDirectory = candidateVersionDirectory(
      input.appHome,
      skillId,
      version,
      mutation.opId,
    )
    assertPathInside(input.appHome, liveDirectory, 'resource-package-skill-path-invalid')
    assertPathInside(input.appHome, versionDirectory, 'resource-package-skill-path-invalid')
    const state: SkillPlanState = {
      artifact,
      version,
      liveDirectory,
      versionDirectory,
      candidateDirectory,
      finalized: false,
    }
    const byOperation = contextPlans(plans, context)
    if (byOperation.has(mutation.opId)) {
      throw new Error(`resource-package-skill-operation-duplicate:${mutation.opId}`)
    }
    byOperation.set(mutation.opId, state)
    return Object.freeze({
      artifact,
      async stage() {
        if (state.publication !== undefined) {
          throw new Error('resource-package-skill-already-staged')
        }
        const readSkillFile = context.readSkillFile
        if (readSkillFile === undefined) {
          throw new Error('resource-package-skill-file-reader-missing')
        }
        const stagingDirectory = opStagedDir(liveDirectory, mutation.opId)
        rmSync(stagingDirectory, { recursive: true, force: true })
        rmSync(candidateDirectory, { recursive: true, force: true })
        try {
          mkdirSync(stagingDirectory, { recursive: true, mode: 0o700 })
          if (copyCurrent) {
            const ref = await currentFileSkillReference(input.appHome, input.db, {
              id: skillId,
              name: skillId,
              contentVersion: version - 1,
            })
            const source = await readFileSkillReference(input.appHome, input.db, ref)
            if (source === null) throw new Error('resource-package-skill-source-tree-missing')
            for (const file of source.files) {
              const target = safeJoin(stagingDirectory, file.path)
              mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
              writeFileSync(target, file.bytes, { mode: 0o600 })
            }
          }
          writeSkillTree(stagingDirectory, mutation, readSkillFile)
          copyRegularTree(stagingDirectory, candidateDirectory)
          const contentHash = hashRegularFileTree(candidateDirectory)
          state.publication = Object.freeze({
            managedPath: skillFilesRel(skillId),
            filesPath: skillVersionRelPath(skillId, version),
            contentHash,
            contentKind: 'local-file',
          })
          return state.publication
        } catch (error) {
          rmSync(stagingDirectory, { recursive: true, force: true })
          rmSync(candidateDirectory, { recursive: true, force: true })
          throw error
        }
      },
    })
  }

  /**
   * RFC-401 T5：已提交的 apply 不一定写下了这一版——内容不变的更新不推进版本（design §10.2）。按账面判定：当前代际才发布，
   * 否则（技能已删、已被后来的版本取代、或这一版没有写入）只清掉本次暂存。
   */
  async function finalizeCommittedSkillPlan(state: SkillPlanState): Promise<void> {
    if (state.finalized) return
    const { skills } = tablesOf(input.db)
    const current = (
      await input.db
        .select({ contentVersion: skills.contentVersion })
        .from(skills)
        .where(eq(skills.id, state.artifact.skillId))
        .limit(1)
    )[0]
    const disposition = resourcePackageSkillRecoveryDisposition({
      currentContentVersion: current?.contentVersion ?? null,
      artifactVersion: state.version,
    })
    if (disposition === 'roll-forward-current') {
      finalizeSkillPlan(input.db, state)
      return
    }
    cleanupOpDirs(state.liveDirectory, state.artifact.operationId)
    rmSync(state.candidateDirectory, { recursive: true, force: true })
    state.finalized = true
  }

  const owner: ResourcePackageSkillArtifactOwner = {
    planCreate(context, request) {
      const liveDirectory = skillFilesAbs(input.appHome, request.skillId)
      return plan(
        context,
        request.mutation,
        request.skillId,
        1,
        Object.freeze({
          kind: 'skill-stage',
          operationId: request.mutation.opId,
          skillId: request.skillId,
          stagingDirectory: opStagedDir(liveDirectory, request.mutation.opId),
          targetDirectory: liveDirectory,
        }),
        false,
      )
    },
    planUpdate(context, request) {
      const liveDirectory = skillFilesAbs(input.appHome, request.skillId)
      return plan(
        context,
        request.mutation,
        request.skillId,
        request.version,
        Object.freeze({
          kind: 'skill-version-stage',
          operationId: request.mutation.opId,
          skillId: request.skillId,
          publishId: request.publishId,
          version: request.version,
          stagingDirectory: opStagedDir(liveDirectory, request.mutation.opId),
          versionDirectory: skillVersionAbs(input.appHome, request.skillId, request.version),
        }),
        true,
      )
    },
    async compensate(context, request) {
      const state = plans.get(context)?.get(request.artifact.operationId)
      if (state === undefined) {
        throw new Error(`resource-package-skill-plan-missing:${request.artifact.operationId}`)
      }
      if (request.databaseCommitted) {
        await finalizeCommittedSkillPlan(state)
        return
      }
      restoreFromBackup(state.liveDirectory, request.artifact.operationId)
      cleanupOpDirs(state.liveDirectory, request.artifact.operationId)
      rmSync(state.candidateDirectory, { recursive: true, force: true })
      // 补偿把 live 目录换回了提交前的内容：这一 boot 的「已复核」判定必须跟着回退，
      // 否则一个内容已经被换掉的技能会继续被当成验过的（legacy 那条路径的同一条：
      // `legacyResourcePackageMutationParticipants.ts` 的补偿段）。
      skillBootAvailabilityOf(input.db).unmarkVerified(request.artifact.skillId)
      plans.get(context)?.delete(request.artifact.operationId)
    },
    async rollForward(context, request) {
      verifyReceiptArtifact(request.receipt, request.artifact)
      const state = plans.get(context)?.get(request.artifact.operationId)
      if (state === undefined) {
        throw new Error(`resource-package-skill-plan-missing:${request.artifact.operationId}`)
      }
      await finalizeCommittedSkillPlan(state)
    },
    async afterCommitted(context) {
      const outstanding = [...(plans.get(context)?.values() ?? [])].filter(
        (state) => !state.finalized,
      )
      if (outstanding.length > 0) {
        throw new Error('resource-package-skill-roll-forward-incomplete')
      }
      plans.delete(context)
    },
  }
  return Object.freeze(owner)
}

export interface FileResourcePackagePluginInstallResult {
  readonly cachedPath: string
  readonly resolvedVersion: string | null
  readonly sourceKind: 'file' | 'npm' | 'git'
  readonly generationDirectory: string | null
}

export interface FileResourcePackagePluginInstaller {
  plannedGenerationDirectory(input: {
    readonly pluginId: string
    readonly spec: string
    readonly generationId: string
    readonly pluginsDir: string
  }): string | null
  install(input: {
    readonly pluginId: string
    readonly spec: string
    readonly generationId: string
    readonly pluginsDir: string
  }): Promise<FileResourcePackagePluginInstallResult>
}

interface PluginPlanState {
  readonly artifact: ResourcePackagePluginArtifact
  readonly spec: string
  readonly managedGeneration: boolean
  publication?: FileResourcePackagePluginInstallResult
  finalized: boolean
}

/** Record-before-act file plugin generation owner for the shared package writer. */
export function createFileResourcePackagePluginArtifactOwner(input: {
  readonly pluginsDir: string
  readonly installer: FileResourcePackagePluginInstaller
}): ResourcePackagePluginArtifactOwner {
  const plans = new WeakMap<ResourcePackageArtifactContext, Map<string, PluginPlanState>>()
  const owner: ResourcePackagePluginArtifactOwner = {
    planInstall(context, request) {
      const payload = BundlePluginPayloadSchema.parse(request.mutation.payload)
      const planned = input.installer.plannedGenerationDirectory({
        pluginId: request.pluginId,
        spec: payload.spec,
        generationId: request.generationId,
        pluginsDir: input.pluginsDir,
      })
      const artifactDirectory =
        planned ??
        join(input.pluginsDir, request.pluginId, 'external-references', request.generationId)
      assertPathInside(
        input.pluginsDir,
        artifactDirectory,
        'resource-package-plugin-generation-path-invalid',
      )
      const artifact = Object.freeze({
        kind: 'plugin-install' as const,
        operationId: request.mutation.opId,
        pluginId: request.pluginId,
        generationId: request.generationId,
        generationDirectory: artifactDirectory,
      })
      const state: PluginPlanState = {
        artifact,
        spec: payload.spec,
        managedGeneration: planned !== null,
        finalized: false,
      }
      const byOperation = contextPlans(plans, context)
      if (byOperation.has(request.mutation.opId)) {
        throw new Error(`resource-package-plugin-operation-duplicate:${request.mutation.opId}`)
      }
      byOperation.set(request.mutation.opId, state)
      return Object.freeze({
        artifact,
        async install() {
          if (state.publication !== undefined) {
            throw new Error('resource-package-plugin-already-installed')
          }
          const installed = await input.installer.install({
            pluginId: request.pluginId,
            spec: payload.spec,
            generationId: request.generationId,
            pluginsDir: input.pluginsDir,
          })
          if (
            state.managedGeneration &&
            installed.generationDirectory !== artifact.generationDirectory
          ) {
            if (installed.generationDirectory !== null) {
              assertPathInside(
                input.pluginsDir,
                installed.generationDirectory,
                'resource-package-plugin-generation-path-invalid',
              )
              rmSync(installed.generationDirectory, { recursive: true, force: true })
            }
            throw new Error('resource-package-plugin-generation-mismatch')
          }
          if (!state.managedGeneration && installed.generationDirectory !== null) {
            throw new Error('resource-package-plugin-external-generation-mismatch')
          }
          state.publication = installed
          return Object.freeze({
            sourceKind: installed.sourceKind,
            cachedPath: installed.cachedPath,
            resolvedVersion: installed.resolvedVersion,
          })
        },
      })
    },
    async compensate(context, request) {
      const state = plans.get(context)?.get(request.artifact.operationId)
      if (state === undefined) {
        throw new Error(`resource-package-plugin-plan-missing:${request.artifact.operationId}`)
      }
      if (request.databaseCommitted) {
        const publication = state.publication
        if (publication === undefined || !existsSync(publication.cachedPath)) {
          throw new Error('resource-package-plugin-publication-missing')
        }
        state.finalized = true
        return
      }
      if (state.managedGeneration) {
        rmSync(request.artifact.generationDirectory, { recursive: true, force: true })
      }
      plans.get(context)?.delete(request.artifact.operationId)
    },
    async rollForward(context, request) {
      verifyReceiptArtifact(request.receipt, request.artifact)
      const state = plans.get(context)?.get(request.artifact.operationId)
      const publication = state?.publication
      if (state === undefined || publication === undefined) {
        throw new Error(`resource-package-plugin-plan-missing:${request.artifact.operationId}`)
      }
      if (!existsSync(publication.cachedPath)) {
        throw new Error('resource-package-plugin-publication-missing')
      }
      state.finalized = true
    },
    async afterCommitted(context) {
      const outstanding = [...(plans.get(context)?.values() ?? [])].filter(
        (state) => !state.finalized,
      )
      if (outstanding.length > 0) {
        throw new Error('resource-package-plugin-roll-forward-incomplete')
      }
      plans.delete(context)
    },
  }
  return Object.freeze(owner)
}
