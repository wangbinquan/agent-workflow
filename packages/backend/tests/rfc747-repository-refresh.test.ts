// RFC-747: a repository whose password has expired keeps its old local copy, and nobody was told: the refresh wrote a
// line and went on, and by whole rounds the job looked well. Each repository is due about seven hours after its own last
// refresh, so with a second one due three hours later every failure was followed by a round that succeeded: counted by
// rounds, such a repository never got past one failure in a row (the design gate simulated 14 days).
//
// The repositories here are real ones behind a local Git server; only the clock is made up.
import { isFailingLongEnough, type FailingJobKey } from '@agent-workflow/shared'
import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import {
  refreshDueRepos,
  startConfiguredSubmoduleRefreshLoop,
} from '@/modules/source-control/infrastructure/local/repositoryMirrorAutoRefresh'
import {
  deleteCachedRepo,
  refreshCachedRepo,
  resolveCachedRepo,
} from '@/modules/source-control/infrastructure/local/repositoryMirrorCache'
import { composeRepositoryWorkspaceStore } from '@/modules/source-control/infrastructure/repositoryWorkspaceStore'
import { createBackgroundJobOutcomes, jobOutcomeReporter } from '@/platform/background/jobOutcomes'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { removeTempDirSync } from './fixtures/tempDir'
import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import {
  clearAllGitHttpBasicAuth,
  credentialedRemoteUrlFor,
  remoteUrlFor,
  startGitHttpRemote,
} from './helpers/gitHttpRemote'
import { runTestGit } from './helpers/testGit'

const HOUR = 3_600_000
const START = 1_800_000_000_000
const REFRESHED = { submoduleAutoRefresh: { enabled: true } }

beforeAll(async () => {
  await startGitHttpRemote()
})

