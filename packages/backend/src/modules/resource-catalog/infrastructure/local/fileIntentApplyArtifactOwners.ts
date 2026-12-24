import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { currentFileSkillReference, readFileSkillReference } from './fileSkillReferences'
// RFC-355 T6（RFC-294 W4-E4a）—— 本文件自 `modules/intent/infrastructure/` 迁来。
//
// **它实现的是 resource-catalog 的端口（`intentApplyResourcePorts`），
// 用的是 resource-catalog 自己的技能文件机制**（`skillFsPublish` / `skillHash` /
// `skillIdentityPaths`）与插件安装器——从头到尾是 RC 的能力，只是此前住在 intent 里。
//
// 对照 SQLite 路径就一目了然：同一件事（建/改技能版本的暂存与发布、插件生成目录与安装）
// 在 SQLite 上由 RC 自己的 `legacyIntentApplyResourceParticipants` 提供并注入，
// 只有 PostgreSQL 路径把它在 intent 里重写了一遍，并因此深取 RC 的内部实现
// ——RFC-317 R2 禁止的跨 context 内部 import，30 条里有 13 条出自这一个文件。
//
// 迁位后这些 import 变成 RC 的**同 context 内部引用**，合法且不再需要任何豁免。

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
import { dirname, join } from 'node:path'
import type { IntentSkillPayload } from '@agent-workflow/shared'
import { renderResourcePackageSkillMarkdown as skillMarkdown } from '../resourcePackageSkillDocument'

import type {
  IntentPluginArtifactOwner,
  IntentPluginPublication,
  IntentSkillArtifactOwner,
  IntentSkillPublication,
} from '../../application/intent/artifactOwners'
import { cleanupOpDirs, opCandidateDir, opStagedDir, swapInStaged } from './skillTreePublish'
import { hashRegularFileTree } from './skillTreeHash'
import { skillFilesRel, skillVersionRelPath } from '../../../../platform/content/locations/skill'
import { skillFilesAbs, skillVersionAbs } from './skillPaths'
import { installPlugin, plannedGenerationDir } from './filePluginInstallation'
import { safeJoin } from '@/platform/workspace/local/safePath'

function copyRegularTree(source: string, target: string): void {
  const sourceStat = lstatSync(source)
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    throw new Error('intent-skill-source-tree-invalid')
  }
  mkdirSync(target, { recursive: true, mode: 0o700 })
  for (const entry of readdirSync(source, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    const sourcePath = join(source, entry.name)
    const targetPath = join(target, entry.name)
    const stat = lstatSync(sourcePath)
    if (stat.isSymbolicLink()) throw new Error('intent-skill-source-tree-symlink')
    if (stat.isDirectory()) {
      copyRegularTree(sourcePath, targetPath)
      continue
    }
    if (!stat.isFile()) throw new Error('intent-skill-source-tree-entry-invalid')
    writeFileSync(targetPath, readFileSync(sourcePath), { mode: 0o600 })
  }
}

function writeSkillTree(root: string, payload: IntentSkillPayload): void {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  // RFC-401 T5：当前版本的 SKILL.md 与新内容解析等价时保留原字节（design §2.3）。
  const main = join(root, 'SKILL.md')
  const previous = existsSync(main) ? readFileSync(main, 'utf8') : null
  writeFileSync(main, skillMarkdown(payload, previous), { mode: 0o600 })
  for (const file of payload.files) {
    const target = safeJoin(root, file.path)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    writeFileSync(target, file.content, { mode: 0o600 })
  }
}

interface SkillStageState {
  readonly liveDirectory: string
  readonly versionDirectory: string
  readonly stagingDirectory: string
  readonly candidateDirectory: string
  readonly operationId: string
  staged: IntentSkillPublication<PersistenceTx> | null
  published: boolean
}

function publishSkillStage(state: SkillStageState): void {
  if (state.published) return
  const staged = state.staged
  if (staged === null) throw new Error('intent-skill-stage-missing')
  if (existsSync(state.versionDirectory)) {
    if (hashRegularFileTree(state.versionDirectory) !== staged.contentHash) {
      throw new Error('intent-skill-version-hash-collision')
    }
    rmSync(state.candidateDirectory, { recursive: true, force: true })
  } else {
    if (!existsSync(state.candidateDirectory)) {
      throw new Error('intent-skill-version-candidate-missing')
    }
    mkdirSync(dirname(state.versionDirectory), { recursive: true, mode: 0o700 })
    renameSync(state.candidateDirectory, state.versionDirectory)
  }
  swapInStaged(state.liveDirectory, state.operationId)
  if (hashRegularFileTree(state.liveDirectory) !== staged.contentHash) {
    throw new Error('intent-skill-live-hash-mismatch')
  }
  cleanupOpDirs(state.liveDirectory, state.operationId)
  state.published = true
}

