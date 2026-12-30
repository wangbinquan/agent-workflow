// RFC-234 (T1) — locks the intent changeset contract (design §3):
// handle/tempRef-only reference grammar (no raw ids/names — Codex design-gate
// P1-1), create/update exclusivity, tempRef declaration closure, skill file
// path safety + size invariants (§3.2, design-gate P1-6), and the
// questions/requests port payloads.

import { describe, expect, test } from 'bun:test'
import {
  INTENT_LIMITS,
  IntentChangesetSchema,
  IntentMountRequestsSchema,
  IntentQuestionsSchema,
  canonicalIntentJson,
  collectChangesetRefs,
  collectIntentWorkflowAgentRefs,
  intentHandleType,
  parseIntentChangeset,
} from '../src/schemas/intentChangeset'

const agentCreate = (over: Record<string, unknown> = {}) => ({
  opId: 'op-1',
  action: 'create',
  resourceType: 'agent',
  tempRef: '$new:auditor',
  payload: {
    name: 'auditor',
    description: 'audits diffs',
    outputs: ['findings'],
    bodyMd: 'You audit.',
    ...over,
  },
})

const changeset = (ops: unknown[]) => ({ $schema_version: 1, ops })

describe('IntentChangesetSchema', () => {
  test('accepts a minimal create + update pair and resolves refs', () => {
    const cs = changeset([
      agentCreate(),
      {
        opId: 'op-2',
        action: 'update',
        resourceType: 'workflow',
        target: 'res#workflow#1',
        payload: {
          name: 'audit-flow',
          description: '',
          definition: {
            $schema_version: 4,
            inputs: [],
            nodes: [
              { id: 'n1', kind: 'agent-single', agentRef: '$new:auditor' },
              { id: 'n2', kind: 'agent-single', agentRef: 'res#agent#2' },
            ],
            edges: [],
          },
        },
      },
    ])
    const parsed = IntentChangesetSchema.safeParse(cs)
    expect(parsed.success).toBe(true)
    if (!parsed.success) return
    expect(collectChangesetRefs(parsed.data)).toEqual(['$new:auditor', 'res#agent#2'])
  })

  test('rejects raw ULID / agentId / agentName in workflow nodes', () => {
    const byId = changeset([
      {
        opId: 'op-1',
        action: 'create',
        resourceType: 'workflow',
        tempRef: '$new:flow',
        payload: {
          name: 'f',
          description: '',
          definition: {
            $schema_version: 4,
            inputs: [],
            nodes: [{ id: 'n1', kind: 'agent-single', agentId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }],
            edges: [],
          },
        },
      },
    ])
    expect(IntentChangesetSchema.safeParse(byId).success).toBe(false)

    const { violations } = collectIntentWorkflowAgentRefs({
      nodes: [
        { id: 'a', kind: 'agent-single', agentName: 'sneaky' },
        { id: 'b', kind: 'agent-single' },
        { id: 'c', kind: 'input' },
      ],
    })
    expect(violations).toEqual([
      { nodeId: 'a', reason: 'agent-name-forbidden' },
      { nodeId: 'b', reason: 'agent-ref-missing' },
    ])
  })

  test('update target handle type must match resourceType; create/update fields exclusive', () => {
    const mismatch = changeset([
      {
        opId: 'op-1',
        action: 'update',
        resourceType: 'agent',
        target: 'res#workflow#1',
        payload: { name: 'x', description: '', outputs: [], bodyMd: '' },
      },
    ])
    expect(IntentChangesetSchema.safeParse(mismatch).success).toBe(false)

    const both = changeset([{ ...agentCreate(), target: 'res#agent#1' }])
    expect(IntentChangesetSchema.safeParse(both).success).toBe(false)

    expect(intentHandleType('res#mcp#12')).toBe('mcp')
    expect(intentHandleType('res#user#1')).toBeNull()
  })

  test('undeclared tempRef reference is rejected; duplicates rejected', () => {
    const undeclared = changeset([agentCreate({ dependsOn: ['$new:missing'] })])
    expect(IntentChangesetSchema.safeParse(undeclared).success).toBe(false)

    const dupOp = changeset([agentCreate(), agentCreate()])
    expect(IntentChangesetSchema.safeParse(dupOp).success).toBe(false)
  })

  test('workgroup payload: placeholder humans only, leader must be agent member', () => {
    const wg = (members: unknown[], leader?: string) =>
      changeset([
        {
          opId: 'op-1',
          action: 'create',
          resourceType: 'workgroup',
          tempRef: '$new:squad',
          payload: {
            name: 'squad',
            description: '',
            instructions: '',
            mode: 'leader_worker',
            leaderDisplayName: leader,
            members,
          },
        },
      ])
    const ok = wg(
      [
        { memberType: 'agent', agentRef: 'res#agent#1', displayName: 'lead', roleDesc: '' },
        { memberType: 'human', displayName: 'reviewer', roleDesc: 'approves' },
      ],
      'lead',
    )
    expect(IntentChangesetSchema.safeParse(ok).success).toBe(true)

    // A human member carrying a userId is out-of-schema (identity isolation).
    const withUser = wg([{ memberType: 'human', displayName: 'r', roleDesc: '', userId: 'u_1' }])
    expect(IntentChangesetSchema.safeParse(withUser).success).toBe(false)

    const humanLeader = wg([{ memberType: 'human', displayName: 'boss', roleDesc: '' }], 'boss')
    expect(IntentChangesetSchema.safeParse(humanLeader).success).toBe(false)
  })

  test('skill files: traversal, SKILL.md, duplicates and totals rejected', () => {
    const skill = (files: unknown[]) =>
      changeset([
        {
          opId: 'op-1',
          action: 'create',
          resourceType: 'skill',
          tempRef: '$new:sk',
          payload: { name: 'sk', description: '', bodyMd: 'body', files },
        },
      ])
    expect(
      IntentChangesetSchema.safeParse(skill([{ path: 'a/../b.md', content: 'x' }])).success,
    ).toBe(false)
    expect(
      IntentChangesetSchema.safeParse(skill([{ path: '/abs.md', content: 'x' }])).success,
    ).toBe(false)
    expect(
      IntentChangesetSchema.safeParse(skill([{ path: 'SKILL.md', content: 'x' }])).success,
    ).toBe(false)
    expect(
      IntentChangesetSchema.safeParse(
        skill([
          { path: 'ref/a.md', content: 'x' },
          { path: 'ref/A.md', content: 'y' },
        ]),
      ).success,
    ).toBe(false)
    expect(
      IntentChangesetSchema.safeParse(skill([{ path: 'scripts/run.sh', content: 'echo ok' }]))
        .success,
    ).toBe(true)
  })

  // RFC-746 E: a draft's files go by the rule of every skill file. Before, a file over a folder and a name of 300 letters
  // came through here and failed only when the draft was applied.
  const skillDraft = (paths: readonly string[]) =>
    changeset([
      {
        opId: 'op-1',
        action: 'create',
        resourceType: 'skill',
        tempRef: '$new:sk',
        payload: {
          name: 'sk',
          description: '',
          bodyMd: 'body',
          files: paths.map((path) => ({ path, content: 'x' })),
        },
      },
    ])
  const MAIN_FILE = 'SKILL.md is authored via bodyMd, not files[]'

  test.each([
    [
      'a path that leaves the skill, even for a moment',
      ['a/../b.md'],
      ['files.0.path: skill file path "a/../b.md" is not allowed: it must not contain ".."'],
    ],
    [
      'a slash in front',
      ['/abs.md'],
      ['files.0.path: skill file path "/abs.md" is not allowed: it must not start with a slash'],
    ],
    [
      'no name at all',
      ['./'],
      ['files.0.path: skill file path "./" is not allowed: it names no file'],
    ],
    [
      'a name longer than a disk stores',
      [`docs/${'n'.repeat(256)}`],
      [
        `files.0.path: skill file path "docs/${'n'.repeat(155)}\u2026" is not allowed: each name may have 255 bytes, the whole path 1024`,
      ],
    ],
    [
      'another spelling than the one it is stored by',
      ['./a.md', 'docs//b.md'],
      ['files.0.path: write the path as "a.md"', 'files.1.path: write the path as "docs/b.md"'],
    ],
    [
      'letters outside ASCII',
      ['\u00e9.md'],
      ['files.0.path: path must be relative segments of [A-Za-z0-9._-]'],
    ],
    ['the same file twice', ['a.md', 'a.md'], ['files: duplicate file path: a.md']],
    [
      'a file over a folder',
      ['docs/a.md', 'docs'],
      [
        'files: skill file "docs" clashes with "docs/a.md": one name cannot be both a file and a folder',
      ],
    ],
    [
      'a file below SKILL.md',
      ['SKILL.md/x'],
      [
        'files: skill file "SKILL.md/x" clashes with "SKILL.md": one name cannot be both a file and a folder',
      ],
    ],
    [
      'folders that differ only in case',
      ['docs/a.md', 'Docs/b.md'],
      [
        'files: skill file "Docs/b.md" clashes with "docs": "Docs" differs from it only in upper/lower case or in how its letters are encoded',
      ],
    ],
    [
      'SKILL.md in any spelling, and nothing is said about a clash with it',
      ['SKILL.md', 'skill.md', './SKILL.md'],
      [`files.0.path: ${MAIN_FILE}`, `files.1.path: ${MAIN_FILE}`, `files.2.path: ${MAIN_FILE}`],
    ],
  ])('a file name that cannot be stored is refused in words: %s', (_what, paths, problems) => {
    const parsed = parseIntentChangeset(JSON.stringify(skillDraft(paths)))
    if (parsed.ok) throw new Error('the draft was accepted')
    expect(parsed.errors).toEqual(problems.map((problem) => `ops.0.payload.${problem}`))
  })

  test('file names up to the limits of a skill file are accepted', () => {
    const longPath = `${`${'n'.repeat(200)}/`.repeat(4)}${'n'.repeat(220)}`
    const paths = ['n'.repeat(255), `long/${longPath.slice(5)}`, 'docs/SKILL.md', 'a..b.md', '.env']
    expect(paths[1]).toHaveLength(1024)
    const parsed = parseIntentChangeset(JSON.stringify(skillDraft(paths)))
    expect(parsed.ok).toBe(true)
  })

  test('size invariant: max legal payload parses; oversize rejected with guidance', () => {
    // 8 files × 128 KiB = 1 MiB (per-skill cap) still under the 2 MiB changeset cap.
    const files = Array.from({ length: 8 }, (_, i) => ({
      path: `ref/f${i}.md`,
      content: 'a'.repeat(INTENT_LIMITS.maxSkillFileBytes),
    }))
    const big = changeset([
      {
        opId: 'op-1',
        action: 'create',
        resourceType: 'skill',
        tempRef: '$new:big',
        payload: { name: 'big', description: '', bodyMd: 'b', files },
      },
    ])
    const ok = parseIntentChangeset(JSON.stringify(big))
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.bytes).toBeLessThanOrEqual(INTENT_LIMITS.maxChangesetBytes)
    }

    // Two such skills push canonical JSON over 2 MiB → structured rejection.
    const tooBig = changeset([
      {
        opId: 'op-1',
        action: 'create',
        resourceType: 'skill',
        tempRef: '$new:big1',
        payload: { name: 'big1', description: '', bodyMd: 'b', files },
      },
      {
        opId: 'op-2',
        action: 'create',
        resourceType: 'skill',
        tempRef: '$new:big2',
        payload: { name: 'big2', description: '', bodyMd: 'b', files },
      },
      {
        opId: 'op-3',
        action: 'create',
        resourceType: 'skill',
        tempRef: '$new:big3',
        payload: { name: 'big3', description: '', bodyMd: 'b', files },
      },
    ])
    const rejected = parseIntentChangeset(JSON.stringify(tooBig))
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.errors[0]).toContain('changeset-too-large')
    }
  })

  test('canonicalIntentJson is key-order independent', () => {
    expect(canonicalIntentJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      canonicalIntentJson({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 }),
    )
  })

  test('repairs only the live GLM missing final-op brace shape', () => {
    const workflow = changeset([
      {
        opId: 'op-1',
        action: 'create',
        resourceType: 'workflow',
        tempRef: '$new:flow',
        payload: {
          name: 'flow',
          description: '',
          definition: {
            $schema_version: 4,
            inputs: [{ kind: 'text', key: 'goal', label: 'Goal', required: true }],
            nodes: [
              { id: 'input', kind: 'input', inputKey: 'goal' },
              { id: 'agent', kind: 'agent-single', agentRef: 'res#agent#1' },
              { id: 'output', kind: 'output' },
            ],
            edges: [],
          },
        },
      },
    ])
    const valid = JSON.stringify(workflow)
    const missingFinalOpBrace = valid.replace(/}}}]}$/, '}}]}')
    expect(missingFinalOpBrace).not.toBe(valid)

    const repaired = parseIntentChangeset(missingFinalOpBrace)
    expect(repaired.ok).toBe(true)
    if (!repaired.ok) throw new Error('unreachable')
    expect(repaired.jsonRepair).toEqual({
      kind: 'missing-final-op-object-close',
      offset: missingFinalOpBrace.length - 2,
    })
    expect(repaired.canonicalJson).toBe(canonicalIntentJson(workflow))
  })

  test('does not repair truncation, multiple missing braces, or other JSON syntax errors', () => {
    const valid = JSON.stringify(changeset([agentCreate()]))
    const cases = [
      valid.slice(0, -1),
      '{"$schema_version":1,"ops":[{"opId":"op-1","action":"create","resourceType":"agent","tempRef":"$new:a","payload":{"name":"a","description":"","outputs":[],"bodyMd":"" ]}',
      valid.replace('"auditor"', '"auditor",'),
      '{"$schema_version":1,"ops":[{"opId":"op-1"',
    ]
    for (const malformed of cases) {
      const parsed = parseIntentChangeset(malformed)
      expect(parsed.ok).toBe(false)
      if (parsed.ok) throw new Error('unreachable')
      expect(parsed.errors[0]).toStartWith('changeset-json-invalid:')
    }
  })
})

