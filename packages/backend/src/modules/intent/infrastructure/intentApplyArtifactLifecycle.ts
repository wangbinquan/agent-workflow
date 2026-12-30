import { decodeCurrentIntentArtifact } from './intentApplyCurrentCodec'
export { decodeIntentApplyRecoveryArtifacts } from './intentApplyArtifactCodec'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { SkillContentLocationQuery } from '@/platform/content/contentStore'
import type { ContentRef } from '@/platform/content/contentRef'
import type { IntentArtifactContentPort } from '../application/ports/intentArtifactContent'
import type { IntentPluginCachedPaths } from '../application/ports/intentPluginCachedPaths'
import { createFileIntentArtifactContent } from './local/fileIntentArtifactContent'
import type { IntentApplyArtifact } from '@/modules/resource-catalog/public/types'
import type {
  LegacyIntentSkillArtifactCompat,
  SkillArtifactCompensation,
} from '../application/ports/skillArtifactCompensation'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { IntentJournalArtifact } from '../domain/journalArtifacts'
import { INTENT_APPLY_DIAGNOSTICS } from '../application/journalConvergence'
import type { Logger } from '@/platform/logging/logger'
import type { IntentApplyArtifactLifecycle, IntentApplyRecoveryArtifact } from './intentApplyEngine'

function referencePath(ref: ContentRef, skillId: string, version: number | null): string {
  if (
    ref.kind === 'local-file' &&
    ref.location.codec === 'skill-path' &&
    typeof ref.location.value === 'string'
  )
    return ref.location.value
  if (ref.kind === 'database-bytes' && ref.location.codec === 'skill-tree') {
    const location = ref.location.value as { skillId?: unknown; tree?: unknown }
    const tree = version === null ? 'live' : `version:${version}`
    if (location?.skillId === skillId && location.tree === tree)
      return version === null
        ? `skills/${skillId}/files`
        : `skills/${skillId}/versions/v${version}/files`
  }
  throw new Error('intent-apply-skill-reference-invalid')
}

function operationArtifact(
  artifact: Exclude<IntentApplyArtifact, { kind: 'plugin-install' }>,
): IntentJournalArtifact | null {
  const recovery = artifact.recovery
  if (artifact.kind === 'skill-stage' && recovery?.kind === 'create')
    return {
      kind: 'skill-stage',
      skillId: artifact.skillId,
      opId: recovery.operationId,
      skillDir: recovery.rootDirectory,
    }
  if (artifact.kind === 'skill-version-stage' && recovery?.kind === 'version')
    return {
      kind: 'skill-version-stage',
      staged: {
        skillId: artifact.skillId,
        skillName: recovery.skillName,
        opId: recovery.operationId,
        publishId: recovery.publishId,
        newVersion: artifact.version,
        newHash: recovery.contentHash,
        filesDir: recovery.liveDirectory,
        versionDir: artifact.versionDirectory,
        stagingDir: artifact.stagingDirectory,
        noop: null,
      },
    }
  return null
}

interface IntentArtifactLifecycleBaseDependencies {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly pluginsDir: string
  readonly skillContentLocations: SkillContentLocationQuery
  /** RFC-666: Resource Catalog's plugin cached-path read (it owns `plugins`), on the lifecycle's handle. */
  readonly pluginCachedPaths: IntentPluginCachedPaths
  readonly legacySkillArtifacts?: LegacyIntentSkillArtifactCompat
}
type IntentArtifactLifecycleDependencies = IntentArtifactLifecycleBaseDependencies &
  (
    | {
        readonly content: IntentArtifactContentPort
        readonly skillArtifacts?: SkillArtifactCompensation
      }
    | { readonly content?: undefined; readonly skillArtifacts: SkillArtifactCompensation }
  )