function createSkillStage(input: {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly skillId: string
  readonly operationId: string
  readonly version: number
  readonly payload: IntentSkillPayload
  readonly copyCurrent: boolean
}): Awaited<ReturnType<IntentSkillArtifactOwner<PersistenceTx>['planCreate']>> {
  const liveDirectory = skillFilesAbs(input.appHome, input.skillId)
  const versionDirectory = skillVersionAbs(input.appHome, input.skillId, input.version)
  const stagingDirectory = opStagedDir(liveDirectory, input.operationId)
  const candidateDirectory = opCandidateDir(versionDirectory, input.operationId)
  const artifact =
    input.version === 1
      ? Object.freeze({
          kind: 'skill-stage' as const,
          skillId: input.skillId,
          operationId: input.operationId,
          stagingDirectory,
        })
      : Object.freeze({
          kind: 'skill-version-stage' as const,
          skillId: input.skillId,
          operationId: input.operationId,
          version: input.version,
          stagingDirectory,
          versionDirectory,
        })
  const state: SkillStageState = {
    liveDirectory,
    versionDirectory,
    stagingDirectory,
    candidateDirectory,
    operationId: input.operationId,
    staged: null,
    published: false,
  }
  return Object.freeze({
    artifact,
    async stage() {
      if (state.staged !== null) throw new Error('intent-skill-already-staged')
      rmSync(stagingDirectory, { recursive: true, force: true })
      rmSync(candidateDirectory, { recursive: true, force: true })
      try {
        mkdirSync(stagingDirectory, { recursive: true, mode: 0o700 })
        if (input.copyCurrent) {
          const ref = await currentFileSkillReference(input.appHome, input.db, {
            id: input.skillId,
            name: input.skillId,
            contentVersion: input.version - 1,
          })
          const source = await readFileSkillReference(input.appHome, input.db, ref)
          if (source === null) throw new Error('intent-skill-source-tree-missing')
          for (const file of source.files) {
            const target = safeJoin(stagingDirectory, file.path)
            mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
            writeFileSync(target, file.bytes, { mode: 0o600 })
          }
        }
        writeSkillTree(stagingDirectory, input.payload)
        copyRegularTree(stagingDirectory, candidateDirectory)
        const contentHash = hashRegularFileTree(candidateDirectory)
        const result: IntentSkillPublication<PersistenceTx> = Object.freeze({
          managedPath: skillFilesRel(input.skillId),
          filesPath: skillVersionRelPath(input.skillId, input.version),
          contentHash,
          contentKind: 'local-file',
          async commitInTransaction() {
            if (
              !existsSync(candidateDirectory) ||
              hashRegularFileTree(candidateDirectory) !== contentHash
            ) {
              throw new Error('intent-skill-transaction-candidate-mismatch')
            }
          },
        })
        state.staged = result
        return result
      } catch (error) {
        cleanupOpDirs(liveDirectory, input.operationId)
        rmSync(candidateDirectory, { recursive: true, force: true })
        throw error
      }
    },
    async compensate() {
      cleanupOpDirs(liveDirectory, input.operationId)
      rmSync(candidateDirectory, { recursive: true, force: true })
    },
    async rollForward() {
      publishSkillStage(state)
    },
    async complete() {
      publishSkillStage(state)
    },
  })
}

/** File content owner used by the shared Intent resource session. */
export function createFileIntentSkillArtifactOwner(input: {
  readonly db: PersistenceDb
  readonly appHome: string
}): IntentSkillArtifactOwner<PersistenceTx> {
  const lifecycle: IntentSkillArtifactOwner<PersistenceTx> = {
    async planCreate(request) {
      return createSkillStage({
        db: input.db,
        appHome: input.appHome,
        skillId: request.skillId,
        operationId: request.operationId,
        version: 1,
        payload: request.payload,
        copyCurrent: false,
      })
    },
    async planUpdate(request) {
      return createSkillStage({
        db: input.db,
        appHome: input.appHome,
        skillId: request.current.id,
        operationId: request.operationId,
        version: request.current.contentVersion + 1,
        payload: request.payload,
        copyCurrent: true,
      })
    },
  }
  return Object.freeze(lifecycle)
}

/** File plugin-generation owner used by the shared Intent resource session. */
export function createFileIntentPluginArtifactOwner(input: {
  readonly pluginsDir: string
}): IntentPluginArtifactOwner {
  const lifecycle: IntentPluginArtifactOwner = {
    async planInstall(request) {
      const generationId = request.operationId
      const managedDirectory = plannedGenerationDir(
        request.pluginId,
        request.spec,
        generationId,
        input.pluginsDir,
      )
      const generationDir =
        managedDirectory ??
        join(input.pluginsDir, request.pluginId, 'external-references', generationId)
      let installed: IntentPluginPublication | null = null
      return Object.freeze({
        artifact: Object.freeze({
          kind: 'plugin-install' as const,
          pluginId: request.pluginId,
          generationId,
          generationDir,
        }),
        async stage() {
          if (installed !== null) throw new Error('intent-plugin-already-staged')
          const result = await installPlugin(request.pluginId, request.spec, {
            generationId,
            pluginsDir: input.pluginsDir,
          })
          if (managedDirectory !== null && result.generationDir !== managedDirectory) {
            if (result.generationDir !== null) {
              rmSync(result.generationDir, { recursive: true, force: true })
            }
            throw new Error('intent-plugin-generation-mismatch')
          }
          installed = Object.freeze({
            sourceKind: result.sourceKind,
            cachedPath: result.cachedPath,
            resolvedVersion: result.resolvedVersion,
          })
          return installed
        },
        async compensate() {
          if (managedDirectory !== null) {
            rmSync(managedDirectory, { recursive: true, force: true })
          }
        },
        async rollForward() {
          if (installed === null || !existsSync(installed.cachedPath)) {
            throw new Error('intent-plugin-publication-missing')
          }
        },
        async complete() {
          if (installed === null || !existsSync(installed.cachedPath)) {
            throw new Error('intent-plugin-publication-missing')
          }
        },
      })
    },
  }
  return Object.freeze(lifecycle)
}
