// RFC-737: the platform's own tools come from their providers as canonical JSON
// (`DigitalEmployeePlatformToolCatalogParticipant`). Every answer is checked here before authoring or a round uses it.
import { utf16MaxLength } from '@agent-workflow/shared'
import { z } from 'zod'
import {
  employeeTypeRefSchema,
  exactResourceRefSchema,
  toolRegistrationContentSchema,
  toolValidationReceiptSchema,
} from '../domain/model'
import type { DigitalEmployeePlatformToolCatalogParticipant } from '../public/types'
import type { DigitalEmployeePlatformToolCatalog } from './ports/authoringStore'

const platformToolDraftSchema = z
  .object({
    id: z.string().min(1).check(utf16MaxLength(500)),
    typeRef: employeeTypeRefSchema,
    workItemRef: z.string().min(1).check(utf16MaxLength(160)),
    content: toolRegistrationContentSchema,
    validationReceipt: toolValidationReceiptSchema,
    publishedRevision: z.number().int().positive().nullable(),
    ownerUserId: z.string().nullable(),
    // RFC-330 —— 平台目录项没有 ACL 行，恒 public（参与者 JSON 里不带这一列）。
    visibility: z.enum(['private', 'public']).default('public'),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    retiredAt: z.number().int().nonnegative().nullable(),
    origin: z.literal('platform'),
    selection: z.enum(['selectable', 'automatic']),
  })
  .strict()

const platformToolRevisionSchema = z
  .object({
    ref: exactResourceRefSchema,
    content: toolRegistrationContentSchema,
    contentDigest: z.string().regex(/^[a-f0-9]{64}$/),
    validationReceipt: toolValidationReceiptSchema,
    state: z.enum(['published', 'retired']),
    publishedAt: z.number().int().nonnegative(),
    publishedBy: z.string().nullable(),
  })
  .strict()

function decodeRevision(encoded: string | null) {
  return encoded === null ? null : platformToolRevisionSchema.parse(JSON.parse(encoded) as unknown)
}

export function decodePlatformToolCatalog(
  participant: DigitalEmployeePlatformToolCatalogParticipant,
): DigitalEmployeePlatformToolCatalog {
  return {
    list(typeRef, workItemRef) {
      return z
        .array(platformToolDraftSchema)
        .parse(JSON.parse(participant.listJson(JSON.stringify(typeRef), workItemRef)) as unknown)
    },
    getRevision: (ref) => decodeRevision(participant.getRevisionJson(JSON.stringify(ref))),
    resolveCompatibleRevision: (input) =>
      decodeRevision(
        participant.resolveCompatibleRevisionJson(
          JSON.stringify(input.sourceRef),
          JSON.stringify(input.targetTypeRef),
          input.workItemRef,
        ),
      ),
    isPlatformTool: (toolId) => participant.isPlatformTool(toolId),
  }
}
