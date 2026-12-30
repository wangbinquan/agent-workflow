// RFC-345: the closed Resource Catalog operation contracts. RFC-737 moved them here from the composition, where the
// other modules keep theirs too (`application/`).

import {
  AgentSchema,
  CreateAgentSchema,
  FileNodeSchema,
  McpLocalConfigSchema,
  McpLocalConfigWriteSchema,
  McpNameSchema,
  McpRemoteConfigSchema,
  OperationConfigHashSchema,
  CreatePluginSchema,
  DeletePluginSchema,
  PluginOperationRequestSchema,
  PluginOperationResourceSchema,
  PluginReinstallResultSchema,
  PluginUpdateCheckSchema,
  PluginUpgradeResultSchema,
  RenamePluginRequestSchema,
  RenameAgentRequestSchema,
  ResourceAclSchema,
  ResourceVisibilitySchema,
  SkillContentSchema,
  SkillSchema,
  SkillVersionContentSchema,
  SkillVersionDiffSchema,
  SkillVersionSchema,
  UpdatePluginRequestSchema,
  CopyWorkflowRequestSchema,
  SaveWorkflowReceiptSchema as SaveWorkflowCatalogReceiptSchema,
  WorkflowDetailSchema,
  WorkflowSchema,
  CopyWorkgroupRequestSchema,
  CreateWorkgroupSchema,
  RenameWorkgroupSchema,
  SaveWorkgroupReceiptSchema,
  UpdateWorkgroupSchema,
  WorkgroupSchema,
  WorkgroupDetailSchema,
  type Permission,
  type ResourceAcl,
} from '@agent-workflow/shared'
import { z } from 'zod'
import { utf16MaxLength, utf16MinLength } from '@agent-workflow/shared'
import type {
  McpOperationDescriptors,
  ResourcePackageOperationDescriptors,
} from '../public/operations'
import type { AgentOperationDescriptors } from './agents/operationContracts'
import type { WorkgroupOperationDescriptors } from './workgroups/operationContracts'
import type { PluginOperationDescriptors } from './plugins/operationContracts'
import type { SkillOperationDescriptors } from './skills/operationContracts'
import type { WorkflowOperationDescriptors } from './workflows/operationContracts'
import type { CommandContext, QueryContext } from '@/modules/identity-access/public/participants'
import { operationId } from '@/platform/operations/catalog'
import { zodOperationCodec } from '@/platform/operations/codecs'
import { defineCommandOperation, defineQueryOperation } from '@/platform/operations/definitions'
import type {
  CommandOperationDescriptor,
  QueryOperationDescriptor,
} from '@/platform/operations/contracts'
import type {
  CreateMcpCatalogInput,
  DeleteMcpCatalogInput,
  DeleteMcpCatalogReceipt,
  GetResourceAclCatalogInput,
  RenameMcpCatalogInput,
  UpdateMcpCatalogInput,
  UpdateResourceAclCatalogInput,
} from '../public/types'
import type {
  CopyWorkgroupCatalogInput,
  CreateWorkgroupCatalogInput,
  DeleteWorkgroupCatalogInput,
  DeleteWorkgroupCatalogReceipt,
  RenameWorkgroupCatalogInput,
  UpdateWorkgroupCatalogInput,
  UpdateWorkgroupCatalogReceipt,
} from './workgroups/operationContracts'
import type {
  CreateAgentCatalogInput,
  DeleteAgentCatalogInput,
  DeleteAgentCatalogReceipt,
  RenameAgentCatalogInput,
  UpdateAgentCatalogInput,
} from './agents/operationContracts'
import type {
  CheckPluginUpdateCatalogInput,
  CheckPluginUpdateCatalogReceipt,
  CreatePluginCatalogInput,
  DeletePluginCatalogInput,
  DeletePluginCatalogReceipt,
  ReinstallPluginCatalogInput,
  ReinstallPluginCatalogReceipt,
  RenamePluginCatalogInput,
  UpdatePluginCatalogInput,
  UpgradePluginCatalogInput,
  UpgradePluginCatalogReceipt,
} from './plugins/operationContracts'
import type {
  CreateSkillCatalogInput,
  DeleteSkillCatalogInput,
  DeleteSkillCatalogReceipt,
  SaveSkillCatalogInput,
} from './skills/operationContracts'
import type {
  CopyWorkflowCatalogInput,
  CreateWorkflowCatalogInput,
  DeleteWorkflowCatalogInput,
  DeleteWorkflowCatalogReceipt,
  UpdateWorkflowCatalogInput,
  UpdateWorkflowCatalogReceipt,
} from './workflows/operationContracts'
import type { SkillFileCommands, SkillVersionCommands } from './skills/operationContracts'
import type {
  AgentOperationContext,
  McpOperationContext,
  PluginOperationContext,
  SkillOperationContext,
  WorkflowOperationContext,
  WorkgroupOperationContext,
} from '../public/participants'
import type {
  AgentQueries,
  McpQueries,
  PluginQueries,
  SkillFileQueries,
  SkillQueries,
  SkillVersionQueries,
  WorkflowQueries,
  WorkgroupQueries,
} from '../public/queries'
import type {
  AgentCatalogResource,
  DiffSkillVersionsCatalogInput,
  GetMcpCatalogInput,
  GetAgentCatalogInput,
  GetPluginCatalogInput,
  GetSkillContentCatalogInput,
  GetSkillVersionContentCatalogInput,
  McpCatalogResource,
  PluginCatalogResource,
  GetWorkgroupCatalogInput,
  WorkgroupCatalogDetail,
  GetSkillCatalogInput,
  SkillCatalogContent,
  SkillCatalogResource,
  GetWorkflowCatalogInput,
  WorkflowCatalogDetail,
  ApplyResourcePackage,
  ExportResourcePackage,
  InspectResourcePackage,
  ListSkillFilesCatalogInput,
  ListSkillVersionsCatalogInput,
  ReadSkillFileCatalogInput,
} from '../public/types'
import type {
  DeleteSkillFileCatalogInput,
  RestoreSkillVersionCatalogInput,
  WriteSkillFileCatalogInput,
} from './skills/operationContracts'

interface AgentCommands {
  create(
    authority: AgentOperationContext,
    input: CreateAgentCatalogInput,
  ): Promise<AgentCatalogResource>
  update(
    authority: AgentOperationContext,
    input: UpdateAgentCatalogInput,
  ): Promise<AgentCatalogResource>
  delete(
    authority: AgentOperationContext,
    input: DeleteAgentCatalogInput,
  ): Promise<DeleteAgentCatalogReceipt>
  rename(
    authority: AgentOperationContext,
    input: RenameAgentCatalogInput,
  ): Promise<AgentCatalogResource>
}

interface SkillCommands {
  create(
    authority: SkillOperationContext,
    input: CreateSkillCatalogInput,
  ): Promise<SkillCatalogResource>
  save(authority: SkillOperationContext, input: SaveSkillCatalogInput): Promise<SkillCatalogContent>
  delete(
    authority: SkillOperationContext,
    input: DeleteSkillCatalogInput,
  ): Promise<DeleteSkillCatalogReceipt>
}

