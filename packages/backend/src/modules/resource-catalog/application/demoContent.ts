// RFC-307 — the sample agent and the two sample workflows a fresh installation is offered. Whether they are still to be
// offered is the installation's own fact (system operations' `application/demoContent.ts`).
import { DEMO_RESOURCE_ID_PREFIX, SYSTEM_USER_ID } from '@agent-workflow/shared'
import { createLogger } from '@/platform/logging/logger'
import type {
  DemoResourceCatalogSeedInput,
  DemoResourceCatalogSeedParticipant,
} from './ports/demoResourceCatalogSeed'

const log = createLogger('demo-seed')

/** The sample capability template is staffed with this agent. */
export const DEMO_AGENT_ID = `${DEMO_RESOURCE_ID_PREFIX}reviewer`
const DEMO_WORKFLOW_REVIEW_ID = `${DEMO_RESOURCE_ID_PREFIX}workflow-review`
const DEMO_WORKFLOW_FANOUT_ID = `${DEMO_RESOURCE_ID_PREFIX}workflow-fanout`

const DEMO_NOTE = '示例数据，可以安全删除；删除后不会再次生成。 / Sample data — safe to delete.'
const DEMO_AT = 1_700_000_000_000

function demoResources(): DemoResourceCatalogSeedInput {
  return Object.freeze({
    marker: Object.freeze({
      kind: 'initial-demo-offer' as const,
      ownerUserId: SYSTEM_USER_ID,
      offeredAt: DEMO_AT,
    }),
    agent: Object.freeze({
      id: DEMO_AGENT_ID,
      name: '[demo] reviewer',
      description: `Sample reviewer used by the demo binding and workflows. ${DEMO_NOTE}`,
      outputs: Object.freeze(['findings']),
      syncOutputsOnIterate: true,
      readonly: true,
      bodyMd: ['You review a merge request diff and report findings.', '', `> ${DEMO_NOTE}`].join(
        '\n',
      ),
    }),
    workflows: Object.freeze([
      Object.freeze({
        id: DEMO_WORKFLOW_REVIEW_ID,
        name: '[demo] Review a change',
        description: `The readable half of what mr-review does, as an ordinary workflow. ${DEMO_NOTE}`,
        definition: {
          $schema_version: 2 as const,
          inputs: [{ kind: 'text' as const, key: 'diff', label: 'Diff to review', required: true }],
          nodes: [
            { id: 'in_diff', kind: 'input' as const, inputKey: 'diff' },
            {
              id: 'review',
              kind: 'agent-single' as const,
              agentId: DEMO_AGENT_ID,
              agentName: '[demo] reviewer',
              promptTemplate: 'Review this change and list findings.\n\n{{diff}}',
            },
            {
              id: 'out_findings',
              kind: 'output' as const,
              ports: [{ name: 'findings', bind: { nodeId: 'review', portName: 'findings' } }],
            },
          ],
          edges: [
            {
              id: 'e_in',
              source: { nodeId: 'in_diff', portName: 'diff' },
              target: { nodeId: 'review', portName: 'diff' },
            },
            {
              id: 'e_out',
              source: { nodeId: 'review', portName: 'findings' },
              target: { nodeId: 'out_findings', portName: 'findings' },
            },
          ],
          outputs: [{ name: 'findings', bind: { nodeId: 'review', portName: 'findings' } }],
        },
      }),
      Object.freeze({
        id: DEMO_WORKFLOW_FANOUT_ID,
        name: '[demo] Review, then ask',
        description: `Adds the platform's other human touchpoint — asking a question. ${DEMO_NOTE}`,
        definition: {
          $schema_version: 2 as const,
          inputs: [{ kind: 'text' as const, key: 'diff', label: 'Diff to review', required: true }],
          nodes: [
            { id: 'in_diff', kind: 'input' as const, inputKey: 'diff' },
            {
              id: 'review',
              kind: 'agent-single' as const,
              agentId: DEMO_AGENT_ID,
              agentName: '[demo] reviewer',
              promptTemplate: 'Review this change. Ask if anything is unclear.\n\n{{diff}}',
            },
            { id: 'ask', kind: 'clarify' as const, title: 'Anything unclear?' },
            {
              id: 'out_findings',
              kind: 'output' as const,
              ports: [{ name: 'findings', bind: { nodeId: 'review', portName: 'findings' } }],
            },
          ],
          edges: [
            {
              id: 'e_in',
              source: { nodeId: 'in_diff', portName: 'diff' },
              target: { nodeId: 'review', portName: 'diff' },
            },
            {
              id: 'e_ask',
              source: { nodeId: 'review', portName: '__clarify__' },
              target: { nodeId: 'ask', portName: 'questions' },
            },
            {
              id: 'e_ans',
              source: { nodeId: 'ask', portName: 'answers' },
              target: { nodeId: 'review', portName: '__clarify_response__' },
            },
            {
              id: 'e_out',
              source: { nodeId: 'review', portName: 'findings' },
              target: { nodeId: 'out_findings', portName: 'findings' },
            },
          ],
          outputs: [{ name: 'findings', bind: { nodeId: 'review', portName: 'findings' } }],
        },
      }),
    ]),
  })
}

/** A sample whose id something else already has is left out, and the log says which. */
export async function offerDemoResources(
  participant: DemoResourceCatalogSeedParticipant,
): Promise<void> {
  const receipt = await participant.seed(demoResources())
  for (const warning of receipt.occupiedIdWarnings)
    log.warn('demo resource id already occupied; sample skipped', { ...warning })
}
