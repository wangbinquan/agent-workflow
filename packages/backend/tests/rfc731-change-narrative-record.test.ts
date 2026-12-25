// RFC-731 — locks the change narrative's record: one row per task says which generation runs and how the last one ended.
//
// What was broken: that state lived in the process's memory. A restart left the page on "generating" or on nothing, a
// second application on the same database started a second paid model call, nothing could be canceled, a failure was
// forgotten after a minute, and a run that had been given up could still store its text.
//
// What these cases assert (design of RFC-731):
//   - §1, §2.1 step 6, §2.2, §2.3 — claiming, ending, canceling and interrupting are conditional updates: each has its
//     counter-examples (not this generation, not running any more, no row), column by column, on both engines;
//   - §2.1 — a request while one runs computes nothing; four at once make one model call; a cleaned-up worktree, a missing
//     base commit, a silent platform and a failing enumeration are told apart;
//   - §2.2, §6 — an end that cannot be written, and a task deleted before the claim or before the end;
//   - §2.5, §11.7 — the narrative of an earlier version (file, hosted object) is served while the row has none, and
//     reading never writes;
//   - §3 — the failure codes, the text they come with (readable, its end kept), the group keys, and what a viewer is told
//     for every state.
//
// "The late result changes nothing" is asserted in one order only: end the held run, wait until the application's work
// has drained, then read the row. Read earlier, it still shows what stood before the late write.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CHANGE_NARRATIVE_FAILURE_CODES,
  changeEntryKey,
  computeSummary,
  type ChangeNarrative,
  type ChangeNarrativeLastAttempt,
  type StructuralDiff,
} from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type {
  FrozenSystemRuntime,
  SystemRuntimeSnapshotParticipant,
} from '@/modules/runtime-management/public/participants'
import type {
  RepositoryRevisionContent,
  RepositoryRevisionContentFactory,
} from '@/modules/source-control/public/participants'
import { createTaskInsightSnapshotQuery } from '@/modules/task-execution/infrastructure/taskInsightSnapshotQuery'
import type { ChangeNarrativeRunParticipant } from '@/modules/task-execution/public/participants'
import { createCallGraphIndexCache } from '@/modules/workspace-insight/application/callGraph/callTargets'
import {
  buildNarrativeInput,
  cancelChangeNarrative,
  readChangeNarrativeStatus,
  triggerChangeNarrative,
  type ChangeNarrativeDeps,
} from '@/modules/workspace-insight/application/changeNarrative'
import { createRunningNarratives } from '@/modules/workspace-insight/application/changeNarrativeRuns'
import type { ChangeNarrativeRecords } from '@/modules/workspace-insight/application/ports/changeNarrativeRecords'
import type { CodeReviewArtifactStore } from '@/modules/workspace-insight/application/ports/codeReviewArtifacts'
import { composeLocalCodeReviewArtifacts } from '@/modules/workspace-insight/composition/codeReviewArtifacts'
import { composeCrewStationCodeReviewArtifacts } from '@/modules/workspace-insight/composition/crewstationCodeReviewArtifacts'
import { composeTaskWorkspaceInsight } from '@/modules/workspace-insight/composition/taskWorkspaceInsight'
import {
  CHANGE_NARRATIVE_ATTEMPT_STATES,
  changeNarrativeStatusOf,
  type ChangeNarrativeAttempt,
  type ChangeNarrativeOutcome,
} from '@/modules/workspace-insight/domain/changeNarrativeAttempt'
import {
  CHANGE_NARRATIVE_FAILURE_TEXT_MAX_CHARS,
  changeNarrativeFailureText,
} from '@/modules/workspace-insight/domain/changeNarrativeFailureText'
import { createChangeNarrativeRecords } from '@/modules/workspace-insight/infrastructure/changeNarrativeRecords'
import { HOSTED_CODE_REVIEW_OWNER } from '@/modules/workspace-insight/infrastructure/crewstation/objectCodeReviewArtifacts'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { DomainError } from '@/platform/errors/domainErrors'
import { runGit } from '@/platform/execution/local/gitProcess'
import type { Logger } from '@/platform/logging/logger'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne, type PersistenceInsertValues } from '@/platform/persistence/singleInsert'
import {
  changesBarrier,
  GOOD_OUTPUT,
  heldRunner,
  narrativeRow,
  seedNarrativeRow,
  seedNarrativeTask,
  settleAfterCase,
  storedNarrative,
  type HoldOptions,
} from './helpers/changeNarrativeFixture'
import { describeEachProvider } from './helpers/eachProvider'
import { taskFixture, workflowFixture, type TaskFixtureSpec } from './helpers/model'
import { recordOwnStatements } from './helpers/ownStatements'
import { registerProviderFixtureCleanup } from './helpers/providerFixtureCleanup'
import { useScopedEnv } from './helpers/scopedEnv'
import { localCodeReviewReads, localRevisionContent } from './helpers/workspaceInsightReads'

const scopedEnv = useScopedEnv()
/** Several git processes per case. */
const TIMEOUT = 30_000

// The standalone artifact store (stored structural diffs, narratives of earlier versions) reads under the app home.
let home: string
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'aw-rfc731-record-'))
})
beforeEach(() => {
  scopedEnv.set('AGENT_WORKFLOW_HOME', home)
})
afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

const RUNTIME: FrozenSystemRuntime = {
  purpose: 'change-narrative',
  name: 'opencode',
  protocol: 'opencode',
  model: null,
  isSandbox: false,
  configDir: { env: 'OPENCODE_CONFIG_DIR', name: '.opencode' },
}

const EARLIER = storedNarrative()
const EARLIER_JSON = JSON.stringify(EARLIER)
const NEWER = storedNarrative({ overview: 'The newer narrative.', generatedAt: 9_000 })

/** The codes the page has its own sentence for; a carried-over code is not among them. */
const OWN_CODES: readonly (string | null)[] = CHANGE_NARRATIVE_FAILURE_CODES

/** The model's answer with another overview: a second narrative that can be told from the first. */
const answer = (overview: string) => ({
  ok: true as const,
  text: JSON.stringify({ ...GOOD_OUTPUT, overview }),
})

interface LogLine {
  readonly level: 'debug' | 'info' | 'warn' | 'error'
  readonly message: string
  readonly fields?: Record<string, unknown>
}

function recordingLog(): { readonly log: Logger; readonly lines: LogLine[] } {
  const lines: LogLine[] = []
  const record =
    (level: LogLine['level']) =>
    (message: string, fields?: Record<string, unknown>): void => {
      lines.push({ level, message, ...(fields === undefined ? {} : { fields }) })
    }
  const log: Logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    child: () => log,
  }
  return { log, lines }
}

/** The error a refused request answers with. */
async function refusal(request: Promise<unknown>): Promise<unknown> {
  try {
    await request
  } catch (error) {
    return error
  }
  throw new Error('the request was not refused')
}

/** The local revision content with some of its reads replaced. */
function contentWith(
  patch: (content: RepositoryRevisionContent) => Partial<RepositoryRevisionContent>,
): RepositoryRevisionContentFactory {
  return {
    bind(workspaceRef) {
      const content = localRevisionContent.bind(workspaceRef)
      return Object.freeze({ ...content, ...patch(content) })
    },
  }
}

/** A narrative where versions before RFC-731 left it in a standalone installation. */
function writeLegacyFile(taskId: string, text: string): void {
  const directory = join(home, 'structural-diffs', taskId)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'narrative-task.json'), text)
}

/**
 * The hosted artifact store over an object journal, and the numbered narratives those versions published into it.
 * `onFind` runs before each query of the journal, with its number (from 1).
 */
function hostedArtifacts(onFind: (query: number) => void = () => undefined) {
  const objects = new Map<string, Uint8Array>()
  let queries = 0
  let lost = false
  const store = composeCrewStationCodeReviewArtifacts({
    publications: {
      async publish() {
        throw new Error('nothing is published here')
      },
      async find(owner, key) {
        queries += 1
        onFind(queries)
        const id = `${owner}/${key}`
        const bytes = objects.get(id)
        return bytes === undefined ? null : { id, sha256: 'x'.repeat(64), size: bytes.byteLength }
      },
      async release() {
        throw new Error('nothing is released here')
      },
      async scopes() {
        throw new Error('nothing is swept here')
      },
    },
    objects: {
      async read(id) {
        const bytes = lost ? undefined : objects.get(id)
        if (bytes === undefined) throw new Error(`no object ${id}`)
        return bytes
      },
    },
  })
  return {
    store,
    /** The journal still names the objects; reading one fails. */
    loseObjects: () => void (lost = true),
    publishLegacy(taskId: string, index: number, text: string): void {
      objects.set(
        `${HOSTED_CODE_REVIEW_OWNER}/${taskId}/narrative/${index}`,
        Buffer.from(text, 'utf8'),
      )
    },
  }
}

