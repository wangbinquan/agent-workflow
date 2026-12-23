import type { RunSlot } from './slots'

export type SyntheticOwner = Extract<RunSlot, { kind: 'synthetic' }>['owner']
export const SYNTHETIC_OWNER_VERSION = 'so1' as const

/** The owner positions mirror rs1; kind and id remain separate, unnormalized values. */
export function encodeSyntheticOwner(owner: SyntheticOwner): string {
  if ((owner.kind !== 'task' && owner.kind !== 'attempt') || typeof owner.id !== 'string')
    throw new Error('invalid-synthetic-owner')
  return JSON.stringify([SYNTHETIC_OWNER_VERSION, owner.kind, owner.id])
}
