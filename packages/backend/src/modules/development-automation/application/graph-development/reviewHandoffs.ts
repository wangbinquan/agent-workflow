import type { ReviewWatchDestination } from '@agent-workflow/shared'
import type { Actor } from '../ports/actor'
import type { EmployeeCaseAccess } from '../ports/employeeCaseAccess'
import type { GraphDesignCommands } from './designCommands'
import type { GraphDesignQueries } from './designQueries'

/**
 * RFC-702, RFC-739: what reviews ask about designs — the repository a case's design is about, the designs of a repository a
 * check can be linked to, and whether a saved watch is the one a reconsideration was handed to.
 */
export function createDesignReviewHandoffs(deps: {
  readonly queries: Pick<GraphDesignQueries, 'identity' | 'byCase' | 'repositoryDesigns'>
  readonly commands: Pick<GraphDesignCommands, 'document'>
  readonly caseAccess: EmployeeCaseAccess
}) {
  return Object.freeze({
    async caseRepository(caseId: string): Promise<string | null> {
      const design = await deps.queries.byCase(caseId)
      return design ? (await deps.commands.document(design.id)).repositoryId : null
    },
    /** A link changes the case, so only designs of cases this person may work on are offered; the others are not mentioned. */
    async designTargets(actor: Actor, repoId: string, term: string) {
      if (
        !actor.permissions.has('digital-employees:read') ||
        !actor.permissions.has('development-missions:interact')
      )
        return []
      return deps.queries.repositoryDesigns(repoId, term, (caseId) =>
        deps.caseAccess.authorize(actor, caseId, true).then(
          () => true,
          () => false,
        ),
      )
    },
    /**
     * The design's own watch, when it is about this repository and names the handoff in its text. Null when there is no such
     * watch; a case the person may not see is refused by its owner.
     */
    async watchDestination(
      actor: Actor,
      repoId: string,
      ref: Pick<ReviewWatchDestination, 'designId' | 'revision' | 'watchId'>,
      marker: string,
    ): Promise<ReviewWatchDestination | null> {
      const design = await deps.queries.identity(ref.designId)
      if (!design || !actor.permissions.has('digital-employees:read')) return null
      await deps.caseAccess.authorize(actor, design.caseId, false)
      const document = await deps.commands.document(ref.designId, ref.revision)
      const watch = document.decisionWatches?.find(
        (each) => each.id === ref.watchId && each.alternatives.endsWith(marker),
      )
      if (document.repositoryId !== repoId || !watch) return null
      return {
        ...ref,
        caseId: document.caseId,
        requirementId: watch.requirementId,
        sourceRevision: watch.source.revision,
        anchor: watch.anchor,
      }
    },
  })
}