export function createIntentApplyArtifactLifecycle(
  input: IntentArtifactLifecycleDependencies,
): IntentApplyArtifactLifecycle {
  const content =
    input.content ??
    createFileIntentArtifactContent({
      appHome: input.appHome,
      pluginsDir: input.pluginsDir,
      skillArtifacts: input.skillArtifacts!,
    })
  return Object.freeze({
    async compensate(value: IntentApplyRecoveryArtifact) {
      const artifact = decodeCurrentIntentArtifact(value)
      if (artifact === null) throw new Error('intent-apply-current-artifact-required')
      if (artifact.kind === 'plugin-install') {
        await content.discardPlugin(artifact.generationDir)
        return
      }
      const instructions = (value as IntentApplyArtifact & { kind: typeof artifact.kind }).recovery
      if (instructions?.kind === 'create') {
        // This is an already-published source root. Its bytes belong to content maintenance,
        // which checks live/history/backup holders; journal compensation never removes it.
        return
      }
      await content.discardSkill({
        artifact:
          instructions?.kind === 'version'
            ? { ...artifact, operationId: instructions.publishId }
            : artifact,
        version: artifact.kind === 'skill-stage' ? 1 : artifact.version,
      })
    },
    async rollForward(values: readonly IntentApplyRecoveryArtifact[], log: Logger) {
      const errors: unknown[] = []
      const operations: IntentJournalArtifact[] = []
      for (const value of values) {
        try {
          const decoded = decodeCurrentIntentArtifact(value)
          if (decoded === null) throw new Error('intent-apply-current-artifact-required')
          const artifact = {
            ...decoded,
            ...('recovery' in value ? { recovery: value.recovery } : {}),
          } as IntentApplyArtifact
          if (artifact.kind === 'plugin-install') {
            const cachedPath = await input.pluginCachedPaths.cachedPath(artifact.pluginId)
            if (cachedPath !== null && !(await content.pluginExists(cachedPath)))
              throw new Error(`intent-apply-plugin-publication-missing:${artifact.pluginId}`)
            continue
          }
          const version = artifact.kind === 'skill-stage' ? 1 : artifact.version
          const skill = await input.skillContentLocations.publication(artifact.skillId, version)
          if (skill === null) {
            if (artifact.recovery?.kind !== 'create')
              await content.discardSkill({
                artifact:
                  artifact.recovery?.kind === 'version'
                    ? { ...artifact, operationId: artifact.recovery.publishId }
                    : artifact,
                version,
              })
            continue
          }
          if (skill.live === null)
            throw new Error(`intent-apply-skill-publication-missing:${artifact.skillId}`)
          if (skill.contentVersion < version && artifact.recovery === undefined) {
            // RFC-401 T5：内容不变的更新不推进版本（design §10.2），已提交的 journal 里这一版从未写入，暂存树按未发布处理。
            await content.discardSkill({ artifact, version })
            continue
          }
          if (skill.contentVersion < version)
            throw new Error(`intent-apply-skill-publication-missing:${artifact.skillId}`)
          const snapshot = skill.snapshot
          if (snapshot === null || snapshot.version !== version || snapshot.contentHash === null)
            throw new Error(`intent-apply-skill-snapshot-missing:${artifact.skillId}:${version}`)
          const managedPath = referencePath(skill.live, artifact.skillId, null)
          const filesPath = referencePath(snapshot.content, artifact.skillId, version)
          if (
            artifact.recovery?.kind === 'version' &&
            artifact.recovery.contentHash !== snapshot.contentHash
          )
            throw new Error(
              `intent-apply-skill-snapshot-hash-mismatch:${artifact.skillId}:${version}`,
            )
          const operation = operationArtifact(artifact)
          if (operation !== null) {
            if (skill.contentVersion > version) {
              if (artifact.recovery?.kind === 'version')
                await content.discardSkill({
                  artifact: { ...artifact, operationId: artifact.recovery.publishId },
                  version,
                })
              continue
            }
            operations.push(operation)
            continue
          }
          if (
            input.content === undefined &&
            (skill.live.kind !== 'local-file' || snapshot.content.kind !== 'local-file')
          )
            throw new Error('intent-apply-skill-content-binding-required')
          await content.publishSkill({
            artifact,
            version,
            managedPath,
            filesPath,
            contentHash: snapshot.contentHash,
            disposition: skill.contentVersion > version ? 'superseded' : 'current',
          })
        } catch (error) {
          errors.push(error)
          log.warn(INTENT_APPLY_DIAGNOSTICS.artifactRollForwardRetryable, {
            kind: value.kind,
            operationId:
              value.kind === 'plugin-install'
                ? value.generationId
                : 'operationId' in value
                  ? value.operationId
                  : 'unrecognized',
            err: error instanceof Error ? error.message : String(error),
          })
        }
      }
      if (operations.length > 0) {
        if (input.legacySkillArtifacts === undefined) {
          const err = 'skill operation recovery is not composed'
          errors.push(new Error(err))
          log.warn(INTENT_APPLY_DIAGNOSTICS.artifactRollForwardRetryable, {
            kind: 'skill-operation',
            operationId: 'unconfigured',
            err,
          })
        } else {
          errors.push(
            ...(await rollForwardSkillOperations({
              recovery: input.legacySkillArtifacts,
              db: input.db,
              appHome: input.appHome,
              artifacts: operations,
              log,
            })),
          )
        }
      }
      return errors
    },
  })
}

