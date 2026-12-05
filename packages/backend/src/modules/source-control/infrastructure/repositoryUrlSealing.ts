// RFC-638（RFC-294 S14 第一步）—— 仓库 URL 的封存、解封与无密钥时的“易失 URL”，原样取自 `services/repoCredentials.ts`。
//
// RFC-204 T7 — Git credential sealing for `cached_repos`.
//
// Private repos are onboarded by putting a token in the URL, so the original
// URL is a secret. RFC-204 already stopped it leaving the daemon (the wire
// serves `urlRedacted` only); this module removes it from the DB file as well,
// because `POST /api/backup` and `agent-workflow backup` both `VACUUM INTO` a
// copy of db.sqlite. The backup tarball ships db.sqlite/config.json/skills/
// workflows but NOT `secret.key`, so a sealed DB in a backup is genuinely safe.
//
// Scope of the unseal: almost nothing needs the plaintext. Warm fetches run
// against the mirror's own `origin`; refresh/delete diagnostics read
// `url_redacted`; and refTaskCount joins `cached_repo_id`. The remaining readers
// are credential leases, reuse-by-cachedRepoId, webhook collision verification,
// and verified file:// legacy re-keying.
//
// NOT a boundary against local runtime children: they run at the daemon's uid
// and can read files available to that account. This module protects API,
// backup and Git transport surfaces only.

import type { SecretBox } from '@/platform/contracts/secretBox'
import { createLogger } from '@/platform/logging/logger'
import { isLegacyUrlEscrow } from '../domain/repositoryUrlEscrow'
import type { RepositoryWorkspaceStore } from '../ports/repositoryWorkspaceStore'

const log = createLogger('repo-credentials')

const volatileRepoUrls = new WeakMap<object, Map<string, string>>()

export type VolatileRepositoryScope = object | Pick<RepositoryWorkspaceStore, 'runtimeIdentity'>

function volatileScopeIdentity(scope: VolatileRepositoryScope): object {
  return 'runtimeIdentity' in scope ? scope.runtimeIdentity : scope
}

/**
 * Key-less embeddings may keep using a just-created cache row in this process,
 * but the original URL must never be persisted. The WeakMap is deliberately
 * scoped to the DbClient identity: a reopen creates a new client and therefore
 * cannot recover this volatile capability.
 */
export function rememberVolatileRepoUrl(
  scope: VolatileRepositoryScope,
  id: string,
  url: string,
): void {
  const identity = volatileScopeIdentity(scope)
  let byId = volatileRepoUrls.get(identity)
  if (byId === undefined) {
    byId = new Map()
    volatileRepoUrls.set(identity, byId)
  }
  byId.set(id, url)
}

export function forgetVolatileRepoUrl(scope: VolatileRepositoryScope, id: string): void {
  volatileRepoUrls.get(volatileScopeIdentity(scope))?.delete(id)
}

/** Seal a repo URL for storage. */
export function sealRepoUrl(secretBox: SecretBox, url: string): string {
  return secretBox.seal(url)
}

/**
 * Recover the usable (credentialed) URL for a cached repo row.
 *
 * Migration escrow is deliberately rejected here: only the first boot sealing
 * gate may decode it. Without ciphertext/key, callers may recover only the
 * current DbClient's deliberately volatile capability; otherwise returns null.
 */
export function unsealRepoUrl(
  row: { id?: string; urlEnc: string | null },
  secretBox: SecretBox | undefined,
  scope?: VolatileRepositoryScope,
): string | null {
  if (row.urlEnc !== null && row.urlEnc.length > 0) {
    if (isLegacyUrlEscrow(row.urlEnc)) {
      log.warn('cached repo legacy URL escrow reached an ordinary read path')
      return null
    }
    if (secretBox === undefined) {
      // Sealed at rest but no key wired in — refuse rather than fall back to a
      // blanked plaintext column and launch against the wrong thing.
      log.warn('cached repo is sealed but no SecretBox is available')
      return null
    }
    try {
      return secretBox.unseal(row.urlEnc)
    } catch {
      // Key rotated/lost: the credential is unrecoverable. Same story as OIDC
      // client_secret — the user re-enters it by re-launching the repo.
      log.warn('failed to unseal cached repo url (wrong or lost secret.key?)')
      return null
    }
  }
  if (scope !== undefined && row.id !== undefined) {
    return volatileRepoUrls.get(volatileScopeIdentity(scope))?.get(row.id) ?? null
  }
  return null
}
