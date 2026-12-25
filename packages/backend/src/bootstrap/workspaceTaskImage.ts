// The task image's workspace command: which existing domain owner serves each operation. How a request arrives and its outcome
// is recorded is the platform's (`platform/crewstation/workspaceHelper.ts`, RFC-739).
import {
  createWorkspaceHelperOperations,
  runWorkspaceHelperCommand,
} from '@/platform/crewstation/workspaceHelper'
import { executeTaskImageWorkspaceOperation } from '@/modules/source-control/composition'
import {
  executeTaskImageCodeReview,
  TASK_IMAGE_CODE_REVIEW_OPERATION,
} from '@/modules/source-control/composition/taskImageCodeReview'
import { taskImageGitEnvironment } from '@/modules/source-control/composition/crewstationGitCredentials'
import {
  executeTaskImageRepositoryRemote,
  REPOSITORY_REMOTE_OPERATION,
} from '@/modules/source-control/composition/taskImageRepositoryRemote'
import {
  executeTaskImageExecutionOperation,
  TASK_IMAGE_EXECUTION_OPERATIONS,
} from '@/modules/task-execution/composition/taskImageExecution'
import { executeTaskImageSystemWorkspace } from '@/modules/runtime-management/composition'
import {
  executeTaskImageDevelopmentOperation,
  TASK_IMAGE_DEVELOPMENT_OPERATIONS,
  executeTaskImageEvidence,
  executeTaskImageVerification,
} from '@/modules/development-automation/composition'
import { executeTaskImageArchive } from '@/modules/task-execution/composition/taskImageArchive'
import { executeTaskImageFusionWorkspace } from '@/modules/source-control/composition/taskImageFusionWorkspace'
import { executeTaskImageDevelopmentAdapter } from '@/modules/integration/composition'
import { executeTaskImageMcpProbe } from '@/modules/resource-catalog/composition/taskImageMcpProbe'
import {
  executeTaskImageObserver,
  TASK_IMAGE_OBSERVER_OPERATIONS,
} from '@/modules/event-center/composition'
import { executeTaskImagePlugin } from '@/modules/resource-catalog/composition'

/** The task-image root selects each command's existing domain owner. */
export const executeWorkspaceTaskImageOperation = createWorkspaceHelperOperations({
  owners: [
    {
      operations: ['archive-task-files'],
      run: ({ input, volumeRoot }) => executeTaskImageArchive(input, volumeRoot),
    },
    {
      operations: ['fusion-workspace'],
      run: ({ input, volumeRoot }) => executeTaskImageFusionWorkspace(input, volumeRoot),
    },
    {
      operations: ['plugin-installation'],
      run: ({ input, signal, volumeRoot }) => executeTaskImagePlugin(input, signal, volumeRoot),
    },
    { operations: ['mcp-probe'], run: ({ input }) => executeTaskImageMcpProbe(input) },
    {
      operations: [TASK_IMAGE_CODE_REVIEW_OPERATION],
      run: ({ input, volumeRoot }) => executeTaskImageCodeReview(input, volumeRoot),
    },
    {
      operations: [REPOSITORY_REMOTE_OPERATION],
      run: ({ input, signal, volumeRoot }) =>
        executeTaskImageRepositoryRemote(input, volumeRoot, signal),
    },
    {
      operations: ['evidence-files'],
      run: ({ input, volumeRoot }) => executeTaskImageEvidence(input, volumeRoot),
    },
    {
      operations: ['development-adapter'],
      run: ({ input, signal, volumeRoot }) =>
        executeTaskImageDevelopmentAdapter(input, signal, volumeRoot),
    },
    {
      operations: ['verification-command'],
      run: ({ input, signal, volumeRoot }) =>
        executeTaskImageVerification(input, signal, volumeRoot),
    },
    {
      operations: TASK_IMAGE_OBSERVER_OPERATIONS,
      run: ({ operation, input, signal, volumeRoot }) =>
        executeTaskImageObserver(operation, input, signal, volumeRoot),
    },
    {
      operations: ['system-workspace'],
      run: ({ input, volumeRoot }) => executeTaskImageSystemWorkspace(input, volumeRoot),
    },
    {
      operations: TASK_IMAGE_EXECUTION_OPERATIONS,
      run: ({ operation, input, signal, volumeRoot }) =>
        executeTaskImageExecutionOperation(operation, input, signal, volumeRoot),
    },
    {
      operations: TASK_IMAGE_DEVELOPMENT_OPERATIONS,
      run: ({ operation, input, volumeRoot }) =>
        executeTaskImageDevelopmentOperation(operation, input, volumeRoot),
    },
  ],
  // The workspace's own operations, and the refusal of a name nobody knows.
  otherwise: ({ operation, input, signal, volumeRoot }) =>
    executeTaskImageWorkspaceOperation(operation, input, signal, volumeRoot),
})

/** Runs one request of the control plane; the answer is the process's exit code. */
export function runWorkspaceTaskImageCommand(chunks: readonly string[]): Promise<number> {
  return runWorkspaceHelperCommand({
    chunks,
    environment: taskImageGitEnvironment,
    execute: executeWorkspaceTaskImageOperation,
  })
}
