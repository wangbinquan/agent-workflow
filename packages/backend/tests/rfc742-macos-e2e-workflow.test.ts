// RFC-742: macOS end-to-end runs in its own workflow, with its own baseline. These cases keep a push
// that never got a macOS machine from being taken for a pass: by the next push, by the person who closes
// an RFC, or by the release. Git and the GitHub API are stand-ins. Only the block "the real program"
// starts the script as a process of its own, in a small repository and with a local stand-in API.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parse } from 'yaml'
import {
  classifyChangedPaths,
  GIT_DID_NOT_FINISH,
  MAX_ANCESTOR_DISTANCE,
  workflowRunsApiPath,
  type GitCommandResult,
  type WorkflowRunsQuery,
} from '../../../scripts/ci/classify-ci-changes'
import {
  decideMacosE2e,
  decisionOutputs,
  decisionSummary,
  describeRun,
  findMacosE2eEvidence,
  githubSources,
  MACOS_E2E_DECIDE_JOB_NAME,
  MACOS_E2E_DISPATCH_COMMAND,
  MACOS_E2E_JOB_NAME,
  MACOS_E2E_WORKFLOW_FILE,
  main,
  parseAnnotationsPayload,
  parseWorkflowJobsPayload,
  RUN_STATE_TEXT,
  type MacosE2eDecision,
  type MacosE2eIo,
  type MacosE2eSources,
  type WorkflowJob,
  type WorkflowRun,
} from '../../../scripts/ci/macos-e2e'

const ROOT = resolve(import.meta.dir, '../../..')
const REPOSITORY = 'owner/repo'
const ACQUIRE_NOTE =
  'The job was not acquired by Runner of type hosted even after multiple attempts'

const PRODUCT = 'packages/backend/src/main.ts'
const FRONTEND = 'packages/frontend/src/App.tsx'
const BACKEND_TEST = 'packages/backend/tests/smoke.test.ts'
const FRONTEND_TEST = 'packages/frontend/tests/smoke.test.tsx'
const DOCS = 'STATE.md'
const E2E_SPEC = 'e2e/main.spec.ts'
const PLAYWRIGHT_CONFIG = 'playwright.config.ts'

type Tree = Readonly<Record<string, string>>
type Outcome = Pick<WorkflowRun, 'conclusion' | 'status'> & {
  readonly jobs: readonly WorkflowJob[]
}

const decideJob = (conclusion: string, stepCount = 5): WorkflowJob => ({
  id: 1,
  name: MACOS_E2E_DECIDE_JOB_NAME,
  conclusion,
  stepCount,
})
const macosJob = (conclusion: string, stepCount: number): WorkflowJob => ({
  id: 2,
  name: MACOS_E2E_JOB_NAME,
  conclusion,
  stepCount,
})
const finished = (conclusion: string, ...jobs: WorkflowJob[]): Outcome => ({
  status: 'completed',
  conclusion,
  jobs,
})
const PASSED = finished('success', decideJob('success'), macosJob('success', 20))
const NO_MACHINE = finished('failure', decideJob('success'), macosJob('cancelled', 0))
const NO_MACHINE_AS_FAILURE = finished('failure', decideJob('success'), macosJob('failure', 0))
const FAILED = finished('failure', decideJob('success'), macosJob('failure', 20))
const TIMED_OUT = finished('cancelled', decideJob('success'), macosJob('cancelled', 18))
const SUPERSEDED_WITHOUT_JOBS = finished('cancelled')
const SUPERSEDED_WITH_IDLE_JOBS = finished(
  'cancelled',
  decideJob('cancelled', 0),
  macosJob('cancelled', 0),
)
const DECIDE_FAILED = finished('failure', decideJob('failure'), macosJob('skipped', 0))
const SKIPPED = finished('success', decideJob('success'), macosJob('skipped', 0))
const STILL_RUNNING: Outcome = {
  status: 'in_progress',
  conclusion: null,
  jobs: [decideJob('success'), { ...macosJob('', 3), conclusion: null }],
}

const ok = (stdout = ''): GitCommandResult => ({ status: 0, stdout, stderr: '' })
const fail = (status = 1): GitCommandResult => ({ status, stdout: '', stderr: 'git' })

/** A straight line of commits on main, the runs of `e2e-macos.yml` on them, and stand-ins that read both. */
class History {
  private readonly trees: Tree[] = [{ [PRODUCT]: 'start', [FRONTEND]: 'start', [DOCS]: 'start' }]
  private readonly runs: (WorkflowRun & { readonly jobs: readonly WorkflowJob[] })[] = []
  private readonly absent = new Set<string>()
  readonly gitCalls: (readonly string[])[] = []
  readonly annotationCalls: number[] = []
  shallow = false

  get head(): string {
    return this.shaAt(this.trees.length - 1)
  }

  private shaAt(index: number): string {
    return (index + 1).toString(16).padStart(40, '0')
  }

  private indexOf(sha: string): number {
    const index = Number.parseInt(sha, 16) - 1
    return this.trees[index] === undefined || this.absent.has(sha) ? -1 : index
  }

  /** Commits the changed files (`null` deletes one), pushes them, and returns the commit. */
  push(changes: Readonly<Record<string, string | null>>, outcome?: Outcome): string {
    const next: Record<string, string> = { ...this.trees.at(-1)! }
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) delete next[path]
      else next[path] = content
    }
    this.trees.push(next)
    if (outcome) this.addRun(this.head, outcome)
    return this.head
  }

  addRun(sha: string, outcome: Outcome, more: Partial<WorkflowRun> = {}): number {
    const id = more.id ?? this.runs.length + 101
    this.runs.push({
      id,
      head_sha: sha,
      head_repository: { full_name: REPOSITORY },
      event: 'push',
      html_url: `https://example.test/runs/${id}`,
      ...outcome,
      ...more,
    })
    return id
  }

  forget(sha: string): void {
    this.absent.add(sha)
  }

  git = (args: readonly string[]): GitCommandResult => {
    this.gitCalls.push(args)
    switch (args[0]) {
      case 'rev-parse': {
        if (args[1] === '--is-shallow-repository') return ok(`${this.shallow}\n`)
        const sha = args.at(-1)!.replace('^{commit}', '')
        return this.indexOf(sha) < 0 ? fail() : ok(`${sha}\n`)
      }
      case 'cat-file':
        return this.indexOf(args[2]!.replace('^{commit}', '')) < 0 ? fail(128) : ok()
      case 'merge-base':
        return this.indexOf(args[2]!) <= this.indexOf(args[3]!) ? ok() : fail()
      case 'rev-list': {
        const [from, to] = args[2]!.split('..')
        return ok(`${this.indexOf(to!) - this.indexOf(from!)}\n`)
      }
      case 'diff': {
        const [from, to] = args.slice(-2).map((sha) => this.trees[this.indexOf(sha)]!)
        const paths = [...new Set([...Object.keys(from!), ...Object.keys(to!)])].sort()
        return ok(
          paths
            .filter((path) => from![path] !== to![path])
            .map((path) => {
              const status = from![path] === undefined ? 'A' : to![path] === undefined ? 'D' : 'M'
              return `${status}\0${path}\0`
            })
            .join(''),
        )
      }
      default:
        throw new Error(`unexpected git command: ${args.join(' ')}`)
    }
  }

  sources(overrides: Partial<MacosE2eSources> = {}): MacosE2eSources {
    const newestFirst = [...this.runs].reverse()
    return {
      repository: REPOSITORY,
      git: this.git,
      listRuns: async (page, perPage) => newestFirst.slice((page - 1) * perPage, page * perPage),
      listJobs: async (runId) => this.runs.find((run) => run.id === runId)?.jobs ?? null,
      listAnnotations: async (jobId) => {
        this.annotationCalls.push(jobId)
        return [ACQUIRE_NOTE]
      },
      ...overrides,
    }
  }

  /** What the push of the newest commit decides. */
  decide(overrides: Partial<MacosE2eSources> = {}, currentRunId = 9_999) {
    return decideMacosE2e(
      { eventName: 'push', headSha: this.head, currentRunId },
      this.sources(overrides),
    )
  }

  evidence(sha: string, overrides: Partial<MacosE2eSources> = {}) {
    return findMacosE2eEvidence(sha, this.sources(overrides))
  }

  async cli(argv: readonly string[], overrides: Partial<MacosE2eSources> = {}, env = {}) {
    const written = { stdout: '', output: '', summary: '' }
    const io: MacosE2eIo = {
      env: {
        GITHUB_EVENT_NAME: 'push',
        GITHUB_SHA: this.head,
        GITHUB_RUN_ID: '9999',
        ...env,
      },
      print: (text) => void (written.stdout += `${text}\n`),
      writeOutput: (text) => void (written.output += text),
      writeSummary: (text) => void (written.summary += text),
    }
    return { exitCode: await main(argv, this.sources(overrides), io), ...written }
  }
}

