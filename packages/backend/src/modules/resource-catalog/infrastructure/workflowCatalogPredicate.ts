import { and, notInArray, type SQL, type SQLWrapper } from 'drizzle-orm'
import { isTaskDefinitionHostId, TASK_DEFINITION_HOST_IDS } from '@agent-workflow/shared'
import { ForbiddenError } from '@/platform/errors/domainErrors'

/**
 * RFC-395 II-a: all SQL catalog readers exclude the same reserved definition anchors. RFC-717: defined here (it was
 * `platform/persistence/workflowCatalogPredicate.ts`, kept in platform only for the backup's workflow export, which is
 * resource-catalog's archive member now).
 */
export function workflowCatalogPredicate(id: SQLWrapper, predicate?: SQL): SQL {
  return and(notInArray(id, [...TASK_DEFINITION_HOST_IDS]), predicate)!
}

/** The four definition anchors remain reserved even when no catalog row exists. */
export function assertWorkflowCatalogIdWritable(id: string | null): void {
  if (id !== null && isTaskDefinitionHostId(id)) {
    throw new ForbiddenError('builtin-readonly', `built-in workflow '${id}' is read-only`)
  }
}

/** 通用目录读同样排除历史宿主行；其他资源的原查询条件保持不变。 */
export function catalogResourcePredicate(
  kind: string,
  id: SQLWrapper,
  predicate?: SQL,
): SQL | undefined {
  return kind === 'workflow' ? workflowCatalogPredicate(id, predicate) : predicate
}
