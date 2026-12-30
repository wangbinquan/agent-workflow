import { z } from 'zod'
import {
  createAtomicApplyCodecRegistry,
  decodeAtomicApplySkillRecovery,
} from '@/platform/atomic-apply/codecRegistry'
import type {
  AtomicApplyArtifactCodec,
  AtomicApplySkillRecovery,
  AtomicApplyWriteFormat,
} from '@/platform/contracts/atomicApply'
import {
  ResourcePackageArtifactSchema,
  ResourcePackageReceiptSchema,
  type ResourcePackageCurrentArtifact,
  type ResourcePackageCurrentReceipt,
} from './resourcePackageCurrentCodec'
import { assertCommittedApplyReceipt } from '../domain/resourcePackageApplyReceipt'

export const RESOURCE_PACKAGE_ARTIFACT_VERSION = 2 as const
export type ResourcePackageRecoveryArtifact = ResourcePackageCurrentArtifact & {
  readonly recovery?: AtomicApplySkillRecovery
}
const current: AtomicApplyArtifactCodec<ResourcePackageRecoveryArtifact> = {
  decode(value) {
    return z
      .array(z.unknown())
      .parse(value)
      .map((entry) => {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry))
          throw new Error('resource-package-artifact-invalid')
        const { recovery, ...fields } = entry as Record<string, unknown>
        const artifact = ResourcePackageArtifactSchema.parse(fields)
        if (recovery === undefined) return artifact
        const decoded = decodeAtomicApplySkillRecovery(recovery)
        if (
          (artifact.kind === 'skill-stage' && decoded.kind === 'create') ||
          (artifact.kind === 'skill-version-stage' && decoded.kind === 'version')
        )
          return Object.freeze({ ...artifact, recovery: decoded })
        throw new Error('resource-package-recovery-instructions-invalid')
      })
  },
  encode: (artifacts) => current.decode(artifacts),
}
export function createResourcePackageArtifactCodecs(
  writeFormat: AtomicApplyWriteFormat = 'versioned-envelope',
) {
  return createAtomicApplyCodecRegistry({
    writeFormat,
    scene: 'resource-package',
    currentVersion: RESOURCE_PACKAGE_ARTIFACT_VERSION,
    versions: new Map([[RESOURCE_PACKAGE_ARTIFACT_VERSION, current]]),
  })
}
export const resourcePackageArtifactCodecs = createResourcePackageArtifactCodecs()
export const decodeResourcePackageArtifacts = resourcePackageArtifactCodecs.decode
export function decodeResourcePackageReceiptJson(json: string) {
  return ResourcePackageReceiptSchema.parse(JSON.parse(json))
}
export function decodeResourcePackageReceipt(journal: {
  readonly id: string
  readonly receiptJson: string | null
}) {
  return decodeResourcePackageReceiptJson(assertCommittedApplyReceipt(journal))
}
/**
 * `recovery` is written by nothing but the conversion of a v0.19 database, for the skills of the records it found there.
 * An artifact without it is one that this format's own writes made.
 */
export function isCurrentResourcePackageArtifact(
  artifact: ResourcePackageRecoveryArtifact,
): artifact is ResourcePackageCurrentArtifact {
  return artifact.recovery === undefined
}

/**
 * What is left to do for a committed record. A converted skill artifact is not among it: the conversion took the skill
 * over with the files it had, and publishing the recorded version now could put an old one over what is there. Every
 * artifact is checked against the receipt before the first of them is touched.
 */
export function committedResourcePackageArtifacts(journal: {
  readonly id: string
  readonly preparedArtifactsJson: string
  readonly receiptJson: string | null
}): readonly ResourcePackageCurrentArtifact[] {
  const recorded = decodeResourcePackageArtifacts(journal.preparedArtifactsJson)
  const artifacts = recorded.filter(isCurrentResourcePackageArtifact)
  if (artifacts.length === 0 && recorded.length > 0) return artifacts
  const receipt = decodeResourcePackageReceipt(journal)
  for (const artifact of artifacts) assertArtifactInReceipt(receipt, artifact)
  return artifacts
}

function assertArtifactInReceipt(
  receipt: ResourcePackageCurrentReceipt,
  artifact: ResourcePackageCurrentArtifact,
): void {
  const resourceId = artifact.kind === 'plugin-install' ? artifact.pluginId : artifact.skillId
  if (
    receipt.applied.some(
      (entry) => entry.operationId === artifact.operationId && entry.resourceId === resourceId,
    )
  )
    return
  throw new Error(`resource-package-artifact-receipt-missing:${artifact.operationId}`)
}

/**
 * The staged files of a converted version write that was never committed, named by its publication and not by the recorded
 * path: that path is of the folder the installation had when it was written. Null for a creation, whose files stay.
 */
export function convertedSkillStage(artifact: ResourcePackageRecoveryArtifact): {
  readonly skillId: string
  readonly operationId: string
  readonly version: number
} | null {
  if (artifact.kind !== 'skill-version-stage' || artifact.recovery?.kind !== 'version') return null
  return {
    skillId: artifact.skillId,
    operationId: artifact.recovery.publishId,
    version: artifact.version,
  }
}
