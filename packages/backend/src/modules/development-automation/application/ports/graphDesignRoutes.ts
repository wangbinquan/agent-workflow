// RFC-719 (RFC-294 S21; the RFC-436 prerequisite) — what the graph-design HTTP binding (`inbound/http/graphDesignRoutes`)
// calls on the graph development composition. The binding used to take the composition's own handle type
// (`GraphDevelopment`), which kept it in `infrastructure/http`: an inbound file may not reach its module's composition
// or infrastructure. This port names exactly the members the routes call; the composed handle satisfies it structurally.
import type { createGraphAcceptanceReview } from '../graph-development/acceptanceReview'
import type { createGraphDesignCommands } from '../graph-development/designCommands'
import type { createGraphDesignQueries } from '../graph-development/designQueries'
import type { createGraphEvidenceAcceptance } from '../graph-development/evidenceAcceptance'
import type { createGraphLimitationReview } from '../graph-development/limitationReview'
import type { createGraphViewPlanning } from '../graph-development/viewPlanning'

type Acceptance = ReturnType<typeof createGraphEvidenceAcceptance>

export interface GraphDesignRouteHandle {
  readonly queries: Pick<
    ReturnType<typeof createGraphDesignQueries>,
    | 'identity'
    | 'byCase'
    | 'designMatches'
    | 'evidenceArtifacts'
    | 'proposal'
    | 'savePresentation'
    | 'view'
    | 'workspace'
  >
  readonly commands: Pick<
    ReturnType<typeof createGraphDesignCommands>,
    | 'applyProposal'
    | 'change'
    | 'preview'
    | 'requestClarification'
    | 'requestImplementation'
    | 'requestReview'
  >
  readonly planning: Pick<ReturnType<typeof createGraphViewPlanning>, 'start' | 'retry' | 'cancel'>
  readonly reviews: Pick<
    ReturnType<typeof createGraphAcceptanceReview>,
    'checkedFile' | 'decisionSource' | 'observationMaterial' | 'observe' | 'review' | 'watch'
  >
  readonly basis: Acceptance['basis']
  readonly evidence: Acceptance['evidence']
  readonly verificationProfiles: Acceptance['verificationProfiles']
  readonly accept: Acceptance['accept']
  readonly requestVerification: Acceptance['requestVerification']
  readonly reviewLimitations: ReturnType<typeof createGraphLimitationReview>
}