function countingLegacyReads(store: CodeReviewArtifactStore) {
  const counted = { reads: 0 }
  const artifacts: CodeReviewArtifactStore = {
    ...store,
    async readLegacyNarrative(taskId) {
      counted.reads += 1
      return store.readLegacyNarrative(taskId)
    },
  }
  return { artifacts, counted }
}

/** A repository with one commit and the same change `seedNarrativeTask` makes; its base commit. */
async function changedRepository(directory: string): Promise<string> {
  mkdirSync(directory, { recursive: true })
  const git = async (...args: string[]): Promise<string> => {
    const result = await runGit(directory, args)
    if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
    return result.stdout.trim()
  }
  await git('init', '-q', '-b', 'main')
  writeFileSync(join(directory, 'a.py'), 'class A:\n    def m(self):\n        return 1\n')
  await git('add', 'a.py')
  await git('-c', 'user.email=t@t.test', '-c', 'user.name=t', 'commit', '-q', '-m', 'init')
  writeFileSync(join(directory, 'a.py'), 'class A:\n    def m(self):\n        return 2\n')
  writeFileSync(join(directory, 'notes.md'), '# notes\nhello\n')
  return git('rev-parse', 'HEAD')
}

function structuralDiffOf(taskId: string): StructuralDiff {
  return {
    scope: 'task',
    taskId,
    fromRef: 'base',
    toRef: 'WORKTREE',
    engine: 'baseline',
    status: 'ok',
    files: [],
    dependencyChanges: [],
    impact: [],
    classEdges: [],
    summary: computeSummary([], []),
  }
}

/** `db`, with `then` run between the claiming statement's end and whatever its caller does next. */
function afterClaiming(db: PersistenceDb, then: (rows: unknown) => Promise<void>): PersistenceDb {
  const wrap = (builder: object): object =>
    new Proxy(builder, {
      get(target, property) {
        if (property === 'then') {
          return (
            onFulfilled?: ((value: unknown) => unknown) | null,
            onRejected?: ((reason: unknown) => unknown) | null,
          ) =>
            Promise.resolve(target as PromiseLike<unknown>)
              .then(async (rows) => {
                await then(rows)
                return rows
              })
              .then(onFulfilled, onRejected)
        }
        const value: unknown = Reflect.get(target, property, target)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => wrap(Reflect.apply(value, target, args) as object)
      },
    })
  return new Proxy(db, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      if (property !== 'insert') return value.bind(target) as unknown
      return (...args: unknown[]) => wrap(Reflect.apply(value, target, args) as object)
    },
  })
}

