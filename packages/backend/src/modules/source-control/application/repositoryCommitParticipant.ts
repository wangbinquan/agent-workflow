// RFC-308 — the bound commit + publication surface of one repository (moved
// out of the module root `composition.ts` by RFC-475 so the workspace change
// publication binder can take it without the root's whole import graph; the
// root's re-export was removed by RFC-725). RFC-622: moved unchanged from `composition/repositoryCommit.ts` into application — choosing
// whether a scope's remote volume or this process runs each commit use case is use-case orchestration, not assembly.

import {
  prepareRepositoryCommit,
  commitPreparedRepository,
  classifyRepositoryCommitPath,
  publishRepositoryCommit,
  readRepositoryCommitPreview,
  resolvePushBase,
} from './repositoryCommit'
import type { RepositoryGit } from './ports/repositoryGit'
import type {
  RepositoryGitOptions,
  RepositoryGitWorkspaceScope,
} from './ports/repositoryGitWorkspace'
import { requireRepositoryGitWorkspaceScope } from './workspacePorts'
import type {
  RepositoryCommitCandidateParticipant,
  RepositoryCommitPublicationParticipant,
  RepositoryPublishMode,
} from './ports/repositoryCommit'

/**
 * RFC-308 path binder, module-internal (RFC-725: no longer offered by `composition.ts`). Consumers receive operations
 * bound to one repository and one immutable settings slice; Git mechanics stay private to source-control.
 *
 * The workspace scope brings the git and the preview index. A scope whose repository lives in a remote volume runs each
 * commit use case there as one operation (RFC-370 §9.2 V3); the others run in this process.
 */
export function bindRepositoryCommitParticipant(input: {
  repoPath: string
  configuredPatterns?: readonly string[]
  gitOptions?: RepositoryGitOptions
  gitWorkspace: RepositoryGitWorkspaceScope
  runNetworkGit?: RepositoryGit
}): RepositoryCommitCandidateParticipant & RepositoryCommitPublicationParticipant {
  const workspace = input.gitWorkspace
  requireRepositoryGitWorkspaceScope(workspace)
  const runGit: RepositoryGit = (_repoPath, args, options) => workspace.run(args, options)
  const common = {
    repoPath: input.repoPath,
    configuredPatterns: input.configuredPatterns ?? [],
    runGit,
    ...(input.gitOptions !== undefined ? { gitOptions: input.gitOptions } : {}),
  }
  const operations = workspace.commitOperations
  const portableOptions = (() => {
    if (input.gitOptions === undefined) return {}
    const { signal: _signal, ...gitOptions } = input.gitOptions
    return { gitOptions }
  })()
  return {
    prepare: () =>
      operations !== undefined
        ? operations.prepare({ configuredPatterns: common.configuredPatterns, ...portableOptions })
        : prepareRepositoryCommit(common),
    commitPrepared: (request: {
      message: string
      verification: 'normal' | 'artifact'
      authorName?: string | null
      authorEmail?: string | null
      preparedTree?: string
    }) =>
      operations !== undefined
        ? operations.commitPrepared({ ...request, ...portableOptions })
        : commitPreparedRepository({ ...common, ...request }),
    preview: () =>
      operations !== undefined
        ? operations.preview({ configuredPatterns: common.configuredPatterns, ...portableOptions })
        : readRepositoryCommitPreview({
            ...common,
            previewIndex: {
              withIndex: (operation) => workspace.withPreviewIndex(operation, common.gitOptions),
            },
          }),
    publish: (request: { baseSha: string; tipSha: string; mode: RepositoryPublishMode }) =>
      publishRepositoryCommit({
        ...common,
        ...request,
        ...(input.runNetworkGit === undefined ? {} : { runNetworkGit: input.runNetworkGit }),
      }),
    resolvePushBase: (request: { remote: string; branch: string; fallbackRef: string }) =>
      resolvePushBase({ repoPath: input.repoPath, ...request, runGit }),
    classifyPath: (request: { path: string; directory?: boolean }) =>
      classifyRepositoryCommitPath({ ...common, ...request }),
  }
}
