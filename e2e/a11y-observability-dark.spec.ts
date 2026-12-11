// RFC-630 / RFC-632 Track A3: companion a11y spec split from `e2e/a11y.spec.ts` so the
// `/observability` dark-phone sweep runs on its own Playwright worker with 3-page scope
// concurrency, keeping full WCAG 2A/2AA axe coverage across all 7 aspects × 3 scopes.
import { sharedBasicTest as test } from './shared-basic-fixture'
import {
  scanObservationScopesConcurrently,
  seedObservationScopes,
  setDaemonTheme,
} from './helpers/a11yObservability'

test('/observability seven aspects at three scopes pass a11y (390 dark)', async ({
  page,
  daemon,
}) => {
  test.setTimeout(180_000)
  const scopes = await seedObservationScopes(daemon)
  await setDaemonTheme(daemon, 'dark')
  try {
    await scanObservationScopesConcurrently(page, daemon, scopes, '390 dark', {
      width: 390,
      height: 844,
    })
  } finally {
    await setDaemonTheme(daemon, 'light')
  }
})
