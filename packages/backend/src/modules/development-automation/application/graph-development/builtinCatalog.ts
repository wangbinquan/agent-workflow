import { sha256Hex } from '@/platform/contracts/hash'
import { canonicalJson, type CreateWorkflow } from '@agent-workflow/shared'
import type { DigitalEmployeeAgentTemplateCatalogParticipant } from '@/modules/digital-employee/public/participants'
import type { DigitalEmployeePlatformToolCatalogParticipant } from '@/modules/digital-employee/public/types'
import {
  GRAPH_BUILTIN_AGENTS,
  GRAPH_REVIEW_AGENTS,
  GRAPH_REVIEW_IDS,
  GRAPH_REVIEW_WORKFLOW,
  GRAPH_BUILTIN_IDS,
  GRAPH_BUILTIN_WORKFLOWS,
} from './builtinResources'
import { GRAPH_EMPLOYEE_TYPE } from './employeeType'
import { graphDigest } from '../../domain/graph-development/model'

// Fresh installations at 1638276db embedded platform-only watch properties
// in the v2 JSON output instructions. Preserve only these exact published
// bodies under their original IDs. Never write them into new installations.
const installedReviewBodies = new Map<string, string>([
  [GRAPH_REVIEW_IDS.designer, '7421107a5d4cf396dd23c5f5a1b4054714cc5f20183527120631dd52a0feab16'],
  [GRAPH_REVIEW_IDS.clarifier, '5ab09cc3068e7bc31ccdc1638c5641a86a8e69d1cecdbd7e768a13a4dc64b072'],
])

export interface GraphBuiltinCatalogInput {
  agents: DigitalEmployeeAgentTemplateCatalogParticipant
  workflows: {
    ensure(id: string, definition: CreateWorkflow): Promise<{ id: string; revision: number }>
  }
}

