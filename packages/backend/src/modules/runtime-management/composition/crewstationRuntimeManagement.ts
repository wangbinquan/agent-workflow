import { composeRuntimeManagement } from './runtimeManagement'
import { createCrewStationRuntimeManagementEffects } from '../infrastructure/crewstation/runtimeManagementEffects'
// RFC-519: the hosted effects and the profile mapping live in infrastructure/crewstation. RFC-739: so do the readers of the
// profile mapping and of the platform's capabilities, which the hosted deployment profile takes from here.
export { readHostedAgentProfiles } from '../infrastructure/crewstation/hostedAgentProfiles'
export { createHostedCapabilities } from '../infrastructure/crewstation/hostedCapabilities'

/** RFC-489: Runtime Management assembles its hosted runtime management itself (moved from Task Execution's root); the
 * hosted smoke probe is Task Execution's and arrives inside the effects input (bound by bootstrap). */
export function composeCrewStationRuntimeManagement(input: {
  readonly runtimeRegistry: Parameters<typeof composeRuntimeManagement>[0]['runtimeRegistry']
  readonly effects: Parameters<typeof createCrewStationRuntimeManagementEffects>[0]
}) {
  return composeRuntimeManagement({
    runtimeRegistry: input.runtimeRegistry,
    effects: createCrewStationRuntimeManagementEffects(input.effects),
  })
}