interface McpCommands {
  create(authority: McpOperationContext, input: CreateMcpCatalogInput): Promise<McpCatalogResource>
  update(authority: McpOperationContext, input: UpdateMcpCatalogInput): Promise<McpCatalogResource>
  delete(
    authority: McpOperationContext,
    input: DeleteMcpCatalogInput,
  ): Promise<DeleteMcpCatalogReceipt>
  rename(authority: McpOperationContext, input: RenameMcpCatalogInput): Promise<McpCatalogResource>
}

interface PluginCommands {
  create(
    authority: PluginOperationContext,
    input: CreatePluginCatalogInput,
  ): Promise<PluginCatalogResource>
  update(
    authority: PluginOperationContext,
    input: UpdatePluginCatalogInput,
  ): Promise<PluginCatalogResource>
  delete(
    authority: PluginOperationContext,
    input: DeletePluginCatalogInput,
  ): Promise<DeletePluginCatalogReceipt>
  rename(
    authority: PluginOperationContext,
    input: RenamePluginCatalogInput,
  ): Promise<PluginCatalogResource>
}

interface PluginUpdateCommands {
  checkUpdate(
    authority: PluginOperationContext,
    input: CheckPluginUpdateCatalogInput,
  ): Promise<CheckPluginUpdateCatalogReceipt>
  upgrade(
    authority: PluginOperationContext,
    input: UpgradePluginCatalogInput,
  ): Promise<UpgradePluginCatalogReceipt>
  reinstall(
    authority: PluginOperationContext,
    input: ReinstallPluginCatalogInput,
  ): Promise<ReinstallPluginCatalogReceipt>
}

interface WorkflowCommands {
  create(
    authority: WorkflowOperationContext,
    input: CreateWorkflowCatalogInput,
  ): Promise<WorkflowCatalogDetail>
  copy(
    authority: WorkflowOperationContext,
    input: CopyWorkflowCatalogInput,
  ): Promise<WorkflowCatalogDetail>
  update(
    authority: WorkflowOperationContext,
    input: UpdateWorkflowCatalogInput,
  ): Promise<UpdateWorkflowCatalogReceipt>
  delete(
    authority: WorkflowOperationContext,
    input: DeleteWorkflowCatalogInput,
  ): Promise<DeleteWorkflowCatalogReceipt>
}

interface WorkgroupCommands {
  create(
    authority: WorkgroupOperationContext,
    input: CreateWorkgroupCatalogInput,
  ): Promise<WorkgroupCatalogDetail>
  copy(
    authority: WorkgroupOperationContext,
    input: CopyWorkgroupCatalogInput,
  ): Promise<WorkgroupCatalogDetail>
  update(
    authority: WorkgroupOperationContext,
    input: UpdateWorkgroupCatalogInput,
  ): Promise<UpdateWorkgroupCatalogReceipt>
  delete(
    authority: WorkgroupOperationContext,
    input: DeleteWorkgroupCatalogInput,
  ): Promise<DeleteWorkgroupCatalogReceipt>
  rename(
    authority: WorkgroupOperationContext,
    input: RenameWorkgroupCatalogInput,
  ): Promise<UpdateWorkgroupCatalogReceipt>
}

interface ResourcePackagePreviewReceipt {
  readonly previewId: string
}

interface GetResourcePackagePreview {
  readonly previewId: string
}

interface ResourcePackagePreviewView {
  readonly previewId: string
  readonly document: string
}

interface ResourcePackageApplyReceipt {
  readonly receiptId: string
}

interface GetResourcePackageApplyReceipt {
  readonly receiptId: string
}

interface ResourcePackageApplyReceiptView {
  readonly receiptId: string
  readonly document: string
}

interface ResourcePackageExportReceipt {
  readonly packageId: string
  readonly filename: string
}

const AGENT_PUBLIC_ERRORS = Object.freeze([
  'not-found',
  'forbidden',
  'validation-failed',
  'conflict',
  'resource-operation-stale',
  'internal-error',
] as const)

const jsonBodySubmissionSchema = z
  .object({ kind: z.literal('json-body'), body: z.string() })
  .strict()

interface ResourceAclCommands<Context> {
  update(authority: Context, input: UpdateResourceAclCatalogInput): Promise<ResourceAcl>
}

interface ResourceAclQueries<Context> {
  get(authority: Context, input: GetResourceAclCatalogInput): Promise<ResourceAcl>
}

interface ResourceAclOperationApplication<Context> {
  readonly commands: ResourceAclCommands<Context>
  readonly queries: ResourceAclQueries<Context>
}

interface ResourceAclOperationDescriptors<Context> {
  readonly getAcl: QueryOperationDescriptor<GetResourceAclCatalogInput, ResourceAcl, Context>
  readonly updateAcl: CommandOperationDescriptor<
    UpdateResourceAclCatalogInput,
    ResourceAcl,
    Context
  >
}

const RESOURCE_ACL_PUBLIC_ERRORS = Object.freeze([
  'not-found',
  'forbidden',
  'validation-failed',
  'conflict',
  'internal-error',
] as const)
const getResourceAclInputSchema = z.object({ id: z.string().min(1) }).strict()
const updateResourceAclInputSchema = z
  .object({ id: z.string().min(1), submission: jsonBodySubmissionSchema })
  .strict()

function createResourceAclOperationDescriptors<Context>(input: {
  readonly getId: string
  readonly updateId: string
  readonly noun: string
  readonly readPermission: Permission
  readonly updatePermission: Permission
  readonly application: ResourceAclOperationApplication<Context>
}): ResourceAclOperationDescriptors<Context> {
  return Object.freeze({
    getAcl: defineQueryOperation({
      id: input.getId,
      summary: `Read the ACL of one ${input.noun}`,
      permissions: [input.readPermission],
      publicErrors: RESOURCE_ACL_PUBLIC_ERRORS,
      inputSchema: getResourceAclInputSchema,
      outputSchema: ResourceAclSchema,
      invoke: (authority: Context, operationInput: GetResourceAclCatalogInput) =>
        input.application.queries.get(authority, operationInput),
    }),
    updateAcl: defineCommandOperation({
      id: input.updateId,
      summary: `Replace the ACL of one ${input.noun}`,
      permissions: [input.updatePermission],
      publicErrors: RESOURCE_ACL_PUBLIC_ERRORS,
      inputSchema: updateResourceAclInputSchema,
      outputSchema: ResourceAclSchema,
      invoke: (authority: Context, operationInput: UpdateResourceAclCatalogInput) =>
        input.application.commands.update(authority, operationInput),
    }),
  })
}

const emptyAgentInputSchema = z.object({}).strict()
const getAgentInputSchema = z.object({ id: z.string().min(1) }).strict()
const updateAgentInputSchema = z
  .object({ id: z.string().min(1), submission: jsonBodySubmissionSchema })
  .strict()
const deleteAgentInputSchema = z
  .object({ id: z.string().min(1), submission: jsonBodySubmissionSchema })
  .strict()
const renameAgentInputSchema = z
  .object({ id: z.string().min(1), rename: RenameAgentRequestSchema })
  .strict()
// Historical rows and source-backed fixtures predate the lowercase-only authoring
// rule and may contain an uppercase ULID suffix in `name`. Keep create/update/
// rename inputs on the strict shared schemas, while preserving the established
// response contract for already-persisted resources.
const agentCatalogResourceSchema = AgentSchema.extend({
  name: z.string().min(1).check(utf16MaxLength(128)),
})
const deleteAgentReceiptSchema = z.object({ deleted: agentCatalogResourceSchema }).strict()

