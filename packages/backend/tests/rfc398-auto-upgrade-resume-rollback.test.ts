// RFC-398 §7.6 / AC-4 (SQLite rollback family): kill child / parent / both at
// `acceptance-journal-failed`, `rollback-retired`, and `rollback-pointer-restored`, then `start`
// again. Shared body in helpers/rfc398AutoUpgradeResume.ts.
import { registerResumePoints } from './helpers/rfc398AutoUpgradeResume'

registerResumePoints(['acceptance-journal-failed', 'rollback-retired', 'rollback-pointer-restored'])
