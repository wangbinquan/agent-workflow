// RFC-307 / RFC-349 — the sample content of a fresh installation is offered once. Each owner has its own samples; what is
// kept here is that the offer was made, so that samples a person deleted stay deleted.
import { errorText } from '@/platform/errors/errorText'
import { createLogger, type Logger } from '@/platform/logging/logger'
import type { InstallationSeedCompletionPort } from './ports/installationSeedCompletion'

const log = createLogger('demo-seed')

export interface DemoOfferResult {
  readonly seeded: boolean
  readonly reason?: 'already-offered' | 'error'
}

/**
 * Makes the offers one after another. A failed offer stops nothing but the rest of them: the installation is not marked, and
 * the next start makes them all again.
 */
export async function offerDemoContent(input: {
  readonly completion: InstallationSeedCompletionPort
  readonly offers: readonly (() => Promise<unknown>)[]
  /** The start's own log: it says when the samples are there. */
  readonly log: Pick<Logger, 'info'>
}): Promise<DemoOfferResult> {
  if (await input.completion.hasCompleted()) return { seeded: false, reason: 'already-offered' }
  try {
    for (const offer of input.offers) await offer()
  } catch (error) {
    log.warn('demo content seed failed', { error: errorText(error) })
    return { seeded: false, reason: 'error' }
  }
  await input.completion.recordCompleted(Date.now())
  input.log.info('demo content seeded (delete it and it stays deleted)')
  return { seeded: true }
}