// Live-run regression (deepseek 2026-07-28): IntentOpSchema is a plain
// 12-branch union — zod v3 collapses its failure to `ops.0: Invalid input`,
// which the model self-fix loop cannot act on. formatChangesetIssues must
// recurse into the closest branch and name the offending fields.
describe('kind grammar at parse time', () => {
  test('invalid inputs[].kind / outputKinds values fail with the RFC-060 message', () => {
    const result = parseIntentChangeset(
      JSON.stringify({
        $schema_version: 1,
        ops: [
          {
            opId: 'op-1',
            action: 'create',
            resourceType: 'agent',
            tempRef: '$new:a',
            payload: {
              name: 'a',
              description: '',
              outputs: ['findings'],
              outputKinds: { findings: 'nonsense-kind' },
              inputs: [{ name: 'diff', kind: 'git-diff' }],
              bodyMd: 'x',
            },
          },
        ],
      }),
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.errors.some((e) => e.includes('registered base kind'))).toBe(true)
    expect(
      result.errors.some((e) => e.includes('outputKinds.findings') || e.includes('inputs.0.kind')),
    ).toBe(true)
  })
})

describe('formatChangesetIssues', () => {
  test('union failures surface field-level paths instead of Invalid input', () => {
    const result = parseIntentChangeset(
      JSON.stringify({
        $schema_version: 1,
        ops: [
          {
            opId: 'op-1',
            action: 'create',
            resourceType: 'agent',
            tempRef: '$new:auditor',
            // name missing + outputs wrong type → the agent-create branch
            payload: { description: 'x', outputs: 'findings', bodyMd: '' },
          },
        ],
      }),
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.errors.some((e) => e === 'ops.0: Invalid input')).toBe(false)
    expect(result.errors.some((e) => e.includes('ops.0.payload.name'))).toBe(true)
    expect(result.errors.some((e) => e.includes('ops.0.payload.outputs'))).toBe(true)
  })
})

describe('port payloads', () => {
  test('questions: bounds + duplicate ids', () => {
    const q = (id: string) => ({ id, question: 'pick', options: ['a', 'b'], multiSelect: false })
    expect(IntentQuestionsSchema.safeParse([q('q1'), q('q2')]).success).toBe(true)
    expect(IntentQuestionsSchema.safeParse([q('q1'), q('q1')]).success).toBe(false)
    expect(IntentQuestionsSchema.safeParse([]).success).toBe(false)
    expect(
      IntentQuestionsSchema.safeParse([
        { id: 'q1', question: 'one option', options: ['only'], multiSelect: false },
      ]).success,
    ).toBe(false)
  })

  test('mount requests: suggestion shape only', () => {
    expect(
      IntentMountRequestsSchema.safeParse([
        { resourceType: 'workflow', name: 'code-audit', reason: 'user mentioned it' },
      ]).success,
    ).toBe(true)
    expect(IntentMountRequestsSchema.safeParse([{ resourceType: 'user', name: 'x' }]).success).toBe(
      false,
    )
  })
})
