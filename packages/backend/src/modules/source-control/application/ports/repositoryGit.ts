import type { RepositoryGitOptions, RepositoryGitOutcome } from './repositoryGitWorkspace'

/** Runs git in one repository. Whoever calls a commit or publication function brings it: the publication path that of its
 * workspace, the task image its own process. */
export type RepositoryGit = (
  repoPath: string,
  args: string[],
  options?: RepositoryGitOptions,
) => Promise<RepositoryGitOutcome>
