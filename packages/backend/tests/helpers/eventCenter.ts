// RFC-379: tests that need a ready Event Center explicitly initialize its passive composition.
import type { EventObserverProgramPort } from '../../src/modules/event-center/composition/required-ports'
import {
  composeEventCenter as compose,
  createLocalCustomObserverProgramFactory,
  type ComposeEventCenterOptions,
} from '../../src/modules/event-center/composition'
export async function composeEventCenter(...args: Parameters<typeof compose>) {
  const module = compose(...args)
  await module.initialize()
  return module
}

/**
 * RFC-516 placed this null observer in event-center's application for the composition's fallback; RFC-522 removed the fallback,
 * so only tests use it: every run fails with the original error.
 */
export function createUnavailableEventObserverProgram(): EventObserverProgramPort {
  return {
    async run(input) {
      throw new Error(
        `observer program unavailable: ${input.source.observerProgramRef?.id ?? input.source.sourceRef.id}`,
      )
    },
  }
}

/**
 * RFC-522 and RFC-737 — what composition used to pick when a caller gave nothing: an observer program that refuses every
 * run, the local custom observer program factory, no selectors and no consumers of other contexts, the shipped retry
 * limits and the permission table of the daemon. Tests spread these and state only what they are about.
 */
export function standaloneEventCenterSelections() {
  return {
    observer: createUnavailableEventObserverProgram(),
    customObserverPrograms: createLocalCustomObserverProgramFactory(),
    targetLaunchPermissions: {
      workflow: null,
      agent: null,
      workgroup: null,
      'digital-employee': 'development-missions:launch',
    },
    routingSubscriptions: { list: async () => [], match: async () => [] },
    deliveryConsumers: [],
    deliveryRetryLimits: { current: () => ({ defaultNodeRetries: 3, sessionRestartBudget: 1 }) },
  } satisfies Partial<ComposeEventCenterOptions>
}