export function createAgentOperationDescriptors(
  commands: AgentCommands,
  queries: AgentQueries,
  acl: ResourceAclOperationApplication<AgentOperationContext>,
): AgentOperationDescriptors {
  const aclOperations = createResourceAclOperationDescriptors({
    getId: 'agent-catalog.get-agent-acl.v1',
    updateId: 'agent-catalog.update-agent-acl.v1',
    noun: 'agent',
    readPermission: 'agents:read',
    updatePermission: 'agents:update',
    application: acl,
  })
  return Object.freeze({
    ...aclOperations,
    list: defineQueryOperation({
      id: 'agent-catalog.list-agents.v1',
      summary: 'List agents visible to the caller',
      permissions: ['agents:read'],
      publicErrors: AGENT_PUBLIC_ERRORS,
      inputSchema: emptyAgentInputSchema,
      outputSchema: z.array(agentCatalogResourceSchema),
      invoke: async (authority: AgentOperationContext) => [...(await queries.list(authority))],
    }),
    get: defineQueryOperation({
      id: 'agent-catalog.get-agent.v1',
      summary: 'Get one agent',
      permissions: ['agents:read'],
      publicErrors: AGENT_PUBLIC_ERRORS,
      inputSchema: getAgentInputSchema,
      outputSchema: agentCatalogResourceSchema.nullable(),
      invoke: (authority: AgentOperationContext, input: GetAgentCatalogInput) =>
        queries.get(authority, input),
    }),
    create: defineCommandOperation({
      id: 'agent-catalog.create-agent.v1',
      summary: 'Create an agent',
      permissions: ['agents:create'],
      publicErrors: AGENT_PUBLIC_ERRORS,
      inputSchema: CreateAgentSchema,
      outputSchema: agentCatalogResourceSchema,
      invoke: (authority: AgentOperationContext, input: CreateAgentCatalogInput) =>
        commands.create(authority, input),
    }),
    update: defineCommandOperation({
      id: 'agent-catalog.update-agent.v1',
      summary: 'Replace an agent',
      permissions: ['agents:update'],
      publicErrors: AGENT_PUBLIC_ERRORS,
      inputSchema: updateAgentInputSchema,
      outputSchema: agentCatalogResourceSchema,
      invoke: (authority: AgentOperationContext, input: UpdateAgentCatalogInput) =>
        commands.update(authority, input),
    }),
    delete: defineCommandOperation({
      id: 'agent-catalog.delete-agent.v1',
      summary: 'Delete an agent',
      permissions: ['agents:delete'],
      publicErrors: AGENT_PUBLIC_ERRORS,
      inputSchema: deleteAgentInputSchema,
      outputSchema: deleteAgentReceiptSchema,
      invoke: (authority: AgentOperationContext, input: DeleteAgentCatalogInput) =>
        commands.delete(authority, input),
    }),
    rename: defineCommandOperation({
      id: 'agent-catalog.rename-agent.v1',
      summary: 'Rename an agent',
      permissions: ['agents:update'],
      publicErrors: AGENT_PUBLIC_ERRORS,
      inputSchema: renameAgentInputSchema,
      outputSchema: agentCatalogResourceSchema,
      invoke: (authority: AgentOperationContext, input: RenameAgentCatalogInput) =>
        commands.rename(authority, input),
    }),
  })
}

const SKILL_PUBLIC_ERRORS = Object.freeze([
  'not-found',
  'forbidden',
  'validation-failed',
  'conflict',
  'resource-operation-stale',
  'internal-error',
] as const)

const emptySkillInputSchema = z.object({}).strict()
const getSkillInputSchema = z.object({ id: z.string().min(1) }).strict()
const saveSkillInputSchema = z
  .object({ id: z.string().min(1), submission: jsonBodySubmissionSchema })
  .strict()
const deleteSkillInputSchema = z
  .object({ id: z.string().min(1), submission: jsonBodySubmissionSchema })
  .strict()
const deleteSkillReceiptSchema = z.object({ deleted: SkillSchema }).strict()
const skillIdInputSchema = z.object({ id: z.string().min(1) }).strict()
const skillFileInputSchema = z.object({ id: z.string().min(1), path: z.string() }).strict()
const writeSkillFileInputSchema = z
  .object({
    id: z.string().min(1),
    path: z.string(),
    submission: jsonBodySubmissionSchema,
  })
  .strict()
const deleteSkillFileInputSchema = z
  .object({
    id: z.string().min(1),
    path: z.string(),
    expectedToken: z.string().optional(),
    submission: jsonBodySubmissionSchema,
  })
  .strict()
const diffSkillVersionsInputSchema = z
  .object({ id: z.string().min(1), from: z.string(), to: z.string() })
  .strict()
const getSkillVersionContentInputSchema = z
  .object({ id: z.string().min(1), version: z.string() })
  .strict()
const restoreSkillVersionInputSchema = z
  .object({
    id: z.string().min(1),
    version: z.string(),
    submission: jsonBodySubmissionSchema,
  })
  .strict()
const readSkillFileReceiptSchema = z.object({ path: z.string(), content: z.string() }).strict()
const writeSkillFileReceiptSchema = z
  .object({ ok: z.literal(true), path: z.string(), token: z.string().nullable() })
  .strict()
const deleteSkillFileReceiptSchema = z
  .object({
    deleted: z.object({ skillId: z.string(), name: z.string(), path: z.string() }).strict(),
    token: z.string().nullable(),
  })
  .strict()
const restoreSkillVersionReceiptSchema = z
  .object({
    version: SkillVersionSchema,
    unfusedMemoryIds: z.array(z.string()),
    token: z.string().nullable(),
  })
  .strict()