describeEachProvider('RFC-747: a repository that cannot be refreshed', (harness) => {
  let root: string
  let remote: string

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'aw-rfc747-refresh-'))
    const working = join(root, 'working')
    remote = join(root, 'template.git')
    const git = (...args: string[]) => runTestGit(['-C', working, ...args], 30_000)
    mkdirSync(working)
    await git('init', '-b', 'main')
    writeFileSync(join(working, 'README.md'), '# fixture\n')
    await git('add', '.')
    await git(
      '-c',
      'user.email=aw-test@example.com',
      '-c',
      'user.name=AW Test',
      'commit',
      '-m',
      'init',
    )
    await git('clone', '--bare', working, remote)
  })

  afterEach(() => removeTempDirSync(root))

  function platform() {
    let at = START
    const now = () => at
    const store = composeRepositoryWorkspaceStore(
      harness.db,
      composeRepositoryWorkspacePorts(harness.db),
    )
    const appHome = join(root, 'home')
    const outcomes = createBackgroundJobOutcomes<FailingJobKey>({ now })
    const rounds = jobOutcomeReporter(outcomes, 'submodule-refresh')
    return {
      store,
      appHome,
      now,
      rounds,
      failing: () => outcomes.failing(),
      counted: () => outcomes.failing().map(({ piece, failures }) => [piece, failures]),
      pass: (ms: number) => void (at += ms),
      /** The job wakes up once an hour. */
      async roundAt(hour: number) {
        at = START + hour * HOUR
        await refreshDueRepos(store, REFRESHED, rounds, { now, appHome })
      },
      /** A repository somebody used today, which the job refreshed last at `refreshedAt`. */
      async repository(name: string, refreshedAt: number | null = null) {
        const bare = join(root, `${name}.git`)
        cpSync(remote, bare, { recursive: true })
        const { cached } = await resolveCachedRepo(
          { store, appHome, fetchOnReuse: false },
          { url: remoteUrlFor(bare) },
        )
        const { cachedRepos } = tablesOf(harness.db)
        const row = eq(cachedRepos.id, cached.id)
        await harness.db
          .update(cachedRepos)
          .set({ lastFetchedAt: START, lastAutoRefreshAt: refreshedAt, lastSubmoduleSyncOk: null })
          .where(row)
        return {
          id: cached.id,
          url: cached.urlRedacted,
          /** The server asks for a password from now on, and the platform has none. */
          passwordExpires: () => void credentialedRemoteUrlFor(bare, 'user', 'new-password'),
          wasRefreshed: async () =>
            (await harness.db.select().from(cachedRepos).where(row))[0]?.lastSubmoduleSyncOk ===
            true,
        }
      },
    }
  }

  test('it is listed within a day, however often the others are refreshed in between', async () => {
    const { repository, roundAt, counted, failing } = platform()
    // Due three hours after the broken one, every time.
    const inBetween = await repository('in-between', START - 4 * HOUR)
    const broken = await repository('broken')
    const alongside = await repository('alongside')
    broken.passwordExpires()

    let listedAt: number | null = null
    for (let hour = 0; hour <= 48; hour += 1) {
      await roundAt(hour)
      if (listedAt === null && failing().some(isFailingLongEnough)) listedAt = hour
    }
    // Due at 0, 7, 14, …: the third failure.
    expect(listedAt).toBe(14)
    expect(counted()).toEqual([[broken.url, 7]])
    expect(await inBetween.wasRefreshed()).toBe(true)
    expect(await alongside.wasRefreshed()).toBe(true)
  }, 120_000)

  // A sweep takes the repositories one after the other. It used to note the time of the refresh for all of them at its end,
  // and what somebody had done by hand meanwhile looked older than that (gate, small finding 16).
  test('it is no longer listed when it was refreshed by hand while the others still had their turn', async () => {
    const { store, appHome, now, pass, repository, roundAt, counted } = platform()
    const repositories = [await repository('one'), await repository('other')]
    for (const { passwordExpires } of repositories) passwordExpires()
    const asked: string[] = []
    const find = store.findCachedRepoById.bind(store)
    store.findCachedRepoById = async (id) => {
      asked.push(id)
      if (asked.length === 2) {
        clearAllGitHttpBasicAuth()
        pass(HOUR / 4)
        await refreshCachedRepo({ store, appHome, now }, asked[0]!)
        pass(HOUR / 4)
      }
      return await find(id)
    }
    await roundAt(0)
    const first = repositories.find(({ id }) => id === asked[0])!
    expect(counted()).toEqual([[first.url, 1]])
    await roundAt(1)
    expect(counted()).toEqual([])
  }, 60_000)

  // Until then nothing took it from the list but its own next refresh, which none of the three has.
  test.each([
    'it was refreshed by hand',
    'it was deleted, and was the only one',
    'the refresh was switched off',
  ] as const)(
    'it is listed until its turn comes, and no longer once %s',
    async (event) => {
      const { store, appHome, now, rounds, repository, roundAt, counted } = platform()
      const broken = await repository('broken')
      broken.passwordExpires()
      await roundAt(0)
      expect(counted()).toEqual([[broken.url, 1]])
      await roundAt(1)
      expect(counted()).toEqual([[broken.url, 1]])

      switch (event) {
        case 'it was refreshed by hand':
          clearAllGitHttpBasicAuth()
          await refreshCachedRepo({ store, appHome, now }, broken.id)
          await roundAt(2)
          break
        case 'it was deleted, and was the only one':
          await deleteCachedRepo({ store }, broken.id)
          await roundAt(2)
          break
        case 'the refresh was switched off': {
          let enabled = true
          const job = await startConfiguredSubmoduleRefreshLoop(
            store,
            { read: () => ({ submoduleAutoRefresh: { enabled } }) },
            rounds,
          )
          try {
            enabled = false
            await job.reconfigure()
            await eventually(
              async () => counted(),
              (entries) => entries.length === 0,
            )
          } finally {
            job.stop()
            await job.awaitIdle()
          }
        }
      }
      expect(counted()).toEqual([])
    },
    60_000,
  )
})
