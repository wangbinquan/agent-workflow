// RFC-672 (RFC-294 S18 step 3, part two) — the MCP tool surface, assembled from its owners.
//
// Each named tool and each resource kind is defined by the module whose routes it terminates
// (`modules/<owner>/inbound/mcp/`, binding the operation refs that owner declares next to its routes). This file
// is where they meet: it lists the 50 tools in the order `tools/list` has always shown them (owners interleave),
// lists the 11 kinds in their `resource_read` enum order, hands the two composite tools the other owners' operation
// refs (`launch_task` reads Resource Catalog's workflow; `list_pending_gates` reads Resource Catalog's pending
// workgroup rooms and Knowledge Evolution's fusions), and supplies the wording of the platform's four generic tools
// where it names the assembled kinds. The platform appends the generic tools (`assembleMcpToolSurface`).
// The daemon's HTTP composition builds the surface once per application (`composeProviderAppComposition`, handed to
// `createComposedApp` as `mcpTools`: src/server.ts takes nothing from bootstrap/), which mounts the transport with it
// and registers its catalog projection after the routes are mounted.
import { createCollaborationMcpTools } from '@/modules/collaboration/composition/mcp'
import { CAPABILITY_TEMPLATE_MCP_RESOURCE_KIND } from '@/modules/code-capability/composition/mcp'
import { DEVELOPMENT_AUTOMATION_MCP_TOOLS } from '@/modules/development-automation/composition/mcp'
import { SCHEDULED_TASK_MCP_RESOURCE_KIND } from '@/modules/integration/composition/mcp'
import {
  FUSION_OPERATION_REFS,
  KNOWLEDGE_EVOLUTION_MCP_TOOLS,
} from '@/modules/knowledge-evolution/composition/mcp'
import { MEMORY_MCP_RESOURCE_KIND } from '@/modules/memory/composition/mcp'
import {
  RESOURCE_CATALOG_MCP_RESOURCE_KINDS,
  RESOURCE_CATALOG_MCP_TOOLS,
  WORKFLOW_OPERATION_REFS,
  WORKGROUP_TASK_OPERATION_REFS,
} from '@/modules/resource-catalog/composition/mcp'
import {
  SOURCE_CONTROL_MCP_RESOURCE_KINDS,
  SOURCE_CONTROL_MCP_TOOLS,
} from '@/modules/source-control/composition/mcp'
import { createTaskExecutionMcpTools } from '@/modules/task-execution/composition/mcp'
import {
  assembleMcpToolSurface,
  type McpGenericToolWording,
  type McpToolSurface,
} from '@/platform/mcp/tools'

/** The generic tools' wording where it names the assembled kinds (or a permission point) by example. */
const GENERIC_TOOL_WORDING: McpGenericToolWording = Object.freeze({
  resourceRead: Object.freeze({
    description:
      'List or fetch a resource of any kind (agents, skills, mcps, plugins, workflows, workgroups, ' +
      'scheduled-tasks, repos, memory). Reads are available to every token, bounded by what the ' +
      'owning account can see.',
    method:
      'list = all visible (narrow it with `query`); get = one by id; ' +
      'facets = what there is to filter BY (memory: its tags with counts)',
    query:
      'Filters, passed straight through as the query string. Call describe_resource for the ' +
      'ones a kind accepts — memory takes scopeType / scopeId / status / search / tags ' +
      '(comma-separated) / tagMode (any|all). Unknown keys are refused by the route, not ignored.',
  }),
  resourceWrite: Object.freeze({
    force:
      'Delete only, and only where the kind supports it (repo-groups): proceed even though ' +
      'other resources still reference this one — detaching those references and disabling ' +
      'referencing scheduled tasks. Without it such a delete returns 409.',
  }),
  describeResource: Object.freeze({
    description:
      'Which operations a resource kind supports, which permission each needs, the JSON Schema of its ' +
      'create/update bodies, and any quirk in its shape (repos import in batches; memory updates are ' +
      'partial). Call this before a first create or update — the schemas include the revision fields ' +
      'whose absence makes an update fail.',
  }),
  describeCapabilities: Object.freeze({
    description:
      'The permissions this token holds and, just as usefully, the ones it does not — so a refusal can be ' +
      'explained to the user as "ask for workflows:create" rather than "it failed".',
  }),
})

export function composeMcpToolSurface(): McpToolSurface {
  const task = createTaskExecutionMcpTools({ workflowGet: WORKFLOW_OPERATION_REFS.get })
  const gates = createCollaborationMcpTools({
    pendingWorkgroups: WORKGROUP_TASK_OPERATION_REFS.workgroupPendingList,
    fusions: FUSION_OPERATION_REFS.fusionsList,
  })
  const repos = SOURCE_CONTROL_MCP_TOOLS
  const rooms = RESOURCE_CATALOG_MCP_TOOLS
  const fusions = KNOWLEDGE_EVOLUTION_MCP_TOOLS
  const development = DEVELOPMENT_AUTOMATION_MCP_TOOLS
  const catalogKinds = RESOURCE_CATALOG_MCP_RESOURCE_KINDS
  const repositoryKinds = SOURCE_CONTROL_MCP_RESOURCE_KINDS
  return assembleMcpToolSurface({
    tools: [
      // Task domain (D11 — named tools); `list_repo_refs` has always sat beside `launch_task`.
      task.launch_task,
      repos.list_repo_refs,
      task.get_task,
      task.list_tasks,
      task.list_task_children,
      task.watch_task,
      task.get_task_diff,
      task.list_node_runs,
      task.cancel_task,
      task.retry_node,
      task.resume_task,
      task.diagnose_task,
      task.list_task_alerts,
      task.repair_alert,
      task.list_repair_options,
      task.delete_task,
      // Human gates (D11 T18): clarify and the task question board …
      gates.list_pending_gates,
      gates.get_clarify_session,
      gates.answer_clarify,
      gates.list_task_questions,
      gates.raise_task_question,
      gates.confirm_task_question,
      gates.reassign_task_question,
      gates.stage_task_question,
      gates.dispatch_task_questions,
      gates.list_clarify_directives,
      gates.set_clarify_directive,
      gates.save_clarify_draft,
      // … the workgroup room …
      rooms.get_workgroup_room,
      rooms.post_workgroup_message,
      rooms.confirm_workgroup_step,
      rooms.confirm_workgroup_dynamic_workflow,
      rooms.save_workgroup_dynamic_workflow,
      rooms.deliver_workgroup_assignment,
      rooms.cancel_workgroup_assignment,
      // … the memory→skill fusion approval gate …
      fusions.list_fusions,
      fusions.get_fusion,
      fusions.approve_fusion,
      fusions.reject_fusion,
      fusions.cancel_fusion,
      // … and reviews.
      gates.list_reviews,
      gates.get_review,
      gates.get_review_document,
      gates.list_review_history,
      gates.add_review_comment,
      gates.update_review_comment,
      gates.delete_review_comment,
      gates.set_review_document_selection,
      development.review_graph_limitations,
      gates.submit_review,
    ],
    kinds: [
      catalogKinds.agents,
      catalogKinds.skills,
      catalogKinds.mcps,
      catalogKinds.plugins,
      catalogKinds.workflows,
      catalogKinds.workgroups,
      SCHEDULED_TASK_MCP_RESOURCE_KIND,
      repositoryKinds.repos,
      repositoryKinds['repo-groups'],
      CAPABILITY_TEMPLATE_MCP_RESOURCE_KIND,
      MEMORY_MCP_RESOURCE_KIND,
    ],
    wording: GENERIC_TOOL_WORDING,
  })
}
