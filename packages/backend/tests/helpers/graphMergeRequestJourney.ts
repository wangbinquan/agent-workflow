// A graph employee whose work goes to a merge request (RFC-748). The code host is the stateful GitLab of the system mocks
// with real bare repositories; a pipeline and an approval outside of the code host are answered from memory; the rest is
// the journey's.
import { afterAll, afterEach, beforeAll, expect } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  startSystemMockSuite,
  SYSTEM_MOCK_CODE_HOST_TOKEN,
  type StartedSystemMockSuite,
} from '@agent-workflow/system-mocks'
import { canonicalDigest } from '@/modules/development-automation/domain/canonicalJson'
import { createLocalEvidenceStagingNamespace } from '@/modules/development-automation/infrastructure/local/evidenceStaging'
import { createDevelopmentMrEffects } from '@/modules/integration/application/developmentCodeHostDelivery'
import { collectMergeRequestFacts } from '@/modules/integration/application/mrFacts'
import type { FetchLike } from '@/modules/integration/application/ports/codeHostCalls'
import { codeHostRequests } from '@/modules/integration/composition'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeStandalonePlatformWorkItemEvidence } from './developmentAutomation'
import {
  BOOKING_FILES,
  git,
  graphJourney,
  JOURNEY_REPOSITORY,
  LABELS,
  RIGHT_RULE,
  turns,
  wholeReport,
  type JourneyOptions,
  type Tool,
  type ToolCall,
} from './graphEmployeeJourney'

const PROJECT = 'booking/service'
export const JOURNEY_MS = 180_000

// ---------------------------------------------------------------- what the tools do
/** What the reviewer asked for. The check of the names does not know it. */
export const RENAMED = "export const labels = { booking: '预约服务' }\n"
export const BOTH_NAMES = "export const labels = { booking: '预约', title: '预约服务' }\n"
export const COMMENT = '标题请写“预约服务”。'
export const REPLY = '标题已改成“预约服务”。'

export const firstWork: Tool = (call) => {
  call.write('src/booking.js', RIGHT_RULE)
  call.remove('src/legacy.js')
  call.remove('src/names.js')
  call.write('src/labels.js', LABELS)
  return { report: wholeReport('第一轮') }
}
/** Changes one file for the open comments and says so to each of them. */
export const answering =
  (path: string, content: string): Tool =>
  (call) => {
    call.write(path, content)
    const { contextsJson } = JSON.parse(call.plan.inputEnvelopeJson) as { contextsJson: string }
    const problems = (JSON.parse(contextsJson) as { typeId: string; stateJson: string }[]).find(
      (context) => context.typeId === 'development.problem-set',
    )!
    return {
      report: {
        outcome: 'completed',
        commitMessage: 'fix: 按检视意见改标题',
        replies: (
          JSON.parse(problems.stateJson) as {
            problems: { reviewThread: { threadRef: string } }[]
          }
        ).problems.map(({ reviewThread }) => ({ threadRef: reviewThread.threadRef, reply: REPLY })),
      },
    }
  }
/** The names as the design and the reviewer want them. */
export const repairNames =
  (watch: (call: ToolCall) => void = () => undefined): Tool =>
  (call) => {
    watch(call)
    call.write('src/labels.js', BOTH_NAMES)
    return {
      report: wholeReport('修复', {
        deliveryContent: {
          commitMessage: 'fix: 标题与名称都保留',
          title: '修复 的标题',
          description: '修复 的说明',
        },
      }),
    }
  }

/** The tools of a pipeline whose failures are all of one kind. */
export const pipelineTools = (...repairs: Tool[]): Record<string, Tool> => ({
  'classify-pipeline': () => ({
    report: { outcome: 'completed', groups: [{ type: 'any', checkRefs: ['lint'] }] },
  }),
  'repair-pipeline': turns(...repairs),
})

// ---------------------------------------------------------------- what somebody else does
export const commit = (path: string, content: string, message: string) => (folder: string) => {
  writeFileSync(join(folder, path), content)
  git(folder, 'add', '-A')
  git(folder, 'commit', '-qm', message)
}
export const colleaguesFile = commit(
  'src/colleague.js',
  'export const colleague = true\n',
  'a colleague helps',
)

