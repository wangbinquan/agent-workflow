// RFC-742: whether a push must run the macOS end-to-end job, and whether a commit has a macOS pass.
// Both answers rest on one fact: the macOS job of an `e2e-macos.yml` run succeeded. A green run whose
// macOS job was skipped proves nothing, so the conclusion of a run alone is never enough.
// Zero third-party dependencies: runs directly under Bun without `bun install`.
//
//   bun scripts/ci/macos-e2e.ts decide               (the workflow's first job)
//   bun scripts/ci/macos-e2e.ts evidence <commit>    (before an RFC closes, before a release)
//
// Exit codes of `evidence`: 0 there is a pass, 1 there is none, 2 it could not be found out.
import { appendFileSync } from 'node:fs'
import {
  classifyChangedPaths,
  commitDistance,
  fetchGithubApi,
  fetchWorkflowRunsPage,
  GIT_DID_NOT_FINISH,
  hasCommit,
  isAncestorCommit,
  isCommitSha,
  MAX_ANCESTOR_DISTANCE,
  MAX_RUN_PAGES,
  parseNullSeparatedNameStatus,
  RUN_PAGE_PLAN,
  runGit,
  RUNS_PER_PAGE,
  type CiGitRunner,
  type CompletedWorkflowRun,
} from './classify-ci-changes'

export const MACOS_E2E_WORKFLOW_FILE = 'e2e-macos.yml'
/** Written once more in the workflow; a test keeps the two equal. */
export const MACOS_E2E_JOB_NAME = 'Playwright e2e (macos-latest)'
export const MACOS_E2E_DECIDE_JOB_NAME = 'Decide whether macOS e2e must run'
export const MACOS_E2E_DISPATCH_COMMAND = `gh workflow run ${MACOS_E2E_WORKFLOW_FILE} --ref main`
const DEFAULT_REPOSITORY = 'wangbinquan/agent-workflow'
const REPORTED_RUNS = 5

export type WorkflowRun = CompletedWorkflowRun

export interface WorkflowJob {
  readonly id?: number
  readonly name: string
  readonly conclusion: string | null
  /** 0: the job never started, whatever its conclusion says. */
  readonly stepCount: number
}

export interface MacosE2eSources {
  readonly repository: string
  readonly git: CiGitRunner
  /** Runs of `e2e-macos.yml` on main, newest first. `null`: the API gave no answer. */
  readonly listRuns: (page: number, perPage: number) => Promise<readonly WorkflowRun[] | null>
  readonly listJobs: (runId: number) => Promise<readonly WorkflowJob[] | null>
  /** What GitHub wrote on a job, for the report only: it never changes an answer. */
  readonly listAnnotations?: (jobId: number) => Promise<readonly string[] | null>
}

export interface Baseline {
  readonly sha: string
  readonly runId: number
  readonly distance: number
}

export type MacosE2eDecision =
  | {
      readonly run: true
      readonly e2eOnly: boolean
      readonly base: Baseline | null
      readonly reason: string
    }
  | { readonly run: false; readonly base: Baseline; readonly reason: string }

export interface DecideInput {
  readonly eventName: string
  readonly headSha: string
  readonly currentRunId: number
}

export type MacosRunState =
  | 'unfinished'
  | 'superseded'
  | 'jobs-unavailable'
  | 'decide-failed'
  | 'skipped'
  | 'not-started'
  | 'timed-out-or-cancelled'
  | 'passed'
  | 'failed'

