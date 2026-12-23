import { DomainError } from '@/platform/errors/domainErrors'

/** A delivery the transport refuses; CrewStation retries it, then dead-letters it. */
export class CrewStationEventError extends DomainError {
  constructor(
    category: 'invalid-request' | 'unauthenticated' | 'payload-too-large' | 'validation',
    code: string,
  ) {
    super(code, code, category)
    this.name = 'CrewStationEventError'
  }
}