async function expectNoEvidence(history: History, sha: string, states: readonly string[]) {
  const evidence = await history.evidence(sha)
  if (evidence.status !== 'missing') throw new Error(`expected none, got ${evidence.status}`)
  expect(evidence.runs.map((run) => run.state) as string[]).toEqual([...states])
  return evidence
}

describe('RFC-742 decide and evidence over the same history', () => {
  test('no run yet: runs, and there is no evidence', async () => {
    const history = new History()
    const sha = history.push({ [PRODUCT]: 'a' })
    expect(await history.decide()).toMatchObject({ run: true, e2eOnly: false, base: null })
    await expectNoEvidence(history, sha, [])
    expect((await history.cli(['evidence', sha])).stdout.trimEnd().split('\n')).toEqual([
      `没有证据：提交 ${sha}`,
      '- 没有与它相关的运行',
      `补跑：${MACOS_E2E_DISPATCH_COMMAND}`,
    ])
  })

  test('product change passed, then documents only: skips on that pass, which covers both (甲, 乙)', async () => {
    const history = new History()
    const product = history.push({ [PRODUCT]: 'a' }, PASSED)
    const docs = history.push({ [DOCS]: 'a' })
    expect(await history.decide()).toMatchObject({
      run: false,
      base: { sha: product, runId: 101, distance: 1 },
    })
    expect(await history.evidence(product)).toMatchObject({ status: 'found', rule: '甲' })
    expect(await history.evidence(docs)).toMatchObject({
      status: 'found',
      rule: '乙',
      run: { id: 101, head_sha: product },
    })
  })

  // The heart of the RFC: whatever kept macOS from passing, a documents-only push makes up for it.
  for (const [label, outcome, state] of [
    ['got no machine', NO_MACHINE, 'not-started'],
    ['got no machine, reported as a failure', NO_MACHINE_AS_FAILURE, 'not-started'],
    ['failed its cases', FAILED, 'failed'],
    ['ran out of time', TIMED_OUT, 'timed-out-or-cancelled'],
    ['was superseded, no job listed', SUPERSEDED_WITHOUT_JOBS, 'superseded'],
    ['was superseded, idle jobs listed', SUPERSEDED_WITH_IDLE_JOBS, 'superseded'],
    ['lost its deciding job', DECIDE_FAILED, 'decide-failed'],
  ] as const) {
    test(`product change ${label}, then documents only: runs, and there is no evidence`, async () => {
      const history = new History()
      const passed = history.push({ [PRODUCT]: 'a' }, PASSED)
      const product = history.push({ [PRODUCT]: 'b' }, outcome)
      const docs = history.push({ [DOCS]: 'b' })
      expect(await history.decide()).toMatchObject({ run: true, base: { sha: passed } })
      for (const sha of new Set([product, docs])) {
        // The older pass stays in the list, but it is not a pass of this change.
        const { runs } = await expectNoEvidence(history, sha, [state, 'passed'])
        expect(runs[0]!.annotations).toEqual(state === 'not-started' ? [ACQUIRE_NOTE] : [])
      }
    })
  }

  test('two pushes in a row without a machine: runs, and both are reported', async () => {
    const history = new History()
    history.push({ [PRODUCT]: 'a' }, NO_MACHINE)
    history.push({ [PRODUCT]: 'b' }, NO_MACHINE)
    const docs = history.push({ [DOCS]: 'a' })
    expect(await history.decide()).toMatchObject({ run: true, base: null })
    await expectNoEvidence(history, docs, ['not-started', 'not-started'])
  })

  test('A passed, F frontend only, C documents only: F and C skip; A keeps its evidence, C has none', async () => {
    const history = new History()
    const a = history.push({ [PRODUCT]: 'a' }, PASSED)
    const f = history.push({ [FRONTEND]: 'f' })
    expect(await history.decide()).toMatchObject({ run: false, base: { sha: a } })
    history.addRun(f, SKIPPED)
    const c = history.push({ [DOCS]: 'c' })
    expect(await history.decide()).toMatchObject({ run: false, base: { sha: a, distance: 2 } })
    history.addRun(c, SKIPPED)
    expect(await history.evidence(a)).toMatchObject({ status: 'found', rule: '甲' })
    await expectNoEvidence(history, c, ['skipped', 'skipped', 'passed'])
  })

  test('a tag on a frontend-only commit has no evidence until a manual run passes', async () => {
    const history = new History()
    history.push({ [PRODUCT]: 'a' }, PASSED)
    const tagged = history.push({ [FRONTEND]: 'f' })
    expect(await history.decide()).toMatchObject({ run: false })
    history.addRun(tagged, SKIPPED)
    await expectNoEvidence(history, tagged, ['skipped', 'passed'])
    history.addRun(tagged, PASSED, { event: 'workflow_dispatch' })
    expect(await history.evidence(tagged)).toMatchObject({ status: 'found', rule: '甲' })
  })

  test('a frontend push, then a backend test push: the first skips, the second runs for the frontend file', async () => {
    const history = new History()
    const a = history.push({ [PRODUCT]: 'a' }, PASSED)
    const frontend = history.push({ [FRONTEND]: 'f' })
    expect(await history.decide()).toMatchObject({ run: false })
    history.addRun(frontend, SKIPPED)
    await expectNoEvidence(history, frontend, ['skipped', 'passed'])
    history.push({ [BACKEND_TEST]: 'b' })
    const second = await history.decide()
    expect(second).toMatchObject({ run: true, base: { sha: a } })
    expect(second.reason).toContain(FRONTEND)
  })

  test('a green run whose macOS job was skipped is neither a baseline nor evidence', async () => {
    const history = new History()
    const a = history.push({ [PRODUCT]: 'a' }, PASSED)
    const missed = history.push({ [PRODUCT]: 'b' }, NO_MACHINE)
    history.push({ [DOCS]: 'b' }, SKIPPED)
    history.push({ [DOCS]: 'c' })
    expect(await history.decide()).toMatchObject({ run: true, base: { sha: a } })
    await expectNoEvidence(history, missed, ['skipped', 'not-started', 'passed'])
  })

  test('a successor that passed is evidence at any distance; a baseline is not', async () => {
    const history = new History()
    const target = history.push({ [PRODUCT]: 'a' }, NO_MACHINE)
    const passed = history.push({ [PRODUCT]: 'b' }, PASSED)
    expect(await history.evidence(target)).toMatchObject({
      status: 'found',
      rule: '甲',
      run: { head_sha: passed },
    })

    const far = new History()
    const early = far.push({ [PRODUCT]: 'a' })
    for (let n = 0; n <= MAX_ANCESTOR_DISTANCE; n++) far.push({ [DOCS]: `d${n}` })
    const late = far.push({ [DOCS]: 'late' }, PASSED)
    expect(await far.evidence(early)).toMatchObject({ status: 'found', run: { head_sha: late } })

    const old = new History()
    old.push({ [PRODUCT]: 'a' }, PASSED)
    for (let n = 0; n < MAX_ANCESTOR_DISTANCE; n++) old.push({ [DOCS]: `d${n}` })
    expect(await old.decide()).toMatchObject({
      run: false,
      base: { distance: MAX_ANCESTOR_DISTANCE },
    })
    const beyond = old.push({ [DOCS]: 'one more' })
    expect(await old.decide()).toMatchObject({ run: true, base: null })
    // 乙 has no such limit.
    expect(await old.evidence(beyond)).toMatchObject({ status: 'found', rule: '乙' })
  })

  test('a change and its revert: an empty difference runs, and the older pass with the same content counts', async () => {
    const history = new History()
    const first = history.push({ [PRODUCT]: 'a' }, PASSED)
    history.push({ [PRODUCT]: 'b' }, FAILED)
    const reverted = history.push({ [PRODUCT]: 'a' })
    expect(await history.decide()).toMatchObject({
      run: true,
      e2eOnly: false,
      base: { sha: first },
    })
    expect(await history.evidence(reverted)).toMatchObject({ rule: '乙', run: { head_sha: first } })

    // The newest pass does not match here; the search must not stop at it.
    const both = new History()
    const older = both.push({ [PRODUCT]: 'a' }, PASSED)
    both.push({ [PRODUCT]: 'b' }, PASSED)
    const again = both.push({ [PRODUCT]: 'a' })
    expect(await both.evidence(again)).toMatchObject({ rule: '乙', run: { head_sha: older } })
  })

  test('a passing commit outside the history of this one is not a baseline', async () => {
    const history = new History()
    const target = history.push({ [PRODUCT]: 'a' })
    history.push({ [PRODUCT]: 'b' }, PASSED)
    const decision = await decideMacosE2e(
      { eventName: 'push', headSha: target, currentRunId: 1 },
      history.sources(),
    )
    expect(decision).toMatchObject({ run: true, base: null })
  })

  test('this very run and runs of another repository are no baseline; a foreign pass is no evidence', async () => {
    const history = new History()
    const a = history.push({ [PRODUCT]: 'a' })
    const own = history.addRun(a, PASSED)
    expect(await history.decide({}, own)).toMatchObject({ run: true, base: null })

    const foreign = new History()
    const b = foreign.push({ [PRODUCT]: 'b' })
    foreign.addRun(b, PASSED, { head_repository: { full_name: 'fork/repo' } })
    foreign.addRun(b, PASSED, { head_repository: undefined })
    expect(await foreign.decide()).toMatchObject({ run: true, base: null })
    await expectNoEvidence(foreign, b, [])
  })

  test('a run that has not finished is no evidence and is reported as such', async () => {
    const history = new History()
    const sha = history.push({ [PRODUCT]: 'a' }, STILL_RUNNING)
    await expectNoEvidence(history, sha, ['unfinished'])
    const { exitCode, stdout } = await history.cli(['evidence', sha])
    expect(exitCode).toBe(1)
    expect(stdout).toContain('还在跑')
  })

  test('a manual run always runs, passes like any other, and counts afterwards', async () => {
    const history = new History()
    const sha = history.push({ [DOCS]: 'a' }, PASSED)
    const manual = await decideMacosE2e(
      { eventName: 'workflow_dispatch', headSha: sha, currentRunId: 1 },
      history.sources(),
    )
    expect(manual).toMatchObject({ run: true, e2eOnly: false, base: null })

    const frontend = new History()
    const passed = frontend.push({ [FRONTEND]: 'a' })
    frontend.addRun(passed, PASSED, { event: 'workflow_dispatch' })
    expect(await frontend.evidence(passed)).toMatchObject({ status: 'found', rule: '甲' })
    frontend.push({ [DOCS]: 'b' })
    expect(await frontend.decide()).toMatchObject({ run: false, base: { sha: passed } })
  })

  test('the report lists successors before ancestors, newest first, five at most', async () => {
    const history = new History()
    for (const content of ['a', 'b', 'c', 'd']) history.push({ [PRODUCT]: content }, FAILED)
    const target = history.push({ [PRODUCT]: 'target' }, NO_MACHINE)
    history.push({ [PRODUCT]: 'later' }, TIMED_OUT)
    const { runs } = await expectNoEvidence(history, target, [
      'timed-out-or-cancelled',
      'not-started',
      'failed',
      'failed',
      'failed',
    ])
    expect(runs.map(({ run }) => run.id)).toEqual([106, 105, 104, 103, 102])
  })

  test('the report says to wait only for a run whose pass would count', async () => {
    const WAIT = '有运行还没有结束：等它跑完再查一次'
    const report = async (history: History, sha: string) => {
      const { exitCode, stdout } = await history.cli(['evidence', sha])
      expect(exitCode).toBe(1)
      expect(stdout).toContain(`：${RUN_STATE_TEXT.unfinished} https://example.test/runs/`)
      return stdout
    }

    const onTarget = new History()
    const target = onTarget.push({ [PRODUCT]: 'a' }, STILL_RUNNING)
    expect(await report(onTarget, target)).toContain(WAIT)

    const onSuccessor = new History()
    const early = onSuccessor.push({ [PRODUCT]: 'a' }, NO_MACHINE)
    onSuccessor.push({ [PRODUCT]: 'b' }, STILL_RUNNING)
    expect(await report(onSuccessor, early)).toContain(WAIT)

    // Rule 乙: only documents changed since, so that pass would count too.
    const sameContent = new History()
    sameContent.push({ [PRODUCT]: 'a' }, STILL_RUNNING)
    const docs = sameContent.push({ [DOCS]: 'a' })
    expect(await report(sameContent, docs)).toContain(WAIT)

    // A change that touches end-to-end lies in between: waiting cannot help.
    const before = new History()
    before.push({ [PRODUCT]: 'a' }, STILL_RUNNING)
    const spec = before.push({ [E2E_SPEC]: 'b' })
    const stdout = await report(before, spec)
    expect(stdout).not.toContain(WAIT)
    expect(stdout).toContain(MACOS_E2E_DISPATCH_COMMAND)
  })
})

