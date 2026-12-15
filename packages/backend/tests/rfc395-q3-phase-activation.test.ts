// RFC-395 Q-3 durable phase boundaries (activation group, PostgreSQL leg): activated, verified,
// completed. SQLite leg runs in `rfc395-q3-phase-activation-sqlite.test.ts`.
import { describeQ3PhaseBoundaries } from './helpers/rfc395Q3PhaseBoundary'

describeQ3PhaseBoundaries(['activated', 'verified', 'completed'], {
  providers: ['postgresql'],
})
