// RFC-747 (design §4) — what the settings page asks for every five seconds while it is open: `GET /api/maintenance/status` also
// lists the background jobs that keep failing.
//
// The list is read from memory. It has to come when something is wrong, which is when it is needed: with a configuration file
// nobody can read any more, and while the database is being changed. Who may read the status stays as it was.
import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  failingRowKey,
  isFailingLongEnough,
  MaintenanceStatusSchema,
  RoleSchema,
  type FailingJobKey,
  type MaintenanceStatus,
  type Role,
} from '@agent-workflow/shared'
import { createProviderSessionHttpAdmission } from '@/modules/system-operations/infrastructure/providerSessionHttpAdmission'
import {
  createBackgroundJobOutcomes,
  createSessionJobOutcomes,
  type JobOutcomes,
} from '@/platform/background/jobOutcomes'
import { createSession } from './helpers/auth/sessionStore'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { createUser } from './helpers/userFixture'

const PATH = '/api/maintenance/status'

/** What the maintenance service tells about itself: it is always there in a daemon, and keeps the settings it started with. */
const STATUS: MaintenanceStatus = {
  version: 1,
  worker: { state: 'ready', lastHeartbeatAt: 1, error: null },
  schedule: { kind: 'hourly' },
  nextRunAt: 2,
  active: null,
  last: null,
  backlog: [],
}