export function createSkillOperationDescriptors(
  commands: SkillCommands,
  queries: SkillQueries,
  fileCommands: SkillFileCommands,
  fileQueries: SkillFileQueries,
  versionCommands: SkillVersionCommands,
  versionQueries: SkillVersionQueries,
  acl: ResourceAclOperationApplication<SkillOperationContext>,
): SkillOperationDescriptors {
  const aclOperations = createResourceAclOperationDescriptors({
    getId: 'skill-catalog.get-skill-acl.v1',
    updateId: 'skill-catalog.update-skill-acl.v1',
    noun: 'skill',
    readPermission: 'skills:read',
    updatePermission: 'skills:update',
    application: acl,
  })
  return Object.freeze({
    ...aclOperations,
    list: defineQueryOperation({
      id: 'skill-catalog.list-skills.v1',
      summary: 'List skills visible to the caller',
      permissions: ['skills:read'],
      publicErrors: SKILL_PUBLIC_ERRORS,
      inputSchema: emptySkillInputSchema,
      outputSchema: z.array(SkillSchema),
      invoke: async (authority: SkillOperationContext) => [...(await queries.list(authority))],
    }),
    get: defineQueryOperation({
      id: 'skill-catalog.get-skill.v1',
      summary: 'Get one skill',
      permissions: ['skills:read'],
      publicErrors: SKILL_PUBLIC_ERRORS,
      inputSchema: getSkillInputSchema,
      outputSchema: SkillSchema.nullable(),
      invoke: (authority: SkillOperationContext, input: GetSkillCatalogInput) =>
        queries.get(authority, input),
    }),
    create: defineCommandOperation({
      id: 'skill-catalog.create-skill.v1',
      summary: 'Create a skill',
      permissions: ['skills:create'],
      publicErrors: SKILL_PUBLIC_ERRORS,
      inputSchema: z.object({ submission: jsonBodySubmissionSchema }).strict(),
      outputSchema: SkillSchema,
      invoke: (authority: SkillOperationContext, input: CreateSkillCatalogInput) =>
        commands.create(authority, input),
    }),
    save: defineCommandOperation({
      id: 'skill-catalog.save-skill.v1',
      summary: 'Save skill metadata and content',
      permissions: ['skills:update'],
      publicErrors: SKILL_PUBLIC_ERRORS,
      inputSchema: saveSkillInputSchema,
      outputSchema: SkillContentSchema,
      invoke: (authority: SkillOperationContext, input: SaveSkillCatalogInput) =>
        commands.save(authority, input),
    }),
    delete: defineCommandOperation({
      id: 'skill-catalog.delete-skill.v1',
      summary: 'Delete a skill',
      permissions: ['skills:delete'],
      publicErrors: SKILL_PUBLIC_ERRORS,
      inputSchema: deleteSkillInputSchema,
      outputSchema: deleteSkillReceiptSchema,
      invoke: (authority: SkillOperationContext, input: DeleteSkillCatalogInput) =>
        commands.delete(authority, input),
    }),
    content: defineQueryOperation({
      id: 'skill-catalog.get-skill-content.v1',
      summary: 'Read SKILL.md',
      permissions: ['skills:read'],
      publicErrors: SKILL_PUBLIC_ERRORS,
      inputSchema: skillIdInputSchema,
      outputSchema: SkillContentSchema,
      invoke: (authority: SkillOperationContext, input: GetSkillContentCatalogInput) =>
        queries.content(authority, input),
    }),
    listFiles: defineQueryOperation({
      id: 'skill-catalog.list-skill-files.v1',
      summary: 'List skill files',
      permissions: ['skills:read'],
      publicErrors: SKILL_PUBLIC_ERRORS,
      inputSchema: skillIdInputSchema,
      outputSchema: z.array(FileNodeSchema),
      invoke: async (authority: SkillOperationContext, input: ListSkillFilesCatalogInput) => [
        ...(await fileQueries.list(authority, input)),
      ],
    }),
    readFile: defineQueryOperation({
      id: 'skill-catalog.read-skill-file.v1',
      summary: 'Read one skill file',
      permissions: ['skills:read'],
      publicErrors: SKILL_PUBLIC_ERRORS,
      inputSchema: skillFileInputSchema,
      outputSchema: readSkillFileReceiptSchema,
      invoke: (authority: SkillOperationContext, input: ReadSkillFileCatalogInput) =>
        fileQueries.read(authority, input),
    }),
    writeFile: defineCommandOperation({
      id: 'skill-catalog.write-skill-file.v1',
      summary: 'Write one skill file',
      permissions: ['skills:update'],
      publicErrors: SKILL_PUBLIC_ERRORS,
      inputSchema: writeSkillFileInputSchema,
      outputSchema: writeSkillFileReceiptSchema,
      invoke: (authority: SkillOperationContext, input: WriteSkillFileCatalogInput) =>
        fileCommands.write(authority, input),
    }),
    deleteFile: defineCommandOperation({
      id: 'skill-catalog.delete-skill-file.v1',
      summary: 'Delete one skill file',
      permissions: ['skills:delete'],
      publicErrors: SKILL_PUBLIC_ERRORS,
      inputSchema: deleteSkillFileInputSchema,
      outputSchema: deleteSkillFileReceiptSchema,
      invoke: (authority: SkillOperationContext, input: DeleteSkillFileCatalogInput) =>
        fileCommands.delete(authority, input),
    }),
    listVersions: defineQueryOperation({
      id: 'skill-catalog.list-skill-versions.v1',
      summary: 'List skill versions',
      permissions: ['skills:read'],
      publicErrors: SKILL_PUBLIC_ERRORS,
      inputSchema: skillIdInputSchema,
      outputSchema: z.array(SkillVersionSchema),
      invoke: async (authority: SkillOperationContext, input: ListSkillVersionsCatalogInput) => [
        ...(await versionQueries.list(authority, input)),
      ],
    }),
    diffVersions: defineQueryOperation({
      id: 'skill-catalog.diff-skill-versions.v1',
      summary: 'Diff two skill versions',
      permissions: ['skills:read'],
      publicErrors: SKILL_PUBLIC_ERRORS,
      inputSchema: diffSkillVersionsInputSchema,
      outputSchema: SkillVersionDiffSchema,
      invoke: (authority: SkillOperationContext, input: DiffSkillVersionsCatalogInput) =>
        versionQueries.diff(authority, input),
    }),
    getVersionContent: defineQueryOperation({
      id: 'skill-catalog.get-skill-version-content.v1',
      summary: 'Read one skill version',
      permissions: ['skills:read'],
      publicErrors: SKILL_PUBLIC_ERRORS,
      inputSchema: getSkillVersionContentInputSchema,
      outputSchema: SkillVersionContentSchema,
      invoke: (authority: SkillOperationContext, input: GetSkillVersionContentCatalogInput) =>
        versionQueries.content(authority, input),
    }),
    restoreVersion: defineCommandOperation({
      id: 'skill-catalog.restore-skill-version.v1',
      summary: 'Restore a skill version',
      permissions: ['skills:update'],
      publicErrors: SKILL_PUBLIC_ERRORS,
      inputSchema: restoreSkillVersionInputSchema,
      outputSchema: restoreSkillVersionReceiptSchema,
      invoke: async (authority: SkillOperationContext, input: RestoreSkillVersionCatalogInput) => {
        const receipt = await versionCommands.restore(authority, input)
        return Object.freeze({
          ...receipt,
          unfusedMemoryIds: [...receipt.unfusedMemoryIds],
        })
      },
    }),
  })
}

const MCP_PUBLIC_ERRORS = Object.freeze([
  'not-found',
  'forbidden',
  'validation-failed',
  'conflict',
  'resource-operation-stale',
  'internal-error',
] as const)

const emptyMcpInputSchema = z.object({}).strict()
const getMcpInputSchema = z.object({ id: z.string().min(1) }).strict()
const exactCreateMcpSchema = z.discriminatedUnion('type', [
  z
    .object({
      name: McpNameSchema,
      description: z.string().default(''),
      type: z.literal('local'),
      config: McpLocalConfigWriteSchema,
      enabled: z.boolean().default(true),
    })
    .strict(),
  z
    .object({
      name: McpNameSchema,
      description: z.string().default(''),
      type: z.literal('remote'),
      config: McpRemoteConfigSchema,
      enabled: z.boolean().default(true),
    })
    .strict(),
])
const exactUpdateMcpSchema = z.union([
  z
    .object({
      description: z.string().optional(),
      type: z.literal('local').optional(),
      config: McpLocalConfigWriteSchema.optional(),
      enabled: z.boolean().optional(),
      expectedConfigHash: OperationConfigHashSchema,
    })
    .strict(),
  z
    .object({
      description: z.string().optional(),
      type: z.literal('remote').optional(),
      config: McpRemoteConfigSchema.optional(),
      enabled: z.boolean().optional(),
      expectedConfigHash: OperationConfigHashSchema,
    })
    .strict(),
])
const updateMcpInputSchema = z
  .object({ id: z.string().min(1), update: exactUpdateMcpSchema })
  .strict()
