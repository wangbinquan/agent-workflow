// Regression: platform-owned workflow snapshots used to reach the task canvas
// without canonical positions. Complex digital-employee hosts then fell back to
// the legacy index grid, where cards and long review branches crowded/covered
// one another. Built-ins are presentation-owned by the platform, so every read
// gets the shared deterministic layout; ordinary user workflow geometry stays
// byte-for-byte untouched.

import { patchWorkflowFixture, readWorkflowFixtures } from './helpers/model'
import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_NODE_SIZE_BY_KIND,
  WorkflowDefinitionSchema,
  type WorkgroupRuntimeConfig,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import {
  synthesizeDigitalEmployeeHostSnapshot,
  synthesizeDigitalEmployeeScriptHostSnapshot,
  synthesizeReviewedDigitalEmployeeHostSnapshot,
} from '@/modules/task-execution/domain/digitalEmployeeHost'
import { describeEachProvider } from './helpers/eachProvider'
import { composeFusionPersistenceFor } from '@/modules/knowledge-evolution/composition/fusion'
import { buildAgentHostSnapshot } from '@/modules/task-execution/domain/agentHostWorkflow'
import { synthesizeCodeRoundSnapshot } from './helpers/codeRoundHistory'
import { seedFusionResources } from '@/modules/knowledge-evolution/application/fusionOrchestration'
import { buildDynamicWorkflowGenerateSnapshot } from '@/modules/task-execution/domain/dynamicWorkflowOrchestrator'
import {
  layoutBuiltinWorkflowSnapshotJson,
  projectWorkflowSnapshotForRead,
} from '@/modules/task-execution/domain/builtinWorkflowLayout'
// RFC-395 II-a: exercise the surviving production builders and constant leaf.
import { buildWorkgroupHostSnapshot } from '@/modules/task-execution/domain/workgroupRuntimeConfig'
import { TEST_FUSION_PARTICIPANTS } from './helpers/fusionParticipants'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

import { createFusionSkillRows } from '@/modules/resource-catalog/composition/fusionSkillRows'
function withoutGeometry(definition: WorkflowDefinition): unknown {
  return {
    ...definition,
    nodes: definition.nodes.map(({ position: _position, ...node }) => node),
  }
}

function expectNoNodeOverlap(definition: WorkflowDefinition): void {
  for (const [index, left] of definition.nodes.entries()) {
    expect(left.position, `node ${left.id} must have a canonical position`).toBeDefined()
    if (left.position === undefined) continue
    const leftSize = DEFAULT_NODE_SIZE_BY_KIND[left.kind]
    for (const right of definition.nodes.slice(index + 1)) {
      expect(right.position, `node ${right.id} must have a canonical position`).toBeDefined()
      if (right.position === undefined) continue
      const rightSize = DEFAULT_NODE_SIZE_BY_KIND[right.kind]
      const separated =
        left.position.x + leftSize.width <= right.position.x ||
        right.position.x + rightSize.width <= left.position.x ||
        left.position.y + leftSize.height <= right.position.y ||
        right.position.y + rightSize.height <= left.position.y
      expect(separated, `${left.id} overlaps ${right.id}`).toBe(true)
    }
  }
}

function reviewedHost(): WorkflowDefinition {
  return WorkflowDefinitionSchema.parse(
    synthesizeReviewedDigitalEmployeeHostSnapshot({
      planAgentId: 'builtin-plan-agent',
      planAgentName: 'Implementation planning',
      implementationAgentId: 'builtin-implementation-agent',
      implementationAgentName: 'Implementation',
      artifactPort: 'analysis-plan',
      documentPath: '.agent-workflow/reviews/implementation-plan.md',
      reviewTitle: '实现方案评审',
      reviewDescription: '批准后才开始修改代码。',
    }),
  )
}

const workgroupConfig: WorkgroupRuntimeConfig = {
  workgroupId: 'wg-1',
  workgroupName: 'Built-in host group',
  mode: 'leader_worker',
  leaderMemberId: 'leader',
  switches: { shareOutputs: true, directMessages: false, blackboard: false },
  maxRounds: 3,
  completionGate: false,
  instructions: 'Coordinate the work.',
  goal: 'Finish the task.',
  members: [
    {
      id: 'leader',
      memberType: 'agent',
      agentId: 'agent-leader',
      agentName: 'leader-agent',
      userId: null,
      displayName: 'Leader',
      roleDesc: 'Lead',
    },
    {
      id: 'member',
      memberType: 'agent',
      agentId: 'agent-member',
      agentName: 'member-agent',
      userId: null,
      displayName: 'Member',
      roleDesc: 'Implement',
    },
  ],
}

