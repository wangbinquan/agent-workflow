// RFC-398 §7.6 / AC-4 (SQLite freeze family): kill child / parent / both at `refused`,
// `phase-frozen`, and `conversion-finished`, then `start` again. Shared body in
// helpers/rfc398AutoUpgradeResume.ts.
import { registerResumePoints } from './helpers/rfc398AutoUpgradeResume'

registerResumePoints(['refused', 'phase-frozen', 'conversion-finished'])