/** Reconciles immutable built-in resource versions once per application lifetime. */
export function createGraphBuiltinCatalog(input: GraphBuiltinCatalogInput) {
  let records:
    | {
        id: string
        revision: number
        item: string
        implementation: unknown
        label: string
        historical?: boolean
        typeRevision?: number
      }[]
    | undefined
  let loading: Promise<void> | undefined
  const prefix = 'platform:graph-development:'
  function current() {
    if (!records) throw new Error('graph-builtins-not-loaded')
    return records
  }
  function record(value: NonNullable<typeof records>[number]) {
    const contractRef = {
      contractId: `graph-development.${value.item}`,
      version: value.typeRevision === 4 && value.item === 'design-and-clarify' ? 2 : 1,
    }
    const content = {
      schemaVersion: 1,
      typeRef: { ...GRAPH_EMPLOYEE_TYPE, revision: value.typeRevision ?? 1 },
      workItemRef: value.item,
      workContractRef: contractRef,
      roleRef: 'primary',
      displayName: value.label,
      description: value.label,
      implementation: value.implementation,
      connectionRef: null,
    }
    const receipt = {
      schemaVersion: 1,
      status: 'valid',
      contractRef,
      implementationDigest: graphDigest(value.implementation),
      checks: [
        { code: 'platform-exact-resource', ok: true, detail: canonicalJson(value.implementation) },
      ],
      checkedAt: value.revision,
    }
    return {
      id: value.id,
      typeRef: content.typeRef,
      workItemRef: value.item,
      content,
      validationReceipt: { ...receipt, receiptDigest: graphDigest(receipt) },
      publishedRevision: value.revision,
      ownerUserId: null,
      createdAt: value.revision,
      updatedAt: value.revision,
      retiredAt: null,
      origin: 'platform',
      selection: 'selectable',
    }
  }
  function revisionJson(
    ref: { id: string; revision: number },
    value: NonNullable<typeof records>[number],
  ) {
    const full = record(value)
    return canonicalJson({
      ref,
      content: full.content,
      contentDigest: graphDigest(full.content),
      validationReceipt: full.validationReceipt,
      state: 'published',
      publishedAt: value.revision,
      publishedBy: null,
    })
  }
  const catalog: DigitalEmployeePlatformToolCatalogParticipant & { load(): Promise<void> } = {
    load() {
      return (loading ??= (async () => {
        for (const resource of [...GRAPH_BUILTIN_AGENTS, ...GRAPH_REVIEW_AGENTS]) {
          const existing = await input.agents.get(resource.id)
          if (!existing) await input.agents.createBuiltin(resource.id, resource.definition)
          else if (
            !existing.builtin ||
            existing.name !== resource.definition.name ||
            (existing.bodyMd !== resource.definition.bodyMd &&
              installedReviewBodies.get(resource.id) !== sha256Hex(existing.bodyMd))
          )
            throw new Error(`graph-builtin-agent-content-conflict:${resource.id}`)
        }
        const workflows = []
        for (const resource of GRAPH_BUILTIN_WORKFLOWS) {
          const ref = await input.workflows.ensure(resource.id, resource.definition)
          workflows.push({
            id: `${prefix}${resource.item}`,
            revision: ref.revision,
            item: resource.item,
            implementation: { kind: 'workflow', workflowRef: ref },
            label: resource.item === 'review-design' ? '审核冻结实现依据' : '自适应设计与澄清',
          })
        }
        const agent = await input.agents.get(GRAPH_BUILTIN_IDS.implementer)
        if (!agent) throw new Error('graph-builtin-implementer-missing')
        records = [
          ...workflows,
          {
            id: `${prefix}implement-change:v2`,
            revision: agent.updatedAt,
            item: 'implement-change',
            implementation: {
              kind: 'agent',
              agentRef: { id: agent.id, revision: agent.updatedAt },
            },
            label: '根据批准依据生成代码与测试',
          },
        ]
        // Employee revisions freeze exact tool refs. Keep the installed v1
        // registration resolvable without advertising it to new definitions.
        const legacy = await input.agents.get('00000000000000GRAPHBUILD1')
        if (legacy) {
          if (!legacy.builtin || legacy.name !== 'graph-development-implementer-v1')
            throw new Error(`graph-builtin-agent-content-conflict:${legacy.id}`)
          records.push({
            id: `${prefix}implement-change`,
            revision: legacy.updatedAt,
            item: 'implement-change',
            implementation: {
              kind: 'agent',
              agentRef: { id: legacy.id, revision: legacy.updatedAt },
            },
            label: '根据批准依据生成代码与测试',
            historical: true,
          })
        }
        // 3f487ddd also exposed v2 under the original registration ID. Its
        // exact revision remains readable; the versioned ID avoids collisions
        // between independently created Agent versions in future snapshots.
        records.push({
          id: `${prefix}implement-change`,
          revision: agent.updatedAt,
          item: 'implement-change',
          implementation: { kind: 'agent', agentRef: { id: agent.id, revision: agent.updatedAt } },
          label: '根据批准依据生成代码与测试',
          historical: true,
        })
        // Each MR-delivery type revision binds its own exact tool registrations over the same
        // implementations (RFC-628 added graph@3); the older registrations stay resolvable for
        // the employees and jobs frozen on them.
        const workflowV2 = await input.workflows.ensure(
          GRAPH_REVIEW_IDS.designWorkflow,
          GRAPH_REVIEW_WORKFLOW,
        )
        const implementerV3 = await input.agents.get(GRAPH_REVIEW_IDS.implementer)
        if (!implementerV3) throw new Error('graph-builtin-implementer-missing')
        const advertised = records.filter((value) => !value.historical)
        records.push(
          ...[2, 3, 4].flatMap((typeRevision) =>
            advertised.map((value) => ({
              ...value,
              id: value.id.replace(prefix, `${prefix}type-v${typeRevision}:`),
              typeRevision,
              ...(typeRevision !== 4
                ? {}
                : value.item === 'design-and-clarify'
                  ? {
                      revision: workflowV2.revision,
                      implementation: { kind: 'workflow', workflowRef: workflowV2 },
                    }
                  : value.item === 'implement-change'
                    ? {
                        revision: implementerV3.updatedAt,
                        implementation: {
                          kind: 'agent',
                          agentRef: { id: implementerV3.id, revision: implementerV3.updatedAt },
                        },
                      }
                    : {}),
            })),
          ),
        )
      })())
    },
    listJson(refJson, item) {
      const ref = JSON.parse(refJson) as { typeId: string; revision: number }
      return canonicalJson(
        ref.typeId === GRAPH_EMPLOYEE_TYPE.typeId && [1, 2, 3, 4].includes(ref.revision)
          ? current()
              .filter(
                (value) =>
                  value.item === item &&
                  !value.historical &&
                  (value.typeRevision ?? 1) === ref.revision,
              )
              .map(record)
          : [],
      )
    },
    getRevisionJson(refJson) {
      const ref = JSON.parse(refJson) as { id: string; revision: number }
      const value = current().find(
        (value) => value.id === ref.id && value.revision === ref.revision,
      )
      if (!value) return null
      return revisionJson(ref, value)
    },
    isPlatformTool: (id) => id.startsWith(prefix),
    resolveCompatibleRevisionJson(sourceRefJson, targetTypeRefJson, workItemRef) {
      // RFC-628: graph@2 employees and jobs bind `type-v2:` tools. Automatic upgrade to graph@3
      // RFC-701 also allows both MR revisions to move to the corresponding graph@4 tools.
      const source = JSON.parse(sourceRefJson) as { id: string; revision: number }
      const target = JSON.parse(targetTypeRefJson) as { typeId: string; revision: number }
      const sourcePrefix = source.id.startsWith(`${prefix}type-v3:`)
        ? `${prefix}type-v3:`
        : `${prefix}type-v2:`
      if (
        target.typeId !== GRAPH_EMPLOYEE_TYPE.typeId ||
        !(
          target.revision === 4 ||
          (target.revision === 3 && sourcePrefix === `${prefix}type-v2:`)
        ) ||
        !source.id.startsWith(sourcePrefix)
      )
        return null
      const successorId = `${prefix}type-v${target.revision}:${source.id.slice(sourcePrefix.length)}`
      const value = current().find(
        (value) =>
          value.id === successorId &&
          value.item === workItemRef &&
          !value.historical &&
          value.typeRevision === target.revision,
      )
      return value ? revisionJson({ id: value.id, revision: value.revision }, value) : null
    },
  }
  return Object.freeze(catalog)
}