describeEachProviderHttpApplication(
  'RFC-747: the maintenance status lists the background jobs that keep failing',
  {
    token: 'a'.repeat(64),
    opencodeVersion: null,
    dbVersion: 1,
    tempPrefix: 'aw-rfc747-api-',
  },
  (scope) => {
    /** The counts of a running session, over a clock the case moves. */
    function counting() {
      let now = 0
      const session = createSessionJobOutcomes(
        createBackgroundJobOutcomes<FailingJobKey>({ now: () => now }),
      )
      session.open()
      return { session, at: (ms: number) => void (now = ms) }
    }

    async function open(jobOutcomes: JobOutcomes<FailingJobKey>) {
      const { app, appHome } = await scope.open({ jobOutcomes, maintenanceStatus: () => STATUS })
      /** Requests of an account with this role. */
      const signedIn = async (role: Role) => {
        const { id: userId } = await createUser(scope.harness.db, {
          username: `the-${role}`,
          displayName: role,
          role,
          password: 'longEnoughPassword',
        })
        const { token } = await createSession({ db: scope.harness.db, userId })
        return (path = PATH) =>
          new Request(`http://localhost${path}`, { headers: { authorization: `Bearer ${token}` } })
      }
      return { app, appHome, signedIn }
    }

    const read = async (answer: Response) => {
      expect(answer.status).toBe(200)
      return MaintenanceStatusSchema.parse(await answer.json())
    }
    const listed = async (answer: Response) => (await read(answer)).failingJobs!

    test('an administrator reads all of them, the one failing longest first; nobody else does', async () => {
      const { session, at } = counting()
      const { app, signedIn } = await open(session)
      at(1_000)
      session.pieceFailed('submodule-refresh', 'https://git.example/shop', new Error('no access'))
      at(2_000)
      session.failed('taskArchive', Object.assign(new Error('no permission'), { code: 'EACCES' }))
      session.seed('scheduled-backup', {
        failures: 4,
        firstFailedAt: 500,
        lastFailedAt: 900,
        reason: null,
      })

      const administrator = await signedIn('admin')
      // One failure is enough to be told: how many make it worth showing is the page's business.
      expect(await listed(await app.fetch(administrator()))).toEqual([
        {
          job: 'scheduled-backup',
          failures: 4,
          firstFailedAt: 500,
          lastFailedAt: 900,
          reason: null,
        },
        {
          job: 'submodule-refresh',
          piece: 'https://git.example/shop',
          failures: 1,
          firstFailedAt: 1_000,
          lastFailedAt: 1_000,
          reason: { code: 'job-failed', message: 'no access' },
        },
        {
          job: 'taskArchive',
          failures: 1,
          firstFailedAt: 2_000,
          lastFailedAt: 2_000,
          reason: { code: 'EACCES', message: 'no permission' },
        },
      ])
      for (const role of RoleSchema.options) {
        if (role === 'admin') continue
        expect([role, (await app.fetch((await signedIn(role))())).status]).toEqual([role, 403])
      }
    })

    test('a code host that was away for a moment does not hide the job that has been failing ever since', async () => {
      const { session, at } = counting()
      const { app, signedIn } = await open(session)
      // Each is due again hours later, so each has failed once, before anything else.
      for (let index = 0; index < 220; index += 1)
        session.pieceFailed('submodule-refresh', `repository ${index}`, new Error('unreachable'))
      session.ended('submodule-refresh')
      for (let round = 1; round <= 120; round += 1) {
        at(round * 30_000)
        session.failed('scheduled-tasks', new Error('no such table'))
      }
      const answer = await read(await app.fetch((await signedIn('admin'))()))
      expect(answer.failingJobs!.filter(isFailingLongEnough)).toMatchObject([
        { job: 'scheduled-tasks', failures: 120 },
      ])
      expect(answer.failingJobsNotListed).toEqual([])
    })

    test('hundreds of webhooks that were set aside neither hide what fails besides, nor are counted wrong', async () => {
      const { session, at } = counting()
      const { app, signedIn } = await open(session)
      for (let round = 0; round < 10; round += 1) {
        at(round * 10_000)
        for (let index = 0; index < 250; index += 1)
          session.pieceFailed('webhook-spool-replay', `shop, ${index}.json`, new Error('refused'))
        session.ended('webhook-spool-replay')
      }
      for (let round = 0; round < 10; round += 1) {
        at(1_000_000 + round * 10_000)
        session.failed('digital-employee-os', new Error('no such table'))
        session.pieceFailed('resource-limits', 'a task', new Error('it cannot be stopped'))
        session.ended('resource-limits')
      }
      const answer = await read(await app.fetch((await signedIn('admin'))()))
      const [webhook] = answer.failingJobs!
      expect(answer.failingJobs!.filter(({ job }) => job !== 'webhook-spool-replay')).toMatchObject(
        [
          { job: 'digital-employee-os', failures: 10 },
          { job: 'resource-limits', piece: 'a task', failures: 10 },
        ],
      )
      expect(answer.failingJobs).toHaveLength(201)
      expect(answer.failingJobsNotListed).toEqual([
        { job: 'webhook-spool-replay', rowKey: failingRowKey(webhook!), count: 51 },
      ])
    })

    test('it comes although the configuration file cannot be read', async () => {
      const { session } = counting()
      const { app, appHome, signedIn } = await open(session)
      const administrator = await signedIn('admin')
      session.failed('scheduled-tasks', new Error('config: failed to parse'))
      const file = join(appHome, 'config.json')
      const intact = readFileSync(file)
      writeFileSync(file, '{ "maxConcurrentNodes": ')
      try {
        expect((await app.fetch(administrator('/api/config'))).status).toBe(500)
        expect(await listed(await app.fetch(administrator()))).toMatchObject([
          { job: 'scheduled-tasks', reason: { message: 'config: failed to parse' } },
        ])
      } finally {
        writeFileSync(file, intact)
      }
    })

    test('it comes while the database is being changed, with what was counted until then', async () => {
      const { session } = counting()
      const { app, signedIn } = await open(session)
      const administrator = await signedIn('admin')
      session.failed('fusion-reconcile', new Error('before the change'))
      // The daemon stops its jobs, then turns away every request that is not about the change.
      session.close()
      session.failed('memory-distill', new Error('cut short by the change'))
      const { run } = createProviderSessionHttpAdmission()
      const ask = (path?: string) => {
        const request = administrator(path)
        return run(request, async () => await app.fetch(request))
      }
      expect((await ask('/api/config')).status).toBe(503)
      expect(await listed(await ask())).toMatchObject([
        { job: 'fusion-reconcile', failures: 1, reason: { message: 'before the change' } },
      ])
    })
  },
)
