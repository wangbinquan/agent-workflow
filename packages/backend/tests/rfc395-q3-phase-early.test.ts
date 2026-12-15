// RFC-395 Q-3 durable phase boundaries (early group, PostgreSQL leg): discovered, planned, quiescing, frozen.
// RFC-705 T2a: SQLite leg runs in parallel outside `--pg-workers` in `rfc395-q3-phase-early-sqlite.test.ts`.
import { describeQ3PhaseBoundaries } from './helpers/rfc395Q3PhaseBoundary'

describeQ3PhaseBoundaries(['discovered', 'planned', 'quiescing', 'frozen'], {
  providers: ['postgresql'],
})
