// RFC-453 — the workspace-insight composition entry (only the composition roots import it): the tasks route's
// surface, the code-review artifact store selections and their hosted sweep, the deep indexing binding, and the
// call-graph index cache factory (RFC-709: each deployment profile builds one for its host state; its workspace
// maintenance filesystem invalidates it after it removes a worktree). RFC-731: the change narrative's record over the
// selected database, and the start-up step that ends what an earlier process left running.

export { createCallGraphIndexCache } from './application/callGraph/callTargets'
export type { CallGraphIndexCache } from './application/callGraph/callTargets'
export {
  composeChangeNarrativeInterrupt,
  composeChangeNarrativeRecords,
} from './composition/changeNarrativeRecords'
export { composeLocalCodeReviewArtifacts } from './composition/codeReviewArtifacts'
export {
  composeCrewStationCodeReviewArtifacts,
  composeCrewStationCodeReviewObjectSweep,
} from './composition/crewstationCodeReviewArtifacts'
export { composeTaskWorkspaceInsight } from './composition/taskWorkspaceInsight'
// RFC-588: the task workspace-insight endpoints (structural diff, change narrative, file content / symbols, code intel).
export { mountTaskWorkspaceInsightRoutes } from './inbound/http/taskWorkspaceInsightRoutes'
