import { decodeCurrentIntentArtifact } from './intentApplyCurrentCodec'
export { decodeIntentApplyRecoveryArtifacts } from './intentApplyArtifactCodec'
import type { SkillContentLocationQuery } from '@/platform/content/contentStore'
import type { ContentRef } from '@/platform/content/contentRef'
import type { IntentArtifactContentPort } from '../application/ports/intentArtifactContent'
import type { IntentPluginCachedPaths } from '../application/ports/intentPluginCachedPaths'
import { createFileIntentArtifactContent } from './local/fileIntentArtifactContent'
import type { SkillArtifactCompensation } from '../application/ports/skillArtifactCompensation'
import type { AtomicApplySkillRecovery } from '@/platform/contracts/atomicApply'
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

/**
 * Written by nothing but the conversion of a v0.19 database, for the skills of the records it found there. This format's
 * own writes never carry it.
 */
function convertedRecovery(
  value: IntentApplyRecoveryArtifact,
): AtomicApplySkillRecovery | undefined {
  return 'recovery' in value ? value.recovery : undefined
}

interface IntentArtifactLifecycleBaseDependencies {
  readonly appHome: string
  readonly pluginsDir: string
  readonly skillContentLocations: SkillContentLocationQuery
  /** RFC-666: Resource Catalog's plugin cached-path read (it owns `plugins`), on the lifecycle's handle. */
  readonly pluginCachedPaths: IntentPluginCachedPaths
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
      const version = artifact.kind === 'skill-stage' ? 1 : artifact.version
      const recovery = convertedRecovery(value)
      if (recovery === undefined) {
        await content.discardSkill({ artifact, version })
        return
      }
      // A converted creation is an already-published source root. Its bytes belong to content maintenance, which checks
      // live/history/backup holders; journal compensation never removes it.
      if (recovery.kind === 'create') return
      await content.discardSkillStage({
        skillId: artifact.skillId,
        operationId: recovery.publishId,
        version,
      })
    },
    async rollForward(values: readonly IntentApplyRecoveryArtifact[], log: Logger) {
      const errors: unknown[] = []
      for (const value of values) {
        try {
          const artifact = decodeCurrentIntentArtifact(value)
          if (artifact === null) throw new Error('intent-apply-current-artifact-required')
          if (artifact.kind === 'plugin-install') {
            const cachedPath = await input.pluginCachedPaths.cachedPath(artifact.pluginId)
            if (cachedPath !== null && !(await content.pluginExists(cachedPath)))
              throw new Error(`intent-apply-plugin-publication-missing:${artifact.pluginId}`)
            continue
          }
          // The conversion took the skill over with the files it had. Publishing the recorded version now could put an old
          // one over what is there.
          if (convertedRecovery(value) !== undefined) continue
          const version = artifact.kind === 'skill-stage' ? 1 : artifact.version
          const skill = await input.skillContentLocations.publication(artifact.skillId, version)
          if (skill === null) {
            await content.discardSkill({ artifact, version })
            continue
          }
          if (skill.live === null)
            throw new Error(`intent-apply-skill-publication-missing:${artifact.skillId}`)
          if (skill.contentVersion < version) {
            // RFC-401 T5：内容不变的更新不推进版本（design §10.2），已提交的 journal 里这一版从未写入，暂存树按未发布处理。
            await content.discardSkill({ artifact, version })
            continue
          }
          const snapshot = skill.snapshot
          if (snapshot === null || snapshot.version !== version || snapshot.contentHash === null)
            throw new Error(`intent-apply-skill-snapshot-missing:${artifact.skillId}:${version}`)
          const managedPath = referencePath(skill.live, artifact.skillId, null)
          const filesPath = referencePath(snapshot.content, artifact.skillId, version)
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
      return errors
    },
  })
}
