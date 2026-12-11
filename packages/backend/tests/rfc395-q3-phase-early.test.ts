// RFC-395 Q-3 durable phase boundaries (early group): discovered, planned, quiescing, frozen.
// RFC-691 T3b: consolidated into 3 balanced suites (4 + 4 + 3) sharing one read-only Q3 source DB
// per file while executing every `(phase, restore, side)` boundary case identically.
import { describeQ3PhaseBoundaries } from './helpers/rfc395Q3PhaseBoundary'

describeQ3PhaseBoundaries(['discovered', 'planned', 'quiescing', 'frozen'])
