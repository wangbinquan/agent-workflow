// RFC-096 / RFC-412 — the parent of an automatic commit row is the newest finished top-level run of the node it follows; the
// detail page groups the commit under it.
//
// RFC-735: until now only a text lock held this pick (scheduler-audit-s13); no behaviour test noticed a pick of the oldest run
// or of a fan-out child.
//
// 2026-12-31: a workspace that cannot be read was taken for one without changes, or ended the round for the repositories
// behind it too, and nobody was told; and a commit that was cut short after it had been made was not sent any more.
import { expect, test } from 'bun:test'
import type { WorkflowNode } from '@agent-workflow/shared'
import { runAutoCommitPush } from '@/modules/task-execution/engine/node/commit-push/runCommitPush'
import type {
  AutoCommitPushPorts,
  EarlierCommits,
} from '@/modules/task-execution/application/ports/commitPush'
import { createLogger } from '@/platform/logging/logger'
import { rejectionOf } from './helpers/rejectionOf'

type DoneRun = Awaited<ReturnType<AutoCommitPushPorts['history']['listDoneNodeRuns']>>[number]

type Request = Parameters<AutoCommitPushPorts['effects']['runCommitPush']>[0]
type Status = AutoCommitPushPorts['repository']['statusPorcelain']

/** The commits that are asked for after one finished node. */
async function commitsAfter({
  rows = [],
  repositories = [''],
  status = async () => ({ exitCode: 0, stdout: ' M changed.txt' }),
  signal,
  earlier,
}: {
  readonly rows?: readonly DoneRun[]
  readonly repositories?: readonly string[]
  readonly status?: Status
  readonly signal?: AbortSignal
  readonly earlier?: EarlierCommits
}): Promise<Request[]> {
  const commits: Request[] = []
  const ports = {
    task: { id: 'task-1', branch: 'agent-workflow/task-1', baseBranch: 'main' },
    repos: repositories.map((mountPath) => ({
      mountPath,
      repoPath: `/repo/${mountPath}`,
      worktreePath: `/worktree/${mountPath}`,
      baseBranch: 'main',
      baseCommit: `${mountPath} began with this`,
    })),
    repoGroupName: null,
    signal,
    history: { listDoneNodeRuns: async () => rows },
    runtime: { internal: async () => ({}) },
    commitAgent: {
      nodeId: (nodeId: string, slug?: string) => ['commit', nodeId, slug].filter(Boolean).join(':'),
    },
    repository: { statusPorcelain: status },
    config: { repositoryPublicationTransport: {}, excludePatterns: async () => [] },
    effects: {
      runCommitPush: async (request: Request) => {
        commits.push(request)
        return {}
      },
    },
  } as unknown as AutoCommitPushPorts
  const node = { id: 'writer', kind: 'agent-single', agentName: 'writer' } as WorkflowNode
  await runAutoCommitPush(ports, node, 0, createLogger('auto-commit-push-parent'), earlier)
  return commits
}

/** The parents the commit attempts of one finished node are given. */
const commitParents = async (rows: readonly DoneRun[]) =>
  (await commitsAfter({ rows })).map((commit) => commit.parentNodeRunId)

test('the newest top-level run is the parent: not an older one, not a newer fan-out child', async () => {
  const status = 'done'
  const older = { id: 'older', seq: 1, parentNodeRunId: null, status }
  const newer = { id: 'newer', seq: 3, parentNodeRunId: null, status }
  const child = { id: 'child', seq: 4, parentNodeRunId: 'newer', status }
  expect(await commitParents([older, newer, child])).toEqual(['newer'])
  expect(await commitParents([child, newer, older])).toEqual(['newer'])
})

test('a node without a finished run gives a commit without a parent', async () => {
  expect(await commitParents([])).toEqual([null])
})

const clean = { exitCode: 0, stdout: '' }
const unreadable: Record<string, Status> = {
  'git refuses': async () => ({ exitCode: 128, stdout: '' }),
  'nobody answers': async () => {
    throw new Error('the workspace is gone')
  },
}
for (const [how, status] of Object.entries(unreadable))
  test(`a repository that cannot be read may have changed, and the next one is looked at too: ${how}`, async () => {
    const commits = await commitsAfter({
      repositories: ['a', 'b', 'c'],
      status: async (repo) => (repo.mountPath === 'a' ? await status(repo) : clean),
      // `c` is there to show that its clean state is told from the unreadable one.
      earlier: { ended: new Set(), cutShort: new Set(['commit:writer:b']), named: ['of c'] },
    })
    expect(commits.map((commit) => [commit.repoSlug, commit.resumes])).toEqual([
      ['a', undefined],
      ['b', { baseCommit: 'b began with this', commitsOfOthers: ['of c'] }],
    ])
  })

test('a commit that has ended is left as it is, also when another one of the same run was cut short', async () => {
  const commits = await commitsAfter({
    repositories: ['a', 'b'],
    earlier: {
      ended: new Set(['commit:writer:a']),
      cutShort: new Set(['commit:writer:a', 'commit:writer:b']),
      named: [],
    },
  })
  expect(commits.map((commit) => commit.repoSlug)).toEqual(['b'])
})

test('what cannot be read because the drive ends asks for no commit', async () => {
  const drive = new AbortController()
  const ended = new Error('cut short')
  const asked: string[] = []
  const work = commitsAfter({
    repositories: ['a', 'b'],
    signal: drive.signal,
    status: async (repo) => {
      asked.push(repo.mountPath)
      drive.abort('daemon-shutdown')
      throw ended
    },
  })
  expect(await rejectionOf(work)).toBe(ended)
  expect(asked).toEqual(['a'])
})
