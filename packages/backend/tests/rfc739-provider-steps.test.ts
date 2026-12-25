// RFC-739 (design §2.5): what a start leaves out, or refuses, because of the database it runs on is in the program every
// start runs by. `rfc391-neutral-daemon-graph` and `rfc370-v9-sqlite-root-selections` see it in a composed application.
import { describe, expect, test } from 'bun:test'
import {
  DAEMON_BOOT_STEPS,
  NotApplicable,
  providerBootStep,
  requireDeploymentProvider,
} from '@/bootstrap/daemonLifecycleProgram'

const DATABASES = ['sqlite', 'postgresql'] as const

test('a deployment made for one database refuses to start on the other; one made for none starts on both', () => {
  expect(() => requireDeploymentProvider('postgresql', 'sqlite')).toThrow(
    'hosted-deployment-requires-postgresql',
  )
  expect(() => requireDeploymentProvider('postgresql', 'postgresql')).not.toThrow()
  for (const selected of DATABASES)
    expect(() => requireDeploymentProvider(null, selected)).not.toThrow()
})

describe('a step of the start', () => {
  const run = () => undefined

  test('that is declared for one database is left out on the other', () => {
    expect(providerBootStep('postgresql', 'daemon-identity', run)).toBe(run)
    expect(providerBootStep('sqlite', 'daemon-identity', run)).toBe(NotApplicable)
  })

  test('without such a declaration is made on both', () => {
    const everywhere = DAEMON_BOOT_STEPS.filter((step) => !('providers' in step))
    expect(everywhere.length).toBeGreaterThan(0)
    for (const { id } of everywhere)
      for (const provider of DATABASES) expect(providerBootStep(provider, id, run)).toBe(run)
  })
})
