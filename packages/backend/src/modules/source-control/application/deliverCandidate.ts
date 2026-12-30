// RFC-310 PR-5 T59 —— candidate 的 commit 与 exact-head CAS 发布（design §9.2）。
//
// 两个 effect 两个函数（§9.4 outbox：source.commit → source.push 各自结算）：
//   commitCandidate：stage 重放（与派生共用同一份实现）→ treeOid 对拍
//     pinned receipt（不等 = candidate-drifted，整个作废）→ commit-tree
//     （平台模板 message + AW_INTERNAL_GIT_IDENTITY，Agent 只供 summary
//     素材）→ fetch 回 baseline 镜像的内部 ref（refs/aw/mission/<id>/candidate）
//     = 本地 durable commit receipt；
//   pushCandidate：ls-remote 读 remote head → 与 expected 对拍（不等且树身份
//     也对不上 ⇒ typed remote-head-changed）→ 普通 push（git 缺省拒
//     non-fast-forward；本文件不存在任何强推形态——文本锁）→ push 后复核。
//
// 幂等：同 candidate 重放不重复 commit——commit 前先看目标位（expected/内部
// ref/远端）上是否已有 tree==treeOid 且 parent==baseline 的 commit，有则复用。

import type { WorkspaceRef } from '../domain/workspaceRef'
import { AW_INTERNAL_GIT_IDENTITY } from '@/modules/source-control/domain/gitRepositoryModel'
import {
  cleanText,
  repositoryBusinessParent,
  repositoryMaterializationCommit,
  type RepositoryContentBaseline,
  type RepositoryPublicationReceipt,
} from '@agent-workflow/shared'
import {
  candidateCommitMessage,
  missionGitRefComponent,
  type DeliveryContextEnvelope,
} from '../domain/deliveryPolicy'
import { stageCandidateTreeInSession } from './changeCandidate'
import type {
  RepositoryCandidateStepEffectsFactory,
  RepositoryCandidateSession,
} from './ports/repositoryCandidateEffects'
import type { RepositoryGit } from './ports/repositoryGit'
import { classifyRepositoryPushFailure } from '../domain/repositoryPushFailure'
import { redactSensitiveString } from '@/platform/contracts/redact'
import type {
  RepositoryPublicationSession,
  RepositoryPublicationSubject,
  RepositoryPublicationTransport,
} from '../public/types'

/** baseline 镜像里承载 candidate commit 的内部 ref（durable、不污染分支命名空间）。 */
export function missionCandidateRef(missionId: string): string {
  return `refs/aw/mission/${missionGitRefComponent(missionId)}/candidate`
}

async function readCommitTreeIdentity(
  read: RepositoryCandidateSession['runBaseline'],
  sha: string,
): Promise<{ tree: string; parent: string | null } | null> {
  const tree = await read(['rev-parse', '--verify', `${sha}^{tree}`])
  if (tree.exitCode !== 0) return null
  const parent = await read(['rev-parse', '--verify', `${sha}^1`])
  return {
    tree: tree.stdout.trim(),
    parent: parent.exitCode === 0 ? parent.stdout.trim() : null,
  }
}

export interface CommitCandidateInput {
  readonly repositoryBaseline?: RepositoryContentBaseline
  readonly baselineRepoPath: string
  readonly baselineSha: string
  readonly overlayRoot: string
  /** pinned ChangeCandidateReceipt.treeOid——重放结果必须逐字相等。 */
  readonly expectedTreeOid: string
  readonly missionId: string
  /** Agent 提供的 summary 素材；message 由平台模板包裹。 */
  readonly summarySource: string
  /** Platform-owned portable recovery hint; never supplied by the Agent. */
  readonly contextEnvelope?: DeliveryContextEnvelope
  readonly uploadPlan?: {
    readonly entries: readonly {
      readonly targetPath: string
      readonly disposition: 'create' | 'replace' | 'already-present'
      readonly fileMode: 'regular' | 'executable'
    }[]
  } | null
}

export type CommitCandidateResult =
  | {
      readonly ok: true
      readonly commitSha: string
      readonly localRef: string
      readonly reused: boolean
    }
  | {
      readonly ok: false
      readonly code:
        | 'candidate-workspace-failed'
        | 'overlay-symlink'
        | 'candidate-drifted'
        | 'commit-failed'
      readonly detail: string
    }