const deleteMcpInputSchema = z
  .object({
    id: z.string().min(1),
    deletion: z
      .object({
        confirm: z.string().optional(),
        expectedConfigHash: OperationConfigHashSchema,
      })
      .strict(),
  })
  .strict()
const renameMcpInputSchema = z
  .object({
    id: z.string().min(1),
    rename: z
      .object({
        newName: McpNameSchema,
        expectedConfigHash: OperationConfigHashSchema,
      })
      .strict(),
  })
  .strict()

const mcpResourceBase = {
  id: z.string(),
  name: McpNameSchema,
  description: z.string(),
  ownerUserId: z.string().nullable().optional(),
  visibility: ResourceVisibilitySchema.optional(),
  aclRevision: z.number().int().nonnegative().optional(),
  enabled: z.boolean(),
  schemaVersion: z.number().int(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  operationConfigHash: OperationConfigHashSchema,
} as const
const exactMcpResourceSchema = z.discriminatedUnion('type', [
  z.object({ ...mcpResourceBase, type: z.literal('local'), config: McpLocalConfigSchema }).strict(),
  z
    .object({ ...mcpResourceBase, type: z.literal('remote'), config: McpRemoteConfigSchema })
    .strict(),
])
const deleteMcpReceiptSchema = z.object({ deleted: exactMcpResourceSchema }).strict()

export function createMcpOperationDescriptors(
  commands: McpCommands,
  queries: McpQueries,
  acl: ResourceAclOperationApplication<McpOperationContext>,
): McpOperationDescriptors {
  const aclOperations = createResourceAclOperationDescriptors({
    getId: 'mcp-catalog.get-mcp-acl.v1',
    updateId: 'mcp-catalog.update-mcp-acl.v1',
    noun: 'mcp',
    readPermission: 'mcps:read',
    updatePermission: 'mcps:update',
    application: acl,
  })
  return Object.freeze({
    ...aclOperations,
    list: defineQueryOperation({
      id: 'mcp-catalog.list-mcps.v1',
      summary: 'List MCP servers visible to the caller',
      permissions: ['mcps:read'],
      publicErrors: MCP_PUBLIC_ERRORS,
      inputSchema: emptyMcpInputSchema,
      outputSchema: z.array(exactMcpResourceSchema),
      invoke: async (authority: McpOperationContext) => [...(await queries.list(authority))],
    }),
    get: defineQueryOperation({
      id: 'mcp-catalog.get-mcp.v1',
      summary: 'Get one MCP server',
      permissions: ['mcps:read'],
      publicErrors: MCP_PUBLIC_ERRORS,
      inputSchema: getMcpInputSchema,
      outputSchema: exactMcpResourceSchema.nullable(),
      invoke: (authority: McpOperationContext, input: GetMcpCatalogInput) =>
        queries.get(authority, input),
    }),
    create: defineCommandOperation({
      id: 'mcp-catalog.create-mcp.v1',
      summary: 'Create an MCP server',
      permissions: ['mcps:create'],
      publicErrors: MCP_PUBLIC_ERRORS,
      inputSchema: exactCreateMcpSchema,
      outputSchema: exactMcpResourceSchema,
      invoke: (authority: McpOperationContext, input: CreateMcpCatalogInput) =>
        commands.create(authority, input),
    }),
    update: defineCommandOperation({
      id: 'mcp-catalog.update-mcp.v1',
      summary: 'Replace an MCP server',
      permissions: ['mcps:update'],
      publicErrors: MCP_PUBLIC_ERRORS,
      inputSchema: updateMcpInputSchema,
      outputSchema: exactMcpResourceSchema,
      invoke: (authority: McpOperationContext, input: UpdateMcpCatalogInput) =>
        commands.update(authority, input),
    }),
    delete: defineCommandOperation({
      id: 'mcp-catalog.delete-mcp.v1',
      summary: 'Delete an MCP server',
      permissions: ['mcps:delete'],
      publicErrors: MCP_PUBLIC_ERRORS,
      inputSchema: deleteMcpInputSchema,
      outputSchema: deleteMcpReceiptSchema,
      invoke: (authority: McpOperationContext, input: DeleteMcpCatalogInput) =>
        commands.delete(authority, input),
    }),
    rename: defineCommandOperation({
      id: 'mcp-catalog.rename-mcp.v1',
      summary: 'Rename an MCP server',
      permissions: ['mcps:update'],
      publicErrors: MCP_PUBLIC_ERRORS,
      inputSchema: renameMcpInputSchema,
      outputSchema: exactMcpResourceSchema,
      invoke: (authority: McpOperationContext, input: RenameMcpCatalogInput) =>
        commands.rename(authority, input),
    }),
  })
}

const PLUGIN_PUBLIC_ERRORS = Object.freeze([
  'not-found',
  'forbidden',
  'validation-failed',
  'conflict',
  'resource-operation-stale',
  // RFC-370 M0: a CrewStation-hosted deployment refuses installs (503) until M2.
  'unavailable',
  'internal-error',
] as const)

const emptyPluginInputSchema = z.object({}).strict()
const getPluginInputSchema = z.object({ id: z.string().min(1) }).strict()
const updatePluginInputSchema = z
  .object({ id: z.string().min(1), update: UpdatePluginRequestSchema })
  .strict()
const deletePluginInputSchema = z
  .object({ id: z.string().min(1), deletion: DeletePluginSchema })
  .strict()
const renamePluginInputSchema = z
  .object({ id: z.string().min(1), rename: RenamePluginRequestSchema })
  .strict()
const checkPluginUpdateInputSchema = z
  .object({ id: z.string().min(1), operation: PluginOperationRequestSchema })
  .strict()
const upgradePluginInputSchema = z
  .object({ id: z.string().min(1), operation: PluginOperationRequestSchema })
  .strict()
const reinstallPluginInputSchema = z
  .object({ id: z.string().min(1), operation: PluginOperationRequestSchema })
  .strict()
const deletePluginReceiptSchema = z.object({ deleted: PluginOperationResourceSchema }).strict()

export function createPluginOperationDescriptors(
  commands: PluginCommands,
  updateCommands: PluginUpdateCommands,
  queries: PluginQueries,
  acl: ResourceAclOperationApplication<PluginOperationContext>,
): PluginOperationDescriptors {
  const aclOperations = createResourceAclOperationDescriptors({
    getId: 'plugin-catalog.get-plugin-acl.v1',
    updateId: 'plugin-catalog.update-plugin-acl.v1',
    noun: 'plugin',
    readPermission: 'plugins:read',
    updatePermission: 'plugins:update',
    application: acl,
  })
  return Object.freeze({
    ...aclOperations,
    list: defineQueryOperation({
      id: 'plugin-catalog.list-plugins.v1',
      summary: 'List plugins visible to the caller',
      permissions: ['plugins:read'],
      publicErrors: PLUGIN_PUBLIC_ERRORS,
      inputSchema: emptyPluginInputSchema,
      outputSchema: z.array(PluginOperationResourceSchema),
      invoke: async (authority: PluginOperationContext) => [...(await queries.list(authority))],
    }),
    get: defineQueryOperation({
      id: 'plugin-catalog.get-plugin.v1',
      summary: 'Get one plugin',
      permissions: ['plugins:read'],
      publicErrors: PLUGIN_PUBLIC_ERRORS,
      inputSchema: getPluginInputSchema,
      outputSchema: PluginOperationResourceSchema.nullable(),
      invoke: (authority: PluginOperationContext, input: GetPluginCatalogInput) =>
        queries.get(authority, input),
    }),
    create: defineCommandOperation({
      id: 'plugin-catalog.create-plugin.v1',
      summary: 'Install a plugin',
      permissions: ['plugins:create'],
      publicErrors: PLUGIN_PUBLIC_ERRORS,
      inputSchema: CreatePluginSchema,
      outputSchema: PluginOperationResourceSchema,
      invoke: (authority: PluginOperationContext, input: CreatePluginCatalogInput) =>
        commands.create(authority, input),
    }),
    update: defineCommandOperation({
      id: 'plugin-catalog.update-plugin.v1',
      summary: 'Replace a plugin',
      permissions: ['plugins:update'],
      publicErrors: PLUGIN_PUBLIC_ERRORS,
      inputSchema: updatePluginInputSchema,
      outputSchema: PluginOperationResourceSchema,
      invoke: (authority: PluginOperationContext, input: UpdatePluginCatalogInput) =>
        commands.update(authority, input),
    }),
    delete: defineCommandOperation({
      id: 'plugin-catalog.delete-plugin.v1',
      summary: 'Delete a plugin',
      permissions: ['plugins:delete'],
      publicErrors: PLUGIN_PUBLIC_ERRORS,
      inputSchema: deletePluginInputSchema,
      outputSchema: deletePluginReceiptSchema,
      invoke: (authority: PluginOperationContext, input: DeletePluginCatalogInput) =>
        commands.delete(authority, input),
    }),
    rename: defineCommandOperation({
      id: 'plugin-catalog.rename-plugin.v1',
      summary: 'Rename a plugin',
      permissions: ['plugins:update'],
      publicErrors: PLUGIN_PUBLIC_ERRORS,
      inputSchema: renamePluginInputSchema,
      outputSchema: PluginOperationResourceSchema,
      invoke: (authority: PluginOperationContext, input: RenamePluginCatalogInput) =>
        commands.rename(authority, input),
    }),
    checkUpdate: defineCommandOperation({
      id: 'plugin-catalog.check-plugin-update.v1',
      summary: 'Check a plugin for an upstream update',
      permissions: ['plugins:execute'],
      publicErrors: PLUGIN_PUBLIC_ERRORS,
      inputSchema: checkPluginUpdateInputSchema,
      outputSchema: PluginUpdateCheckSchema,
      invoke: (authority: PluginOperationContext, input: CheckPluginUpdateCatalogInput) =>
        updateCommands.checkUpdate(authority, input),
    }),
    upgrade: defineCommandOperation({
      id: 'plugin-catalog.upgrade-plugin.v1',
      summary: 'Upgrade a plugin to the latest upstream version',
      permissions: ['plugins:update'],
      publicErrors: PLUGIN_PUBLIC_ERRORS,
      inputSchema: upgradePluginInputSchema,
      outputSchema: PluginUpgradeResultSchema,
      invoke: (authority: PluginOperationContext, input: UpgradePluginCatalogInput) =>
        updateCommands.upgrade(authority, input),
    }),
    reinstall: defineCommandOperation({
      id: 'plugin-catalog.reinstall-plugin.v1',
      summary: 'Install a plugin again from its source',
      permissions: ['plugins:update'],
      publicErrors: PLUGIN_PUBLIC_ERRORS,
      inputSchema: reinstallPluginInputSchema,
      outputSchema: PluginReinstallResultSchema,
      invoke: (authority: PluginOperationContext, input: ReinstallPluginCatalogInput) =>
        updateCommands.reinstall(authority, input),
    }),
  })
}

const WORKFLOW_PUBLIC_ERRORS = Object.freeze([
  'not-found',
  'forbidden',
  'validation-failed',
  'conflict',
  'resource-operation-stale',
  'internal-error',
] as const)

const emptyWorkflowInputSchema = z.object({}).strict()
const getWorkflowInputSchema = z.object({ id: z.string().min(1) }).strict()
const copyWorkflowInputSchema = z
  .object({ id: z.string().min(1), copy: CopyWorkflowRequestSchema })
  .strict()
const createWorkflowInputSchema = z.object({ submission: jsonBodySubmissionSchema }).strict()
const updateWorkflowInputSchema = z
  .object({ id: z.string().min(1), submission: jsonBodySubmissionSchema })
  .strict()
const deleteWorkflowInputSchema = z
  .object({ id: z.string().min(1), submission: jsonBodySubmissionSchema })
  .strict()
const workflowAclIdentitySchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    ownerUserId: z.string().nullable(),
    visibility: ResourceVisibilitySchema,
    builtin: z.boolean(),
  })
  .strict()
