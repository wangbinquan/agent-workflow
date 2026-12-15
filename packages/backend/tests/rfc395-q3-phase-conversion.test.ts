// RFC-395 Q-3 durable phase boundaries (conversion group, PostgreSQL leg): backed-up, converting,
// validated, activation-prepared. SQLite leg runs in `rfc395-q3-phase-conversion-sqlite.test.ts`.
import { describeQ3PhaseBoundaries } from './helpers/rfc395Q3PhaseBoundary'

describeQ3PhaseBoundaries(['backed-up', 'converting', 'validated', 'activation-prepared'], {
  providers: ['postgresql'],
})
