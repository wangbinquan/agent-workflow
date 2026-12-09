// RFC-672 (RFC-294 S18 step 3, part two) — Source Control's MCP tool, moved verbatim from `platform/mcp/tools.ts`.
// It binds the repository refs read this module declares next to its route (`../http/operationRefs`); the
// composition root keeps it beside `launch_task` in `tools/list` (`bootstrap/mcpToolContributions.ts`).

import { z } from 'zod'
import { defineMcpTool, mcpToolsByName, unwrap } from '@/platform/mcp/tools'
import { REPO_OPERATION_REFS } from '../http/operationRefs'

export const SOURCE_CONTROL_MCP_TOOLS = mcpToolsByName([
  defineMcpTool({
    // RFC-329 A3 — `launch_task` takes a `ref`, and until now nothing on this
    // channel could tell the model which refs exist, so it had to guess a branch
    // name. RFC-370 §10 V17: the REST route now names the repo by
    // `cachedRepoId` itself (a hosted deployment has no local mirror path to
    // hand out), so the tool is one hop; an unknown id is the route's own 404.
    name: 'list_repo_refs',
    title: 'List the branches and tags of an imported repo',
    description:
      'Branches and tags available in an imported repo mirror. `launch_task` takes one of these as ' +
      '`ref`; without this tool the only option is guessing a branch name. Takes the repo id from ' +
      'resource_read(kind="repos", method="list") — that list is also where the row itself lives, ' +
      'since repos have no single-repo read.',
    permissions: [],
    inputSchema: {
      cachedRepoId: z
        .string()
        .min(1)
        .describe('Repo id from resource_read(kind="repos", method="list")'),
    },
    audit: (args) => ({ kind: 'repo-refs', id: String(args.cachedRepoId) }),
    binding: 'direct',
    operations: { repoRefsList: REPO_OPERATION_REFS.repoRefsList },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.repoRefsList({
          query: { cachedRepoId: String(args.cachedRepoId) },
        }),
      ),
  }),
])