const deleteWorkflowReceiptSchema = z
  .object({
    deleted: workflowAclIdentitySchema,
    clientMutationId: z.string().min(1),
    deletedVersion: z.number().int().positive(),
  })
  .strict()

export function createWorkflowOperationDescriptors(
  commands: WorkflowCommands,
  queries: WorkflowQueries,
  acl: ResourceAclOperationApplication<WorkflowOperationContext>,
): WorkflowOperationDescriptors {
  const aclOperations = createResourceAclOperationDescriptors({
    getId: 'workflow-catalog.get-workflow-acl.v1',
    updateId: 'workflow-catalog.update-workflow-acl.v1',
    noun: 'workflow',
    readPermission: 'workflows:read',
    updatePermission: 'workflows:update',
    application: acl,
  })
  return Object.freeze({
    ...aclOperations,
    list: defineQueryOperation({
      id: 'workflow-catalog.list-workflows.v1',
      summary: 'List workflows visible to the caller',
      permissions: ['workflows:read'],
      publicErrors: WORKFLOW_PUBLIC_ERRORS,
      inputSchema: emptyWorkflowInputSchema,
      outputSchema: z.array(WorkflowSchema),
      invoke: async (authority: WorkflowOperationContext) => [...(await queries.list(authority))],
    }),
    get: defineQueryOperation({
      id: 'workflow-catalog.get-workflow.v1',
      summary: 'Get one workflow',
      permissions: ['workflows:read'],
      publicErrors: WORKFLOW_PUBLIC_ERRORS,
      inputSchema: getWorkflowInputSchema,
      outputSchema: WorkflowDetailSchema.nullable(),
      invoke: (authority: WorkflowOperationContext, input: GetWorkflowCatalogInput) =>
        queries.get(authority, input),
    }),
    create: defineCommandOperation({
      id: 'workflow-catalog.create-workflow.v1',
      summary: 'Create a workflow',
      permissions: ['workflows:create'],
      publicErrors: WORKFLOW_PUBLIC_ERRORS,
      inputSchema: createWorkflowInputSchema,
      outputSchema: WorkflowDetailSchema,
      invoke: (authority: WorkflowOperationContext, input: CreateWorkflowCatalogInput) =>
        commands.create(authority, input),
    }),
    copy: defineCommandOperation({
      id: 'workflow-catalog.copy-workflow.v1',
      summary: 'Copy a workflow into a private duplicate',
      permissions: ['workflows:create'],
      publicErrors: WORKFLOW_PUBLIC_ERRORS,
      inputSchema: copyWorkflowInputSchema,
      outputSchema: WorkflowDetailSchema,
      invoke: (authority: WorkflowOperationContext, input: CopyWorkflowCatalogInput) =>
        commands.copy(authority, input),
    }),
    update: defineCommandOperation({
      id: 'workflow-catalog.update-workflow.v1',
      summary: 'Replace a workflow',
      permissions: ['workflows:update'],
      publicErrors: WORKFLOW_PUBLIC_ERRORS,
      inputSchema: updateWorkflowInputSchema,
      outputSchema: SaveWorkflowCatalogReceiptSchema,
      invoke: (authority: WorkflowOperationContext, input: UpdateWorkflowCatalogInput) =>
        commands.update(authority, input),
    }),
    delete: defineCommandOperation({
      id: 'workflow-catalog.delete-workflow.v1',
      summary: 'Delete a workflow',
      permissions: ['workflows:delete'],
      publicErrors: WORKFLOW_PUBLIC_ERRORS,
      inputSchema: deleteWorkflowInputSchema,
      outputSchema: deleteWorkflowReceiptSchema,
      invoke: (authority: WorkflowOperationContext, input: DeleteWorkflowCatalogInput) =>
        commands.delete(authority, input),
    }),
  })
}