describeEachProvider('RFC-731 change narrative record', (h) => {
  /** A task without a repository, for the cases that only need its id. */
  async function plainTask(patch: Partial<TaskFixtureSpec> = {}): Promise<string> {
    const id = patch.id ?? ulid()
    await workflowFixture(h.db, {
      id: `wf-${id}`,
      name: `wf-${id}`,
      definition: JSON.stringify({ nodes: [], edges: [] }),
    })
    await taskFixture(h.db, {
      id,
      name: 'narrative',
      workflowId: `wf-${id}`,
      workflowSnapshot: JSON.stringify({ nodes: [], edges: [] }),
      repoPath: `/nowhere/${id}`,
      worktreePath: `/nowhere/${id}`,
      baseBranch: 'main',
      branch: `agent-workflow/${id}`,
      status: 'done',
      inputs: '{}',
      startedAt: 1,
      finishedAt: 2,
      baseCommit: 'base',
      ...patch,
    })
    return id
  }

  /** A task whose changed repositories are mounted below (or, for `''`, at) its root directory. */
  async function groupTask(
    mounts: readonly string[],
    patch: Partial<TaskFixtureSpec> & { readonly recordBase?: boolean } = {},
  ): Promise<{ readonly id: string; readonly root: string }> {
    const { recordBase = true, ...task } = patch
    const root = mkdtempSync(join(tmpdir(), 'aw-narrative-group-'))
    registerProviderFixtureCleanup(h.db, async () => rmSync(root, { recursive: true, force: true }))
    const id = ulid()
    const repos: NonNullable<TaskFixtureSpec['repos']>[number][] = []
    for (const [repoIndex, mountPath] of mounts.entries()) {
      const directory = join(root, mountPath)
      const baseCommit = await changedRepository(directory)
      // As the platform prepares a worktree: a member mounted inside the root one is not the root's own change.
      if (mountPath === '') {
        const members = mounts.filter((member) => member !== '')
        mkdirSync(join(root, '.git/info'), { recursive: true })
        writeFileSync(
          join(root, '.git/info/exclude'),
          members.map((member) => `/${member}/\n`).join(''),
        )
      }
      repos.push({
        repoIndex,
        mountPath,
        repoPath: directory,
        worktreePath: directory,
        baseBranch: 'main',
        branch: `agent-workflow/${id}`,
        baseCommit: recordBase ? baseCommit : null,
      })
    }
    await plainTask({
      id,
      repoPath: root,
      worktreePath: root,
      baseCommit: null,
      status: 'running',
      finishedAt: null,
      repos,
      ...task,
    })
    return { id, root }
  }

  async function deleteTask(taskId: string): Promise<void> {
    const { tasks } = tablesOf(h.db)
    await h.db.delete(tasks).where(eq(tasks.id, taskId))
  }

  /** Give the task this row instead of the one it has. */
  async function replaceRow(patch: Parameters<typeof seedNarrativeRow>[1]) {
    const { changeNarratives } = tablesOf(h.db)
    await h.db.delete(changeNarratives).where(eq(changeNarratives.taskId, patch.taskId))
    return seedNarrativeRow(h.db, patch)
  }

  /** The use cases as one application composes them, its model runs held and its clock counting up. */
  function open(
    options: {
      readonly hold?: HoldOptions
      readonly deps?: Partial<ChangeNarrativeDeps>
      readonly alsoHeld?: readonly { release(): void }[]
    } = {},
  ) {
    const { work, control } = createApplicationWork()
    const held = heldRunner(options.hold)
    const { log, lines } = recordingLog()
    let clock = 10_000
    const deps: ChangeNarrativeDeps = {
      workspace: localCodeReviewReads(createTaskInsightSnapshotQuery(h.db)),
      records: createChangeNarrativeRecords(h.db),
      running: createRunningNarratives(),
      runtimes: { freeze: async () => RUNTIME },
      runner: held.runner,
      work,
      now() {
        clock += 1
        return clock
      },
      pause: async () => undefined,
      log,
      ...options.deps,
    }
    settleAfterCase(h.db, { held: [held, ...(options.alsoHeld ?? [])], work: [control] })
    const drained = async (): Promise<void> => {
      expect(await control.drain(Date.now() + 10_000)).toEqual({ drained: true })
    }
    const request = (taskId: string) => triggerChangeNarrative(deps, taskId)
    return {
      deps,
      held,
      control,
      lines,
      drained,
      request,
      cancel: (taskId: string) => cancelChangeNarrative(deps, taskId),
      status: (taskId: string) =>
        readChangeNarrativeStatus(deps.records, deps.workspace.artifacts, taskId),
      /** Request a generation and wait until its model runs. */
      async start(taskId: string) {
        const runs = held.requests.length
        const answered = await request(taskId)
        await held.enteredRuns(runs + 1)
        return answered
      },
      /** Request a generation, end its model run with `result` and wait until the end is recorded. */
      async generate(taskId: string, result?: Parameters<typeof held.finish>[0]) {
        const runs = held.requests.length
        await request(taskId)
        await held.enteredRuns(runs + 1)
        held.finish(result)
        await drained()
      },
    }
  }

  const UNSUCCESSFUL = ['failed', 'interrupted', 'canceled'] as const

  /** Generate once more without success; what a viewer must then be told about it. */
  async function regenerateWithoutSuccess(
    app: ReturnType<typeof open>,
    taskId: string,
    ending: (typeof UNSUCCESSFUL)[number],
  ): Promise<ChangeNarrativeLastAttempt> {
    await app.start(taskId)
    if (ending === 'failed') app.held.finish({ ok: false, status: 'timeout' })
    else if (ending === 'interrupted') app.control.close()
    else await app.cancel(taskId)
    await app.drained()
    app.control.reopen()
    const row = await narrativeRow(h.db, taskId)
    expect(row?.attemptState).toBe(ending)
    if (ending === 'failed') expect(OWN_CODES).toContain(row!.attemptErrorCode)
    const at = row!.attemptFinishedAt!
    return ending === 'failed'
      ? {
          outcome: ending,
          code: 'narrative-run-timeout',
          message: 'narrative agent run failed: timeout',
          at,
        }
      : { outcome: ending, at }
  }

  describe('the conditional updates', () => {
    test('claim: inserts, or takes over a done / failed / interrupted / canceled row and keeps its narrative; a running row is refused and unchanged', async () => {
      const taskId = await plainTask()
      const records = createChangeNarrativeRecords(h.db)

      expect(await records.claim(taskId, 'first', 5_000)).toEqual({ kind: 'claimed' })
      const inserted = {
        taskId,
        narrativeJson: null,
        attemptId: 'first',
        attemptState: 'running' as const,
        attemptStartedAt: 5_000,
        attemptFinishedAt: null,
        attemptErrorCode: null,
        attemptError: null,
      }
      expect(await narrativeRow(h.db, taskId)).toEqual(inserted)
      expect(await records.claim(taskId, 'second', 6_000)).toEqual({
        kind: 'taken',
        startedAt: 5_000,
      })
      expect(await narrativeRow(h.db, taskId)).toEqual(inserted)

      for (const attemptState of ['done', 'failed', 'interrupted', 'canceled'] as const) {
        await replaceRow({ taskId, attemptState, narrativeJson: EARLIER_JSON })
        expect(await records.claim(taskId, 'next', 7_000)).toEqual({ kind: 'claimed' })
        const claimed = {
          taskId,
          narrativeJson: EARLIER_JSON,
          attemptId: 'next',
          attemptState: 'running' as const,
          attemptStartedAt: 7_000,
          attemptFinishedAt: null,
          attemptErrorCode: null,
          attemptError: null,
        }
        expect(await narrativeRow(h.db, taskId)).toEqual(claimed)
        // A failure's columns do not come back with the generation that follows it.
        expect(
          await records.finish(taskId, 'next', { state: 'done', narrative: NEWER }, 8_000),
        ).toBe(true)
        expect(await narrativeRow(h.db, taskId)).toEqual({
          ...claimed,
          narrativeJson: JSON.stringify(NEWER),
          attemptState: 'done',
          attemptFinishedAt: 8_000,
        })
      }

      const running = await replaceRow({
        taskId,
        attemptState: 'running',
        narrativeJson: EARLIER_JSON,
      })
      expect(await records.claim(taskId, 'second', 9_000)).toEqual({
        kind: 'taken',
        startedAt: running.attemptStartedAt,
      })
      expect(await narrativeRow(h.db, taskId)).toEqual(running)
    })

    const outcomes: readonly ChangeNarrativeOutcome[] = [
      { state: 'done', narrative: NEWER },
      { state: 'failed', failure: { code: 'narrative-run-failed', message: 'it broke' } },
      { state: 'interrupted' },
    ]

    test('finish: done writes the narrative and the state together; failed and interrupted keep the stored narrative', async () => {
      const taskId = await plainTask()
      const records = createChangeNarrativeRecords(h.db)
      const written = {
        done: {
          narrativeJson: JSON.stringify(NEWER),
          attemptErrorCode: null,
          attemptError: null,
        },
        failed: {
          narrativeJson: EARLIER_JSON,
          attemptErrorCode: 'narrative-run-failed',
          attemptError: 'it broke',
        },
        interrupted: { narrativeJson: EARLIER_JSON, attemptErrorCode: null, attemptError: null },
      }
      for (const outcome of outcomes) {
        await replaceRow({
          taskId,
          attemptId: 'this',
          attemptState: 'running',
          narrativeJson: EARLIER_JSON,
        })
        expect(await records.finish(taskId, 'this', outcome, 8_000)).toBe(true)
        expect(await narrativeRow(h.db, taskId)).toEqual({
          taskId,
          attemptId: 'this',
          attemptState: outcome.state,
          attemptStartedAt: 1_000,
          attemptFinishedAt: 8_000,
          ...written[outcome.state],
        })
      }
    })

    test('finish: another attempt id, an attempt no longer running, or no row changes nothing', async () => {
      const taskId = await plainTask()
      const withoutRow = await plainTask()
      const records = createChangeNarrativeRecords(h.db)
      for (const outcome of outcomes) {
        const running = await replaceRow({
          taskId,
          attemptId: 'this',
          attemptState: 'running',
          narrativeJson: EARLIER_JSON,
        })
        expect(await records.finish(taskId, 'another', outcome, 8_000)).toBe(false)
        expect(await narrativeRow(h.db, taskId)).toEqual(running)

        for (const attemptState of ['done', 'failed', 'interrupted', 'canceled'] as const) {
          const ended = await replaceRow({
            taskId,
            attemptId: 'this',
            attemptState,
            narrativeJson: EARLIER_JSON,
          })
          expect(await records.finish(taskId, 'this', outcome, 8_000)).toBe(false)
          expect(await narrativeRow(h.db, taskId)).toEqual(ended)
        }

        expect(await records.finish(withoutRow, 'this', outcome, 8_000)).toBe(false)
        expect(await narrativeRow(h.db, withoutRow)).toBeNull()
      }
    })

    test('cancel: a running row; nothing running or no row changes nothing; twice is once', async () => {
      const taskId = await plainTask()
      const other = await plainTask()
      const records = createChangeNarrativeRecords(h.db)

      expect(await records.cancel(taskId, 8_000)).toBeNull()
      expect(await narrativeRow(h.db, taskId)).toBeNull()

      for (const attemptState of ['done', 'failed', 'interrupted', 'canceled'] as const) {
        const ended = await replaceRow({ taskId, attemptState, narrativeJson: EARLIER_JSON })
        expect(await records.cancel(taskId, 8_000)).toBeNull()
        expect(await narrativeRow(h.db, taskId)).toEqual(ended)
      }

      const running = await replaceRow({
        taskId,
        attemptState: 'running',
        narrativeJson: EARLIER_JSON,
      })
      const otherRunning = await seedNarrativeRow(h.db, { taskId: other, attemptState: 'running' })
      expect(await records.cancel(taskId, 8_000)).toEqual({ attemptId: running.attemptId })
      const canceled = { ...running, attemptState: 'canceled' as const, attemptFinishedAt: 8_000 }
      expect(await narrativeRow(h.db, taskId)).toEqual(canceled)
      expect(await narrativeRow(h.db, other)).toEqual(otherRunning)
      expect(await records.cancel(taskId, 9_000)).toBeNull()
      expect(await narrativeRow(h.db, taskId)).toEqual(canceled)
    })

    test('cancel first, then the result: canceled stays; the result first, then cancel: done stays', async () => {
      const records = createChangeNarrativeRecords(h.db)
      const done: ChangeNarrativeOutcome = { state: 'done', narrative: NEWER }

      const canceledFirst = await plainTask()
      await records.claim(canceledFirst, 'a', 5_000)
      expect(await records.cancel(canceledFirst, 6_000)).toEqual({ attemptId: 'a' })
      expect(await records.finish(canceledFirst, 'a', done, 7_000)).toBe(false)
      expect(await narrativeRow(h.db, canceledFirst)).toMatchObject({
        narrativeJson: null,
        attemptState: 'canceled',
        attemptFinishedAt: 6_000,
      })

      const resultFirst = await plainTask()
      await records.claim(resultFirst, 'b', 5_000)
      expect(await records.finish(resultFirst, 'b', done, 6_000)).toBe(true)
      expect(await records.cancel(resultFirst, 7_000)).toBeNull()
      expect(await narrativeRow(h.db, resultFirst)).toMatchObject({
        narrativeJson: JSON.stringify(NEWER),
        attemptState: 'done',
        attemptFinishedAt: 6_000,
      })
    })

    test('interruptRunning changes running rows only and answers how many', async () => {
      const records = createChangeNarrativeRecords(h.db)
      expect(await records.interruptRunning(7_000)).toBe(0)

      const ended = []
      for (const attemptState of ['done', 'failed', 'interrupted', 'canceled'] as const) {
        ended.push(await seedNarrativeRow(h.db, { taskId: await plainTask(), attemptState }))
      }
      const running = [
        await seedNarrativeRow(h.db, { taskId: await plainTask(), attemptState: 'running' }),
        await seedNarrativeRow(h.db, {
          taskId: await plainTask(),
          attemptState: 'running',
          narrativeJson: EARLIER_JSON,
        }),
      ]
      expect(await records.interruptRunning(8_000)).toBe(2)
      for (const row of running) {
        expect(await narrativeRow(h.db, row.taskId)).toEqual({
          ...row,
          attemptState: 'interrupted',
          attemptFinishedAt: 8_000,
        })
      }
      expect(await records.interruptRunning(9_000)).toBe(0)
      for (const row of ended) expect(await narrativeRow(h.db, row.taskId)).toEqual(row)
    })

    test("a failure's text loses NUL characters and is cut to 2,000 characters", async () => {
      const taskId = await plainTask()
      const records = createChangeNarrativeRecords(h.db)
      await records.claim(taskId, 'this', 5_000)
      const message = `a\u0000b\u0000${'x'.repeat(3_000)}`
      expect(
        await records.finish(
          taskId,
          'this',
          { state: 'failed', failure: { code: 'narrative-output-invalid', message } },
          6_000,
        ),
      ).toBe(true)
      const stored = `ab${'x'.repeat(1_998)}`
      const row = await narrativeRow(h.db, taskId)
      expect(row?.attemptError).toBe(stored)
      expect(OWN_CODES).toContain(row!.attemptErrorCode)
      expect((await records.read(taskId))?.attempt).toEqual({
        state: 'failed',
        startedAt: 5_000,
        finishedAt: 6_000,
        failure: { code: 'narrative-output-invalid', message: stored },
      })
    })

    test('a claim the database refuses for anything but the missing task throws that error', async () => {
      const taskId = await plainTask()
      const records = createChangeNarrativeRecords(h.db)
      // The task exists and `attempt_id` may not be null: both engines refuse the statement, not over the foreign key.
      const error = await refusal(records.claim(taskId, null as unknown as string, 5_000))
      expect(error).toBeInstanceOf(Error)
      expect(engineOf(h.db).classifyError(error)).toBe('other')
      expect(await narrativeRow(h.db, taskId)).toBeNull()
    })

    test('the task is deleted after a claim found it taken and before the row is read: task-missing', async () => {
      const taskId = await plainTask()
      await seedNarrativeRow(h.db, { taskId, attemptState: 'running' })
      const claimed: unknown[] = []
      const records = createChangeNarrativeRecords(
        afterClaiming(h.db, async (rows) => {
          claimed.push(rows)
          await deleteTask(taskId)
        }),
      )
      expect(await records.claim(taskId, 'second', 6_000)).toEqual({ kind: 'task-missing' })
      // The claim itself met the running row: it took nothing and raised no foreign key conflict.
      expect(claimed).toEqual([[]])
      expect(await narrativeRow(h.db, taskId)).toBeNull()
    })

    test('the curated release rows read back through the real store', async () => {
      // Hand-authored in the release format, not made by the live writer: nothing else inserts them until a release that
      // contains 0030 is registered.
      const seed = (await Bun.file(
        join(import.meta.dir, 'fixtures/release-upgrade/seeds/epoch2/0030.json'),
      ).json()) as { rows: { table: string; values: Record<string, unknown> }[] }
      const { changeNarratives } = tablesOf(h.db)
      expect(seed.rows.map((row) => row.table)).toEqual(Array(3).fill('change_narratives'))
      for (const { values } of seed.rows) {
        await plainTask({ id: String(values.task_id) })
        const columns = Object.fromEntries(
          Object.entries(values).map(([name, value]) => [
            name.replace(/_([a-z])/gu, (_match, letter: string) => letter.toUpperCase()),
            value,
          ]),
        )
        await insertOne(
          h.db,
          changeNarratives,
          columns as PersistenceInsertValues<typeof changeNarratives>,
        )
      }
      const records = createChangeNarrativeRecords(h.db)
      expect(await records.read('01K3980000085154084C742759')).toEqual({
        narrative: {
          version: 1,
          overview: 'Retries are now idempotent.',
          groups: [{ key: 'src', summary: 'The callback handler ignores a repeated request.' }],
          readingOrder: [{ ref: 'src', why: 'The behavior changes here.' }],
          generatedAt: 1778459580000,
          inputDigest: 'rfc731-digest-done',
        },
        attempt: { state: 'done', startedAt: 1778459570000, finishedAt: 1778459580000 },
      })
      expect(await records.read('01K398000037CCE521AC9029CB')).toEqual({
        narrative: {
          version: 1,
          overview: 'The earlier narrative stays readable.',
          groups: [],
          readingOrder: [],
          generatedAt: 1778459580000,
          inputDigest: 'rfc731-digest-before',
        },
        attempt: {
          state: 'failed',
          startedAt: 1778459590000,
          finishedAt: 1778459600000,
          failure: {
            code: 'narrative-output-invalid',
            message: 'The model did not answer in the requested format.',
          },
        },
      })
      expect(await records.read('01K3980000E157014A45EA029A')).toEqual({
        narrative: null,
        attempt: { state: 'running', startedAt: 1778459610000 },
      })
    })
  })

  describe('a generation from its request to its end', () => {
    test(
      'claiming for a task that is gone answers 404 task-not-found, not a database error',
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const records = createChangeNarrativeRecords(h.db)
        expect(await records.claim('no-such-task', 'a', 5_000)).toEqual({ kind: 'task-missing' })

        // Deleted after the request read the task, before its generation took the row.
        const app = open({
          deps: {
            records: {
              ...records,
              async claim(...args) {
                await deleteTask(taskId)
                return records.claim(...args)
              },
            },
          },
        })
        const gone = { code: 'task-not-found', category: 'not-found' }
        expect(await refusal(app.request(taskId))).toMatchObject(gone)
        await app.drained()
        // And for a request that comes after the deletion.
        expect(await refusal(app.request(taskId))).toMatchObject(gone)
        expect(app.held.requests).toHaveLength(0)
        expect(await narrativeRow(h.db, taskId)).toBeNull()
      },
      TIMEOUT,
    )

    test(
      'a claim the database refuses for another reason: the request gets that error, no model runs',
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const error = new Error('the database does not answer')
        const app = open({
          deps: {
            records: {
              ...createChangeNarrativeRecords(h.db),
              async claim() {
                throw error
              },
            },
          },
        })
        expect(await refusal(app.request(taskId))).toBe(error)
        await app.drained()
        expect(app.held.requests).toHaveLength(0)
        expect(await narrativeRow(h.db, taskId)).toBeNull()
      },
      TIMEOUT,
    )

    test(
      'deleting the task takes the row; the late result updates no row',
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const app = open()
        await app.start(taskId)
        expect((await narrativeRow(h.db, taskId))?.attemptState).toBe('running')
        await deleteTask(taskId)
        expect(await narrativeRow(h.db, taskId)).toBeNull()
        app.held.finish()
        await app.drained()
        expect(await narrativeRow(h.db, taskId)).toBeNull()
        expect(app.lines).toEqual([
          {
            level: 'info',
            message: 'change narrative result discarded',
            fields: { taskId, state: 'done' },
          },
        ])
      },
      TIMEOUT,
    )

    test(
      'a ready narrative and nothing changed: the request still runs the model and replaces the narrative',
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const app = open()
        await app.generate(taskId, answer('first'))
        const first = await app.status(taskId)
        if (first?.status !== 'ready') throw new Error(`not ready: ${JSON.stringify(first)}`)
        expect(first.narrative.overview).toBe('first')

        const answered = await app.start(taskId)
        expect(app.held.requests).toHaveLength(2)
        expect(await app.status(taskId)).toEqual({
          status: 'generating',
          startedAt: answered.startedAt,
          narrative: first.narrative,
        })
        app.held.finish(answer('second'))
        await app.drained()
        const second = await app.status(taskId)
        expect(second).toMatchObject({ status: 'ready', narrative: { overview: 'second' } })

        const attempts = app.held.requests.map((run) => run.attempt)
        expect(attempts[0]).not.toBe(attempts[1])
        // `<digest>:<ulid>` — the same content, another generation.
        const digests = attempts.map((attempt) => attempt.slice(0, attempt.lastIndexOf(':')))
        expect(digests).toEqual([first.narrative.inputDigest, first.narrative.inputDigest])
      },
      TIMEOUT,
    )

    test(
      'a regeneration that fails, is interrupted or is canceled keeps the earlier narrative and says so; the next success clears it',
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const app = open()
        await app.generate(taskId, answer('before'))
        for (const ending of UNSUCCESSFUL) {
          const earlier = await app.status(taskId)
          if (earlier?.status !== 'ready') throw new Error(`not ready: ${JSON.stringify(earlier)}`)
          const lastAttempt = await regenerateWithoutSuccess(app, taskId, ending)
          expect(await app.status(taskId)).toEqual({
            status: 'ready',
            narrative: earlier.narrative,
            lastAttempt,
          })

          await app.generate(taskId, answer(`after ${ending}`))
          const later = await app.status(taskId)
          expect(later).toMatchObject({
            status: 'ready',
            narrative: { overview: `after ${ending}` },
          })
          expect(later).not.toHaveProperty('lastAttempt')
        }
      },
      TIMEOUT,
    )

    test(
      'four requests at once: one generation, four answers with one start time',
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const barrier = changesBarrier(4)
        const records = createChangeNarrativeRecords(h.db)
        const claims: Awaited<ReturnType<ChangeNarrativeRecords['claim']>>[] = []
        const app = open({
          alsoHeld: [barrier],
          deps: {
            workspace: localCodeReviewReads(createTaskInsightSnapshotQuery(h.db), {
              content: barrier,
            }),
            records: {
              ...records,
              async claim(...args) {
                const claim = await records.claim(...args)
                claims.push(claim)
                return claim
              },
            },
          },
        })
        // The model stays held until all four have answered; the clock gives each claim its own time.
        const answers = await Promise.all(Array.from({ length: 4 }, () => app.request(taskId)))
        await app.held.entered
        const row = await narrativeRow(h.db, taskId)
        expect(answers).toEqual(
          Array(4).fill({ status: 'generating', startedAt: row!.attemptStartedAt }),
        )
        // The conflict really happened: four claims reached the database, one won.
        expect(claims.map((claim) => claim.kind).sort()).toEqual([
          'claimed',
          'taken',
          'taken',
          'taken',
        ])
        app.held.finish()
        await app.drained()
        expect(app.held.requests.map((run) => run.attempt)).toEqual([row!.attemptId])
        expect(await narrativeRow(h.db, taskId)).toMatchObject({
          attemptId: row!.attemptId,
          attemptState: 'done',
        })
      },
      TIMEOUT,
    )

    test('a request while one runs answers its start time without reading the task, a diff or the worktree', async () => {
      const taskId = await plainTask()
      const running = await seedNarrativeRow(h.db, { taskId, attemptState: 'running' })
      const reads: string[] = []
      const refuse = (read: string) => async (): Promise<never> => {
        reads.push(read)
        throw new Error(`${read} was read`)
      }
      const app = open({
        deps: {
          workspace: {
            ...localCodeReviewReads({ find: refuse('task') }),
            content: {
              bind() {
                reads.push('worktree')
                throw new Error('the worktree was bound')
              },
            },
            artifacts: {
              readStructuralDiff: refuse('stored diff'),
              writeStructuralDiff: refuse('stored diff write'),
              readLegacyNarrative: refuse('earlier narrative'),
            },
          },
        },
      })
      expect(await app.request(taskId)).toEqual({
        status: 'generating',
        startedAt: running.attemptStartedAt,
      })
      await app.drained()
      expect(reads).toEqual([])
      expect(app.held.requests).toHaveLength(0)
      expect(await narrativeRow(h.db, taskId)).toEqual(running)
    })

    test(
      'cancel aborts the run and answers at once; the text that comes back later is dropped',
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        // The run does not stop on abort, so its whole text still arrives.
        const app = open({ hold: { ignoreAbort: true } })
        await app.start(taskId)
        expect(app.held.signal().aborted).toBe(false)
        await app.cancel(taskId)
        expect(app.held.signal().aborted).toBe(true)
        const canceled = await narrativeRow(h.db, taskId)
        expect(canceled).toMatchObject({ narrativeJson: null, attemptState: 'canceled' })
        expect(await app.status(taskId)).toEqual({
          status: 'canceled',
          at: canceled!.attemptFinishedAt!,
        })
        app.held.finish(answer('too late'))
        await app.drained()
        expect(await narrativeRow(h.db, taskId)).toEqual(canceled)
      },
      TIMEOUT,
    )

    // The moments a generation can be stopped before its model runs. Its row is right either way; what must not happen is a
    // model call nobody waits for.
    const stopped = [
      {
        by: 'a cancel',
        stop: (app: ReturnType<typeof open>, taskId: string) => app.cancel(taskId),
        state: 'canceled',
      },
      {
        by: 'the closing admission (a provider switch)',
        stop: async (app: ReturnType<typeof open>) => app.control.close('provider-switch'),
        state: 'interrupted',
      },
    ] as const

    test.each(stopped)(
      'stopped by $by while its runtime is selected: no model runs, the row is $state',
      async ({ stop, state }) => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const selecting = Promise.withResolvers<void>()
        const selected = Promise.withResolvers<FrozenSystemRuntime>()
        const app = open({
          alsoHeld: [{ release: () => selected.resolve(RUNTIME) }],
          deps: {
            runtimes: {
              freeze() {
                selecting.resolve()
                return selected.promise
              },
            },
          },
        })
        await app.request(taskId)
        await selecting.promise
        await stop(app, taskId)
        selected.resolve(RUNTIME)
        await app.drained()
        expect(app.held.requests).toHaveLength(0)
        expect(await narrativeRow(h.db, taskId)).toMatchObject({
          attemptState: state,
          attemptErrorCode: null,
        })
      },
      TIMEOUT,
    )

    test.each(stopped)(
      'stopped by $by as soon as the row is taken: no runtime is selected, the row is $state',
      async ({ stop, state }) => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const records = createChangeNarrativeRecords(h.db)
        let selections = 0
        const app = open({
          deps: {
            records: {
              ...records,
              async claim(...args) {
                const claim = await records.claim(...args)
                await stop(app, taskId)
                return claim
              },
            },
            runtimes: {
              async freeze() {
                selections += 1
                return RUNTIME
              },
            },
          },
        })
        expect((await app.request(taskId)).status).toBe('generating')
        await app.drained()
        expect(selections).toBe(0)
        expect(app.held.requests).toHaveLength(0)
        expect(await narrativeRow(h.db, taskId)).toMatchObject({
          attemptState: state,
          attemptErrorCode: null,
        })
      },
      TIMEOUT,
    )

    test(
      "canceling and generating again: the earlier run's end does not disarm the new one",
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const running = createRunningNarratives()
        const firstEnded = Promise.withResolvers<string>()
        const app = open({
          hold: { ignoreAbort: true },
          deps: {
            running: {
              ...running,
              finish(attemptId) {
                running.finish(attemptId)
                firstEnded.resolve(attemptId)
              },
            },
          },
        })
        await app.start(taskId)
        await app.cancel(taskId)
        await app.start(taskId)
        const second = await narrativeRow(h.db, taskId)
        expect(second).toMatchObject({
          attemptId: app.held.requests[1]!.attempt,
          attemptState: 'running',
        })

        app.held.finish(answer('the canceled one'), 0)
        expect(await firstEnded.promise).toBe(app.held.requests[0]!.attempt)
        expect(await narrativeRow(h.db, taskId)).toEqual(second)
        expect(app.held.signal(1).aborted).toBe(false)
        await app.cancel(taskId)
        expect(app.held.signal(1).aborted).toBe(true)
        app.held.finish(answer('the second one'), 1)
        await app.drained()
        expect(await narrativeRow(h.db, taskId)).toMatchObject({
          narrativeJson: null,
          attemptId: second!.attemptId,
          attemptState: 'canceled',
        })
      },
      TIMEOUT,
    )

    test(
      'a canceled run logs no failure',
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const app = open()
        await app.start(taskId)
        await app.cancel(taskId)
        await app.drained()
        // The aborted run comes back as a failure; its row is canceled already, so it is not reported as one.
        expect(app.lines).toEqual([
          {
            level: 'info',
            message: 'change narrative result discarded',
            fields: { taskId, state: 'failed' },
          },
        ])
      },
      TIMEOUT,
    )

    test(
      'the end cannot be written once: retried; not at all: logged, the row stays running and cancel frees it',
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const records = createChangeNarrativeRecords(h.db)
        let refusals = 1
        const ends: { readonly attemptId: string; readonly at: number }[] = []
        const pauses: number[] = []
        const app = open({
          deps: {
            records: {
              ...records,
              async finish(...args) {
                ends.push({ attemptId: args[1], at: args[3] })
                if (refusals > 0) {
                  refusals -= 1
                  throw new Error('the database does not answer')
                }
                return records.finish(...args)
              },
            },
            pause: async (ms) => void pauses.push(ms),
          },
        })
        await app.generate(taskId, answer('kept'))
        expect(ends).toHaveLength(2)
        expect(ends[1]).toEqual(ends[0]!)
        expect(pauses).toEqual([200])
        const kept = await narrativeRow(h.db, taskId)
        expect(kept).toMatchObject({ attemptState: 'done', attemptFinishedAt: ends[0]!.at })
        expect(app.lines).toEqual([])

        refusals = Number.POSITIVE_INFINITY
        await app.generate(taskId, answer('lost'))
        expect(ends).toHaveLength(5)
        expect(pauses).toEqual([200, 200, 400])
        expect(app.lines).toEqual([
          {
            level: 'warn',
            message: 'change narrative end was not recorded',
            fields: { taskId, state: 'done', error: 'the database does not answer' },
          },
        ])
        const stuck = await narrativeRow(h.db, taskId)
        expect(stuck).toMatchObject({
          narrativeJson: kept!.narrativeJson,
          attemptId: ends[4]!.attemptId,
          attemptState: 'running',
          attemptFinishedAt: null,
        })

        await app.cancel(taskId)
        expect((await narrativeRow(h.db, taskId))?.attemptState).toBe('canceled')
        refusals = 0
        await app.generate(taskId, answer('again'))
        expect(await app.status(taskId)).toMatchObject({
          status: 'ready',
          narrative: { overview: 'again' },
        })
      },
      TIMEOUT,
    )

    test(
      "each failure code: timeout, not ok (with its error text), not the agreed format, anything else, a runtime selection's own code",
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const answering = (
          result: Awaited<ReturnType<ChangeNarrativeRunParticipant['run']>>,
        ): Partial<ChangeNarrativeDeps> => ({ runner: { run: async () => result } })
        const throwing = (error: Error): Partial<ChangeNarrativeDeps> => ({
          runner: {
            async run() {
              throw error
            },
          },
        })
        const unselectable = (error: Error): Partial<ChangeNarrativeDeps> => ({
          runtimes: {
            async freeze() {
              throw error
            },
          } satisfies SystemRuntimeSnapshotParticipant,
        })
        const cases: readonly {
          readonly deps: Partial<ChangeNarrativeDeps>
          readonly code: string
          /** The code came with another module's refusal; every other one is this feature's own. */
          readonly carriedOver?: true
          readonly message: string
        }[] = [
          {
            deps: answering({ ok: false, status: 'timeout' }),
            code: 'narrative-run-timeout',
            message: 'narrative agent run failed: timeout',
          },
          {
            deps: answering({ ok: false, status: 'exit-nonzero' }),
            code: 'narrative-run-failed',
            message: 'narrative agent run failed: exit-nonzero',
          },
          {
            deps: answering({ ok: false, status: 'result-error', resultError: 'model refused' }),
            code: 'narrative-run-failed',
            message: 'narrative agent run failed: result-error (model refused)',
          },
          {
            deps: answering({ ok: true, text: 'I cannot answer in JSON.' }),
            code: 'narrative-output-invalid',
            message: 'I cannot answer in JSON.',
          },
          {
            deps: answering({ ok: true, text: '{"groups":[]}' }),
            code: 'narrative-output-invalid',
            message: '{"groups":[]}',
          },
          {
            deps: answering({ ok: true, text: ' \n' }),
            code: 'narrative-output-invalid',
            message: 'narrative agent produced no parsable JSON object',
          },
          {
            // Terminal codes are no answer either.
            deps: answering({ ok: true, text: '\u001b[0m\u0000\n' }),
            code: 'narrative-output-invalid',
            message: 'narrative agent produced no parsable JSON object',
          },
          {
            // Its own code says nothing to the page.
            deps: throwing(Object.assign(new Error('it is locked'), { code: 'SQLITE_BUSY' })),
            code: 'narrative-failed',
            message: 'it is locked',
          },
          {
            deps: unselectable(new Error('the registry does not answer')),
            code: 'narrative-failed',
            message: 'the registry does not answer',
          },
          {
            deps: unselectable(
              new DomainError('runtime-not-found', "runtime 'gone' not found", 'not-found'),
            ),
            code: 'runtime-not-found',
            carriedOver: true,
            message: "runtime 'gone' not found",
          },
        ]
        for (const { deps, code, carriedOver = false, message } of cases) {
          const app = open({ deps })
          // The request is accepted: the failure is the generation's, not the request's.
          expect((await app.request(taskId)).status).toBe('generating')
          await app.drained()
          const row = await narrativeRow(h.db, taskId)
          expect(row).toMatchObject({
            narrativeJson: null,
            attemptState: 'failed',
            attemptErrorCode: code,
            attemptError: message,
          })
          expect(OWN_CODES.includes(row!.attemptErrorCode)).toBe(!carriedOver)
          expect(await app.status(taskId)).toEqual({
            status: 'failed',
            code,
            message,
            at: row!.attemptFinishedAt!,
          })
          expect(app.lines).toEqual([
            {
              level: 'warn',
              message: 'change narrative generation failed',
              fields: { taskId, code, message },
            },
          ])
          expect(app.held.requests).toHaveLength(0)
        }
      },
      TIMEOUT,
    )
  })

  describe("a long failure's text", () => {
    /** One failed generation; its row's text, after checking that the viewer and the log are told the same. */
    async function failedText(
      result: Awaited<ReturnType<ChangeNarrativeRunParticipant['run']>>,
      code: string,
    ): Promise<string> {
      const { id: taskId } = await seedNarrativeTask(h.db)
      const app = open()
      await app.generate(taskId, result)
      const row = await narrativeRow(h.db, taskId)
      expect(row).toMatchObject({ attemptState: 'failed', attemptErrorCode: code })
      expect(OWN_CODES).toContain(row!.attemptErrorCode)
      const message = row!.attemptError!
      expect(message.length).toBeLessThanOrEqual(CHANGE_NARRATIVE_FAILURE_TEXT_MAX_CHARS)
      expect(await app.status(taskId)).toEqual({
        status: 'failed',
        code,
        message,
        at: row!.attemptFinishedAt!,
      })
      expect(app.lines.map((line) => line.fields)).toEqual([{ taskId, code, message }])
      return message
    }

    test(
      'a long error output with color codes: the last line, which is the reason, is in the row',
      async () => {
        const log = Array.from(
          { length: 400 },
          (_, n) => `\u001b[2mINFO\u001b[0m starting step ${n}`,
        )
        const message = await failedText(
          {
            ok: false,
            status: 'exit-nonzero',
            resultError: `${log.join('\n')}\n\u001b[0m\u001b[31mError: 429 too many requests\u001b[0m\n`,
          },
          'narrative-run-failed',
        )
        expect(message).toStartWith(
          'narrative agent run failed: exit-nonzero (INFO starting step 0\nINFO starting step 1\n',
        )
        expect(message).toEndWith('INFO starting step 399\nError: 429 too many requests\n)')
        expect(message).toContain('\n…\n')
        expect(message).not.toContain('\u001b')
        expect(message).not.toContain('[0m')
      },
      TIMEOUT,
    )

    test(
      'a long answer in the wrong format: its start and its end are in the row',
      async () => {
        const message = await failedText(
          { ok: true, text: `Here is the summary: ${'word '.repeat(1_000)}and that is all.` },
          'narrative-output-invalid',
        )
        expect(message).toStartWith('Here is the summary: word ')
        expect(message).toEndWith('word and that is all.')
        expect(message).toContain('\n…\n')
      },
      TIMEOUT,
    )
  })

  describe('reading', () => {
    /** One task through every ending while the only narrative is the one an earlier version stored. */
    async function servesEarlierNarrative(
      taskId: string,
      earlier: ChangeNarrative,
      store: CodeReviewArtifactStore,
    ): Promise<void> {
      const { artifacts, counted } = countingLegacyReads(store)
      const app = open({
        deps: {
          workspace: localCodeReviewReads(createTaskInsightSnapshotQuery(h.db), { artifacts }),
        },
      })
      expect(await app.status(taskId)).toEqual({ status: 'ready', narrative: earlier })
      expect(await narrativeRow(h.db, taskId)).toBeNull()

      for (const ending of UNSUCCESSFUL) {
        const lastAttempt = await regenerateWithoutSuccess(app, taskId, ending)
        expect(await app.status(taskId)).toEqual({
          status: 'ready',
          narrative: earlier,
          lastAttempt,
        })
        // Served from where it is, never moved into the row.
        expect((await narrativeRow(h.db, taskId))?.narrativeJson).toBeNull()
      }

      const { startedAt } = await app.start(taskId)
      expect(await app.status(taskId)).toEqual({
        status: 'generating',
        startedAt,
        narrative: earlier,
      })
      app.held.finish(answer('the first of its own'))
      await app.drained()
      const reads = counted.reads
      expect(reads).toBeGreaterThan(0)
      expect(await app.status(taskId)).toMatchObject({
        status: 'ready',
        narrative: { overview: 'the first of its own' },
      })
      const lastAttempt = await regenerateWithoutSuccess(app, taskId, 'failed')
      expect(await app.status(taskId)).toMatchObject({
        status: 'ready',
        narrative: { overview: 'the first of its own' },
        lastAttempt,
      })
      expect(counted.reads).toBe(reads)
    }

    test(
      'a narrative in the old file is served, also after a request that failed, was canceled or interrupted; not read again once one succeeded',
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const earlier = storedNarrative({ overview: 'From the old file.' })
        writeLegacyFile(taskId, JSON.stringify(earlier))
        await servesEarlierNarrative(taskId, earlier, composeLocalCodeReviewArtifacts())
      },
      TIMEOUT,
    )

    test(
      'the same for a hosted object',
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const { store, publishLegacy } = hostedArtifacts()
        const latest = storedNarrative({ overview: 'From the last hosted object.' })
        publishLegacy(taskId, 1, JSON.stringify(storedNarrative({ overview: 'Superseded.' })))
        publishLegacy(taskId, 2, JSON.stringify(latest))
        await servesEarlierNarrative(taskId, latest, store)
      },
      TIMEOUT,
    )

    test('a hosted journal that does not answer is that error; an object that cannot be read or parsed is no narrative', async () => {
      const error = new Error('the journal does not answer')
      const statusFrom = (store: CodeReviewArtifactStore, taskId: string) =>
        open({
          deps: {
            workspace: localCodeReviewReads(createTaskInsightSnapshotQuery(h.db), {
              artifacts: store,
            }),
          },
        }).status(taskId)
      // One published narrative takes three queries: number 1, number 2 (none), then the object to read. "Nothing was
      // ever generated" would be a wrong answer at any of them.
      for (const failing of [1, 2, 3]) {
        const taskId = await plainTask()
        const queries: number[] = []
        const { store, publishLegacy } = hostedArtifacts((query) => {
          queries.push(query)
          if (query === failing) throw error
        })
        publishLegacy(taskId, 1, EARLIER_JSON)
        expect(await refusal(statusFrom(store, taskId))).toBe(error)
        expect(queries).toHaveLength(failing)
      }

      const { store, publishLegacy, loseObjects } = hostedArtifacts()
      const broken = await plainTask()
      publishLegacy(broken, 1, '{"version":1,')
      expect(await statusFrom(store, broken)).toBeNull()
      const lost = await plainTask()
      publishLegacy(lost, 1, EARLIER_JSON)
      expect(await statusFrom(store, lost)).toEqual({ status: 'ready', narrative: EARLIER })
      loseObjects()
      expect(await statusFrom(store, lost)).toBeNull()
    })

    test('a broken old file is no narrative', async () => {
      const app = open()
      for (const text of ['{"version":1,', JSON.stringify({ version: 1, groups: [] }), 'null']) {
        const taskId = await plainTask()
        writeLegacyFile(taskId, text)
        expect(await app.status(taskId)).toBeNull()
        const row = await seedNarrativeRow(h.db, { taskId, attemptState: 'interrupted' })
        expect(await app.status(taskId)).toEqual({
          status: 'interrupted',
          at: row.attemptFinishedAt!,
        })
      }
    })

    test('a stored narrative that no longer parses counts as none: the old file is served, without one nothing is', async () => {
      const app = open()
      const taskId = await plainTask()
      await seedNarrativeRow(h.db, { taskId, narrativeJson: JSON.stringify({ version: 1 }) })
      expect(await app.status(taskId)).toBeNull()
      writeLegacyFile(taskId, EARLIER_JSON)
      expect(await app.status(taskId)).toEqual({ status: 'ready', narrative: EARLIER })
    })

    test('a failed row without a code reads as the general failure', async () => {
      const app = open()
      const taskId = await plainTask()
      const row = await seedNarrativeRow(h.db, {
        taskId,
        attemptState: 'failed',
        attemptErrorCode: null,
      })
      expect(row.attemptErrorCode).toBeNull()
      expect(await app.status(taskId)).toEqual({
        status: 'failed',
        code: 'narrative-failed',
        message: row.attemptError!,
        at: row.attemptFinishedAt!,
      })
    })

    test('reading issues SELECT only', async () => {
      const held = heldRunner()
      const insight = composeTaskWorkspaceInsight({
        tasks: createTaskInsightSnapshotQuery(h.db),
        content: localRevisionContent,
        artifacts: composeLocalCodeReviewArtifacts(),
        callGraphIndex: createCallGraphIndexCache(),
        narrativeRecords: createChangeNarrativeRecords(h.db),
        narrative: {
          runtimes: { freeze: async () => RUNTIME },
          runner: held.runner,
          work: createApplicationWork().work,
        },
      })
      const withRow = await plainTask()
      const before = await seedNarrativeRow(h.db, { taskId: withRow })
      const withFile = await plainTask()
      writeLegacyFile(withFile, EARLIER_JSON)
      const withNothing = await plainTask()
      for (const [taskId, status] of [
        [withRow, 'ready'],
        [withFile, 'ready'],
        [withNothing, undefined],
      ] as const) {
        const own = await recordOwnStatements(h, () => insight.changeNarrativeStatus(taskId))
        expect(own.result?.status).toBe(status)
        expect(own.dispatched.length).toBeGreaterThan(0)
        for (const statement of own.dispatched) expect(statement.sql).toMatch(/^\s*select\b/i)
      }
      expect(await narrativeRow(h.db, withRow)).toEqual(before)
      expect(await narrativeRow(h.db, withFile)).toBeNull()
      expect(await narrativeRow(h.db, withNothing)).toBeNull()
    })
  })

  describe('what can be described', () => {
    const FINISHED = { status: 'done', finishedAt: 2 } as const

    /** Keep the finished task's structural diff, as viewing it before the cleanup did. */
    async function storeDiff(taskId: string): Promise<void> {
      const artifacts = composeLocalCodeReviewArtifacts()
      const key = { taskId, scope: 'task', generation: String(FINISHED.finishedAt) } as const
      await artifacts.writeStructuralDiff(key, structuralDiffOf(taskId))
      expect(await artifacts.readStructuralDiff(key)).not.toBeNull()
    }

    test(
      'the worktree is gone: 410 task-worktree-missing with a stored diff too, and no row',
      async () => {
        const single = await seedNarrativeTask(h.db, { task: FINISHED })
        rmSync(single.worktreePath, { recursive: true, force: true })
        // The task's own directory outlives its repositories.
        const group = await groupTask(['api', 'svc'], FINISHED)
        for (const member of ['api', 'svc']) {
          rmSync(join(group.root, member), { recursive: true, force: true })
        }
        const app = open()
        for (const taskId of [single.id, group.id]) {
          for (const stored of [false, true]) {
            if (stored) await storeDiff(taskId)
            expect(await refusal(app.request(taskId))).toMatchObject({
              code: 'task-worktree-missing',
              category: 'gone',
            })
            expect(await narrativeRow(h.db, taskId)).toBeNull()
          }
        }
        expect(app.held.requests).toHaveLength(0)
      },
      TIMEOUT,
    )

    test(
      'the directory is still there but no git repository any more: 410 as well, with a stored diff too',
      async () => {
        const single = await seedNarrativeTask(h.db, { task: FINISHED })
        rmSync(join(single.worktreePath, '.git'), { recursive: true, force: true })
        const group = await groupTask(['api', 'svc'], FINISHED)
        for (const member of ['api', 'svc']) {
          rmSync(join(group.root, member, '.git'), { recursive: true, force: true })
        }
        const presences: string[] = []
        const app = open({
          deps: {
            workspace: localCodeReviewReads(createTaskInsightSnapshotQuery(h.db), {
              content: contentWith((content) => ({
                async presence() {
                  const presence = await content.presence()
                  presences.push(presence)
                  return presence
                },
              })),
            }),
          },
        })
        for (const taskId of [single.id, group.id]) {
          for (const stored of [false, true]) {
            if (stored) await storeDiff(taskId)
            expect(await refusal(app.request(taskId))).toMatchObject({
              code: 'task-worktree-missing',
              category: 'gone',
            })
            expect(await narrativeRow(h.db, taskId)).toBeNull()
          }
        }
        // What this case is about, and not the one above: one repository and two, each asked twice.
        expect(presences).toEqual(Array(6).fill('directory'))
        expect(app.held.requests).toHaveLength(0)
      },
      TIMEOUT,
    )

    test(
      'one repository of several is gone: the request goes on',
      async () => {
        const { id: taskId, root } = await groupTask(['api', 'svc'])
        rmSync(join(root, 'api'), { recursive: true, force: true })
        const app = open()
        await app.generate(taskId, {
          ok: true,
          text: JSON.stringify({
            ...GOOD_OUTPUT,
            groups: [
              { key: 'repo:api/code', summary: 'Gone.' },
              { key: 'repo:svc/code', summary: 'Logic.' },
            ],
          }),
        })
        expect(await app.status(taskId)).toMatchObject({
          status: 'ready',
          narrative: { groups: [{ key: 'repo:svc/code', summary: 'Logic.' }] },
        })
      },
      TIMEOUT,
    )

    test(
      'none has a base commit, or an empty one: 409 task-no-base-commit, with a stored diff too',
      async () => {
        const single = await seedNarrativeTask(h.db, { task: { ...FINISHED, baseCommit: null } })
        const group = await groupTask(['api', 'svc'], { ...FINISHED, recordBase: false })
        // An empty base commit is none, as `openNarrativeRepositories` reads it: git has no revision '' to compare with.
        // The worktree is a sound repository, so only that check can answer 409 here.
        const empty = await seedNarrativeTask(h.db, { task: { ...FINISHED, baseCommit: '' } })
        const app = open()
        for (const taskId of [single.id, group.id, empty.id]) {
          for (const stored of [false, true]) {
            if (stored) await storeDiff(taskId)
            expect(await refusal(app.request(taskId))).toMatchObject({
              code: 'task-no-base-commit',
              category: 'conflict',
            })
            expect(await narrativeRow(h.db, taskId)).toBeNull()
          }
        }
        expect(app.held.requests).toHaveLength(0)
      },
      TIMEOUT,
    )

    test(
      'the platform does not answer: that error, not a 410',
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db, { task: FINISHED })
        await storeDiff(taskId)
        const error = new Error('the volume does not answer')
        const app = open({
          deps: {
            workspace: localCodeReviewReads(createTaskInsightSnapshotQuery(h.db), {
              content: contentWith(() => ({
                async presence() {
                  throw error
                },
              })),
            }),
          },
        })
        expect(await refusal(app.request(taskId))).toBe(error)
        expect(await narrativeRow(h.db, taskId)).toBeNull()
        expect(app.held.requests).toHaveLength(0)
      },
      TIMEOUT,
    )

    test(
      'an opened repository whose enumeration fails reports it',
      async () => {
        const { id: taskId } = await seedNarrativeTask(h.db)
        const error = new Error('git could not enumerate')
        const app = open({
          deps: {
            workspace: localCodeReviewReads(createTaskInsightSnapshotQuery(h.db), {
              // The structural diff still answers; only the narrative's own enumeration asks for line statistics.
              content: contentWith((content) => ({
                async changes(request) {
                  if (request.lineStats === true) throw error
                  return content.changes(request)
                },
              })),
            }),
          },
        })
        expect(await refusal(app.request(taskId))).toBe(error)
        expect(await narrativeRow(h.db, taskId)).toBeNull()
        expect(app.held.requests).toHaveLength(0)
      },
      TIMEOUT,
    )

    test(
      "a repository mounted at the root: the group keys are the page's",
      async () => {
        const { id: taskId } = await groupTask(['', 'lib'])
        const app = open()
        const snapshot = await createTaskInsightSnapshotQuery(h.db).find(taskId)
        const input = await buildNarrativeInput(app.deps.workspace, snapshot!)
        expect(input.groups.map((group) => group.key).sort()).toEqual([
          'repo:./code',
          'repo:./docs',
          'repo:lib/code',
          'repo:lib/docs',
        ])
        const files = input.groups.flatMap((group) => group.files)
        const keyOf = (file: (typeof files)[number]) =>
          changeEntryKey(file.repoLabel, file.filePath)
        expect(files.map(keyOf).sort()).toEqual(['a.py', 'lib/a.py', 'lib/notes.md', 'notes.md'])
        // The structural side is found under the same key: the changed method is counted, not lost.
        const structural = new Set(input.diff.files.map((file) => file.filePath))
        const code = files.filter((file) => file.kind === 'code')
        expect(code.map(keyOf).sort()).toEqual(['a.py', 'lib/a.py'])
        for (const file of code) {
          expect(structural.has(keyOf(file))).toBe(true)
          expect(file.symbolCounts?.modified).toBeGreaterThan(0)
        }

        await app.generate(taskId, {
          ok: true,
          text: JSON.stringify({
            ...GOOD_OUTPUT,
            groups: [{ key: 'repo:./code', summary: 'The root repository.' }],
          }),
        })
        expect(await app.status(taskId)).toMatchObject({
          status: 'ready',
          narrative: { groups: [{ key: 'repo:./code', summary: 'The root repository.' }] },
        })
      },
      TIMEOUT,
    )
  })
})

