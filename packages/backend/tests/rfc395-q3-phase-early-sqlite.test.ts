// RFC-395 Q-3 durable phase boundaries (early group, pure-SQLite leg): discovered, planned,
// quiescing, frozen. Runs outside `--pg-workers` alongside `rfc395-q3-phase-early.test.ts`.
import { describeQ3SqlitePhaseBoundaries } from './helpers/rfc395Q3SqlitePhaseBoundary'

describeQ3SqlitePhaseBoundaries(['discovered', 'planned', 'quiescing', 'frozen'])
