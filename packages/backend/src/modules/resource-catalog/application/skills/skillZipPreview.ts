// What a skill archive holds, before anything is written: every skill in it, whether its name is taken among the
// caller's own, and which existing skills it could replace.

import {
  parseSkillZipEntries,
  type ParseSkillZipResponse,
  type SkillZipCandidateView,
  type SkillZipOverwriteCandidate,
} from '@agent-workflow/shared'

import { canEditRow } from '../../domain/resourceAccess'
import { encodeSkillToken } from '../../domain/skills/skillToken'
import { decodeZip } from '../../domain/zipArchive'
import type { SkillOperationContext } from '../../public/participants'
import type { SkillAccessPort, SkillImportTarget, SkillRowReads } from './ports'

export interface SkillZipPreviewPorts {
  readonly rows: Pick<SkillRowReads, 'importTargets'>
  readonly access: Pick<SkillAccessPort, 'writableIds'>
}

/** The state a replacement is chosen on; the import comes back with it and refuses a skill that has moved on. */
function previewed(target: SkillImportTarget): SkillZipOverwriteCandidate {
  return {
    skillId: target.id,
    ownerUserId: target.ownerUserId,
    visibility: target.visibility,
    expectedAclRevision: target.aclRevision,
    expectedToken: encodeSkillToken({
      skillId: target.id,
      contentVersion: target.contentVersion,
      metaRevision: target.metaRevision,
    }),
  }
}

function byOwnerThenId(a: SkillImportTarget, b: SkillImportTarget): number {
  const byOwner = (a.ownerUserId ?? '').localeCompare(b.ownerUserId ?? '')
  return byOwner !== 0 ? byOwner : a.id.localeCompare(b.id)
}

export async function previewSkillZip(
  { rows, access }: SkillZipPreviewPorts,
  authority: SkillOperationContext,
  archive: Uint8Array,
): Promise<ParseSkillZipResponse> {
  const { skills: candidates, errors } = parseSkillZipEntries(decodeZip(archive))
  const existing = await rows.importTargets(candidates.map(({ name }) => name))
  // Asked once: who may change a skill is then decided for every candidate without another read.
  const writable = await access.writableIds(authority)

  const skills = candidates.map((candidate): SkillZipCandidateView => {
    const sameName = existing.filter(({ name }) => name === candidate.name)
    return {
      name: candidate.name,
      description: candidate.description,
      fileCount: candidate.files.length,
      totalBytes: candidate.totalBytes,
      warnings: candidate.warnings,
      // Names are taken per owner: somebody else's skill of the same name is no conflict.
      ...(sameName.some(({ ownerUserId }) => ownerUserId === authority.user.id)
        ? { conflict: 'managed' as const }
        : {}),
      overwriteCandidates: sameName
        .filter((target) => target.available && canEditRow(authority, target, writable))
        .sort(byOwnerThenId)
        .map(previewed),
    }
  })
  return { skills, errors }
}
