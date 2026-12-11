// RFC-395 Q-3 durable phase boundaries (conversion group): backed-up, converting, validated,
// activation-prepared.
import { describeQ3PhaseBoundaries } from './helpers/rfc395Q3PhaseBoundary'

describeQ3PhaseBoundaries(['backed-up', 'converting', 'validated', 'activation-prepared'])