export async function rollForwardSkillOperations(input: {
  readonly recovery: LegacyIntentSkillArtifactCompat
  readonly db: PersistenceDb
  readonly appHome: string
  readonly artifacts: readonly IntentJournalArtifact[]
  readonly log: Logger
}): Promise<readonly unknown[]> {
  const { recovery, db, log } = input
  const errors: unknown[] = []

  const stagedVersions = input.artifacts.flatMap((artifact) =>
    artifact.kind === 'skill-version-stage' ? [artifact.staged] : [],
  )
  const stages = input.artifacts.flatMap((artifact) =>
    artifact.kind === 'skill-stage' ? [{ skillId: artifact.skillId, opId: artifact.opId }] : [],
  )

  const pending: typeof stagedVersions = []
  for (const staged of stagedVersions) {
    if (staged.noop !== null) continue
    if (staged.opId === null) {
      pending.push(staged)
      continue
    }
    const operation = await recovery.loadSkillOperationState(db, staged.opId)
    if (
      operation?.active === 1 &&
      (operation.phase === 'db-committed' || operation.phase === 'fs-published')
    ) {
      pending.push(staged)
      continue
    }
    if (operation?.phase !== 'done') {
      const phase = operation?.phase ?? 'missing'
      errors.push(new Error(`intent-skill-publish-op-not-replayable:${staged.skillId}:${phase}`))
      log.warn('intent-skill-publish-op-not-replayable', {
        skillId: staged.skillId,
        opId: staged.opId,
        phase,
      })
    }
  }

  for (const staged of pending) recovery.unmarkSkillBootVerified(staged.skillId)
  for (const staged of pending) {
    try {
      await recovery.publishStagedSkillVersion(db, { appHome: input.appHome }, staged)
    } catch (error) {
      errors.push(error)
      log.warn('intent-skill-publish-replayed-or-failed', {
        skillId: staged.skillId,
        err: error instanceof Error ? error.message : String(error),
      })
    }
  }

  for (const stage of stages) {
    const operation = await recovery.loadSkillOperationState(db, stage.opId)
    if (operation?.active === 0 && operation.phase === 'done') continue
    if (operation?.active !== 1 || operation.phase !== 'db-committed') {
      const phase = operation?.phase ?? 'missing'
      errors.push(new Error(`intent-skill-finish-op-not-replayable:${stage.skillId}:${phase}`))
      log.warn('intent-skill-finish-op-not-replayable', {
        skillId: stage.skillId,
        opId: stage.opId,
        phase,
      })
      continue
    }
    try {
      await databaseSessionFor(db).transaction(
        async (transaction) => await recovery.finishOperation(transaction, stage.opId),
      )
    } catch (error) {
      errors.push(error)
      log.warn('intent-skill-finish-replayed-or-failed', {
        skillId: stage.skillId,
        err: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return errors
}
