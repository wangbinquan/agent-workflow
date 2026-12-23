// RFC-732 — what a copied capability template remembers about the body it was taken from: the comparable values of its
// fields and a digest of the stored columns.
//
// Copying a template and updating a copy from its upstream both record the pair (`base_snapshot_json`, `base_digest`), and
// the upstream report compares against the recorded values. One definition, so the two writers cannot drift apart.

import { sha256Hex } from '@/platform/contracts/hash'

/** The stored columns the snapshot and the digest are taken from. */
export interface CapabilityTemplateBody {
  readonly description: string | null
  readonly capability: string
  readonly scriptsJson: string
  readonly hooksJson: string
  readonly paramSchemaJson: string
  readonly paramDefaultsJson: string
  readonly agentBySlotJson: string
  readonly promptBySlotJson: string
  readonly paramsJson: string
  readonly stageContractVer: number
}

/** The fields a copy can take from its upstream, in the order a report lists them. */
export const MERGEABLE_FIELDS = [
  'description',
  'scripts',
  'hooks',
  'paramSchema',
  'paramDefaults',
  'agentBySlot',
  'promptBySlot',
  'params',
  'stageContractVer',
] as const

export type MergeableField = (typeof MERGEABLE_FIELDS)[number]

/** A stored JSON column; unreadable text and `null` read as the field's empty value. */
export function parseTemplateJson<T>(raw: string, fallback: T): T {
  try {
    const value: unknown = JSON.parse(raw)
    return value === null ? fallback : (value as T)
  } catch {
    return fallback
  }
}

/** The values of the mergeable fields. The key order is the order `base_snapshot_json` is written in. */
export function mergeableSnapshot(body: CapabilityTemplateBody): Record<MergeableField, unknown> {
  return {
    description: body.description,
    scripts: parseTemplateJson<unknown>(body.scriptsJson, {}),
    hooks: parseTemplateJson<unknown>(body.hooksJson, []),
    paramSchema: parseTemplateJson<unknown>(body.paramSchemaJson, []),
    paramDefaults: parseTemplateJson<unknown>(body.paramDefaultsJson, {}),
    agentBySlot: parseTemplateJson<unknown>(body.agentBySlotJson, {}),
    promptBySlot: parseTemplateJson<unknown>(body.promptBySlotJson, {}),
    params: parseTemplateJson<unknown>(body.paramsJson, {}),
    stageContractVer: body.stageContractVer,
  }
}

/** Digest of the stored columns. The list and its order are part of every recorded `base_digest`. */
export function templateDigest(body: CapabilityTemplateBody): string {
  return sha256Hex(
    JSON.stringify([
      body.capability,
      body.scriptsJson,
      body.hooksJson,
      body.paramSchemaJson,
      body.paramDefaultsJson,
      body.agentBySlotJson,
      body.promptBySlotJson,
      body.paramsJson,
      body.stageContractVer,
    ]),
  )
}