describe('RFC-731 what a viewer is told', () => {
  test('changeNarrativeStatusOf: every state with and without a narrative', () => {
    const failure = { code: 'narrative-run-failed', message: 'it broke' }
    const narrative = EARLIER
    const cases: readonly {
      readonly attempt: ChangeNarrativeAttempt | null
      readonly without: ReturnType<typeof changeNarrativeStatusOf>
      readonly given: ReturnType<typeof changeNarrativeStatusOf>
    }[] = [
      // Never generated here: at most an earlier version's narrative.
      { attempt: null, without: null, given: { status: 'ready', narrative } },
      {
        attempt: { state: 'running', startedAt: 1 },
        without: { status: 'generating', startedAt: 1 },
        given: { status: 'generating', startedAt: 1, narrative },
      },
      {
        attempt: { state: 'done', startedAt: 1, finishedAt: 2 },
        without: null,
        given: { status: 'ready', narrative },
      },
      {
        attempt: { state: 'failed', startedAt: 1, finishedAt: 2, failure },
        without: { status: 'failed', ...failure, at: 2 },
        given: {
          status: 'ready',
          narrative,
          lastAttempt: { outcome: 'failed', ...failure, at: 2 },
        },
      },
      {
        attempt: { state: 'interrupted', startedAt: 1, finishedAt: 2 },
        without: { status: 'interrupted', at: 2 },
        given: { status: 'ready', narrative, lastAttempt: { outcome: 'interrupted', at: 2 } },
      },
      {
        attempt: { state: 'canceled', startedAt: 1, finishedAt: 2 },
        without: { status: 'canceled', at: 2 },
        given: { status: 'ready', narrative, lastAttempt: { outcome: 'canceled', at: 2 } },
      },
    ]
    expect(cases.flatMap(({ attempt }) => attempt?.state ?? []).sort()).toEqual(
      [...CHANGE_NARRATIVE_ATTEMPT_STATES].sort(),
    )
    for (const { attempt, without, given } of cases) {
      expect(changeNarrativeStatusOf(attempt, null)).toStrictEqual(without)
      expect(changeNarrativeStatusOf(attempt, narrative)).toStrictEqual(given)
    }
  })
})

