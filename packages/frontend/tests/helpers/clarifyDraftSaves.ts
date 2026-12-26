// A clarify answer is sent to the server 500 ms after the edit, and by design that save
// outlives the page or dialog it was typed in (RFC-250: leaving must not lose the last
// edit), so `cleanup()` does not stop it. A case that ends sooner than that leaves the save
// behind: it goes out during whichever case the worker runs next, whose network guard
// (tests/setup.ts) then fails for a request it never made. That turned five main CI runs
// red between 2026-12-16 and 2026-12-23, each time in a different, unrelated file.
// A case that replaced `api.put` stays off the network: the queue keeps the stub, which
// `vi.restoreAllMocks()` takes off the object but does not reset. Its save still runs in the
// neighbour's time, and nothing says so when a case forgets the replacement.
//
// Suites that edit clarify answers call `trackClarifyDraftSaves()` in `beforeEach`, and
// `stopClarifyDraftSaves()` in `afterEach` once the tree is unmounted.
// `vi.restoreAllMocks()` in the middle of a case ends the tracking for the rest of that case:
// a queue created after it is not remembered.
import { vi } from 'vitest'
import * as durability from '@/lib/clarify/durability'

// Taken on import, while nothing is mocked, so the spy below never wraps itself.
const createController = durability.createClarifyDraftDurabilityController
let controllers: durability.ClarifyDraftDurabilityController[] = []

/** Remember every draft queue the case creates; their behaviour is unchanged. */
export function trackClarifyDraftSaves(): void {
  controllers = []
  vi.spyOn(durability, 'createClarifyDraftDurabilityController').mockImplementation((options) => {
    const controller = createController(options)
    controllers.push(controller)
    return controller
  })
}

/** Drop the saves still waiting for their delay. */
export function stopClarifyDraftSaves(): void {
  // Sealing clears the timers at once. The promise only waits for a local write already
  // under way, which a case may have left unresolved on purpose, so it is not awaited.
  for (const controller of controllers) void controller.seal()
  controllers = []
}
