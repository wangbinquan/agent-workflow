// RFC-632 Track A3: companion spec split from `e2e/rfc396-graph-development-recovery.spec.ts`
// so the notification / abrupt-restart MR-close journey runs in its own Playwright worker
// and daemon lifecycle without reducing coverage.
import { test } from '@playwright/test'
import { createGraphDevelopmentSuite } from './helpers/rfc396GraphDevelopment'

test.setTimeout(600_000)

const suite = createGraphDevelopmentSuite('notification')

test.beforeAll(async () => {
  await suite.setup()
})

test.afterAll(async () => {
  await suite.teardown()
})

test('RFC-396 notification journey adapts graphs and observes MR close without merging', async ({
  page,
}) => {
  await suite.journey(
    page,
    'Notifications: deliver asynchronous messages',
    'Add duplicate and out-of-order handling',
    'closed',
  )
})
