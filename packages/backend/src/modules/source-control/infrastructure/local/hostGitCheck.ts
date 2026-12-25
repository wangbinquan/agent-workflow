// RFC-130 D7 — can the git on this host merge a node's work back? RFC-739: asked here; the standalone profile lists it among
// the checks of its host.
import type { Logger } from '@/platform/logging/logger'
import {
  detectGitCapabilities,
  mergeTreeGateError,
  MIN_GIT_VERSION,
} from '@/platform/workspace/local/gitVersion'

/**
 * Every node run merges back via `git merge-tree --write-tree` (git >= 2.38). On older git the daemon boots fine and every task
 * dies at merge-back (AFTER its agent already ran) with a cryptic `merge-back-failed: git merge-tree: usage: ...` — refuse at
 * boot instead. Unlike optional agent runtimes, git is a platform dependency for repository/worktree/snapshot/merge-back
 * operations. Side effect: fills the RFC-034 capability cache read by resolveSubmoduleParams.
 *
 * Answers the refusal as the operator reads it, or null.
 */
export async function checkHostGit(input: { readonly log: Logger }): Promise<string | null> {
  const capabilities = await detectGitCapabilities()
  const found = capabilities.version?.raw ?? null
  const refusal = mergeTreeGateError(capabilities)
  if (refusal !== null) {
    input.log.error('git incompatible', { found, requiredMinimum: MIN_GIT_VERSION })
    return (
      `agent-workflow: ${refusal}\n` +
      `  upgrade git to >= ${MIN_GIT_VERSION} and restart; the daemon's PATH must resolve the upgraded binary.`
    )
  }
  input.log.info('git probe ok', { version: found })
  return null
}
