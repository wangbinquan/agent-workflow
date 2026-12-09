// RFC-672 (RFC-294 S18 step 3, part two) — Integration's MCP resource kind, moved from `platform/mcp/tools.ts`
// (operations, presentation) and `platform/mcp/resourceSchemas.ts` (body schemas). The refs are the ones this module
// declares next to its scheduled-task routes (`../http/operationRefs`).

import { CreateScheduledTaskSchema, UpdateScheduledTaskSchema } from '@agent-workflow/shared'
import type { McpResourceKindDef } from '@/platform/mcp/tools'
import { SCHEDULED_TASK_OPERATION_REFS } from '../http/operationRefs'

export const SCHEDULED_TASK_MCP_RESOURCE_KIND = Object.freeze({
  kind: 'scheduled-tasks',
  operations: SCHEDULED_TASK_OPERATION_REFS,
  bodySchemas: { create: CreateScheduledTaskSchema, update: UpdateScheduledTaskSchema },
  presentation: {
    note:
      'Creating a schedule, or editing one in a way that arms a launch, additionally requires tasks:execute — ' +
      'a schedule is a launch with a delay.',
  },
} satisfies McpResourceKindDef)
