// RFC-395 Q-3 durable phase boundaries (conversion group, pure-SQLite leg): backed-up, converting,
// validated, activation-prepared. Runs outside `--pg-workers` alongside `rfc395-q3-phase-conversion.test.ts`.
import { describeQ3SqlitePhaseBoundaries } from './helpers/rfc395Q3SqlitePhaseBoundary'

describeQ3SqlitePhaseBoundaries(['backed-up', 'converting', 'validated', 'activation-prepared'])
