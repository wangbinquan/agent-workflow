// RFC-395 Q-3 durable phase boundaries (activation group, pure-SQLite leg): activated, verified,
// completed. Runs outside `--pg-workers` alongside `rfc395-q3-phase-activation.test.ts`.
import { describeQ3SqlitePhaseBoundaries } from './helpers/rfc395Q3SqlitePhaseBoundary'

describeQ3SqlitePhaseBoundaries(['activated', 'verified', 'completed'])