export const RUN_STATE_TEXT: Readonly<Record<MacosRunState, string>> = Object.freeze({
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

export interface ReportedRun {
  readonly run: WorkflowRun
  readonly state: MacosRunState
  readonly annotations: readonly string[]
  /** Still going, and a pass of it would count for the commit. */
  readonly worthWaiting: boolean
}

export type MacosE2eEvidence =
  | {
      readonly status: 'found'
      readonly commit: string
      /** 甲: the pass is on the commit or a successor. 乙: on an ancestor, with no e2e change since. */
      readonly rule: '甲' | '乙'
      readonly run: WorkflowRun
    }
  | {
      readonly status: 'missing'
      readonly commit: string
      readonly runs: readonly ReportedRun[]
    }
  | { readonly status: 'unknown'; readonly commit: string; readonly problems: readonly string[] }

export interface MacosE2eIo {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly print: (text: string) => void
  readonly writeOutput: (text: string) => void
  readonly writeSummary: (text: string) => void
}

function macosJobOf(jobs: readonly WorkflowJob[]): WorkflowJob | undefined {
  return jobs.find((job) => job.name === MACOS_E2E_JOB_NAME)
}

function isOwnSuccess(run: WorkflowRun, repository: string): boolean {
  return run.conclusion === 'success' && isOwnRun(run, repository)
}

function isOwnRun(run: WorkflowRun, repository: string): boolean {
  return (
    run.head_repository?.full_name?.toLowerCase() === repository.toLowerCase() &&
    isCommitSha(run.head_sha)
  )
}

function changedBetween(
  git: CiGitRunner,
  from: string,
  to: string,
): ReturnType<typeof parseNullSeparatedNameStatus> | null {
  const diff = git(['diff', '--name-status', '-z', '--no-renames', from, to])
  return diff.status === 0 ? parseNullSeparatedNameStatus(diff.stdout) : null
}

/**
 * The file a run is for. A frontend file and a backend test each stay off macOS alone and need it
 * together; then the frontend file is the one macOS has not seen.
 */
function firstReasonToRun(changed: readonly string[]): string {
  return (
    changed.find((path) => classifyChangedPaths([path]).runCrossOsE2e) ??
    changed.find((path) => classifyChangedPaths([path]).runE2e) ??
    changed[0]!
  )
}

/** Runs unless a real macOS pass is known and nothing since needs macOS. */
export async function decideMacosE2e(
  input: DecideInput,
  sources: MacosE2eSources,
): Promise<MacosE2eDecision> {
  const { git, repository } = sources
  const runWithoutBase = (reason: string): MacosE2eDecision => ({
    run: true,
    e2eOnly: false,
    base: null,
    reason,
  })
  if (input.eventName === 'workflow_dispatch') return runWithoutBase('手动触发，一定跑')
  if (input.eventName !== 'push') return runWithoutBase(`不认得的触发方式 '${input.eventName}'`)
  if (!isCommitSha(input.headSha)) return runWithoutBase('GITHUB_SHA 缺失或不是提交')

  let base: Baseline | null = null
  const seen = new Set<number>()
  search: for (const { page, perPage } of RUN_PAGE_PLAN) {
    const runs = await sources.listRuns(page, perPage)
    if (runs === null) return runWithoutBase('接口不可用：取不到以往的运行')
    for (const run of runs) {
      if (seen.has(run.id)) continue
      seen.add(run.id)
      if (run.id === input.currentRunId || !isOwnSuccess(run, repository)) continue
      const present = hasCommit(git, run.head_sha)
      if (present === null) return runWithoutBase('git 出错：查不到以往的提交在不在')
      if (!present) continue
      const isAncestor = isAncestorCommit(git, run.head_sha, input.headSha)
      if (isAncestor === null) return runWithoutBase('git 出错：判断不了祖先关系')
      if (!isAncestor) continue
      const distance = commitDistance(git, run.head_sha, input.headSha)
      if (distance === null) return runWithoutBase('git 出错：数不出相隔的提交')
      if (distance > MAX_ANCESTOR_DISTANCE) continue
      const jobs = await sources.listJobs(run.id)
      if (jobs === null) return runWithoutBase(`接口不可用：取不到运行 ${run.id} 的作业`)
      if (macosJobOf(jobs)?.conclusion !== 'success') continue
      base = { sha: run.head_sha, runId: run.id, distance }
      break search
    }
    if (runs.length < perPage) break
  }
  if (base === null)
    return runWithoutBase(
      `没有基线：相隔 ${MAX_ANCESTOR_DISTANCE} 个提交以内的祖先没有一次真正通过`,
    )

  const diff = changedBetween(git, base.sha, input.headSha)
  if (diff === null) return runWithoutBase(`git 出错：取不到 ${base.sha} 以来的改动`)
  const { changed, deleted } = diff
  if (changed.length === 0)
    return { run: true, e2eOnly: false, base, reason: '基线以来的累计改动为空，照跑' }
  const classified = classifyChangedPaths(changed, { deletedPaths: deleted })
  if (classified.runCrossOsE2e)
    return {
      run: true,
      e2eOnly: !classified.runBackendFull && !classified.runFrontendFull && classified.runE2e,
      base,
      reason: `基线以来有需要在 macOS 上跑的改动，第一个是 ${firstReasonToRun(changed)}`,
    }
  return {
    run: false,
    base,
    reason: classified.runE2e
      ? '基线以来影响端到端的只有前端改动，按 RFC-635 不在 macOS 上跑。这不算通过：' +
        `只改前端的 RFC 收口前、发版前，要手动触发一次（${MACOS_E2E_DISPATCH_COMMAND}）`
      : '从基线以来没有影响端到端的改动，沿用那次通过',
  }
}

/** What one run says about macOS. The order matters: a superseded run has no successful `decide` either. */
export function describeRun(run: WorkflowRun, jobs: readonly WorkflowJob[] | null): MacosRunState {
  if (run.status !== undefined ? run.status !== 'completed' : run.conclusion === null)
    return 'unfinished'
  if (jobs === null) return 'jobs-unavailable'
  if (run.conclusion === 'cancelled' && jobs.every((job) => job.stepCount === 0))
    return 'superseded'
  const macos = macosJobOf(jobs)
  const decide = jobs.find((job) => job.name === MACOS_E2E_DECIDE_JOB_NAME)
  if (decide?.conclusion !== 'success' && (macos === undefined || macos.stepCount === 0))
    return 'decide-failed'
  if (macos?.conclusion === 'skipped') return 'skipped'
  if (macos === undefined || macos.stepCount === 0) return 'not-started'
  if (macos.conclusion === 'success') return 'passed'
  return macos.conclusion === 'cancelled' || macos.conclusion === 'timed_out'
    ? 'timed-out-or-cancelled'
    : 'failed'
}

/**
 * Looks for a macOS pass that covers `commit`. Reads only: it never fetches into this clone, so what
 * the clone lacks makes the answer "unknown", not "missing".
 */
export async function findMacosE2eEvidence(
  commit: string,
  sources: MacosE2eSources,
): Promise<MacosE2eEvidence> {
  const { git, repository } = sources
  const unknown = (problems: readonly string[]): MacosE2eEvidence => ({
    status: 'unknown',
    commit,
    problems,
  })

  const shallow = git(['rev-parse', '--is-shallow-repository'])
  if (shallow.status !== 0) return unknown(['git 出错：这里不是可用的克隆'])
  if (shallow.stdout.trim() !== 'false')
    return unknown(['这份克隆是浅的，祖先关系不可靠：先运行 git fetch --unshallow origin main'])
  const resolved = git(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`])
  if (resolved.status === GIT_DID_NOT_FINISH) return unknown(['git 出错：没有跑完，再查一次'])
  const target = resolved.stdout.trim()
  if (resolved.status !== 0 || !isCommitSha(target))
    return unknown([`提交 ${commit} 不在本地：先运行 git fetch origin main`])

  const problems: string[] = []
  const runs: WorkflowRun[] = []
  const seen = new Set<number>()
  for (let page = 1; page <= MAX_RUN_PAGES; page++) {
    const batch = await sources.listRuns(page, RUNS_PER_PAGE)
    if (batch === null) {
      problems.push(`接口不可用：取不到 ${MACOS_E2E_WORKFLOW_FILE} 第 ${page} 页的运行`)
      break
    }
    for (const run of batch) {
      if (seen.has(run.id) || !isOwnRun(run, repository)) continue
      seen.add(run.id)
      runs.push(run)
    }
    if (batch.length < RUNS_PER_PAGE) break
  }

  const successors: WorkflowRun[] = []
  const ancestors: WorkflowRun[] = []
  for (const run of runs) {
    const present = hasCommit(git, run.head_sha)
    if (!present) {
      problems.push(
        present === null
          ? `git 出错：查不到运行 ${run.id} 的提交 ${run.head_sha} 在不在本地`
          : `运行 ${run.id} 的提交 ${run.head_sha} 不在本地：先运行 git fetch origin main`,
      )
      continue
    }
    const isSuccessor = run.head_sha === target ? true : isAncestorCommit(git, target, run.head_sha)
    if (isSuccessor === true) {
      successors.push(run)
      continue
    }
    const isAncestor = isAncestorCommit(git, run.head_sha, target)
    if (isAncestor === true) ancestors.push(run)
    else if (isSuccessor === null || isAncestor === null)
      problems.push(`git 出错：判断不了运行 ${run.id} 的提交与目标的先后`)
  }

  const knownJobs = new Map<number, readonly WorkflowJob[] | null>()
  const jobsOf = async (run: WorkflowRun): Promise<readonly WorkflowJob[] | null> => {
    const known = knownJobs.get(run.id)
    if (known !== undefined) return known
    const jobs = await sources.listJobs(run.id)
    knownJobs.set(run.id, jobs)
    return jobs
  }
  const reallyPassed = async (run: WorkflowRun): Promise<boolean> => {
    const jobs = await jobsOf(run)
    if (jobs === null) problems.push(`接口不可用：取不到运行 ${run.id} 的作业`)
    return jobs !== null && macosJobOf(jobs)?.conclusion === 'success'
  }

  /** Rule 乙: nothing since the run's commit touches end-to-end. `null`: git gave no answer. */
  const coversAsAncestor = (run: WorkflowRun): boolean | null => {
    const diff = changedBetween(git, run.head_sha, target)
    if (diff === null) return null
    return (
      diff.changed.length === 0 ||
      !classifyChangedPaths(diff.changed, { deletedPaths: diff.deleted }).runE2e
    )
  }

  for (const run of successors)
    if (isOwnSuccess(run, repository) && (await reallyPassed(run)))
      return { status: 'found', commit: target, rule: '甲', run }
  // Every ancestor is tried: after a change and its revert an older pass can match again.
  for (const run of ancestors) {
    if (!isOwnSuccess(run, repository)) continue
    const covers = coversAsAncestor(run)
    if (covers === null) {
      problems.push(`git 出错：取不到 ${run.head_sha} 与目标之间的改动`)
      continue
    }
    if (covers && (await reallyPassed(run)))
      return { status: 'found', commit: target, rule: '乙', run }
  }
  if (problems.length > 0) return unknown(problems)

  const reported: ReportedRun[] = []
  for (const run of [...successors, ...ancestors].slice(0, REPORTED_RUNS)) {
    const jobs = await jobsOf(run)
    const state = describeRun(run, jobs)
    const jobId = state === 'not-started' ? macosJobOf(jobs ?? [])?.id : undefined
    reported.push({
      run,
      state,
      annotations: await annotationsOf(jobId, sources),
      worthWaiting:
        state === 'unfinished' && (successors.includes(run) || coversAsAncestor(run) === true),
    })
  }
  return { status: 'missing', commit: target, runs: reported }
}

/** They tell a missing machine from a person's cancel. Without them the answer stands as it is. */
async function annotationsOf(
  jobId: number | undefined,
  sources: MacosE2eSources,
): Promise<readonly string[]> {
  if (jobId === undefined || sources.listAnnotations === undefined) return []
  try {
    return (await sources.listAnnotations(jobId)) ?? []
  } catch {
    return []
  }
}

/** The keys written to GITHUB_OUTPUT; a test compares each with the names the workflow reads. */
export function decisionOutputs(
  decision: MacosE2eDecision,
): Readonly<Record<'run' | 'e2e_only' | 'base_sha' | 'base_run_id' | 'reason', string>> {
  return {
    run: String(decision.run),
    e2e_only: String(decision.run && decision.e2eOnly),
    base_sha: decision.base?.sha ?? '',
    base_run_id: decision.base === null ? '' : String(decision.base.runId),
    reason: decision.reason.replace(/[\r\n]+/g, ' '),
  }
}

export function decisionSummary(decision: MacosE2eDecision): string {
  const { base } = decision
  return [
    `### macOS 端到端：${decision.run ? '跑' : '跳过'}`,
    '',
    decision.reason,
    '',
    base === null
      ? '基线：没有'
      : `基线：提交 ${base.sha}，运行 ${base.runId}，相隔 ${base.distance} 个提交`,
    '',
  ].join('\n')
}

function evidenceReport(evidence: MacosE2eEvidence): string {
  if (evidence.status === 'found')
    return [
      `有证据（${evidence.rule}）：提交 ${evidence.commit}`,
      evidence.rule === '甲'
        ? '通过的是这个提交，或包含它的后继'
        : '通过的是它的祖先，其后没有影响端到端的改动',
      `通过的提交 ${evidence.run.head_sha}，运行 ${evidence.run.id} ${evidence.run.html_url ?? ''}`.trimEnd(),
    ].join('\n')
  if (evidence.status === 'unknown')
    return [
      `查不了：提交 ${evidence.commit}。不能当作有证据`,
      ...evidence.problems.map((problem) => `- ${problem}`),
    ].join('\n')
  return [
    `没有证据：提交 ${evidence.commit}`,
    ...(evidence.runs.length === 0
      ? ['- 没有与它相关的运行']
      : evidence.runs.flatMap(({ run, state, annotations }) => [
          `- 运行 ${run.id}（${run.head_sha.slice(0, 9)}）：${RUN_STATE_TEXT[state]} ${run.html_url ?? ''}`.trimEnd(),
          ...annotations.map((text) => `    GitHub 的注记：${text.replace(/[\r\n]+/g, ' ')}`),
        ])),
    ...(evidence.runs.some(({ worthWaiting }) => worthWaiting)
      ? ['有运行还没有结束：等它跑完再查一次']
      : []),
    `补跑：${MACOS_E2E_DISPATCH_COMMAND}`,
  ].join('\n')
}

const errorText = (error: unknown): string =>
  error instanceof Error ? (error.stack ?? error.message) : String(error)

/** Returns the exit code. */
export async function main(
  argv: readonly string[],
  sources: MacosE2eSources,
  io: MacosE2eIo,
): Promise<number> {
  const [command, ...rest] = argv
  if (command === 'evidence') {
    // Bun exits 1 on an uncaught error, which would read as "there is no evidence".
    try {
      const [commit] = rest
      if (rest.length !== 1 || !commit || commit.startsWith('-')) {
        io.print('用法：bun scripts/ci/macos-e2e.ts evidence <提交>')
        return 2
      }
      const evidence = await findMacosE2eEvidence(commit, sources)
      io.print(evidenceReport(evidence))
      return evidence.status === 'found' ? 0 : evidence.status === 'missing' ? 1 : 2
    } catch (error) {
      io.print(`查不了：程序自己出错，不能当作没有证据，也不能当作有证据\n${errorText(error)}`)
      return 2
    }
  }
  if (command === 'decide' && rest.length === 0) {
    // A failed decision shows red and leaves the baseline alone, so the next push decides again.
    try {
      const currentRunId = Number(io.env.GITHUB_RUN_ID ?? '0')
      const decision = await decideMacosE2e(
        {
          eventName: io.env.GITHUB_EVENT_NAME ?? '',
          headSha: io.env.GITHUB_SHA ?? '',
          currentRunId: Number.isSafeInteger(currentRunId) ? currentRunId : 0,
        },
        sources,
      )
      const summary = decisionSummary(decision)
      io.writeSummary(summary)
      io.writeOutput(
        Object.entries(decisionOutputs(decision))
          .map(([key, value]) => `${key}=${value}\n`)
          .join(''),
      )
      io.print(summary)
      return 0
    } catch (error) {
      io.print(`判断失败：${errorText(error)}`)
      return 1
    }
  }
  io.print('用法：bun scripts/ci/macos-e2e.ts decide | evidence <提交>')
  return 2
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

export function parseWorkflowJobsPayload(text: string): WorkflowJob[] | null {
  const { jobs } = recordOf(parseJson(text))
  if (!Array.isArray(jobs)) return null
  return jobs.map((raw) => {
    const job = recordOf(raw)
    return {
      ...(typeof job.id === 'number' ? { id: job.id } : {}),
      name: typeof job.name === 'string' ? job.name : '',
      conclusion: typeof job.conclusion === 'string' ? job.conclusion : null,
      stepCount: Array.isArray(job.steps) ? job.steps.length : 0,
    }
  })
}

export function parseAnnotationsPayload(text: string): string[] | null {
  const parsed = parseJson(text)
  if (!Array.isArray(parsed)) return null
  return parsed
    .map((raw) => recordOf(raw).message)
    .filter((message): message is string => typeof message === 'string')
}

export interface GithubReads {
  readonly runs: typeof fetchWorkflowRunsPage
  readonly api: typeof fetchGithubApi
}

/** `decide` asks for finished runs only; `evidence` must also see the ones still going. */
export function githubSources(
  repository: string,
  command: string | undefined,
  git: CiGitRunner = runGit,
  reads: GithubReads = { runs: fetchWorkflowRunsPage, api: fetchGithubApi },
): MacosE2eSources {
  const query = {
    workflowFile: MACOS_E2E_WORKFLOW_FILE,
    ...(command === 'decide' ? { status: 'completed' } : {}),
  }
  return {
    repository,
    git,
    listRuns: (page, perPage) => reads.runs(repository, query, page, perPage),
    listJobs: async (runId) => {
      const text = await reads.api(`repos/${repository}/actions/runs/${runId}/jobs?per_page=100`)
      return text === null ? null : parseWorkflowJobsPayload(text)
    },
    listAnnotations: async (jobId) => {
      const text = await reads.api(`repos/${repository}/check-runs/${jobId}/annotations`)
      return text === null ? null : parseAnnotationsPayload(text)
    },
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const appendTo = (path: string | undefined) => (text: string) => {
    if (path) appendFileSync(path, text)
  }
  process.exitCode = await main(
    argv,
    githubSources(process.env.GITHUB_REPOSITORY || DEFAULT_REPOSITORY, argv[0]),
    {
      env: process.env,
      print: (text) => console.log(text),
      writeOutput: appendTo(process.env.GITHUB_OUTPUT),
      writeSummary: appendTo(process.env.GITHUB_STEP_SUMMARY),
    },
  )
}
