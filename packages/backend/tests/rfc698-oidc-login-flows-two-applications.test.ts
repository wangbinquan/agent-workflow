// RFC-698 — the OIDC login flow table belongs to the daemon start, not to the process (RFC-294 S20, identity-access).
//
// Why this file exists: before RFC-698 the table was module state, so every application of one process shared it — a
// login started on one composed application could be completed on any other (the SQLite test pool composes many per
// process and reset the table by hand). Now the daemon start builds one table and hands it to the source and the
// candidate provider applications (an RFC-349 provider switch keeps a login in flight), while applications composed
// separately each bring their own. Here whole applications are composed the way the daemon composes one
// (`composeDaemonApplication` through the test entry), on one database, on both engines, and driven over HTTP:
// · separately composed: a state started on A is unknown to B's callback ("login session expired"), A's own callback
//   reaches the token exchange (the provider's token endpoint is a closed port: "failed to exchange"), and a replay on A
//   is expired again — and the same in reverse;
// · one host table handed to both (the provider-switch shape): a login started on A reaches the token exchange on B;
// · runtime anchor: the table handed to the composition is the one the routes use (a state started over HTTP is in it).
// The wiring guard is `rfc698-oidc-login-flows-host-instance-boundary.test.ts`.
import { expect, test } from 'bun:test'
import type { Hono } from 'hono'
import { createOidcLoginFlows } from '@/modules/identity-access/composition/routes'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createTestOidcProviders } from './helpers/auth/oidcProviders'
import { describeEachProvider } from './helpers/eachProvider'
import {
  registerProviderHttpApplicationLifetime,
  type ProviderHttpApplicationInput,
} from './helpers/providerHttpApplication'

/** Nothing listens on port 1: discovery and the token exchange fail at once, offline. */
const CLOSED = 'http://127.0.0.1:1'
const EXPIRED = 'Your login session expired. Please try again.'
const EXCHANGE_FAILED = 'Failed to exchange the authorization code.'
const open = registerProviderHttpApplicationLifetime()

async function seedProvider(db: PersistenceDb, secretBox: SecretBox, slug: string) {
  return await createTestOidcProviders({ db, secretBox }).create({
    slug,
    displayName: 'Corporate SSO',
    issuerUrl: CLOSED,
    clientId: 'client-1',
    clientSecret: 'secret-1',
    scopes: 'openid',
    provisioning: 'auto',
    allowedEmailDomains: [],
    iconUrl: null,
    enabled: true,
    authorizationEndpoint: `${CLOSED}/oauth/authorize`,
    tokenEndpoint: `${CLOSED}/oauth/token`,
    userinfoEndpoint: `${CLOSED}/api/user`,
  })
}
async function startLogin(app: Hono, slug: string): Promise<string> {
  const res = await app.request(`/api/auth/oidc/${slug}/login/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as { state: string; authorizeUrl: string }
  expect(new URL(body.authorizeUrl).searchParams.get('state')).toBe(body.state)
  return body.state
}
async function callback(app: Hono, slug: string, state: string) {
  const res = await app.request(`/api/auth/oidc/${slug}/callback?code=c&state=${state}`)
  return { status: res.status, text: await res.text() }
}
const expired = { status: 400, text: expect.stringContaining(EXPIRED) }
const exchanged = { status: 400, text: expect.stringContaining(EXCHANGE_FAILED) }

describeEachProvider('RFC-698 OIDC login flows across applications on one database', (h) => {
  const compose = (input: Partial<ProviderHttpApplicationInput> = {}) =>
    open(h.applicationBinding, { token: 'rfc698-token', dbVersion: 1, ...input })

  for (const [starter, finisher] of [
    ['A', 'B'],
    ['B', 'A'],
  ] as const) {
    test(`separately composed: a login started on ${starter} is unknown to ${finisher}`, async () => {
      const a = await compose()
      const b = await compose()
      const apps = { A: a, B: b }
      const slug = `corp-${starter.toLowerCase()}`
      await seedProvider(h.db, a.secretBox, slug)
      const state = await startLogin(apps[starter].app, slug)
      // The other application's table has no such state; its miss does not remove the starter's entry.
      expect(await callback(apps[finisher].app, slug, state)).toEqual(expired)
      // The starter's own callback consumes it and reaches the token exchange (a closed port)…
      expect(await callback(apps[starter].app, slug, state)).toEqual(exchanged)
      // …once: the replay is expired.
      expect(await callback(apps[starter].app, slug, state)).toEqual(expired)
    })
  }

  test('one host table handed to two applications (the provider-switch shape): the login completes on the other', async () => {
    const host = createOidcLoginFlows()
    const source = await compose({ oidcLoginFlows: host })
    const candidate = await compose({ oidcLoginFlows: host })
    await seedProvider(h.db, source.secretBox, 'corp')
    const state = await startLogin(source.app, 'corp')
    expect(await callback(candidate.app, 'corp', state)).toEqual(exchanged)
    expect(await callback(source.app, 'corp', state)).toEqual(expired)
    expect(await callback(candidate.app, 'corp', state)).toEqual(expired)
  })

  test('runtime anchor: the routes of a composed application use the table handed to it', async () => {
    const handed = createOidcLoginFlows()
    const application = await compose({ oidcLoginFlows: handed })
    const provider = await seedProvider(h.db, application.secretBox, 'corp')
    const state = await startLogin(application.app, 'corp')
    const flow = handed.consume(state)
    expect(flow).toMatchObject({
      providerId: provider.id,
      redirectUri: 'http://localhost/api/auth/oidc/corp/callback',
    })
    expect(flow?.postLoginRedirect).toBeUndefined()
    // Consumed through the handed table, so the application's own callback no longer finds it.
    expect(await callback(application.app, 'corp', state)).toEqual(expired)
    // A fresh table of the test's own was never used by the application.
    expect(createOidcLoginFlows().consume(state)).toBeNull()
  })
})
