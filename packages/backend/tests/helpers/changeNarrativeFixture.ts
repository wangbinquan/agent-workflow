// RFC-731 — what the change narrative's suites share: a task with a change to describe, its stored row, and model runs a
// case holds open until it says how they end. No model program starts: a run is held either at task execution's narrative
// run (`heldRunner`, for the use cases) or at the system agent run family (`holdingNarrativeFamily`, for the composed run
// and, as a deployment selection, for whole HTTP applications).
//
// A held run must not outlive its case: PostgreSQL has one database per file, reset between cases, so a generation still
// running would write into the reset or the next case. `settleAfterCase` ends them before the harness lets go of the
// database. The same wait belongs in front of every "the late result changes nothing" assertion: end the run, wait for
// the application's work to drain, then read the row — read earlier, it still shows what stood before the late write.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { ChangeNarrative, Task } from '@agent-workflow/shared'
import type { DeploymentSelections } from '@/bootstrap/deploymentProfile'
import { composeLocalSystemAgentRunFamilySelection } from '@/bootstrap/runFamilyProviders'
import { composeLocalRepositoryRevisionContent } from '@/modules/source-control/composition/repositoryRevisionContent'
import type { RepositoryRevisionContentFactory } from '@/modules/source-control/public/participants'
import type {
  ChangeNarrativeRunRequest,
  ChangeNarrativeRunResult,
} from '@/modules/task-execution/application/ports/changeNarrativeRun'
import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import type {
  ChangeNarrativeRunParticipant,
  SystemAgentRunFamily,
  SystemAgentRunRequest,
} from '@/modules/task-execution/public/participants'
import type { ApplicationWorkControl } from '@/platform/contracts/applicationWork'
import { runGit } from '@/platform/execution/local/gitProcess'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { first } from '@/platform/persistence/queryHelpers'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { taskFixture, workflowFixture, type TaskFixtureSpec } from './model'
import { registerProviderFixtureCleanup } from './providerFixtureCleanup'
import { getTask } from './taskDetailRead'
import { createUser } from './userFixture'

/** A model answer in the agreed format, about the change `seedNarrativeTask` makes. */
export const GOOD_OUTPUT = {
  overview: 'A.m now returns 2 and a note was added.',
  groups: [{ key: 'code', summary: 'Logic.' }],
  readingOrder: [{ ref: 'a.py', why: 'The only logic change.' }],
}

// ---------------------------------------------------------------------------------------------------------------------
// the task and its row
// ---------------------------------------------------------------------------------------------------------------------

/**
 * A task on a real git worktree with one commit and an uncommitted change (`a.py` modified, `notes.md` added); its owner
 * is a plain user. `dir` keeps the worktree under a directory of the caller's; otherwise it goes with the case.
 */