describe('RFC-742 when something cannot be read', () => {
  const passedThenDocs = () => {
    const history = new History()
    history.push({ [PRODUCT]: 'a' }, PASSED)
    const docs = history.push({ [DOCS]: 'a' })
    return { history, docs }
  }

  test('a failing API or git means run for decide and "unknown" (2) for evidence', async () => {
    const { history, docs } = passedThenDocs()
    const failing = (command: string) => (args: readonly string[]) =>
      args[0] === command ? fail(128) : history.git(args)
    const cases: Readonly<Record<string, Partial<MacosE2eSources>>> = {
      'no list of runs': { listRuns: async () => null },
      'no jobs of a run': { listJobs: async () => null },
      'merge-base breaks': { git: failing('merge-base') },
      'diff breaks': { git: failing('diff') },
    }
    for (const [label, overrides] of Object.entries(cases)) {
      const decision = await history.decide(overrides)
      expect(decision, label).toMatchObject({ run: true, e2eOnly: false, base: null })
      expect((await history.evidence(docs, overrides)).status, label).toBe('unknown')
      expect((await history.cli(['evidence', docs], overrides)).exitCode, label).toBe(2)
    }
    expect(await history.decide({ git: failing('rev-list') })).toMatchObject({
      run: true,
      base: null,
    })
  })

  // `merge-base` exits 1 for "not an ancestor". A git that was killed must not read as that "no":
  // the run would drop out in silence and `evidence` would say "none" (1) without having looked.
  test('a git that did not finish is an error, never a "no"', async () => {
    const { history, docs } = passedThenDocs()
    const killed = (word: string) => (args: readonly string[]) =>
      args.includes(word) ? fail(GIT_DID_NOT_FINISH) : history.git(args)
    for (const command of ['cat-file', 'merge-base', 'rev-list', 'diff'])
      expect(await history.decide({ git: killed(command) }), command).toMatchObject({
        run: true,
        base: null,
        reason: expect.stringContaining('git 出错'),
      })
    for (const command of [
      '--is-shallow-repository',
      '--verify',
      'cat-file',
      'merge-base',
      'diff',
    ]) {
      const { exitCode, stdout } = await history.cli(['evidence', docs], { git: killed(command) })
      expect(exitCode, command).toBe(2)
      expect(stdout, command).toContain('git 出错')
      expect(stdout, command).not.toContain('git fetch')
    }

    // A pass proved by another run still counts: only the lookups of the older commit break.
    const older = history.push({ [PRODUCT]: 'b' }, PASSED)
    const target = history.push({ [PRODUCT]: 'c' }, PASSED)
    const breaksForOlder = (args: readonly string[]) =>
      args.some((arg) => arg.includes(older)) ? fail(GIT_DID_NOT_FINISH) : history.git(args)
    expect(await history.evidence(target, { git: breaksForOlder })).toMatchObject({
      status: 'found',
      rule: '甲',
    })
  })

  // One half alone: the other lookup answers "no", and the run must still not drop out in silence.
  for (const [lookup, passIsLater] of [
    ['whether the run is on a successor', true],
    ['whether the run is on an ancestor', false],
  ] as const)
    test(`only the lookup ${lookup} did not finish: "unknown", not "no run"`, async () => {
      const history = new History()
      const first = history.push({ [PRODUCT]: 'a' }, passIsLater ? undefined : PASSED)
      const second = history.push({ [DOCS]: 'a' }, passIsLater ? PASSED : undefined)
      const target = passIsLater ? first : second
      expect((await history.evidence(target)).status).toBe('found')

      // `merge-base --is-ancestor A B`: the lookup that would say yes is the one with the older commit as A.
      const git = (args: readonly string[]) =>
        args[0] === 'merge-base' && args[2] === first ? fail(GIT_DID_NOT_FINISH) : history.git(args)
      const { exitCode, stdout } = await history.cli(['evidence', target], { git })
      expect(exitCode).toBe(2)
      expect(stdout).toContain('- git 出错：判断不了运行 101 的提交与目标的先后')
      expect(stdout).not.toContain('没有与它相关的运行')
    })

  test('evidence reads two pages of runs: a pass on the second counts, a third is not asked for', async () => {
    const { history, docs } = passedThenDocs()
    const { listRuns } = history.sources()
    const filler = (page: number) =>
      Array.from({ length: 100 }, (_, n) => ({
        id: page * 1_000 + n,
        conclusion: 'failure',
        head_sha: docs,
        head_repository: { full_name: REPOSITORY },
      }))
    const pages: number[] = []
    const passOn = (passPage: number): Partial<MacosE2eSources> => ({
      listRuns: async (page, perPage) => {
        pages.push(page)
        return page === passPage ? await listRuns(1, perPage) : filler(page)
      },
      listJobs: async (runId) => (runId < 1_000 ? PASSED.jobs : FAILED.jobs),
    })
    expect(await history.evidence(docs, passOn(2))).toMatchObject({ status: 'found', rule: '乙' })
    expect(pages.splice(0)).toEqual([1, 2])
    expect((await history.evidence(docs, passOn(3))).status).toBe('missing')
    expect(pages).toEqual([1, 2])
  })

  test('a second page that fails to load does not hide a pass on the first', async () => {
    const { history, docs } = passedThenDocs()
    const { listRuns } = history.sources()
    const filler = Array.from({ length: 99 }, (_, n) => ({
      id: 5_000 + n,
      conclusion: 'failure',
      head_sha: docs,
      head_repository: { full_name: REPOSITORY },
    }))
    const evidence = await history.evidence(docs, {
      listRuns: async (page, perPage) =>
        page === 1 ? [...filler, ...(await listRuns(page, perPage))!] : null,
    })
    expect(evidence).toMatchObject({ status: 'found', rule: '乙' })
  })

  test('an unknown commit and a shallow clone are "unknown", with what to run first', async () => {
    const { history, docs } = passedThenDocs()
    const absent = await history.cli(['evidence', 'f'.repeat(40)])
    expect(absent.exitCode).toBe(2)
    expect(absent.stdout).toContain('git fetch origin main')
    history.shallow = true
    const shallow = await history.cli(['evidence', docs])
    expect(shallow.exitCode).toBe(2)
    expect(shallow.stdout).toContain('--unshallow')
  })

  test('a run on a commit this clone lacks: found if another run proves it, "unknown" otherwise', async () => {
    const history = new History()
    const a = history.push({ [PRODUCT]: 'a' }, NO_MACHINE)
    const later = history.push({ [PRODUCT]: 'b' }, PASSED)
    history.forget(later)
    expect((await history.evidence(a)).status).toBe('unknown')
    history.addRun(a, PASSED)
    expect((await history.evidence(a)).status).toBe('found')
  })

  test('evidence never fetches into the clone it reads', async () => {
    const { history, docs } = passedThenDocs()
    history.push({ [PRODUCT]: 'b' }, NO_MACHINE)
    await history.evidence(docs)
    await history.evidence(history.head)
    await history.evidence('f'.repeat(40))
    expect(history.gitCalls.length).toBeGreaterThan(5)
    expect(history.gitCalls.filter(([command]) => command === 'fetch')).toEqual([])
  })

  test('missing annotations leave the answer as it is', async () => {
    const history = new History()
    const sha = history.push({ [PRODUCT]: 'a' }, NO_MACHINE)
    for (const listAnnotations of [
      undefined,
      async () => null,
      async () => {
        throw new Error('no permission')
      },
    ])
      expect((await history.cli(['evidence', sha], { listAnnotations })).exitCode).toBe(1)
    const withNote = await history.cli(['evidence', sha])
    expect(withNote.exitCode).toBe(1)
    expect(withNote.stdout).toContain(ACQUIRE_NOTE)
    expect(withNote.stdout).toContain('没跑起来')
  })
})