const WORKGROUP_PUBLIC_ERRORS = Object.freeze([
  'not-found',
  'forbidden',
  'validation-failed',
  'conflict',
  'resource-operation-stale',
  'internal-error',
] as const)

const emptyWorkgroupInputSchema = z.object({}).strict()
const getWorkgroupInputSchema = z.object({ id: z.string().min(1) }).strict()
const copyWorkgroupInputSchema = z
  .object({ id: z.string().min(1), copy: CopyWorkgroupRequestSchema })
  .strict()
const updateWorkgroupInputSchema = z
  .object({ id: z.string().min(1), update: UpdateWorkgroupSchema })
  .strict()
const deleteWorkgroupInputSchema = z
  .object({ id: z.string().min(1), deletion: jsonBodySubmissionSchema })
  .strict()
const renameWorkgroupInputSchema = z
  .object({ id: z.string().min(1), rename: RenameWorkgroupSchema })
  .strict()
const deleteWorkgroupReceiptSchema = z
  .object({
    id: z.string().min(1),
    deletedVersion: z.number().int().positive(),
    clientMutationId: z.string().min(1),
    deleted: WorkgroupDetailSchema,
  })
  .strict()

export function createWorkgroupOperationDescriptors(
  commands: WorkgroupCommands,
  queries: WorkgroupQueries,
  acl: ResourceAclOperationApplication<WorkgroupOperationContext>,
): WorkgroupOperationDescriptors {
  const aclOperations = createResourceAclOperationDescriptors({
    getId: 'workgroup-catalog.get-workgroup-acl.v1',
    updateId: 'workgroup-catalog.update-workgroup-acl.v1',
    noun: 'workgroup',
    readPermission: 'workgroups:read',
    updatePermission: 'workgroups:update',
    application: acl,
  })
  return Object.freeze({
    ...aclOperations,
    list: defineQueryOperation({
      id: 'workgroup-catalog.list-workgroups.v1',
      summary: 'List workgroups visible to the caller',
      permissions: ['workgroups:read'],
      publicErrors: WORKGROUP_PUBLIC_ERRORS,
      inputSchema: emptyWorkgroupInputSchema,
      outputSchema: z.array(WorkgroupSchema),
      invoke: async (authority: WorkgroupOperationContext) => [...(await queries.list(authority))],
    }),
    get: defineQueryOperation({
      id: 'workgroup-catalog.get-workgroup.v1',
      summary: 'Get one workgroup',
      permissions: ['workgroups:read'],
      publicErrors: WORKGROUP_PUBLIC_ERRORS,
      inputSchema: getWorkgroupInputSchema,
      outputSchema: WorkgroupDetailSchema.nullable(),
      invoke: (authority: WorkgroupOperationContext, input: GetWorkgroupCatalogInput) =>
        queries.get(authority, input),
    }),
    create: defineCommandOperation({
      id: 'workgroup-catalog.create-workgroup.v1',
      summary: 'Create a workgroup',
      permissions: ['workgroups:create'],
      publicErrors: WORKGROUP_PUBLIC_ERRORS,
      inputSchema: CreateWorkgroupSchema,
      outputSchema: WorkgroupDetailSchema,
      invoke: (authority: WorkgroupOperationContext, input: CreateWorkgroupCatalogInput) =>
        commands.create(authority, input),
    }),
    copy: defineCommandOperation({
      id: 'workgroup-catalog.copy-workgroup.v1',
      summary: 'Copy a workgroup into a private duplicate',
      permissions: ['workgroups:create'],
      publicErrors: WORKGROUP_PUBLIC_ERRORS,
      inputSchema: copyWorkgroupInputSchema,
      outputSchema: WorkgroupDetailSchema,
      invoke: (authority: WorkgroupOperationContext, input: CopyWorkgroupCatalogInput) =>
        commands.copy(authority, input),
    }),
    update: defineCommandOperation({
      id: 'workgroup-catalog.update-workgroup.v1',
      summary: 'Replace a workgroup document',
      permissions: ['workgroups:update'],
      publicErrors: WORKGROUP_PUBLIC_ERRORS,
      inputSchema: updateWorkgroupInputSchema,
      outputSchema: SaveWorkgroupReceiptSchema,
      invoke: (authority: WorkgroupOperationContext, input: UpdateWorkgroupCatalogInput) =>
        commands.update(authority, input),
    }),
    delete: defineCommandOperation({
      id: 'workgroup-catalog.delete-workgroup.v1',
      summary: 'Delete a workgroup',
      permissions: ['workgroups:delete'],
      publicErrors: WORKGROUP_PUBLIC_ERRORS,
      inputSchema: deleteWorkgroupInputSchema,
      outputSchema: deleteWorkgroupReceiptSchema,
      invoke: (authority: WorkgroupOperationContext, input: DeleteWorkgroupCatalogInput) =>
        commands.delete(authority, input),
    }),
    rename: defineCommandOperation({
      id: 'workgroup-catalog.rename-workgroup.v1',
      summary: 'Rename a workgroup',
      permissions: ['workgroups:update'],
      publicErrors: WORKGROUP_PUBLIC_ERRORS,
      inputSchema: renameWorkgroupInputSchema,
      outputSchema: SaveWorkgroupReceiptSchema,
      invoke: (authority: WorkgroupOperationContext, input: RenameWorkgroupCatalogInput) =>
        commands.rename(authority, input),
    }),
  })
}