// ---------------------------------------------------------------- what the employee is connected to
type CodeHost = NonNullable<JourneyOptions['codeHost']>
/** A pipeline with one check. It leaves a log for every commit it is asked about. */
function pipelineOf(root: string, says: () => 'pass' | 'fail'): CodeHost['pipelineEvidence'] {
  const folders = createLocalEvidenceStagingNamespace(
    composeStandalonePlatformWorkItemEvidence({ appHome: join(root, 'home') }),
  )
  const notUsed = async (): Promise<never> => {
    throw new Error('the pipeline of this test starts by itself')
  }
  let asked = 0
  return {
    async collect({ headSha, targetSha }) {
      const folder = join(root, `pipeline-${++asked}`)
      const status = says()
      mkdirSync(folder)
      writeFileSync(join(folder, 'lint.log'), `src/labels.js has a header: ${status === 'pass'}\n`)
      return {
        ok: true,
        envelope: {
          providerKey: 'pipeline-of-this-test',
          providerHeadSha: headSha,
          targetSha,
          completeness: 'complete',
          gates: [
            {
              gateKey: 'lint',
              required: true,
              status,
              runRef: `run-${asked}`,
              attempt: 1,
              finishedAt: '2026-01-01T00:00:00.000Z',
              retryability: 'safe',
              failureCategories: status === 'fail' ? ['lint'] : [],
              files: [{ fileId: 'lint', relativePath: 'lint.log' }],
            },
          ],
          redaction: 'complete',
        },
        staging: folders.adopt(folder),
        outputBudget: { maxFiles: 10, maxFileBytes: 4096, maxTotalBytes: 8192 },
        cleanup: () => undefined,
      }
    },
    trigger: notUsed,
    rerun: notUsed,
  }
}
function approvalGateway(says: () => 'pending' | 'approved'): CodeHost['approvalGateway'] {
  const at = () => new Date().toISOString()
  return {
    lookupByIdempotencyKey: async () => null,
    submit: async (intent) => ({
      ok: true,
      receipt: {
        intentDigest: canonicalDigest(intent),
        correlationRef: 'approval',
        externalRequestRef: 'APPROVAL-1',
        submittedRevision: 'submitted',
        submittedAt: at(),
      },
    }),
    observe: async ({ correlationRef }) => ({
      ok: true,
      receipt: {
        correlationRef,
        observedRevision: says(),
        status: says(),
        evidenceRef: null,
        observedAt: at(),
      },
    }),
  }
}

export interface MergeRequestOptions extends Pick<JourneyOptions, 'uploads'> {
  /** What the pipeline says about the merge request; without it there is none. */
  readonly pipeline?: () => 'pass' | 'fail'
  /** The merge request needs an approval outside of the code host; this is what is known of it. */
  readonly approval?: () => 'pending' | 'approved'
}
export type MergeRequestJourney = Awaited<ReturnType<ReturnType<typeof mergeRequestJourneys>>>

