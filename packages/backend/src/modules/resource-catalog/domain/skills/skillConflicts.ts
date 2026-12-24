// The two conflicts a skill write can meet twice, before it takes the lock and in the transaction that commits it: the
// name is taken, and the skill is no longer what the caller saw. Both places answer the same.

import { ConflictError, staleConflictError } from '@/platform/errors/domainErrors'

export function skillNameInUse(name: string): ConflictError {
  return new ConflictError('skill-name-in-use', `skill '${name}' already exists`)
}

export function skillChanged(
  skillId: string,
  message = `skill '${skillId}' changed since this operation started; reload and retry`,
): ConflictError {
  return staleConflictError('skill', message)
}