const RESOURCE_PACKAGE_PUBLIC_ERRORS = Object.freeze([
  'not-found',
  'forbidden',
  'validation-failed',
  'conflict',
  'resource-operation-stale',
  // RFC-370 M0: a CrewStation-hosted deployment refuses package apply (503) until M2.
  'unavailable',
  'internal-error',
] as const)
const resourcePackageSubmissionSchema = z
  .object({
    kind: z.literal('staged-resource-package'),
    handle: z.string().min(1).check(utf16MaxLength(128)),
  })
  .strict()
const inspectResourcePackageSchema = z
  .object({ submission: resourcePackageSubmissionSchema })
  .strict()
const applyResourcePackageSchema = z
  .object({
    submission: resourcePackageSubmissionSchema,
    idempotencyKey: z
      .string()
      .check(utf16MinLength(8))
      .check(utf16MaxLength(256))
      .regex(/^[A-Za-z0-9._:-]+$/),
  })
  .strict()
const exportResourcePackageSchema = z
  .object({ submission: resourcePackageSubmissionSchema })
  .strict()
const resourcePackagePreviewReceiptSchema = z.object({ previewId: z.string().min(1) }).strict()
const getResourcePackagePreviewSchema = z.object({ previewId: z.string().min(1) }).strict()
const resourcePackagePreviewViewSchema = z
  .object({ previewId: z.string().min(1), document: z.string() })
  .strict()
const resourcePackageApplyReceiptSchema = z.object({ receiptId: z.string().min(1) }).strict()
const getResourcePackageApplyReceiptSchema = z.object({ receiptId: z.string().min(1) }).strict()
const resourcePackageApplyReceiptViewSchema = z
  .object({ receiptId: z.string().min(1), document: z.string() })
  .strict()
const resourcePackageExportReceiptSchema = z
  .object({ packageId: z.string().min(1), filename: z.string().min(1) })
  .strict()

interface ResourcePackageOperationCommands {
  inspect(
    context: CommandContext,
    input: InspectResourcePackage,
  ): Promise<ResourcePackagePreviewReceipt>
  apply(context: CommandContext, input: ApplyResourcePackage): Promise<ResourcePackageApplyReceipt>
  export(
    context: CommandContext,
    input: ExportResourcePackage,
  ): Promise<ResourcePackageExportReceipt>
}

interface ResourcePackageOperationQueries {
  getPreview(
    context: QueryContext,
    input: GetResourcePackagePreview,
  ): Promise<ResourcePackagePreviewView>
  getReceipt(
    context: QueryContext,
    input: GetResourcePackageApplyReceipt,
  ): Promise<ResourcePackageApplyReceiptView>
}

export function createResourcePackageOperationDescriptors(
  commands: ResourcePackageOperationCommands,
  queries: ResourcePackageOperationQueries,
): ResourcePackageOperationDescriptors {
  const exportOperation = (
    id: string,
    summary: string,
    permission: Parameters<typeof defineCommandOperation>[0]['permissions'][number],
  ): CommandOperationDescriptor<
    ExportResourcePackage,
    ResourcePackageExportReceipt,
    CommandContext
  > =>
    defineCommandOperation({
      id,
      summary,
      permissions: [permission],
      publicErrors: RESOURCE_PACKAGE_PUBLIC_ERRORS,
      inputSchema: exportResourcePackageSchema,
      outputSchema: resourcePackageExportReceiptSchema,
      invoke: (context: CommandContext, input: ExportResourcePackage) =>
        commands.export(context, input),
    })
  const apply: ResourcePackageOperationDescriptors['apply'] = Object.freeze({
    id: operationId('resource-catalog.apply-package.v1'),
    kind: 'idempotent-command',
    contextKind: 'authenticated-command',
    summary: 'Apply a previewed resource package',
    permissions: [],
    publicReason: 'Package entries determine their own exact resource permissions.',
    publicErrors: RESOURCE_PACKAGE_PUBLIC_ERRORS,
    idempotencyKey: {
      field: 'idempotencyKey' as const,
      minLength: 8,
      maxLength: 256,
      pattern: /^[A-Za-z0-9._:-]+$/,
    },
    input: zodOperationCodec('resource-catalog.package.apply.input.v1', applyResourcePackageSchema),
    output: zodOperationCodec(
      'resource-catalog.package.apply.output.v1',
      resourcePackageApplyReceiptSchema,
    ),
    invoke: (context: CommandContext, input: ApplyResourcePackage) =>
      commands.apply(context, input),
  })
  return Object.freeze({
    inspect: defineCommandOperation({
      id: 'resource-catalog.inspect-package.v1',
      summary: 'Inspect a staged resource package',
      permissions: [],
      publicReason: 'Package entries determine their own exact resource permissions.',
      publicErrors: RESOURCE_PACKAGE_PUBLIC_ERRORS,
      inputSchema: inspectResourcePackageSchema,
      outputSchema: resourcePackagePreviewReceiptSchema,
      invoke: (context: CommandContext, input: InspectResourcePackage) =>
        commands.inspect(context, input),
    }),
    apply,
    getPreview: defineQueryOperation({
      id: 'resource-catalog.get-package-preview.v1',
      summary: 'Read one staged resource package preview',
      permissions: [],
      publicReason: 'The preview handle is minted by the authenticated package operation.',
      publicErrors: RESOURCE_PACKAGE_PUBLIC_ERRORS,
      inputSchema: getResourcePackagePreviewSchema,
      outputSchema: resourcePackagePreviewViewSchema,
      invoke: (context: QueryContext, input: GetResourcePackagePreview) =>
        queries.getPreview(context, input),
    }),
    getReceipt: defineQueryOperation({
      id: 'resource-catalog.get-package-receipt.v1',
      summary: 'Read one resource package apply receipt',
      permissions: [],
      publicReason: 'The receipt handle is minted by the authenticated package operation.',
      publicErrors: RESOURCE_PACKAGE_PUBLIC_ERRORS,
      inputSchema: getResourcePackageApplyReceiptSchema,
      outputSchema: resourcePackageApplyReceiptViewSchema,
      invoke: (context: QueryContext, input: GetResourcePackageApplyReceipt) =>
        queries.getReceipt(context, input),
    }),
    exports: Object.freeze({
      agent: exportOperation(
        'resource-catalog.export-agent-package.v1',
        'Export an agent with its transitive closure',
        'agents:read',
      ),
      skill: exportOperation(
        'resource-catalog.export-skill-package.v1',
        'Export a skill with its transitive closure',
        'skills:read',
      ),
      mcp: exportOperation(
        'resource-catalog.export-mcp-package.v1',
        'Export an MCP with its transitive closure',
        'mcps:read',
      ),
      plugin: exportOperation(
        'resource-catalog.export-plugin-package.v1',
        'Export a plugin with its transitive closure',
        'plugins:read',
      ),
      workflow: exportOperation(
        'resource-catalog.export-workflow-package.v1',
        'Export a workflow with its transitive closure',
        'workflows:read',
      ),
      workgroup: exportOperation(
        'resource-catalog.export-workgroup-package.v1',
        'Export a workgroup with its transitive closure',
        'workgroups:read',
      ),
      capability_template: exportOperation(
        'resource-catalog.export-capability-template-package.v1',
        'Export a capability template',
        'capability-templates:read',
      ),
    }),
  })
}
