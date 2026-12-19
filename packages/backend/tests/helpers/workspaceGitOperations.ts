// RFC-725: the standalone deployment's workspace git operations (`bootstrap/standalone.ts` selects the same local git),
// for the fixtures that drive a node rollback, a canonical delta or a review rollback directly.
import { createLocalWorkspaceGitOperations } from '@/modules/source-control/composition'

export const localWorkspaceGitOperations = createLocalWorkspaceGitOperations()
