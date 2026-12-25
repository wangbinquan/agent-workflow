// RFC-370 — the capabilities of the current CrewStation release, as the platform reports them.
// RFC-739: read here; the hosted deployment profile hands `read` and the first answer to those that need them.
import type { CrewStationPlatformApi } from '@/platform/crewstation/platformApi'
import type { HostedRuntimeCapabilities } from '../../public/types'
import { HostedRuntimeCapabilitiesSchema } from './runtimeManagementEffects'

export interface HostedCapabilities {
  /** Asks the platform every time. */
  read(): Promise<HostedRuntimeCapabilities>
  /**
   * What a daemon starts with. The control plane serves reads even while the platform API is down, so no answer means an
   * unknown release without profiles; the snapshot is read again before every dispatch (§9.2 V7).
   */
  initial(): Promise<HostedRuntimeCapabilities>
}

export function createHostedCapabilities(
  platform: Pick<CrewStationPlatformApi, 'get'>,
): HostedCapabilities {
  const read = async (): Promise<HostedRuntimeCapabilities> =>
    HostedRuntimeCapabilitiesSchema.parse(await platform.get('/v3/business-execution/capabilities'))
  return {
    read,
    initial: () =>
      read().catch(
        (): HostedRuntimeCapabilities => ({
          protocolVersion: 3,
          releaseId: 'unavailable',
          agentProfiles: [],
        }),
      ),
  }
}
