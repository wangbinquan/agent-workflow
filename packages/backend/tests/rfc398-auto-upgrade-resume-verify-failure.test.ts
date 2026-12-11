// RFC-398 §7.6 / AC-4 (SQLite verify-failure family): kill child / parent / both at
// `phase-verified`, `failure-source-changed`, and `verify-failed`, then `start` again. Shared body
// in helpers/rfc398AutoUpgradeResume.ts.
import { registerResumePoints } from './helpers/rfc398AutoUpgradeResume'

registerResumePoints(['phase-verified', 'failure-source-changed', 'verify-failed'])
