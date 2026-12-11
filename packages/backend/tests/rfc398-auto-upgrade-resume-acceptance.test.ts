// RFC-398 §7.6 / AC-4 (SQLite acceptance family): kill child / parent / both at
// `acceptance-unpublished`, `acceptance-published`, and `acceptance-referenced`, then `start`
// again. Shared body in helpers/rfc398AutoUpgradeResume.ts.
import { registerResumePoints } from './helpers/rfc398AutoUpgradeResume'

registerResumePoints(['acceptance-unpublished', 'acceptance-published', 'acceptance-referenced'])
