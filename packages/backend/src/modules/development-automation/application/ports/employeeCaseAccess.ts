import type { Actor } from './actor'

/**
 * Whether a person may see one employee case, or work on it (`edit`). Digital Employee owns the rule; it answers with its
 * own refusal, which the callers pass on.
 */
export interface EmployeeCaseAccess {
  authorize(actor: Actor, caseId: string, edit: boolean): Promise<unknown>
}