export async function commitCandidate(
  input: CommitCandidateInput,
  factory: RepositoryCandidateStepEffectsFactory,
): Promise<CommitCandidateResult> {
  const parent = input.repositoryBaseline
    ? repositoryBusinessParent(input.repositoryBaseline)
    : input.baselineSha
  if (
    input.repositoryBaseline &&
    repositoryMaterializationCommit(input.repositoryBaseline) !== input.baselineSha
  )
    return {
      ok: false,
      code: 'candidate-drifted',
      detail: 'repository baseline does not match materialization anchor',
    }
  const localRef = missionCandidateRef(input.missionId)
  const session = await factory.acquire({
    baselineReference: input.baselineRepoPath,
    overlayReference: input.overlayRoot,
  })
  try {
    // 幂等短路：内部 ref 已有同身份 commit ⇒ 复用（不重复 commit）。
    const existing = await session.runBaseline(['rev-parse', '--verify', `${localRef}^{commit}`])
    if (existing.exitCode === 0) {
      const sha = existing.stdout.trim()
      const identity = await readCommitTreeIdentity((args) => session.runBaseline(args), sha)
      if (
        identity !== null &&
        identity.tree === input.expectedTreeOid &&
        identity.parent === parent
      ) {
        return { ok: true, commitSha: sha, localRef, reused: true }
      }
    }

    const staged = await stageCandidateTreeInSession(
      {
        baselineRepoPath: input.baselineRepoPath,
        baselineSha: input.baselineSha,
        overlayRoot: input.overlayRoot,
        uploadPlan: input.uploadPlan ?? null,
      },
      session,
    )
    if (!staged.ok) return staged
    try {
      if (staged.treeOid !== input.expectedTreeOid) {
        // §9.2：prepare 之后现场改变 = digest mismatch，整个 candidate 作废。
        return {
          ok: false,
          code: 'candidate-drifted',
          detail: `staged tree ${staged.treeOid} != pinned ${input.expectedTreeOid}`,
        }
      }
      const message = candidateCommitMessage({
        missionId: input.missionId,
        summarySource: input.summarySource,
        ...(input.contextEnvelope === undefined ? {} : { contextEnvelope: input.contextEnvelope }),
      })
      const committed = await staged.workspace.run(
        [
          'commit-tree',
          staged.treeOid,
          ...(parent === null ? [] : ['-p', parent]),
          '-m',
          cleanText(message),
        ],
        { env: { ...AW_INTERNAL_GIT_IDENTITY } },
      )
      if (committed.exitCode !== 0) {
        return { ok: false, code: 'commit-failed', detail: committed.stderr.slice(0, 300) }
      }
      const commitSha = committed.stdout.trim()
      // durable：对象 + 内部 ref 落 baseline 镜像（临时 stage 树随后销毁）。
      const fetched = await staged.workspace.importCommitToBaseline({ commitSha, localRef })
      if (fetched.exitCode !== 0) {
        return { ok: false, code: 'commit-failed', detail: fetched.stderr.slice(0, 300) }
      }
      return { ok: true, commitSha, localRef, reused: false }
    } finally {
      await staged.cleanup()
    }
  } finally {
    await session.close()
  }
}

export interface PushCandidateInput {
  readonly repositoryBaseline?: RepositoryContentBaseline
  readonly baselineRepoPath: string
  readonly commitSha: string
  /** push 目标（本地 bare 路径或 URL；测试用 file remote）。 */
  readonly remoteUrl: string
  readonly branch: string
  /** exact-head CAS：null = 分支必须尚不存在。 */
  readonly expectedRemoteSha: string | null
  readonly expectedTreeOid: string
  readonly baselineSha: string
  /** Persisted mission owner, never the actor performing a retry. */
  readonly publicationSubject?: CandidatePublicationSubject
  /** Bootstrap-owned session factory. Omission is admitted only for local fixtures. */
  readonly publicationTransport?: CandidatePublicationTransport
}

export type CandidatePublicationSubject = RepositoryPublicationSubject
export type CandidatePublicationSession = RepositoryPublicationSession
export type CandidatePublicationTransport = RepositoryPublicationTransport

export type PushCandidateResult =
  | {
      readonly ok: true
      readonly receipt: {
        readonly remoteRef: string
        readonly oldSha: string | null
        readonly newSha: string
        /** 已发布（本次或此前同身份 push）——幂等重放为 true。 */
        readonly reused: boolean
        readonly publication: RepositoryPublicationReceipt
      }
    }
  | {
      readonly ok: false
      readonly code:
        | 'remote-head-changed'
        | 'push-failed'
        | 'publication-transport-unavailable'
        | 'repository-push-authentication-failed'
        | 'repository-push-authorization-failed'
      readonly detail: string
    }

type RemoteHeadResult =
  | { readonly ok: true; readonly sha: string | null }
  | { readonly ok: false; readonly detail: string }

function failedPublicationResult(
  detail: string,
  fallback: 'push-failed' | 'remote-head-changed' = 'push-failed',
): Extract<PushCandidateResult, { readonly ok: false }> {
  const safeDetail = redactSensitiveString(detail).trim().slice(0, 300)
  return {
    ok: false,
    code: classifyRepositoryPushFailure(detail) ?? fallback,
    detail: safeDetail,
  }
}

async function remoteHeadOf(
  runGit: RepositoryGit,
  repoPath: string,
  remoteUrl: string,
  branch: string,
): Promise<RemoteHeadResult> {
  const out = await runGit(repoPath, ['ls-remote', remoteUrl, `refs/heads/${branch}`])
  if (out.exitCode !== 0) {
    return {
      ok: false,
      detail: `${out.stderr}\n${out.stdout}`.trim().slice(0, 300),
    }
  }
  const line = out.stdout.split('\n').find((l) => l.trim().length > 0)
  return {
    ok: true,
    sha: line === undefined ? null : (line.split('\t')[0]?.trim() ?? null),
  }
}

