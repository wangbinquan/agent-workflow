// RFC-666 (RFC-294 S17 batch 10): Runtime Management's runtime registry rows, re-exported for bootstrap only — intent's
// persistence and resource-catalog's agent write participant take the factories as their own ports.
export {
  createRuntimeAvailabilityLookup,
  createRuntimeProfileRows,
} from '../infrastructure/runtimeProfileRows'