describe('built-in workflow automatic layout', () => {
  test('legacy built-in task snapshots get deterministic non-overlapping display geometry', () => {
    const original = reviewedHost()
    expect(original.nodes.every((node) => node.position === undefined)).toBe(true)
    const first = projectWorkflowSnapshotForRead(original, true)
    const laidOut = WorkflowDefinitionSchema.parse(first)

    expect(first).not.toBe(original)
    expectNoNodeOverlap(laidOut)
    expect(withoutGeometry(laidOut)).toEqual(withoutGeometry(original))
    // Fixed-root layout is idempotent: repeated route serialization neither
    // drifts coordinates nor allocates another definition object.
    expect(projectWorkflowSnapshotForRead(first, true)).toBe(first)
  })

  test('invalid snapshots stay untouched and historical extensions survive layout', () => {
    const invalid = { nodes: [] }
    expect(projectWorkflowSnapshotForRead(invalid, true)).toBe(invalid)

    const extended = {
      ...reviewedHost(),
      migrationMarker: 'legacy-built-in',
    }
    const laidOut = projectWorkflowSnapshotForRead(extended, true) as typeof extended
    expect(laidOut.migrationMarker).toBe('legacy-built-in')
    expectNoNodeOverlap(WorkflowDefinitionSchema.parse(laidOut))
  })

  test('ordinary workflow snapshots retain authored geometry exactly', () => {
    const original = reviewedHost()
    expect(projectWorkflowSnapshotForRead(original, false)).toBe(original)
  })

  test('the task-freeze boundary covers every platform built-in host shape', () => {
    const snapshots: ReadonlyArray<readonly [string, string]> = [
      [
        'single agent',
        JSON.stringify(buildAgentHostSnapshot({ id: 'agent-1', name: 'Agent 1' }, true)),
      ],
      ['workgroup', JSON.stringify(buildWorkgroupHostSnapshot(workgroupConfig))],
      ['dynamic-workflow orchestrator', JSON.stringify(buildDynamicWorkflowGenerateSnapshot())],
      [
        'code round',
        synthesizeCodeRoundSnapshot({ capability: 'review', roundSeq: 1, title: 'Review' }),
      ],
      [
        'digital employee agent',
        JSON.stringify(
          synthesizeDigitalEmployeeHostSnapshot({ agentId: 'agent-2', agentName: 'Agent 2' }),
        ),
      ],
      ['digital employee reviewed agent', JSON.stringify(reviewedHost())],
      [
        'digital employee program',
        JSON.stringify(
          synthesizeDigitalEmployeeScriptHostSnapshot({
            inputPort: 'contract_input',
            language: 'bash',
            script: 'printf ok',
            dependencies: [],
            env: {},
            readonly: true,
          }),
        ),
      ],
    ]

    for (const [name, snapshot] of snapshots) {
      const laidOut = WorkflowDefinitionSchema.parse(
        JSON.parse(layoutBuiltinWorkflowSnapshotJson(snapshot)),
      )
      expect(laidOut.nodes.length, `${name} must exercise a real host node`).toBeGreaterThan(0)
      expectNoNodeOverlap(laidOut)
    }
  })
})

describeEachProvider('built-in workflow automatic layout', (harness) => {
  test('the persisted built-in seeder lays out new rows and repairs legacy geometry once', async () => {
    const db = harness.db
    const fusion = composeFusionPersistenceFor({
      createSkillRows: createFusionSkillRows,
      db,
      createWorkflowExecutionQueries,
      appHome: '/tmp',
      ...TEST_FUSION_PARTICIPANTS,
    })
    await seedFusionResources(fusion)
    const first = (await readWorkflowFixtures(db, { builtin: true }))[0]!
    const firstDefinition = WorkflowDefinitionSchema.parse(JSON.parse(first.definition))
    expectNoNodeOverlap(firstDefinition)

    const legacyDefinition = {
      ...firstDefinition,
      nodes: firstDefinition.nodes.map((node) => ({ ...node, position: { x: 0, y: 0 } })),
    }
    await patchWorkflowFixture(
      db,
      { id: first.id },
      { definition: JSON.stringify(legacyDefinition) },
    )

    await seedFusionResources(fusion)
    const repaired = (await readWorkflowFixtures(db, { id: first.id }))[0]!
    expect(repaired.version).toBe(first.version + 1)
    expectNoNodeOverlap(WorkflowDefinitionSchema.parse(JSON.parse(repaired.definition)))

    await seedFusionResources(fusion)
    expect((await readWorkflowFixtures(db, { id: first.id }))[0]!.version).toBe(repaired.version)
  })
})
