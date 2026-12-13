// Model output and the code host are controlled fixtures. The daemon, Case, native
// clarify/review, Git, MR publication and external-state observation use production paths.
// Actual model-quality and hosted-provider acceptance are recorded separately in RFC-396.
// UI acceptance guards the automatic MR source-branch summary and narrow-screen HTML
// readability; document width alone misses content clipped by an internal scroll container.
//
// RFC-629 / RFC-634: split with `e2e/rfc396-graph-development-recovery.spec.ts`,
// `e2e/rfc396-graph-development-notification.spec.ts`, and
// `e2e/rfc396-graph-development-diagrams.spec.ts` so parallel Playwright workers execute the
// long RFC-396 journeys concurrently without lowering coverage.
import { sharedGraphDevelopmentTest as test } from './shared-graph-development-fixture'
import { createGraphDevelopmentSuite } from './helpers/rfc396GraphDevelopment'

// Windows CI runs these journeys several times slower than macOS: on candidate 8481557c9 the
// notification journey took 29.8 s on a local macOS run and 3.0 min in the passing Windows retry of
// run 40512067066. The two external-observation waits and this limit leave room for that host.
test.setTimeout(600_000)

const suite = createGraphDevelopmentSuite('primary')

test.beforeAll(async ({ graphDevelopmentDaemon }) => {
  await suite.setup(process.env.RFC396_E2E_HOME ? undefined : graphDevelopmentDaemon)
})

test.afterAll(async () => {
  await suite.teardown()
})

test('RFC-396 booking journey adapts graphs, publishes the accepted candidate and observes MR merge', async ({
  page,
}) => {
  await suite.journey(
    page,
    'Booking: prevent double reservation',
    'Add a priority rule for concurrent requests',
  )
})