export async function pushCandidate(
  input: PushCandidateInput,
  factory: RepositoryCandidateStepEffectsFactory,
  publication: {
    readonly transport?: CandidatePublicationTransport
    readonly localFixtureSession?: (remoteUrl: string) => CandidatePublicationSession | null
  } = {},
): Promise<PushCandidateResult> {
  const parent = input.repositoryBaseline
    ? repositoryBusinessParent(input.repositoryBaseline)
    : input.baselineSha
  if (input.repositoryBaseline?.kind === 'unborn' && input.expectedRemoteSha !== null)
    return {
      ok: false,
      code: 'remote-head-changed',
      detail: 'unborn repository must be rebaselined after the target branch appears',
    }
  const transport =
    publication.transport === undefined ? input.publicationTransport : publication.transport
  const remoteRef = `refs/heads/${input.branch}`
  let session: CandidatePublicationSession
  if (transport !== undefined && input.publicationSubject !== undefined) {
    const opened = await transport.open({
      subject: input.publicationSubject,
      remoteUrl: input.remoteUrl,
    })
    if (!opened.ok) {
      return {
        ok: false,
        code: 'publication-transport-unavailable',
        detail: opened.code,
      }
    }
    session = opened.session
  } else {
    const local = publication.localFixtureSession?.(input.remoteUrl) ?? null
    if (local === null) {
      return {
        ok: false,
        code: 'publication-transport-unavailable',
        detail: 'a managed publication transport and persisted subject are required',
      }
    }
    session = local
  }
  const networkRunGit: RepositoryGit = (repoPath, args, options) =>
    session.runNetwork(repoPath as WorkspaceRef, args, options)

  let baselineSession: RepositoryCandidateSession | undefined
  try {
    const baseline = await factory.acquire({ baselineReference: input.baselineRepoPath })
    baselineSession = baseline
    const actualResult = await remoteHeadOf(
      networkRunGit,
      input.baselineRepoPath,
      session.endpointUrl,
      input.branch,
    )
    if (!actualResult.ok) {
      return failedPublicationResult(actualResult.detail)
    }
    const actual = actualResult.sha

    if (actual !== null) {
      // 幂等：远端已是同身份 candidate commit ⇒ 视为已发布。
      const fetched = await networkRunGit(input.baselineRepoPath, [
        'fetch',
        '--quiet',
        session.endpointUrl,
        actual,
      ])
      if (fetched.exitCode !== 0) {
        return failedPublicationResult(`${fetched.stderr}\n${fetched.stdout}`)
      }
      const identity = await readCommitTreeIdentity((args) => baseline.runBaseline(args), actual)
      if (
        identity !== null &&
        identity.tree === input.expectedTreeOid &&
        identity.parent === parent
      ) {
        return {
          ok: true,
          receipt: {
            remoteRef,
            oldSha: input.expectedRemoteSha,
            newSha: actual,
            reused: true,
            publication: session.receipt,
          },
        }
      }
    }
    if (actual !== input.expectedRemoteSha) {
      return {
        ok: false,
        code: 'remote-head-changed',
        detail: `remote ${remoteRef} is ${actual ?? 'absent'}, expected ${input.expectedRemoteSha ?? 'absent'}`,
      }
    }

    // 普通 push：git 缺省拒 non-fast-forward——对拍窗口后的并发推进也会在这里
    // 被拒并归为 remote-head-changed。本文件没有任何强推形态。
    const pushed = await networkRunGit(input.baselineRepoPath, [
      'push',
      '--quiet',
      session.endpointUrl,
      `${input.commitSha}:${remoteRef}`,
    ])
    if (pushed.exitCode !== 0) {
      const text = `${pushed.stderr}\n${pushed.stdout}`
      const raced =
        /non-fast-forward|fetch first|stale info|tip of your current branch is behind|updates were rejected because/i.test(
          text,
        )
      return failedPublicationResult(text, raced ? 'remote-head-changed' : 'push-failed')
    }
    const confirmedResult = await remoteHeadOf(
      networkRunGit,
      input.baselineRepoPath,
      session.endpointUrl,
      input.branch,
    )
    if (!confirmedResult.ok || confirmedResult.sha !== input.commitSha) {
      const detail = confirmedResult.ok
        ? `post-push verification saw ${confirmedResult.sha ?? 'absent'}`
        : confirmedResult.detail
      return failedPublicationResult(detail)
    }
    return {
      ok: true,
      receipt: {
        remoteRef,
        oldSha: input.expectedRemoteSha,
        newSha: input.commitSha,
        reused: false,
        publication: session.receipt,
      },
    }
  } finally {
    try {
      await session.close()
    } finally {
      await baselineSession?.close()
    }
  }
}