describe('RFC-742 invariant: a skip hides nothing', () => {
  /** mulberry32: the same histories on every machine. */
  const randomFrom = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }

  test('whenever decide skips, nothing since the last real pass needs macOS', async () => {
    const kinds: Readonly<Record<string, string>> = {
      product: PRODUCT,
      frontend: FRONTEND,
      backendTest: BACKEND_TEST,
      frontendTest: FRONTEND_TEST,
      docs: DOCS,
      spec: E2E_SPEC,
    }
    const names = Object.keys(kinds)
    const outcomes = [
      PASSED,
      PASSED,
      NO_MACHINE,
      FAILED,
      TIMED_OUT,
      SUPERSEDED_WITHOUT_JOBS,
      DECIDE_FAILED,
    ]
    const seen = { run: 0, skip: 0 }
    for (let seed = 1; seed <= 40; seed++) {
      const random = randomFrom(seed)
      const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!
      const history = new History()
      let lastPass: string | null = null
      for (let step = 0; step < 25; step++) {
        const sha = history.push({
          [kinds[pick(names)]!]: `${pick(names)}-${Math.floor(random() * 3)}`,
          [DOCS]: `${step}`,
        })
        const decision = await history.decide()
        if (!decision.run) {
          seen.skip++
          expect(lastPass, `seed ${seed} step ${step}`).not.toBeNull()
          expect(decision.base.sha).toBe(lastPass!)
          const { stdout } = history.git(['diff', lastPass!, sha])
          const changed = stdout.split('\0').filter((_, index) => index % 2 === 1)
          expect(
            classifyChangedPaths(changed).runCrossOsE2e,
            `seed ${seed} step ${step}: ${changed.join(', ')}`,
          ).toBe(false)
          history.addRun(sha, SKIPPED)
          continue
        }
        seen.run++
        const outcome = pick(outcomes)
        history.addRun(sha, outcome)
        if (outcome === PASSED) lastPass = sha
      }
    }
    expect(seen.run).toBeGreaterThan(50)
    expect(seen.skip).toBeGreaterThan(50)
  })
})