export async function seedNarrativeTask(
  db: PersistenceDb,
  options: { readonly dir?: string; readonly task?: Partial<TaskFixtureSpec> } = {},
): Promise<Task> {
  const dir = mkdtempSync(join(options.dir ?? tmpdir(), 'aw-narrative-repo-'))
  if (options.dir === undefined) {
    registerProviderFixtureCleanup(db, async () => rmSync(dir, { recursive: true, force: true }))
  }
  const git = async (...args: string[]): Promise<string> => {
    const result = await runGit(dir, args)
    if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
    return result.stdout.trim()
  }
  await git('init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'a.py'), 'class A:\n    def m(self):\n        return 1\n')
  await git('add', '.')
  await git('-c', 'user.email=t@t.test', '-c', 'user.name=t', 'commit', '-q', '-m', 'init')
  const baseCommit = await git('rev-parse', 'HEAD')
  writeFileSync(join(dir, 'a.py'), 'class A:\n    def m(self):\n        return 2\n')
  writeFileSync(join(dir, 'notes.md'), '# notes\nhello\n')

  const id = ulid()
  const owner = await createUser(db, {
    username: `narrative-${id.toLowerCase()}`,
    displayName: 'Narrative owner',
    role: 'user',
    password: 'pw12345678',
  })
  const workflowId = `wf-${id}`
  await workflowFixture(db, {
    id: workflowId,
    name: workflowId,
    definition: JSON.stringify({ nodes: [], edges: [] }),
  })
  const spec: TaskFixtureSpec = {
    id,
    name: 'narrative',
    workflowId,
    workflowSnapshot: JSON.stringify({
      nodes: [{ id: 'n1', agentName: 'coder', prompt: 'implement X' }],
    }),
    repoPath: dir,
    worktreePath: dir,
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
    baseCommit,
    ownerUserId: owner.id,
    ...options.task,
  }
  await taskFixture(db, spec)
  const task = await getTask(db, spec.id)
  if (task === null) throw new Error(`task ${spec.id} was not seeded`)
  return task
}

type NarrativeTable = PersistenceTables['changeNarratives']
export type NarrativeRow = NarrativeTable['$inferSelect']

/** The task's stored row, times as numbers on both engines; null without one. */
export async function narrativeRow(
  db: PersistenceDb,
  taskId: string,
): Promise<NarrativeRow | null> {
  const { changeNarratives } = tablesOf(db)
  const row = await first(
    db.select().from(changeNarratives).where(eq(changeNarratives.taskId, taskId)),
  )
  if (row === undefined) return null
  return {
    ...row,
    attemptStartedAt: Number(row.attemptStartedAt),
    attemptFinishedAt: row.attemptFinishedAt === null ? null : Number(row.attemptFinishedAt),
  }
}

/** A narrative as a generation stores it. */
export function storedNarrative(patch: Partial<ChangeNarrative> = {}): ChangeNarrative {
  return {
    version: 1,
    ...GOOD_OUTPUT,
    overview: 'The earlier narrative.',
    generatedAt: 2_000,
    inputDigest: 'earlier-digest',
    ...patch,
  }
}

/**
 * Store a row for an existing task and answer it as `narrativeRow` reads it. Unstated columns agree with the state:
 * `done` (the default) has a narrative, `failed` an error, `running` no end.
 */
export async function seedNarrativeRow(
  db: PersistenceDb,
  patch: Partial<NarrativeTable['$inferInsert']> & { readonly taskId: string },
): Promise<NarrativeRow> {
  const { changeNarratives } = tablesOf(db)
  const attemptState = patch.attemptState ?? 'done'
  await insertOne(db, changeNarratives, {
    narrativeJson: attemptState === 'done' ? JSON.stringify(storedNarrative()) : null,
    attemptId: `earlier-digest:${ulid()}`,
    attemptState,
    attemptStartedAt: 1_000,
    attemptFinishedAt: attemptState === 'running' ? null : 2_000,
    attemptErrorCode: attemptState === 'failed' ? 'narrative-run-failed' : null,
    attemptError: attemptState === 'failed' ? 'the earlier failure' : null,
    ...patch,
  })
  const row = await narrativeRow(db, patch.taskId)
  if (row === null) throw new Error(`no narrative row was seeded for ${patch.taskId}`)
  return row
}

// ---------------------------------------------------------------------------------------------------------------------
// held model runs
// ---------------------------------------------------------------------------------------------------------------------

export interface HeldRuns<Request, Result> {
  /** Every run that started, in order; its length is the number of model calls. */
  readonly requests: readonly Request[]
  /** The first run started. */
  readonly entered: Promise<void>
  /** `count` runs started. */
  enteredRuns(count: number): Promise<void>
  /** The abort signal a run received: the latest run's, or run `index`'s (from 0). */
  signal(index?: number): AbortSignal
  /** End one held run with `result` (absent: the good answer): the latest, or run `index`. */
  finish(result?: Result, index?: number): void
  /** End every held run, and every later one at once, with the good answer. */
  release(): void
}

export interface HoldOptions {
  /** A run that does not stop when it is aborted: it ends only through `finish` or `release`. */
  readonly ignoreAbort?: boolean
}

function holdRuns<Request, Result>(input: {
  readonly ignoreAbort: boolean
  readonly signalOf: (request: Request) => AbortSignal | undefined
  readonly aborted: Result
  readonly good: Result
}) {
  const requests: Request[] = []
  const endings: ((result: Result) => void)[] = []
  const waiting: { readonly count: number; readonly resolve: () => void }[] = []
  let released = false
  const indexOf = (index: number | undefined): number => {
    const at = index ?? requests.length - 1
    if (requests[at] === undefined) throw new Error(`narrative run ${at} has not started`)
    return at
  }
  const enteredRuns = (count: number): Promise<void> => {
    if (requests.length >= count) return Promise.resolve()
    const { promise, resolve } = Promise.withResolvers<void>()
    waiting.push({ count, resolve })
    return promise
  }
  const held: HeldRuns<Request, Result> = {
    requests,
    entered: enteredRuns(1),
    enteredRuns,
    signal(index) {
      const signal = input.signalOf(requests[indexOf(index)]!)
      if (signal === undefined) throw new Error('the narrative run received no abort signal')
      return signal
    },
    finish: (result = input.good, index) => endings[indexOf(index)]!(result),
    release() {
      released = true
      for (const end of endings) end(input.good)
    },
  }
  return {
    held,
    hold(request: Request): Promise<Result> {
      const { promise, resolve } = Promise.withResolvers<Result>()
      requests.push(request)
      endings.push(resolve)
      const signal = input.signalOf(request)
      if (!input.ignoreAbort && signal !== undefined) {
        if (signal.aborted) resolve(input.aborted)
        else signal.addEventListener('abort', () => resolve(input.aborted), { once: true })
      }
      if (released) resolve(input.good)
      for (const waiter of waiting) if (requests.length >= waiter.count) waiter.resolve()
      return promise
    },
  }
}

export interface HeldRunner extends HeldRuns<ChangeNarrativeRunRequest, ChangeNarrativeRunResult> {
  readonly runner: ChangeNarrativeRunParticipant
}

/** Task execution's narrative run, held: for the use cases and the composed module, which take the participant itself. */
export function heldRunner(options: HoldOptions = {}): HeldRunner {
  const { held, hold } = holdRuns<ChangeNarrativeRunRequest, ChangeNarrativeRunResult>({
    ignoreAbort: options.ignoreAbort ?? false,
    signalOf: (request) => request.signal,
    aborted: { ok: false, status: 'aborted' },
    good: { ok: true, text: JSON.stringify(GOOD_OUTPUT) },
  })
  return { ...held, runner: { run: hold } }
}

type FamilyResult = Awaited<ReturnType<SystemAgentRunFamily['run']>>

export interface HoldingNarrativeFamilyOptions extends HoldOptions {
  /** Runs once per run after it stopped and before it answers (the real family settles its observation call there). */
  readonly onEnd?: () => Promise<void>
}

export interface HoldingNarrativeFamily extends Omit<
  HeldRuns<SystemAgentRunRequest, FamilyResult>,
  'finish'
> {
  readonly family: SystemAgentRunFamily
}

/** A stopped process takes a moment to go: a caller that does not wait for the run shows. */
const RUN_EXIT_MS = 30

/** The system agent run family, its runs held until released or aborted: below task execution's own narrative run. */
export function holdingNarrativeFamily(
  options: HoldingNarrativeFamilyOptions = {},
): HoldingNarrativeFamily {
  const result = (
    patch: Pick<FamilyResult, 'status' | 'exitCode' | 'eventText'>,
  ): FamilyResult => ({
    ...patch,
    stderrTail: '',
    durationMs: 5,
    retainedRef: 'held-narrative-run',
    scratchRetained: false,
    outputEvidence: emptySystemAgentOutputEvidence(),
  })
  const { held, hold } = holdRuns<SystemAgentRunRequest, FamilyResult>({
    ignoreAbort: options.ignoreAbort ?? false,
    signalOf: (request) => request.abortSignal,
    aborted: result({ status: 'aborted', exitCode: null, eventText: '' }),
    good: result({ status: 'ok', exitCode: 0, eventText: JSON.stringify(GOOD_OUTPUT) }),
  })
  const { finish: _finish, ...runs } = held
  const family = Object.freeze<SystemAgentRunFamily>({
    workspaces: {
      capture: (scope) => Object.freeze({ ...scope }),
      withName: (scope, name) => Object.freeze({ ...scope, name }),
    },
    async run(request) {
      const ended = await hold(request)
      await Bun.sleep(RUN_EXIT_MS)
      await options.onEnd?.()
      return ended
    },
    retainedContents: {
      forget() {},
      release() {
        throw new Error('the narrative does not release its scratch separately')
      },
    },
  })
  return { ...runs, family }
}

/**
 * The same as a deployment selection, for `deploymentSelections: { ...standaloneSelections({ appHome }),
 * systemAgentRunFamily: held.selection }`. Narrative runs are held; every other feature keeps the native family.
 */
export function holdingNarrativeFamilySelection(
  options: HoldingNarrativeFamilyOptions = {},
): HoldingNarrativeFamily & { readonly selection: DeploymentSelections['systemAgentRunFamily'] } {
  const held = holdingNarrativeFamily(options)
  return {
    ...held,
    selection(input) {
      const native = composeLocalSystemAgentRunFamilySelection(input)
      return {
        family: {
          workspaces: native.family.workspaces,
          // It ignores a reference it did not hand out, as a held run's is.
          retainedContents: native.family.retainedContents,
          run: (request) =>
            request.feature === 'change-narrative'
              ? held.family.run(request)
              : native.family.run(request),
        },
        bindRuntime: native.bindRuntime,
        withFixture: native.withFixture,
      }
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// requests that arrive together, and the end of a case
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Revision content that holds `count` narrative requests between their read of the row and their claim, until all have
 * arrived: `Promise.all` alone lets the first one claim before the others read, and the conflict never happens. Only the
 * narrative asks for line statistics, once per repository, so `count` counts requests on single-repository tasks. One
 * barrier can serve several applications. `release` lets everything through.
 */
export function changesBarrier(
  count: number,
  inner: RepositoryRevisionContentFactory = composeLocalRepositoryRevisionContent(),
): RepositoryRevisionContentFactory & { release(): void } {
  let missing = count
  const { promise: arrived, resolve } = Promise.withResolvers<void>()
  return {
    release: () => resolve(),
    bind(workspaceRef) {
      const content = inner.bind(workspaceRef)
      return Object.freeze({
        ...content,
        async changes(request: Parameters<typeof content.changes>[0]) {
          if (request.lineStats === true) {
            missing -= 1
            if (missing <= 0) resolve()
            await arrived
          }
          return content.changes(request)
        },
      })
    },
  }
}

export interface NarrativeWorkInFlight {
  /** Held runners, held families and barriers. */
  readonly held: readonly { release(): void }[]
  /** Each application's admission: `createApplicationWork().control`, or an HTTP application's `applicationWork`. */
  readonly work: readonly Pick<ApplicationWorkControl, 'close' | 'drain'>[]
}

/** Within a hook's default five seconds, so that the message below is the one that shows. */
const SETTLE_MS = 4_000

/**
 * Let everything held go, admit nothing more and wait until each application's work has ended. It closes the admissions,
 * so it belongs after a case's last assertion.
 */
export async function settleNarratives(inFlight: NarrativeWorkInFlight): Promise<void> {
  for (const held of inFlight.held) held.release()
  const deadline = Date.now() + SETTLE_MS
  // Closed after the release: a request a barrier still held must not start work once the drain has answered.
  for (const control of inFlight.work) control.close()
  for (const control of inFlight.work) {
    const drained = await control.drain(deadline)
    if (!drained.drained) {
      throw new Error(`narrative work outlived its case: ${JSON.stringify(drained.inFlight)}`)
    }
  }
}

/**
 * `settleNarratives` when the case ends, however it ends. Call it inside the case, on the harness's `h.db`, as soon as
 * the parts exist (after opening the applications, so that it runs before they are disposed). The harness runs it before
 * it closes or resets the database, whatever the order of the hooks.
 */
export function settleAfterCase(db: PersistenceDb, inFlight: NarrativeWorkInFlight): void {
  registerProviderFixtureCleanup(db, () => settleNarratives(inFlight))
}