/** Starts the code host for the tests of a file; each journey gets a new repository on it. */
export function mergeRequestJourneys() {
  let suite: StartedSystemMockSuite
  const roots: string[] = []
  beforeAll(async () => {
    suite = await startSystemMockSuite()
  })
  afterAll(async () => {
    await suite?.close()
  })
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  return async function onCodeHost(
    db: PersistenceDb,
    implement: Tool,
    care: Readonly<Record<string, Tool>>,
    options: MergeRequestOptions = {},
  ) {
    await suite.client.reset()
    const root = mkdtempSync(join(tmpdir(), 'rfc748-merge-request-'))
    roots.push(root)
    const project = await suite.client.seedCodeHost({
      provider: 'gitlab',
      projectPath: PROJECT,
      title: 'booking',
      defaultBranch: 'main',
      baseFiles: { ...BOOKING_FILES, '.gitignore': 'generated/\n' },
    })
    // The transport address of the mock names a bare repository below the temporary folder.
    const remote = join(
      realpathSync(tmpdir()),
      decodeURIComponent(new URL(project.gitTransportUrl).pathname).replace(/^\/git\//, ''),
    )
    const clone = (name: string) => {
      const folder = join(root, name)
      git(root, 'clone', '-q', '-c', 'core.autocrlf=false', '-c', 'gc.auto=0', remote, folder)
      return folder
    }
    const repositoryPath = clone('repository')
    git(repositoryPath, 'checkout', '-q', 'main')
    /** Set by a test: nothing answers at the address of the code host. */
    const outage = { now: false }
    const reach: FetchLike = async (url, init) => {
      if (outage.now) throw new Error('connect ECONNREFUSED')
      return await fetch(url, init)
    }
    const host = {
      provider: 'gitlab' as const,
      project: encodeURIComponent(PROJECT),
      requests: codeHostRequests,
      call: {
        connection: {
          provider: 'gitlab' as const,
          baseUrl: suite.endpoints.gitlabApiBaseUrl,
          repositoryUrlPrefixes: [],
          token: SYSTEM_MOCK_CODE_HOST_TOKEN,
          rejectUnauthorized: true,
        },
        ctx: { ports: {} },
        fetchImpl: reach,
        sleep: async () => undefined,
      },
    }
    const j = await graphJourney(db, {
      root,
      repositoryPath,
      implement,
      care,
      uploads: options.uploads,
      codeHost: {
        repoRemote: { resolve: () => ({ remoteUrl: remote, defaultBranch: 'main' }) },
        mrEffects: createDevelopmentMrEffects({ binding: () => host }),
        mrFacts: {
          async collect(_repositoryId, ref, selfMarker) {
            const facts = await collectMergeRequestFacts(host, ref, { selfMarker })
            if (!facts.ok) return facts
            const { threads, ...snapshot } = facts.snapshot
            return {
              ok: true,
              snapshot: {
                state: snapshot.state,
                headSha: snapshot.headSha,
                targetSha: snapshot.targetSha,
                targetBranch: snapshot.targetBranch,
                draft: snapshot.draft,
                mergeableState: snapshot.mergeableState,
                approvalHold: options.approval ? true : snapshot.approvalHold,
                mergedCommitSha: snapshot.mergedCommitSha,
                unresolvedReviewCount: threads.filter(
                  (thread) => !thread.resolved && thread.authorClass !== 'self',
                ).length,
                reviewThreads: threads.map((thread) => ({
                  threadRef: thread.threadRef,
                  revision: thread.revision,
                  authorClass: thread.authorClass,
                  resolved: thread.resolved,
                  body: thread.lastBody,
                  path: thread.path,
                  messages: thread.messages,
                })),
              },
            }
          },
        },
        ...(options.pipeline ? { pipelineEvidence: pipelineOf(root, options.pipeline) } : {}),
        ...(options.approval ? { approvalGateway: approvalGateway(options.approval) } : {}),
      },
    })
    /** Everything the employee opened: the mock starts with an example of its own. */
    const mergeRequests = async () =>
      (await suite.client.snapshot()).codeHosts
        .find((candidate) => candidate.projectPath === PROJECT)!
        .mergeRequests.filter((candidate) => candidate.sourceBranch !== project.headBranch)
    const mergeRequest = async () => {
      const all = await mergeRequests()
      expect(all).toHaveLength(1)
      return all[0]!
    }
    const branch = async () => (await mergeRequest()).sourceBranch
    const change = { provider: 'gitlab', projectPath: PROJECT } as const
    let ordinal = 0
    async function observe(
      source: string,
      type: { readonly id: string; readonly revision: number },
      subject: { readonly typeId: string; readonly subjectRef: string },
    ) {
      ordinal += 1
      await j.eventCenter.commands.observe({
        sourceRef: { id: source, revision: 1 },
        eventTypeRef: type,
        subject,
        occurredAt: Date.now() + ordinal,
        dedupeKey: `${type.id}:${ordinal}`,
        summary: type.id,
        payloadArtifactRef: null,
      })
    }
    return {
      j,
      root,
      outage,
      mergeRequests,
      mergeRequest,
      branch,
      /** The commits of the merge request, newest first. */
      commits: async () =>
        git(remote, 'log', '--format=%s', `main..${await branch()}`)
          .split('\n')
          .filter((line) => line !== ''),
      /** The code host itself hears of a push to its repository only when it is asked again. */
      head: async () => git(remote, 'rev-parse', await branch()),
      file: async (path: string) => git(remote, 'show', `${await branch()}:${path}`),
      names: async () => git(remote, 'ls-tree', '-r', '--name-only', await branch()).split('\n'),
      /** Something happened to the merge request. The Case reads it when its turn comes. */
      async tell(kind: 'review' | 'lifecycle' | 'conflict' | 'pipeline' | 'approval') {
        if (kind === 'approval') {
          const approval = await j.contextState<{ subjectRef: string }>('development.approval')
          return await observe(
            'development.approval-state',
            { id: 'development.approval-updated', revision: 1 },
            { typeId: 'external-approval', subjectRef: approval!.subjectRef },
          )
        }
        await observe(
          'code-host.activity',
          kind === 'pipeline'
            ? { id: 'development.pipeline-check-due', revision: 1 }
            : { id: `development.${kind}-updated`, revision: 2 },
          {
            typeId: 'merge-request',
            subjectRef: `${JOURNEY_REPOSITORY}!${(await mergeRequest()).number}`,
          },
        )
      },
      async comment(threadId: string, body: string) {
        await suite.client.mutateCodeHost({
          ...change,
          kind: 'add-review-comment',
          number: (await mergeRequest()).number,
          threadId,
          body,
          actor: { username: 'reviewer' },
        })
      },
      /** Somebody merges the merge request as it is, or closes it. */
      async end(state: 'merged' | 'closed') {
        const { number } = await mergeRequest()
        await suite.client.mutateCodeHost({ ...change, kind: 'set-mr-state', number, state })
      },
      /** What the platform wrote into one thread: that it has the comment, or what became of it. */
      answers: async (threadId: string, phase: 'received' | 'resolved' = 'resolved') =>
        (await mergeRequest()).reviewComments
          .filter((comment) => comment.threadId === threadId)
          .map((comment) => comment.body)
          .filter((body) => body.includes(`aw-self:${j.caseId}:review-${phase}:`)),
      /** Somebody else works on one of the branches. */
      async colleague(on: string, work: (folder: string) => void) {
        const folder = clone(`colleague-${++ordinal}`)
        git(folder, 'config', 'user.name', 'Colleague')
        git(folder, 'config', 'user.email', 'colleague@example.test')
        git(folder, 'config', 'commit.gpgsign', 'false')
        git(folder, 'checkout', '-q', on)
        work(folder)
        git(folder, 'push', '-q', 'origin', `HEAD:refs/heads/${on}`)
      },
      async publish() {
        await j.request()
        expect(await j.drive()).toMatchObject({ state: 'waiting' })
      },
    }
  }
}
