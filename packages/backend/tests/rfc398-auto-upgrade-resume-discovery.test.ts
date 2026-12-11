// RFC-398 §7.6 / AC-4 (SQLite discovery family): kill child / parent / both at `intent`,
// `discovered`, and `plan`, then `start` again. Shared body in helpers/rfc398AutoUpgradeResume.ts.
import { registerResumePoints } from './helpers/rfc398AutoUpgradeResume'

registerResumePoints(['intent', 'discovered', 'plan'])