describe('RFC-742 what the two commands write', () => {
  test('the two kinds of skip read differently, and both name the baseline', async () => {
    const unaffected = new History()
    const a = unaffected.push({ [PRODUCT]: 'a' }, PASSED)
    unaffected.push({ [DOCS]: 'a' })
    const first = await unaffected.cli(['decide'])

    const frontend = new History()
    frontend.push({ [PRODUCT]: 'a' }, PASSED)
    frontend.push({ [FRONTEND]: 'a' })
    const second = await frontend.cli(['decide'])

    for (const { exitCode, summary, output } of [first, second]) {
      expect(exitCode).toBe(0)
      expect(summary).toContain('跳过')
      expect(summary).toContain(a)
      expect(summary).toContain('运行 101')
      expect(summary).toContain('相隔 1 个提交')
      expect(output).toContain('run=false\n')
    }
    expect(first.summary).toContain('没有影响端到端的改动')
    expect(first.summary).not.toContain('RFC-635')
    expect(first.summary).not.toContain('不算通过')
    expect(second.summary).toContain('RFC-635')
    expect(second.summary).toContain('这不算通过：')
    expect(second.summary).toContain(MACOS_E2E_DISPATCH_COMMAND)
    expect(second.summary).not.toContain('没有影响端到端的改动')
  })

  test('a run says which file it is for, or that there is no baseline', async () => {
    const history = new History()
    history.push({ [PRODUCT]: 'a' })
    const without = await history.cli(['decide'])
    expect(without.exitCode).toBe(0)
    expect(without.output).toContain('run=true\n')
    expect(without.output).toContain('base_sha=\n')
    expect(without.summary).toContain('没有基线')
    history.addRun(history.head, PASSED)
    history.push({ [DOCS]: 'b', [PRODUCT]: 'b' })
    expect((await history.cli(['decide'])).summary).toContain(PRODUCT)

    // A frontend file needs Linux only. Listed first, it must not be named in place of the file
    // that needs macOS.
    const two = new History()
    two.push({ [PRODUCT]: 'a' }, PASSED)
    two.push({ [FRONTEND]: 'b', [PLAYWRIGHT_CONFIG]: 'b' })
    const forMacos = await two.cli(['decide'])
    expect(forMacos.output).toContain('run=true\n')
    expect(forMacos.summary).toContain(`第一个是 ${PLAYWRIGHT_CONFIG}`)
    expect(forMacos.summary).not.toContain(FRONTEND)
  })

  test('decide takes the event from GITHUB_EVENT_NAME: started by hand it runs where a push skips', async () => {
    const history = new History()
    history.push({ [PRODUCT]: 'a' }, PASSED)
    history.push({ [DOCS]: 'a' })
    expect((await history.cli(['decide'])).output).toContain('run=false\n')
    const byHand = await history.cli(['decide'], {}, { GITHUB_EVENT_NAME: 'workflow_dispatch' })
    expect(byHand.exitCode).toBe(0)
    expect(byHand.output).toContain('run=true\n')
    expect(byHand.output).toContain('reason=手动触发，一定跑\n')
    expect(byHand.summary).toContain('手动触发，一定跑')
  })

  test('only end-to-end files changed: the build smoke is left out, as in the main CI', async () => {
    const history = new History()
    history.push({ [PRODUCT]: 'a' }, PASSED)
    history.push({ [E2E_SPEC]: 'a' })
    const specs = await history.cli(['decide'])
    expect(specs.output).toContain('run=true\n')
    expect(specs.output).toContain('e2e_only=true\n')
    history.push({ [PRODUCT]: 'b' })
    expect((await history.cli(['decide'])).output).toContain('e2e_only=false\n')

    // Frontend source beside the spec: the binary holds the frontend, so the build is checked too.
    const mixed = new History()
    mixed.push({ [PRODUCT]: 'a' }, PASSED)
    mixed.push({ [FRONTEND]: 'a', [E2E_SPEC]: 'a' })
    const { output } = await mixed.cli(['decide'])
    expect(output).toContain('run=true\n')
    expect(output).toContain('e2e_only=false\n')
  })

  test('the report names the state of each run, links it, and says how to get a pass', async () => {
    expect(RUN_STATE_TEXT).toEqual({
      unfinished: '还在跑或在排队',
      superseded: '被后来的推送顶掉',
      'jobs-unavailable': '查不到这次运行的作业',
      'decide-failed': '判断作业失败',
      skipped: '跳过',
      'not-started': '没跑起来（步骤数为 0：没分到机器，或开跑前有人取消）',
      'timed-out-or-cancelled': '超时或中途取消（作业已经跑起来，算真红）',
      passed: '通过，但不能算这个提交的证据：两者之间有影响端到端的改动',
      failed: '用例失败',
    })
    // What a person copies into a terminal. The file it names is the workflow read below.
    expect(MACOS_E2E_DISPATCH_COMMAND).toBe('gh workflow run e2e-macos.yml --ref main')

    const history = new History()
    history.push({ [PRODUCT]: 'a' }, PASSED)
    history.push({ [PRODUCT]: 'b' }, SKIPPED)
    history.push({ [PRODUCT]: 'c' }, SUPERSEDED_WITHOUT_JOBS)
    history.push({ [PRODUCT]: 'd' }, NO_MACHINE)
    const target = history.push({ [PRODUCT]: 'e' }, FAILED)
    const { exitCode, stdout } = await history.cli(['evidence', target])
    expect(exitCode).toBe(1)
    const line = (id: number, sha: string, text: string) =>
      `- 运行 ${id}（${sha.slice(0, 9)}）：${text} https://example.test/runs/${id}`
    const { runs } = await expectNoEvidence(history, target, [
      'failed',
      'not-started',
      'superseded',
      'skipped',
      'passed',
    ])
    expect(stdout.trimEnd().split('\n')).toEqual([
      `没有证据：提交 ${target}`,
      line(105, target, '用例失败'),
      line(104, runs[1]!.run.head_sha, '没跑起来（步骤数为 0：没分到机器，或开跑前有人取消）'),
      `    GitHub 的注记：${ACQUIRE_NOTE}`,
      line(103, runs[2]!.run.head_sha, '被后来的推送顶掉'),
      line(102, runs[3]!.run.head_sha, '跳过'),
      line(101, runs[4]!.run.head_sha, '通过，但不能算这个提交的证据：两者之间有影响端到端的改动'),
      '补跑：gh workflow run e2e-macos.yml --ref main',
    ])
  })

  test('found evidence says whether the pass is on the commit or on an ancestor', async () => {
    const history = new History()
    const product = history.push({ [PRODUCT]: 'a' }, PASSED)
    const docs = history.push({ [DOCS]: 'a' })
    const lines = async (sha: string) =>
      (await history.cli(['evidence', sha])).stdout.trimEnd().split('\n')
    const pass = `通过的提交 ${product}，运行 101 https://example.test/runs/101`
    expect(await lines(product)).toEqual([
      `有证据（甲）：提交 ${product}`,
      '通过的是这个提交，或包含它的后继',
      pass,
    ])
    expect(await lines(docs)).toEqual([
      `有证据（乙）：提交 ${docs}`,
      '通过的是它的祖先，其后没有影响端到端的改动',
      pass,
    ])
  })

  test('evidence exits 0, 1 or 2; a missing argument and an error of the program are 2, never 1', async () => {
    const history = new History()
    const passed = history.push({ [PRODUCT]: 'a' }, PASSED)
    const missed = history.push({ [PRODUCT]: 'b' }, NO_MACHINE)
    const found = await history.cli(['evidence', passed])
    expect(found.exitCode).toBe(0)
    expect(found.stdout).toContain(passed)
    expect(found.stdout).toContain('https://example.test/runs/101')
    expect((await history.cli(['evidence', missed])).exitCode).toBe(1)
    const broken = async () => {
      throw new Error('boom')
    }
    expect((await history.cli(['evidence', passed], { listRuns: broken })).exitCode).toBe(2)
    expect((await history.cli(['evidence', passed], { listJobs: broken })).exitCode).toBe(2)
    for (const argv of [['evidence'], ['evidence', ''], ['evidence', '--help'], [], ['other']])
      expect((await history.cli(argv)).exitCode, argv.join(' ')).toBe(2)
    expect((await history.cli(['evidence', passed, missed])).exitCode).toBe(2)
  })

  test('an unexpected error in decide fails the job and writes no decision', async () => {
    const history = new History()
    history.push({ [PRODUCT]: 'a' })
    const result = await history.cli(['decide'], {
      listRuns: async () => {
        throw new Error('boom')
      },
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.output).toBe('')
  })

  test('describeRun keeps "superseded" ahead of "the deciding job failed"', () => {
    const run = (conclusion: string | null, status = 'completed'): WorkflowRun => ({
      id: 1,
      head_sha: 'a'.repeat(40),
      conclusion,
      status,
    })
    expect(describeRun(run('cancelled'), SUPERSEDED_WITH_IDLE_JOBS.jobs)).toBe('superseded')
    expect(describeRun(run('cancelled'), [])).toBe('superseded')
    // Cancelled while macOS waited for a machine: `decide` had run, so nothing superseded it.
    expect(describeRun(run('cancelled'), NO_MACHINE.jobs)).toBe('not-started')
    expect(describeRun(run('failure'), DECIDE_FAILED.jobs)).toBe('decide-failed')
    expect(describeRun(run('success'), SKIPPED.jobs)).toBe('skipped')
    expect(describeRun(run('success'), PASSED.jobs)).toBe('passed')
    expect(describeRun(run('failure'), null)).toBe('jobs-unavailable')
    expect(describeRun(run(null, 'queued'), null)).toBe('unfinished')
  })

  test('describeRun: nothing started without a cancel is no superseding; a time-out that ran is a real red', () => {
    const run = (conclusion: string): WorkflowRun => ({
      id: 1,
      head_sha: 'a'.repeat(40),
      conclusion,
      status: 'completed',
    })
    // Nobody pushed over it: the deciding job got no machine, so nothing was decided. No evidence.
    expect(describeRun(run('failure'), SUPERSEDED_WITH_IDLE_JOBS.jobs)).toBe('decide-failed')
    expect(describeRun(run('failure'), [])).toBe('decide-failed')
    // GitHub writes either word for a job that ran out of time.
    for (const conclusion of ['timed_out', 'cancelled'])
      expect(
        describeRun(run('failure'), [decideJob('success'), macosJob(conclusion, 18)]),
        conclusion,
      ).toBe('timed-out-or-cancelled')
    // Zero steps decides, not the word.
    expect(describeRun(run('failure'), [decideJob('success'), macosJob('timed_out', 0)])).toBe(
      'not-started',
    )
  })
})

describe('RFC-742 which runs GitHub is asked for', () => {
  function recorded(command: string, history: History) {
    const queries: WorkflowRunsQuery[] = []
    const addresses: string[] = []
    const own = history.sources()
    const sources = githubSources(REPOSITORY, command, history.git, {
      runs: async (repository, query, page, perPage) => {
        queries.push(query)
        addresses.push(workflowRunsApiPath(repository, query, page, perPage))
        // Another workflow passed on macOS; it must never be asked.
        return query.workflowFile === MACOS_E2E_WORKFLOW_FILE
          ? [...((await own.listRuns(page, perPage)) ?? [])]
          : [{ id: 1, conclusion: 'success', head_sha: history.head }]
      },
      api: async (path) => {
        addresses.push(path)
        if (path.includes('/annotations')) return JSON.stringify([{ message: ACQUIRE_NOTE }])
        const runId = Number(/\/runs\/(\d+)\/jobs/.exec(path)?.[1])
        const jobs = await own.listJobs(runId)
        return jobs === null
          ? null
          : JSON.stringify({
              jobs: jobs.map(({ stepCount, ...job }) => ({
                ...job,
                steps: Array.from({ length: stepCount }, () => ({})),
              })),
            })
      },
    })
    return { sources, queries, addresses }
  }

  test('decide lists finished runs of e2e-macos.yml on main, pushed or manual', async () => {
    const history = new History()
    history.push({ [PRODUCT]: 'a' }, PASSED)
    history.push({ [DOCS]: 'a' })
    const { sources, addresses } = recorded('decide', history)
    const decision = await decideMacosE2e(
      { eventName: 'push', headSha: history.head, currentRunId: 1 },
      sources,
    )
    expect(decision.run).toBe(false)
    expect(addresses).toEqual([
      'repos/owner/repo/actions/workflows/e2e-macos.yml/runs?branch=main&status=completed&per_page=20&page=1',
      'repos/owner/repo/actions/runs/101/jobs?per_page=100',
    ])
  })

  test('evidence also sees unfinished runs, and a nightly that passed is never consulted', async () => {
    const history = new History()
    const sha = history.push({ [PRODUCT]: 'a' }, STILL_RUNNING)
    const { sources, queries, addresses } = recorded('evidence', history)
    expect(await findMacosE2eEvidence(sha, sources)).toMatchObject({
      status: 'missing',
      runs: [{ state: 'unfinished' }],
    })
    expect(new Set(queries.map((query) => query.workflowFile))).toEqual(
      new Set([MACOS_E2E_WORKFLOW_FILE]),
    )
    expect(addresses[0]).toBe(
      'repos/owner/repo/actions/workflows/e2e-macos.yml/runs?branch=main&per_page=100&page=1',
    )
    expect(addresses.join('\n')).not.toContain('event=')
  })

  test('the annotations are those of the macOS job that did not start', async () => {
    const history = new History()
    const sha = history.push({ [PRODUCT]: 'a' }, NO_MACHINE)
    const { sources, addresses } = recorded('evidence', history)
    expect(await findMacosE2eEvidence(sha, sources)).toMatchObject({
      status: 'missing',
      runs: [{ state: 'not-started', annotations: [ACQUIRE_NOTE] }],
    })
    // 2 is the id of the macOS job, 1 that of the deciding one.
    expect(addresses.slice(1)).toEqual([
      'repos/owner/repo/actions/runs/101/jobs?per_page=100',
      'repos/owner/repo/check-runs/2/annotations',
    ])
  })

  test('decide reads on past the first twenty runs, as the main CI does', async () => {
    const history = new History()
    const passed = history.push({ [PRODUCT]: 'a' }, PASSED)
    for (let n = 0; n < 25; n++) history.push({ [DOCS]: `${n}` }, SKIPPED)
    history.push({ [DOCS]: 'last' })
    const pages: string[] = []
    const { listRuns } = history.sources()
    const decision = await history.decide({
      listRuns: (page, perPage) => {
        pages.push(`${page}/${perPage}`)
        return listRuns(page, perPage)
      },
    })
    expect(decision).toMatchObject({ run: false, base: { sha: passed } })
    expect(pages).toEqual(['1/20', '1/100'])
  })

  test('job and annotation payloads are read defensively', () => {
    expect(
      parseWorkflowJobsPayload(
        JSON.stringify({ jobs: [{ id: 3, name: 'x', conclusion: null, steps: [{}, {}] }, {}] }),
      ),
    ).toEqual([
      { id: 3, name: 'x', conclusion: null, stepCount: 2 },
      { name: '', conclusion: null, stepCount: 0 },
    ])
    for (const bad of ['', 'null', '{}', '[]']) expect(parseWorkflowJobsPayload(bad)).toBeNull()
    expect(parseAnnotationsPayload(JSON.stringify([{ message: 'm' }, {}]))).toEqual(['m'])
    expect(parseAnnotationsPayload('{}')).toBeNull()
  })
})

interface Step {
  readonly id?: string
  readonly name?: string
  readonly if?: string
  readonly uses?: string
  readonly run?: string
  readonly env?: Readonly<Record<string, string>>
  readonly with?: Readonly<Record<string, unknown>>
  readonly 'continue-on-error'?: unknown
}
interface Job {
  readonly name: string
  readonly needs?: string | readonly string[]
  readonly if?: string
  readonly 'runs-on': string
  readonly 'timeout-minutes'?: number
  readonly 'continue-on-error'?: unknown
  readonly strategy?: unknown
  readonly outputs?: Readonly<Record<string, string>>
  readonly env?: Readonly<Record<string, string>>
  readonly steps: readonly Step[]
}
interface Workflow {
  readonly name: string
  readonly on: Readonly<Record<string, unknown>>
  readonly concurrency?: unknown
  readonly permissions?: unknown
  readonly jobs: Readonly<Record<string, Job>>
}

const workflowText = (name: string) =>
  readFileSync(resolve(ROOT, '.github', 'workflows', name), 'utf8')
const workflow = (name: string) => parse(workflowText(name)) as Workflow

describe('RFC-742 e2e-macos.yml', () => {
  const macos = workflow(MACOS_E2E_WORKFLOW_FILE)
  const decide = macos.jobs.decide!
  const e2e = macos.jobs['e2e-macos']!

  test('every push to main and a manual start trigger it, with no path filter and no pull request', () => {
    expect(macos.name).toBe('e2e-macos')
    expect(macos.on).toEqual({ push: { branches: ['main'] }, workflow_dispatch: null })
    expect(macos.concurrency).toEqual((workflow('ci.yml') as Workflow).concurrency)
    expect(macos.concurrency).toMatchObject({ 'cancel-in-progress': false })
    expect(macos.permissions).toEqual({ actions: 'read', contents: 'read' })
    expect(Object.keys(macos.jobs)).toEqual(['decide', 'e2e-macos'])
  })

  test('the job names are the ones the script looks for', () => {
    expect(e2e.name).toBe(MACOS_E2E_JOB_NAME)
    expect(decide.name).toBe(MACOS_E2E_DECIDE_JOB_NAME)
  })

  test('decide checks out what the script needs and has a token', () => {
    expect(decide['timeout-minutes']).toBe(5)
    expect(decide.if).toBeUndefined()
    expect(decide.steps[0]!.with).toEqual({
      // The depth counts the pushed commit itself, so the farthest usable baseline needs one more.
      'fetch-depth': MAX_ANCESTOR_DISTANCE + 1,
      filter: 'blob:none',
      'sparse-checkout': 'scripts/ci',
      'sparse-checkout-cone-mode': false,
    })
    const step = decide.steps.find(({ id }) => id === 'decide')!
    expect(step.run).toBe('bun scripts/ci/macos-e2e.ts decide')
    expect(step.env).toEqual({ GH_TOKEN: '${{ github.token }}' })
    for (const each of decide.steps) expect(each['continue-on-error']).toBeUndefined()
  })

  test('every output has one name from the script to the macOS job, and a lost one means run', () => {
    const base = { sha: 'a'.repeat(40), runId: 7, distance: 1 }
    const run: MacosE2eDecision = { run: true, e2eOnly: true, base, reason: 'x\ny' }
    const skip: MacosE2eDecision = { run: false, base, reason: 'y' }
    expect(decisionOutputs(run)).toEqual({
      run: 'true',
      e2e_only: 'true',
      base_sha: base.sha,
      base_run_id: '7',
      reason: 'x y',
    })
    expect(decisionOutputs(skip)).toMatchObject({ run: 'false', e2e_only: 'false' })
    expect(decisionSummary(skip)).toContain('跳过')

    const names = Object.keys(decisionOutputs(run))
    expect(Object.keys(decide.outputs!)).toEqual(names)
    for (const name of names)
      expect(decide.outputs![name]).toBe(`\${{ steps.decide.outputs.${name} }}`)
    const read = [...JSON.stringify(e2e).matchAll(/needs\.decide\.outputs\.(\w+)/g)].map(
      ([, name]) => name!,
    )
    expect(new Set(read)).toEqual(new Set(['run', 'e2e_only']))
    for (const name of read) expect(names).toContain(name)

    expect(e2e.needs).toBe('decide')
    expect(e2e.if).toBe(
      "${{ !cancelled() && needs.decide.result == 'success' && needs.decide.outputs.run != 'false' }}",
    )
    // An empty value costs one more smoke here, never one less.
    expect(JSON.stringify(e2e).match(/outputs\.e2e_only [!=]= 'true'/g)).toHaveLength(3)
    expect(JSON.stringify(e2e)).not.toContain("e2e_only != 'true'")
  })

  test('the macOS job still builds, smokes and runs the OS-core tier as it did in the main CI', () => {
    expect(e2e['runs-on']).toBe('macos-latest')
    expect(e2e['timeout-minutes']).toBe(25)
    expect(e2e.strategy).toBeUndefined()
    expect(e2e['continue-on-error']).toBeUndefined()
    expect(e2e.env).toMatchObject({ AW_E2E_TIER: 'os-core', AW_E2E_WORKERS: '3' })
    const text = JSON.stringify(e2e)
    expect(text).not.toContain('inputs.')
    expect(text).not.toContain('matrix.')

    const build = e2e.steps.find(({ name }) => name?.startsWith('Build production'))!
    for (const command of [
      'bun run build:binary:e2e -- --reuse-frontend-dist --reuse-cached-mocks',
      'bun run build:binary:e2e -- --e2e-only --reuse-frontend-dist --reuse-cached-mocks',
      '"$bin" version',
      '"$bin" doctor',
    ])
      expect(build.run).toContain(command)
    const suite = e2e.steps.find(({ run }) => run === 'bash scripts/run-e2e-shard.sh')!
    expect(suite.env).toMatchObject({
      AW_E2E_SHARD: '1',
      AW_E2E_SHARDS: '1',
      AW_E2E_TIER_EXCLUDE: '@nightly',
    })
    expect(e2e.steps.some((s) => s.if === 'failure()' && s.uses?.includes('upload-artifact'))).toBe(
      true,
    )
  })

  // The success of this job is the baseline and the release evidence, so it must not come about
  // without a suite that ran and passed.
  test('no step of the macOS job can be skipped or fail in silence, except the ones named here', () => {
    // The timing upload is for people who look into slow cases; its failure says nothing of the suite.
    const mayFail = ['Upload measured e2e file timings']
    const named = (pick: (step: Step) => unknown) =>
      e2e.steps.filter((step) => pick(step) !== undefined).map(({ name }) => name)
    expect(named((step) => step['continue-on-error'])).toEqual(mayFail)

    // Every condition of the job. Neither the build nor the suite is among them.
    expect(
      e2e.steps.filter((step) => step.if !== undefined).map((step) => [step.name, step.if]),
    ).toEqual([
      [
        'Cache compiled e2e daemon binary (e2e-only fast path)',
        "${{ needs.decide.outputs.e2e_only == 'true' }}",
      ],
      [
        'Cache compiled production + e2e binaries (full build path)',
        "${{ !(needs.decide.outputs.e2e_only == 'true') }}",
      ],
      ['Cache bun package downloads (slim)', "steps.frontend-dist-valid.outputs.usable == 'true'"],
      ['Cache bun package downloads (full)', "steps.frontend-dist-valid.outputs.usable != 'true'"],
      [
        'Install dependencies (slim — reuse cached frontend dist)',
        "steps.frontend-dist-valid.outputs.usable == 'true'",
      ],
      [
        'Install dependencies (full — rebuild frontend dist)',
        "steps.frontend-dist-valid.outputs.usable != 'true'",
      ],
      [
        'Install Playwright headless shell (+ system deps)',
        "steps.pw-cache.outputs.cache-hit != 'true'",
      ],
      ['Upload measured e2e file timings', 'success() || failure()'],
      ['Upload Playwright trace on failure', 'failure()'],
    ])
    const build = e2e.steps.findIndex(({ name }) => name?.startsWith('Build production'))
    const suite = e2e.steps.findIndex(({ run }) => run === 'bash scripts/run-e2e-shard.sh')
    expect(build).toBeGreaterThan(0)
    expect(suite).toBeGreaterThan(build)
  })

  // Capability list L2, L3: neither a pull request nor a manual full run of the main CI covers macOS.
  test('the main CI has no macOS job left to run', () => {
    expect(workflow('ci.yml').on).toHaveProperty('pull_request')
    expect(Object.keys(workflow('ci-work.yml').jobs)).not.toContain('e2e-macos')
    expect(workflowText('ci-timings.yml')).not.toMatch(/workflows: \[[^\]]*e2e-macos/)
  })
})

/**
 * Everything above calls `main` with stand-ins. The last lines of the script (exit code, the two GitHub
 * files, the repository, the query of each command) only run in a process: with `process.exitCode =`
 * lost there, "could not find out" exits 0 and a release goes out without a macOS pass.
 */
describe('RFC-742 the real program', () => {
  const DEFAULT_REPOSITORY = 'wangbinquan/agent-workflow'
  // Each child is one bun plus about ten git processes: well under a second alone, many times that on
  // a loaded machine. No case starts more than two children.
  const CHILD_MS = 60_000
  const CASE_MS = 2 * CHILD_MS + 10_000
  const REAL_GIT = Bun.which('git')!
  let dir = ''
  let repo = ''
  let product = ''
  let docs = ''
  let server: ReturnType<typeof Bun.serve>
  let asked: string[] = []
  let runs: Record<string, unknown>[] = []
  let jobs: Record<string, unknown>[] = []

  /** Shell programs put first on the child's PATH; the real git stays reachable behind them. */
  const program = (folder: string, name: string, body: string) => {
    mkdirSync(join(dir, folder), { recursive: true })
    writeFileSync(join(dir, folder, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(dir, folder, name), 0o755)
  }
  const git = (...args: string[]) =>
    execFileSync(
      REAL_GIT,
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.test',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: repo, encoding: 'utf8', env: { PATH: dirname(REAL_GIT), HOME: dir } },
    ).trim()
  const commit = (path: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), `${path}\n`)
    git('add', '--', path)
    git('commit', '-q', '-m', path)
    return git('rev-parse', 'HEAD')
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'aw-rfc742-entry-'))
    repo = join(dir, 'repo')
    mkdirSync(repo)
    git('init', '-q', '-b', 'main')
    commit('README.md')
    product = commit(PRODUCT)
    docs = commit(DOCS)
    // Without a token the script asks `gh`. This one answers nothing and leaves a trace.
    program('bin', 'gh', `echo "$*" >> "${join(dir, 'gh.log')}"\nexit 4`)
    program('killed', 'gh', 'exit 4')
    program('killed', 'git', `[ "$1" = merge-base ] && kill -9 $$\nexec "${REAL_GIT}" "$@"`)
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const { pathname, search } = new URL(request.url)
        asked.push(`${pathname}${search}`)
        if (pathname.includes('/workflows/')) return Response.json({ workflow_runs: runs })
        if (pathname.endsWith('/jobs')) return Response.json({ jobs })
        return Response.json([])
      },
    })
  }, CASE_MS)
  afterAll(async () => {
    await server?.stop(true)
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  const listed = (sha: string, repository = 'owner/repo') => [
    {
      id: 7,
      head_sha: sha,
      status: 'completed',
      conclusion: 'success',
      event: 'push',
      head_repository: { full_name: repository },
    },
  ]
  const jobList = (...list: WorkflowJob[]) =>
    list.map(({ stepCount, ...job }) => ({
      ...job,
      steps: Array.from({ length: stepCount }, () => ({})),
    }))

  /** The environment is written out in full: no token, proxy or address of this machine gets in. */
  async function start(
    argv: readonly string[],
    env: Readonly<Record<string, string>> = {},
    programs = 'bin',
  ) {
    asked = []
    const output = join(dir, 'output.txt')
    const summary = join(dir, 'summary.md')
    for (const file of [output, summary, join(dir, 'gh.log')]) rmSync(file, { force: true })
    const child = Bun.spawn([process.execPath, resolve(ROOT, 'scripts/ci/macos-e2e.ts'), ...argv], {
      cwd: repo,
      env: {
        PATH: [join(dir, programs), dirname(REAL_GIT), '/usr/bin', '/bin'].join(':'),
        HOME: dir,
        TMPDIR: dir,
        GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        ...env,
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: CHILD_MS,
      killSignal: 'SIGKILL',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const written = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : null)
    return {
      exitCode,
      stdout,
      stderr,
      output: written(output),
      summary: written(summary),
      gh: written(join(dir, 'gh.log')),
    }
  }
  const WITH_TOKEN = { GH_TOKEN: 'stand-in', GITHUB_REPOSITORY: 'owner/repo' }

  test(
    'evidence exits 0 for a pass and 1 without one, for the repository of the environment',
    async () => {
      runs = listed(product)
      jobs = jobList(...PASSED.jobs)
      const found = await start(['evidence', docs], WITH_TOKEN)
      expect(found, found.stderr).toMatchObject({
        exitCode: 0,
        output: null,
        summary: null,
        gh: null,
      })
      expect(found.stdout).toContain(`有证据（乙）：提交 ${docs}`)
      expect(asked).toEqual([
        '/repos/owner/repo/actions/workflows/e2e-macos.yml/runs?branch=main&per_page=100&page=1',
        '/repos/owner/repo/actions/runs/7/jobs?per_page=100',
      ])

      // On a developer's machine nothing names the repository.
      runs = listed(docs, 'WangBinquan/agent-workflow')
      jobs = jobList(...SKIPPED.jobs)
      const none = await start(['evidence', docs], { GH_TOKEN: 'stand-in' })
      expect(none, none.stderr).toMatchObject({ exitCode: 1, gh: null })
      expect(none.stdout).toContain(`没有证据：提交 ${docs}`)
      expect(none.stdout).toContain('- 运行 7')
      expect(asked).not.toEqual([])
      for (const address of asked) expect(address).toStartWith(`/repos/${DEFAULT_REPOSITORY}/`)
    },
    CASE_MS,
  )

  test(
    'evidence exits 2 when GitHub does not answer, and when git was killed',
    async () => {
      const silent = await start(['evidence', docs], { GITHUB_REPOSITORY: 'owner/repo' })
      expect(silent, silent.stderr).toMatchObject({ exitCode: 2 })
      // docs/release-upgrade-rollback.md quotes both sentences: change them there too.
      expect(silent.stdout.trimEnd().split('\n')).toEqual([
        `查不了：提交 ${docs}。不能当作有证据`,
        '- 接口不可用：取不到 e2e-macos.yml 第 1 页的运行',
      ])
      // It went through `gh`, the one of this test.
      expect(silent.gh).toBe(
        'api repos/owner/repo/actions/workflows/e2e-macos.yml/runs?branch=main&per_page=100&page=1\n',
      )
      expect(asked).toEqual([])

      // A pass that git was not able to place: "none" (1) would be a wrong answer.
      runs = listed(product)
      jobs = jobList(...PASSED.jobs)
      const killed = await start(['evidence', docs], WITH_TOKEN, 'killed')
      expect(killed, killed.stderr).toMatchObject({ exitCode: 2 })
      expect(killed.stdout).toContain('git 出错：判断不了运行 7')
    },
    CASE_MS,
  )

  test(
    'decide exits 0 and writes the outputs and the summary; an unknown command does not exit 0',
    async () => {
      runs = listed(product)
      jobs = jobList(...PASSED.jobs)
      const decided = await start(['decide'], {
        ...WITH_TOKEN,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_SHA: docs,
        GITHUB_RUN_ID: '8',
      })
      expect(decided, decided.stderr).toMatchObject({ exitCode: 0, gh: null })
      expect(decided.output).toBe(
        [
          'run=false',
          'e2e_only=false',
          `base_sha=${product}`,
          'base_run_id=7',
          'reason=从基线以来没有影响端到端的改动，沿用那次通过',
          '',
        ].join('\n'),
      )
      expect(decided.summary).toStartWith('### macOS 端到端：跳过\n')
      expect(decided.summary).toContain(`基线：提交 ${product}，运行 7，相隔 1 个提交`)
      expect(asked).toEqual([
        '/repos/owner/repo/actions/workflows/e2e-macos.yml/runs?branch=main&status=completed&per_page=20&page=1',
        '/repos/owner/repo/actions/runs/7/jobs?per_page=100',
      ])

      const unknown = await start(['evidenec', docs], WITH_TOKEN)
      expect(unknown, unknown.stderr).toMatchObject({ exitCode: 2, output: null, summary: null })
      expect(unknown.stdout).toContain('用法')
      expect(asked).toEqual([])
    },
    CASE_MS,
  )
})

describe('RFC-742 release.yml', () => {
  // `.github/scripts/release-upgrade.test.ts` checks the same edge, but the main CI does not run it.
  test('publishing waits for the evidence check, and nothing turns its exit code into a success', () => {
    const release = workflow('release.yml')
    expect(release.permissions).toMatchObject({ actions: 'read' })
    expect(release.jobs.publish!.needs).toEqual(['build', 'upgrade-gate', 'macos-e2e-evidence'])
    expect(release.jobs.publish!.if).toBeUndefined()

    const evidence = release.jobs['macos-e2e-evidence']!
    expect(evidence.needs).toBeUndefined()
    expect(evidence.if).toBeUndefined()
    expect(evidence['timeout-minutes']).toBe(5)
    expect(evidence['continue-on-error']).toBeUndefined()
    expect(evidence.steps[0]!.with).toEqual({ 'fetch-depth': 0 })
    for (const step of evidence.steps) {
      expect(step['continue-on-error']).toBeUndefined()
      expect(step.if).toBeUndefined()
      expect(step.run ?? '').not.toContain('||')
    }
    const check = evidence.steps.at(-1)!
    expect(check.run).toBe('bun scripts/ci/macos-e2e.ts evidence "$GITHUB_SHA"')
    expect(check.env).toEqual({ GH_TOKEN: '${{ github.token }}' })
  })
})
