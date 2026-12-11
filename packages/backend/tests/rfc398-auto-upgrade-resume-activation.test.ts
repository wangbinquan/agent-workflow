// RFC-398 §7.6 / AC-4 (SQLite activation family): kill child / parent / both at `phase-validated`,
// `awaiting-approval`, and `phase-activated`, then `start` again. Shared body in
// helpers/rfc398AutoUpgradeResume.ts.
import { registerResumePoints } from './helpers/rfc398AutoUpgradeResume'

registerResumePoints(['phase-validated', 'awaiting-approval', 'phase-activated'])
