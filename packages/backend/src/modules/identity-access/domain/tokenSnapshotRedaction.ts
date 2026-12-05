// RFC-349 — authentication-owned, pure redaction used before token audit
// persistence.  Keeping this leaf below services prevents the audit domain
// from depending upward on HTTP/MCP serialization code.
//
// RFC-643: the MCP record mask and the `***` marker moved into @agent-workflow/shared (tokenReadRedaction.ts), which
// resource-catalog's MCP read outlet shares with the audit; the repository URL rule is the audit's alone and stays here.

import { redactGitUrl } from '@agent-workflow/shared'

/**
 * Redact a repository URL that may embed credentials.
 *
 * NOTE (RFC-247 design-gate correction): the RFC's first draft listed `cached_repos.url`
 * here. That field has not been on the wire since RFC-204 removed it from
 * `CachedRepoSchema`, so the rule was a no-op and its acceptance criterion —
 * "the same data stays plaintext for a session" — had no control condition.
 * The field that IS leaking is `tasks.repo_url`: `services/task.ts` returns it
 * raw from four `rowToTask` sites while sibling paths in the same file
 * deliberately call `redactGitUrl`, and `StartTaskSchema` only rejects
 * credentials in the QUERY STRING, so `https://user:token@host/repo.git` is
 * accepted, stored and handed back. (RFC-643 moved this note here from the
 * retired `auth/tokenRedaction.ts`, where it had drifted away from the function.)
 */
export function redactRepoUrl(url: string | null | undefined): string | null {
  if (url === null || url === undefined || url === '') return null
  return redactGitUrl(url)
}
