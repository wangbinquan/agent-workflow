import { expect, test } from 'bun:test'
import { createSession } from './helpers/auth/sessionStore'
import { createUser } from './helpers/userFixture'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { createReviewChecks } from '@/modules/memory/application/reviewChecks'
import { createReviewCheckStore } from '@/modules/memory/infrastructure/reviewCheckStore'
import { mountReviewCheckRoutes } from '@/modules/memory/inbound/http/reviewCheckRoutes'
import { errorHandler } from '@/platform/http/errorResponse'
import { Hono, type Context } from 'hono'
import { author, source } from './helpers/reviewExperiment'

describeEachProviderHttpApplication(
  'RFC-701/702/703 registered HTTP application',
  {
    token: 'e'.repeat(64),
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-review-contracts-',
  },
  (scope) => {
    test('exact route errors distinguish unavailable evidence from an invalid draft or report filter', async () => {
      const { app } = await scope.open()
      const admin = await createUser(scope.harness.db, {
        username: 'review-admin',
        displayName: 'Admin',
        role: 'admin',
        password: 'longEnoughPassword',
      })
      const token = (await createSession({ db: scope.harness.db, userId: admin.id })).token
      const request = async (path: string, data?: unknown) =>
        app.request('/api/' + path, {
          method: data === undefined ? 'GET' : 'POST',
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          ...(data === undefined ? {} : { body: JSON.stringify(data) }),
        })
      async function invalid(path: string, code: string, data?: unknown, status = 422) {
        const reply = await request(path, data)
        expect(reply.status, path + ' ' + (await reply.clone().text())).toBe(status)
        expect(await reply.json()).toMatchObject({ ok: false, code })
      }
      await invalid(
        'development-designs/unknown/acceptance-review',
        'graph-design-not-found',
        undefined,
        404,
      )
      await invalid('review-runs/targets?before=-1', 'invalid-review-search')
      await invalid('review-checks/source?taskId=x', 'review-check-invalid')
      await invalid('review-checks?repoId=alpha&size=80', 'review-check-invalid')
      await invalid('review-checks/missing', 'review-check-not-found', undefined, 404)
      for (const path of [
        'review-checks',
        'review-checks/x/revisions',
        'review-checks/x/actions',
        'review-checks/x/trials/preview',
        'check-trials/id/observations',
        'check-trials/id/cancel',
        'check-trials/id/judgments',
      ]) {
        await invalid(path, 'review-check-invalid', null)
      }
      await invalid('review-checks/x/actions', 'review-suggestion-route', {
        action: 'suggest',
        expectedVersion: 1,
        expectedRevision: 1,
        requestId: 'a',
      })
      await invalid('workflow-evaluations?status=invalid', 'evaluation-invalid')
      await invalid('workflow-evaluations/missing', 'evaluation-unavailable', undefined, 404)
      for (const path of [
        '',
        '/preview',
        '/x/stop',
        '/x/resume',
        '/x/finish',
        '/x/reveal',
        '/x/cells/s/retries',
        '/x/verdicts',
        '/x/oracle',
        '/x/candidate',
      ]) {
        await invalid('workflow-evaluations' + path, 'evaluation-invalid', [])
      }
      await invalid(
        'observability/evaluations/missing/report?revision=0',
        'evaluation-query-invalid',
      )
      await invalid('observability/capability-groups/preview', 'evaluation-query-invalid', {})
      await invalid('observability/capability-groups', 'evaluation-query-invalid', {
        name: 'invalid',
      })
      for (const path of [
        'review-runs/targets',
        'review-runs/methods',
        'review-checks?repoId=alpha',
        'workflow-evaluations',
      ]) {
        const reply = await request(path)
        expect(reply.status, path + ' ' + (await reply.clone().text())).toBe(200)
        expect(await reply.json()).toMatchObject({ items: [] })
      }
    }, 60000)
    test('a trial id must belong to the exact check returned by the store', async () => {
      const unavailable = async (): Promise<never> => {
        throw new Error('Unexpected secondary call')
      }
      const service = createReviewChecks({
        store: createReviewCheckStore(scope.harness.db),
        source: async () => source,
        runs: {
          visible: async () => true,
          target: unavailable,
          method: unavailable,
          planTrial: unavailable,
          reconcile: unavailable,
          commentOrigin: unavailable,
        },
        designTargets: unavailable,
        watchDestination: unavailable,
        suggest: unavailable,
        handoff: unavailable,
        memoryStatus: unavailable,
      })
      const row = await service.create(author, { ...source, requestId: 'archive' })
      const app = new Hono()
      app.use('*', async (c: Context, next) => {
        c.set('actor', author)
        await next()
      })
      app.onError(errorHandler)
      mountReviewCheckRoutes(app, service)
      const response = await app.request('/api/check-trials/' + row.id + '~other')
      expect(response.status).toBe(422)
      expect(await response.json()).toMatchObject({ code: 'review-trial-not-found' })
    })
  },
)
