import type { RepositoryRef } from '@/modules/source-control/public/types'
/** Provider-neutral lookup for the daemon-owned local checkout of a repository. */
export interface RepositoryLocationRead {
  localPath(repositoryId: string): Promise<RepositoryRef | null>
}

/**
 * RFC-664 (RFC-294 S17 batch 8): the repository facts development automation reads from source control, the owner of
 * `cached_repos` — the local checkout and the redacted URL a merge-request link is built on. Bootstrap binds source
 * control's repository identity read on the root handle.
 */
export interface DevelopmentRepositoryReads extends RepositoryLocationRead {
  redactedUrl(repositoryId: string): Promise<string | null>
}
