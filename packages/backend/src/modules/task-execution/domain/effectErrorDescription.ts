import { DomainError } from '@/platform/errors/domainErrors'

/** What the operation needs is locked until the drive has ended: an earlier operation of the task broke off on it. */
export const isLockedUntilTheDriveEnds = (error: unknown): boolean =>
  error instanceof DomainError && error.code === 'task-execution-recovery-required'

/** Preserve the original printable diagnostics without replacing an arbitrary rejection. */
export function describeEffectError(error: unknown): string {
  try {
    const description = error instanceof Error ? error.message : String(error)
    return typeof description === 'string' ? description : String(description)
  } catch {
    return 'unavailable error description'
  }
}
