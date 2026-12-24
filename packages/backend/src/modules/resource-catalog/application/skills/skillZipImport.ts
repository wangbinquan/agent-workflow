import { Buffer } from 'node:buffer'
import { SKILL_ZIP_LIMITS } from '@agent-workflow/shared'
import { ValidationError } from '@/platform/errors/domainErrors'
import type { SkillZipArchiveSubmission, SkillZipImportParticipant } from './operationContracts'
import { commitSkillZip, type SkillZipCommitPorts } from './skillZipCommit'
import { previewSkillZip, type SkillZipPreviewPorts } from './skillZipPreview'

const PADDED_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const MAX_ARCHIVE_BASE64_LENGTH = Math.ceil(SKILL_ZIP_LIMITS.totalBytes / 3) * 4

function decodeArchive(submission: SkillZipArchiveSubmission): Uint8Array {
  if (submission.content.length > MAX_ARCHIVE_BASE64_LENGTH) {
    throw new ValidationError(
      'zip-limit-exceeded',
      `skill ZIP archive exceeds ${SKILL_ZIP_LIMITS.totalBytes} bytes`,
    )
  }
  if (submission.content.length % 4 !== 0 || !PADDED_BASE64.test(submission.content)) {
    throw new ValidationError('zip-decode-failed', 'skill ZIP archive is not valid base64')
  }
  return Buffer.from(submission.content, 'base64')
}

/** The two steps of an import as the transport submits them: the archive comes as base64 text. */
export function createSkillZipImportParticipant(
  ports: SkillZipPreviewPorts & SkillZipCommitPorts,
): SkillZipImportParticipant {
  return Object.freeze({
    async parse(authority, input) {
      return await previewSkillZip(ports, authority, decodeArchive(input.archive))
    },
    async commit(authority, input) {
      return await commitSkillZip(ports, authority, decodeArchive(input.archive), input.decisions)
    },
  } satisfies SkillZipImportParticipant)
}
