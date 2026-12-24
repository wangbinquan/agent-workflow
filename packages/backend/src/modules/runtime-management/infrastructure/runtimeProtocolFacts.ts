import { getRuntimeDriver } from './drivers'
import type { RuntimeCapabilityFacts } from '../public/queries'

export const runtimeCapabilityFacts: RuntimeCapabilityFacts = Object.freeze<RuntimeCapabilityFacts>(
  {
    capabilitiesOf: (kind) => getRuntimeDriver(kind).capabilities,
  },
)
