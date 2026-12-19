// RFC-726: tests stand where Source Control or a row mapper would — they mint workspace and repository references from
// literal paths through the module's codec (the brand is type-only; the value is the path as given).
import { boundRepositoryRef, boundWorkspaceRef } from '@/modules/source-control/public/types'

export const wsRef = boundWorkspaceRef
export const repoRef = boundRepositoryRef