describe("RFC-731 the text of a generation's failure", () => {
  const MAX = CHANGE_NARRATIVE_FAILURE_TEXT_MAX_CHARS

  test('terminal escape sequences are removed, the text around them stays', () => {
    for (const [raw, text] of [
      // Colors.
      ['\u001b[0m\u001b[31mError: 429\u001b[39;49m too many', 'Error: 429 too many'],
      ['\u001b[38;2;255;0;0mred\u001b[m', 'red'],
      // Moving the cursor, erasing, hiding it.
      ['a\u001b[2Kb\u001b[1Ac\u001b[10;20Hd\u001b[?25le', 'abcde'],
      // The window's title, ended either way, and a link.
      ['\u001b]0;opencode: running\u0007done', 'done'],
      ['\u001b]2;opencode\u001b\\done', 'done'],
      ['\u001b]8;;https://example.com\u001b\\docs\u001b]8;;\u001b\\', 'docs'],
      // A title that never ends takes no text with it.
      ['\u001b]0;the reason\nthe end', '0;the reason\nthe end'],
      // Short ones: save and restore the cursor, reset, a character set.
      ['\u001b7a\u001b8b\u001bcc\u001b(Bd', 'abcd'],
      // Brackets that belong to the text.
      ['at [0m] of list[31]', 'at [0m] of list[31]'],
    ] as const) {
      expect(changeNarrativeFailureText(raw)).toBe(text)
    }
  })

  test('control characters are removed, line feed and tab stay, surrounding space goes', () => {
    expect(changeNarrativeFailureText('a\u0000b\u007fc\u0007d\be\u0085f\u001b')).toBe('abcdef')
    expect(changeNarrativeFailureText('one\r\n\ttwo\n\nthree')).toBe('one\n\ttwo\n\nthree')
    expect(changeNarrativeFailureText('\n  the reason: 原因 \t\n')).toBe('the reason: 原因')
    for (const nothing of ['', ' \n\t', '\u001b[0m', '\u0000\u001b[31m \u001b[0m\r\n']) {
      expect(changeNarrativeFailureText(nothing)).toBe('')
    }
  })

  test('up to the limit nothing is left out; the removed codes do not count', () => {
    const exact = `start${'x'.repeat(MAX - 8)}end`
    expect(exact).toHaveLength(MAX)
    expect(changeNarrativeFailureText(exact)).toBe(exact)
    expect(changeNarrativeFailureText(`\u001b[31m${exact}\u001b[0m\n`)).toBe(exact)
  })

  test('over the limit the start and the end are kept, about one to two, an ellipsis on its own line between', () => {
    const digits = (count: number) => Array.from({ length: count }, (_, n) => n % 10).join('')
    for (const raw of [digits(MAX + 1), digits(5 * MAX)]) {
      const text = changeNarrativeFailureText(raw)
      expect(text).toHaveLength(MAX)
      const [head, tail, ...more] = text.split('\n…\n')
      expect(more).toEqual([])
      expect(raw.startsWith(head!)).toBe(true)
      expect(raw.endsWith(tail!)).toBe(true)
      expect(tail!.length / head!.length).toBeCloseTo(2, 1)
    }
  })

  test('a character of two units is kept or left out as a whole', () => {
    for (const shift of ['', 'a']) {
      const text = changeNarrativeFailureText(`${shift}${'😀'.repeat(MAX)}${shift}`)
      expect(text.length).toBeLessThanOrEqual(MAX)
      // With the `u` flag a surrogate matches only without its other half.
      expect(text).not.toMatch(/\p{Surrogate}/u)
    }
  })
})
