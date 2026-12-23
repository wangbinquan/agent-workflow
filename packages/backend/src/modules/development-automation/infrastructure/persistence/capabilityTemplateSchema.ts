// RFC-395 activation: this context declares the live epoch-2 schema directly.
// The persistence owner stays `code-capability`: it is part of every published schema-history version (contract digest),
// not a module path. `tests/architecture/tableOwnership.ts` maps it to development-automation.
import {
  column as c,
  defineContribution,
  retention,
  raw,
  index,
} from '@/platform/persistence/schema/dsl'
import { materializeDrizzle } from '@/platform/persistence/schema/drizzle'

const owner = defineContribution('code-capability')

const capabilityTemplatesDefinition = owner.table({
  id: 'capability_templates',
  schemaSymbol: 'capabilityTemplates',
  columns: {
    id: c.id('id', { primary: true }),
    name: c.text('name'),
    description: c.text('description', { nullable: true }),
    capability: c.text('capability'),
    scriptsJson: c.jsonText('scripts_json', { default: '{}' }),
    hooksJson: c.jsonText('hooks_json', { default: '[]' }),
    paramSchemaJson: c.jsonText('param_schema_json', { default: '[]' }),
    paramDefaultsJson: c.jsonText('param_defaults_json', { default: '{}' }),
    agentBySlotJson: c.jsonText('agent_by_slot_json', { default: '{}' }),
    promptBySlotJson: c.jsonText('prompt_by_slot_json', { default: '{}' }),
    paramsJson: c.jsonText('params_json', { default: '{}' }),
    stageContractVer: c.int('stage_contract_ver', { default: 1 }),
    upstreamId: c.id('upstream_id', { nullable: true }),
    upstreamVersion: c.int('upstream_version', { nullable: true }),
    baseDigest: c.id('base_digest', { nullable: true }),
    baseSnapshotJson: c.jsonText('base_snapshot_json', { nullable: true }),
    ownerUserId: c.id('owner_user_id', { nullable: true }),
    visibility: c.enum('visibility', ['public', 'private'], { default: 'public' }),
    aclRevision: c.int('acl_revision', { default: 0 }),
    builtin: c.bool('builtin', { default: false }),
    createdAt: c.epochMs('created_at'),
    updatedAt: c.epochMs('updated_at'),
  },
  checks: [
    {
      name: 'capability_templates_visibility_enum',
      expression: raw(
        '"capability_templates"."visibility" IN (\'public\',\'private\')',
        "\"visibility\" IN ('public','private')",
      ),
    },
  ],
  indexes: [
    index('capability_templates_owner_name_unique', ['owner_user_id', 'name'], { unique: true }),
    index('idx_capability_templates_capability', ['capability']),
    index('idx_capability_templates_upstream', ['upstream_id']),
  ],
  retention: retention.business,
})

export const capabilityTemplates = materializeDrizzle(capabilityTemplatesDefinition).table

const repoCapabilityConfigDefinition = owner.table({
  id: 'repo_capability_config',
  schemaSymbol: 'repoCapabilityConfig',
  columns: {
    id: c.id('id', { primary: true }),
    repoId: c.id('repo_id'),
    capability: c.text('capability'),
    templateId: c.id('template_id', { nullable: true }),
    enabled: c.bool('enabled', { default: false }),
    triggerConfigJson: c.jsonText('trigger_config_json', { default: '{}' }),
    readiness: c.enum('readiness', ['disabled', 'misconfigured', 'ready'], { default: 'disabled' }),
    readinessIssuesJson: c.jsonText('readiness_issues_json', { default: '[]' }),
    dependencyRevision: c.int('dependency_revision', { default: 0 }),
    lastValidatedAt: c.epochMs('last_validated_at', { nullable: true }),
    createdAt: c.epochMs('created_at'),
    updatedAt: c.epochMs('updated_at'),
  },
  checks: [
    {
      name: 'repo_capability_config_enabled_boolean',
      expression: raw('"repo_capability_config"."enabled" IN (0, 1)', '"enabled" IN (FALSE, TRUE)'),
    },
    {
      name: 'repo_capability_config_readiness_enum',
      expression: raw(
        "\"repo_capability_config\".\"readiness\" IN ('disabled','misconfigured','ready')",
        "\"readiness\" IN ('disabled','misconfigured','ready')",
      ),
    },
  ],
  indexes: [
    index('uniq_repo_capability_cell', ['repo_id', 'capability'], { unique: true }),
    index('idx_repo_capability_template', ['template_id']),
    index('idx_repo_capability_readiness', ['readiness']),
  ],
  retention: retention.business,
})

export const repoCapabilityConfig = materializeDrizzle(repoCapabilityConfigDefinition).table

export const capabilityTemplateSchemaContribution = {
  owner: 'code-capability',
  version: 1,
  tables: [capabilityTemplatesDefinition, repoCapabilityConfigDefinition],
} as const
