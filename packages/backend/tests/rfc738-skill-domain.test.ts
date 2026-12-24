// RFC-738 T3 — the rules of skills, on values alone: no database, no disk. What they decide used to stand inside the
// services that applied it, some of it twice (the token codec, the reading of a SKILL.md, the names a workflow calls).
// The rules with a file of tests of their own are not repeated here: the token codec (`skill-token`), the recovery
// direction (`skill-op-recovery`), the tree diff (`skill-versioning`), the byte contract of SKILL.md
// (`rfc401-skill-write-stack`), the commit of a version (`rfc353-skill-version-commit-participant`).

import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import type { WorkflowDefinition } from '@agent-workflow/shared'

import {
  calledWorkflowNames,
  calledWorkgroupNames,
  callEdgeKey,
  frozenCallReferences,
} from '@/modules/resource-catalog/domain/callClosure'
import { createSkillBootAvailability } from '@/modules/resource-catalog/domain/skills/skillBootAvailability'
import {
  savedSkillDocument,
  skillMainDescription,
  skillMarkdownView,
} from '@/modules/resource-catalog/domain/skills/skillMarkdown'
import {
  assertSkillOperationRow,
  assertSkillOperationVersions,
  assertSkillVersionWritePhase,
  committedSkillDeletionBackup,
  committedSkillVersionHash,
  decodeSkillOperationIdentity,
  isCommittedSkillDeletion,
  pendingSkillOperation,
  skillVersionWriteTarget,
  type PendingSkillOperation,
  type SkillOperationRecord,
  type SkillOperationTarget,
  type SkillOperationTargetVersion,
} from '@/modules/resource-catalog/domain/skills/skillOperationRecovery'
import { skillTokenFence } from '@/modules/resource-catalog/domain/skills/skillToken'
import { digestSortedTree } from '@/modules/resource-catalog/domain/skills/skillTreeDigest'
import { skillHistoryDefect } from '@/modules/resource-catalog/domain/skills/skillVersionHistory'
import { DomainError } from '@/platform/errors/domainErrors'

/** What a call throws, as `code: message` for the errors that carry a code. */
function refusal(run: () => unknown): string | null {
  try {
    run()
    return null
  } catch (error) {
    if (error instanceof DomainError) return `${error.code}: ${error.message}`
    return (error as Error).message
  }
}

describe('precondition token', () => {
  test('the three values a transaction compares are the three of the token', () => {
    expect(skillTokenFence({ skillId: 's1', contentVersion: 3, metaRevision: 7 })).toEqual({
      expectedSkillId: 's1',
      expectedVersion: 3,
      expectedMetaRevision: 7,
    })
  })
})

describe('SKILL.md as the pages show it', () => {
  test('the name is left out, the description stands on its own, the rest is kept', () => {
    expect(
      skillMarkdownView('---\nname: old\ndescription: What it does\nlicense: MIT\n---\nBody\n'),
    ).toEqual({
      description: 'What it does',
      bodyMd: 'Body\n',
      frontmatterExtra: { license: 'MIT' },
    })
  })

  test('a description that is missing or is no text is missing', () => {
    expect(skillMarkdownView('---\nname: n\n---\nB').description).toBeNull()
    expect(skillMarkdownView('---\nname: n\ndescription: 12\n---\nB').description).toBeNull()
    expect(skillMarkdownView('---\nname: n\ndescription: ""\n---\nB').description).toBe('')
  })

  test('no frontmatter: everything is the body; nothing at all: nothing', () => {
    expect(skillMarkdownView('Just text')).toEqual({
      description: null,
      bodyMd: 'Just text',
      frontmatterExtra: {},
    })
    expect(skillMarkdownView('')).toEqual({ description: null, bodyMd: '', frontmatterExtra: {} })
  })

  test('a byte order mark in front is no part of the text', () => {
    const text = '---\nname: n\ndescription: D\nlicense: MIT\n---\nB'
    expect(skillMarkdownView(`\uFEFF${text}`)).toEqual(skillMarkdownView(text))
    expect(skillMarkdownView('\uFEFFonly words').bodyMd).toBe('only words')
  })

  test('a save keeps what it does not bring, and what it brings empty is empty', () => {
    const shown = {
      name: 'n',
      description: 'old',
      bodyMd: 'old body',
      frontmatterExtra: { license: 'MIT' },
    }
    expect(savedSkillDocument({}, shown)).toEqual(shown)
    expect(savedSkillDocument({ description: '', bodyMd: '' }, shown)).toEqual({
      name: 'n',
      description: '',
      bodyMd: '',
      frontmatterExtra: { license: 'MIT' },
    })
    expect(savedSkillDocument({ frontmatterExtra: {} }, shown).frontmatterExtra).toEqual({})
  })

  test('the description a tree brings: the declared one, empty without a file or a declaration', () => {
    expect(skillMainDescription(null)).toBe('')
    expect(skillMainDescription('no frontmatter')).toBe('')
    expect(skillMainDescription('---\nname: n\ndescription: D\n---\nB')).toBe('D')
    expect(skillMainDescription('---\nname: n\ndescription: [a]\n---\nB')).toBe('')
    // A byte order mark in front of the frontmatter does not hide it.
    expect(skillMainDescription('\uFEFF---\nname: n\ndescription: D\n---\nB')).toBe('D')
  })
})

describe('tree digest', () => {
  test('path, NUL, bytes, NUL, in the order given', () => {
    const files = new Map([
      ['SKILL.md', 'main'],
      ['docs/a.md', ''],
    ])
    const expected = createHash('sha256').update('SKILL.md\0main\0docs/a.md\0\0').digest('hex')
    expect(digestSortedTree([...files.keys()], (path) => Buffer.from(files.get(path)!))).toBe(
      expected,
    )
    expect(digestSortedTree([], () => new Uint8Array())).toBe(createHash('sha256').digest('hex'))
  })

  test('a name and its content cannot trade characters', () => {
    const digest = (path: string, content: string) =>
      digestSortedTree([path], () => Buffer.from(content))
    expect(digest('ab', 'c')).not.toBe(digest('a', 'bc'))
  })
})

describe('version history', () => {
  const v = (versionIndex: number, contentHash: string | null = 'h') => ({
    versionIndex,
    contentHash,
  })

  test('every version from the first to the current one, once, in any order', () => {
    expect(skillHistoryDefect(1, [v(1)])).toBeNull()
    expect(skillHistoryDefect(3, [v(2), v(3), v(1)])).toBeNull()
  })

  test('what is reported first: the current version, then the sequence, then a version without a digest', () => {
    const noCurrent = 'no current version row / hash'
    const incomplete = 'version history is not the complete 1..contentVersion sequence'
    expect(skillHistoryDefect(1, [])).toBe(noCurrent)
    expect(skillHistoryDefect(2, [v(1)])).toBe(noCurrent)
    expect(skillHistoryDefect(2, [v(1), v(2, null)])).toBe(noCurrent)
    expect(skillHistoryDefect(3, [v(1), v(3)])).toBe(incomplete)
    expect(skillHistoryDefect(2, [v(1), v(2), v(3)])).toBe(incomplete)
    expect(skillHistoryDefect(3, [v(1, null), v(3)])).toBe(incomplete)
    expect(skillHistoryDefect(3, [v(1), v(2, null), v(3)])).toBe('version 2 has no content hash')
  })
})

describe('availability of one session', () => {
  const ready = { reservationState: 'ready', versionState: 'snapshot-authoritative' }

  test('open until activated; then only what this session verified', () => {
    const availability = createSkillBootAvailability()
    expect(availability.isAvailable({ id: 'a', ...ready })).toBe(true)
    availability.markVerified('a')
    availability.activate()
    expect(availability.isAvailable({ id: 'a', ...ready })).toBe(false)
    availability.markVerified('a')
    expect(availability.isAvailable({ id: 'a', ...ready })).toBe(true)
    expect(availability.isAvailable({ id: 'b', ...ready })).toBe(false)
    availability.unmarkVerified('a')
    expect(availability.isAvailable({ id: 'a', ...ready })).toBe(false)
  })

  test('the pass that re-hashes the snapshots closes the gate and keeps the marks', () => {
    const availability = createSkillBootAvailability()
    availability.activate()
    availability.markVerified('written meanwhile')
    availability.ensureActive()
    expect(availability.isAvailable({ id: 'written meanwhile', ...ready })).toBe(true)

    const unopened = createSkillBootAvailability()
    unopened.ensureActive()
    expect(unopened.isAvailable({ id: 'a', ...ready })).toBe(false)
  })

  test('a mark is not enough for a skill that is not published or not trusted', () => {
    const availability = createSkillBootAvailability()
    availability.activate()
    availability.markVerified('a')
    expect(availability.isAvailable({ id: 'a', ...ready, reservationState: 'reserving' })).toBe(
      false,
    )
    expect(availability.isAvailable({ id: 'a', ...ready, versionState: 'quarantined' })).toBe(false)
    expect(availability.isAvailable({ id: 'a', versionState: 'snapshot-authoritative' })).toBe(true)
    // What a run is handed: the platform's own skills are gated, a repository's are not.
    expect(availability.isInjectable({ id: 'a', sourceKind: 'managed' })).toBe(true)
    expect(availability.isInjectable({ id: 'b', sourceKind: 'managed' })).toBe(false)
    expect(availability.isInjectable({ id: 'b', sourceKind: 'project' })).toBe(true)
  })
})

// -----------------------------------------------------------------------------
// Operations an older release left unfinished
// -----------------------------------------------------------------------------

function record(patch: Partial<SkillOperationRecord> = {}): SkillOperationRecord {
  return {
    opId: 'op1',
    skillId: 'sk1',
    kind: 'version-write',
    phase: 'fs-staged',
    preconditionJson: JSON.stringify({ skillId: 'sk1' }),
    stagingPath: 'skills/sk1/files.op-p.staged',
    backupPath: null,
    candidatePath: 'skills/sk1/versions/v2/files',
    targetVersion: 2,
    ...patch,
  }
}

function pending(patch: Partial<SkillOperationRecord>): PendingSkillOperation {
  const operation = pendingSkillOperation(record(patch))
  if (operation === null) throw new Error('nothing pending')
  return operation
}

describe('whose files an operation is about', () => {
  test('the two payloads', () => {
    expect(decodeSkillOperationIdentity('{"skillId":"sk1"}', 'sk1')).toEqual({ skillId: 'sk1' })
    expect(decodeSkillOperationIdentity('{"name":"old name"}', 'sk1')).toEqual({
      skillId: 'sk1',
      legacyName: 'old name',
    })
  })

  test.each([
    [null, 'skill-operation-payload-invalid: skill operation payload is missing'],
    ['{', 'skill-operation-payload-invalid: skill operation payload is not valid JSON'],
    ['[]', 'skill-operation-payload-invalid: skill operation payload must be an object'],
    ['null', 'skill-operation-payload-invalid: skill operation payload must be an object'],
    [
      '{}',
      'skill-operation-payload-invalid: skill operation payload must contain skillId or legacy name',
    ],
    [
      '{"skillId":""}',
      'skill-operation-payload-invalid: skill operation payload must contain skillId or legacy name',
    ],
    [
      '{"skillId":"sk1","name":"n"}',
      'skill-operation-payload-invalid: canonical skill operation payload must contain only skillId',
    ],
    [
      '{"name":"n","extra":1}',
      'skill-operation-payload-invalid: legacy skill operation payload must contain only name',
    ],
    [
      '{"skillId":"sk2"}',
      'skill-operation-identity-mismatch: skill operation payload does not match its skill_id',
    ],
    ['{"name":".."}', 'skill-identity-invalid: legacy skill name is not a safe path segment'],
  ])('%s', (payload, expected) => {
    expect(refusal(() => decodeSkillOperationIdentity(payload, 'sk1'))).toBe(expected)
  })
})

describe('what is left to settle, before anything is read', () => {
  const upgrade = 'skill-legacy-upgrade-requires-conversion'
  const byName = JSON.stringify({ name: 'old' })

  test('a finished one, or a phase its kind does not have: nothing', () => {
    expect(pendingSkillOperation(record({ phase: 'done' }))).toBeNull()
    expect(pendingSkillOperation(record({ kind: 'delete', phase: 'fs-versioned' }))).toBeNull()
  })

  test('the move to folders keyed by id is the upgrade’s to finish, whatever its phase', () => {
    for (const phase of ['intent', 'db-committed', 'done'])
      expect(refusal(() => pendingSkillOperation(record({ kind: 'migrate', phase })))).toBe(upgrade)
  })

  test('so is one that still goes by the old name, except a deletion that was committed', () => {
    const byOldName = (kind: SkillOperationRecord['kind'], phase: string) =>
      refusal(() => pendingSkillOperation(record({ kind, phase, preconditionJson: byName })))
    expect(byOldName('version-write', 'intent')).toBe(upgrade)
    expect(byOldName('reserve', 'db-committed')).toBe(upgrade)
    expect(byOldName('delete', 'fs-staged')).toBe(upgrade)
    expect(byOldName('delete', 'done')).toBe(upgrade)
    expect(byOldName('delete', 'db-committed')).toBeNull()
  })

  test('which way it goes', () => {
    expect(pending({ kind: 'reserve', phase: 'fs-published' }).direction).toBe('rollback')
    expect(pending({ kind: 'version-write', phase: 'fs-published' }).direction).toBe('rollforward')
    expect(isCommittedSkillDeletion(pending({ kind: 'delete', phase: 'db-committed' }))).toBe(true)
    expect(isCommittedSkillDeletion(pending({ kind: 'delete', phase: 'fs-staged' }))).toBe(false)
    expect(isCommittedSkillDeletion(pending({ phase: 'db-committed' }))).toBe(false)
  })
})

const authority = (kind: string, message: string) =>
  `skill-migration-operation-authority-invalid: ${kind} operation op1 ${message}`

describe('an operation against the rows', () => {
  const skill = (patch: Partial<SkillOperationTarget> = {}): SkillOperationTarget => ({
    reservationState: 'ready',
    versionState: 'snapshot-authoritative',
    contentVersion: 1,
    ...patch,
  })
  const version = (
    versionIndex: number,
    patch: Partial<SkillOperationTargetVersion> = {},
  ): SkillOperationTargetVersion => ({
    versionIndex,
    contentHash: `hash${versionIndex}`,
    path: `skills/sk1/versions/v${versionIndex}/files`,
    ...patch,
  })

  test('a committed deletion: the row is gone and the record says where the files went', () => {
    const deletion = pending({
      kind: 'delete',
      phase: 'db-committed',
      backupPath: 'skills/.trash/x',
    })
    expect(committedSkillDeletionBackup(deletion, false)).toBe('skills/.trash/x')
    const disagrees = authority('delete', 'disagrees with committed deletion authority')
    expect(refusal(() => committedSkillDeletionBackup(deletion, true))).toBe(disagrees)
    expect(
      refusal(() =>
        committedSkillDeletionBackup(pending({ kind: 'delete', phase: 'db-committed' }), false),
      ),
    ).toBe(disagrees)
  })

  test('any other: the row is there and says where the live files are', () => {
    const write = pending({})
    expect(
      refusal(() => assertSkillOperationRow(write, { livePath: 'skills/sk1/files' })),
    ).toBeNull()
    expect(refusal(() => assertSkillOperationRow(write, null))).toBe(
      authority('version-write', 'has no matching skills row'),
    )
    expect(refusal(() => assertSkillOperationRow(write, { livePath: null }))).toBe(
      authority('version-write', 'payload does not match its DB path generation'),
    )
  })

  test('a version that does not say where its files are stops every kind', () => {
    for (const kind of ['reserve', 'version-write', 'delete'] as const)
      expect(
        refusal(() =>
          assertSkillOperationVersions(pending({ kind }), skill(), [version(1, { path: null })]),
        ),
      ).toBe(authority(kind, 'payload does not match its DB path generation'))
  })

  describe('a creation', () => {
    const check = (
      phase: string,
      target: SkillOperationTarget,
      versions: readonly SkillOperationTargetVersion[],
    ) => assertSkillOperationVersions(pending({ kind: 'reserve', phase }), target, versions)
    const reserving = skill({ reservationState: 'reserving' })
    const empty = skill({ reservationState: 'reserving', contentVersion: 0 })

    test('its first version may be written before the operation says so, not before it staged', () => {
      expect(check('intent', empty, [])).toBeNull()
      expect(check('fs-staged', empty, [])).toBeNull()
      expect(check('fs-staged', reserving, [version(1)])).toBeNull()
      const early = authority('reserve', 'disagrees with v1 publication authority')
      expect(refusal(() => check('intent', reserving, [version(1)]))).toBe(early)
      expect(refusal(() => check('fs-published', empty, []))).toBe(early)
      expect(refusal(() => check('fs-staged', reserving, [version(2)]))).toBe(early)
      expect(
        refusal(() => check('fs-staged', { ...reserving, contentVersion: 2 }, [version(1)])),
      ).toBe(early)
    })

    test('published files are asked about: by the digest of the first version', () => {
      expect(check('fs-published', reserving, [version(1)])).toBe('hash1')
      expect(check('db-committed', skill(), [version(1)])).toBe('hash1')
      expect(
        refusal(() => check('fs-published', reserving, [version(1, { contentHash: null })])),
      ).toBe(authority('reserve', 'has no complete published v1 tree'))
    })

    test('the row says whether it is published, and a published one is trusted', () => {
      const state = authority('reserve', 'disagrees with reservation state')
      expect(refusal(() => check('fs-staged', skill(), [version(1)]))).toBe(state)
      expect(refusal(() => check('db-committed', reserving, [version(1)]))).toBe(state)
      expect(
        refusal(() =>
          check('db-committed', skill({ versionState: 'snapshot-unverified' }), [version(1)]),
        ),
      ).toBe(authority('reserve', 'has incomplete published row authority'))
    })
  })

  describe('a version', () => {
    const check = (
      phase: string,
      targetVersion: number | null,
      target: SkillOperationTarget,
      versions: readonly SkillOperationTargetVersion[],
    ) =>
      refusal(() =>
        assertSkillOperationVersions(pending({ phase, targetVersion }), target, versions),
      )
    const disagrees = authority('version-write', 'disagrees with version authority')

    test('before its commit it is the next one, after it the newest', () => {
      expect(check('fs-versioned', 2, skill(), [version(1)])).toBeNull()
      expect(
        check('db-committed', 2, skill({ contentVersion: 2 }), [version(2), version(1)]),
      ).toBeNull()
      expect(check('fs-versioned', 3, skill(), [version(1)])).toBe(disagrees)
      expect(check('fs-versioned', 1, skill(), [version(1)])).toBe(disagrees)
      expect(check('db-committed', 2, skill(), [version(1)])).toBe(disagrees)
      expect(check('db-committed', 1, skill({ contentVersion: 2 }), [version(1), version(2)])).toBe(
        disagrees,
      )
    })

    test('of a published skill whose number is its newest version', () => {
      expect(check('fs-versioned', 2, skill({ reservationState: 'reserving' }), [version(1)])).toBe(
        disagrees,
      )
      expect(check('fs-versioned', 2, skill({ contentVersion: 2 }), [version(1)])).toBe(disagrees)
    })

    test('and it has a number', () => {
      const none = authority('version-write', 'has no valid target version')
      expect(check('fs-versioned', null, skill(), [version(1)])).toBe(none)
      expect(check('fs-versioned', 0, skill(), [version(1)])).toBe(none)
    })
  })

  test('a deletion that was not committed: of a published skill', () => {
    const deletion = pending({ kind: 'delete', phase: 'fs-staged' })
    expect(assertSkillOperationVersions(deletion, skill(), [version(1)])).toBeNull()
    expect(
      refusal(() =>
        assertSkillOperationVersions(deletion, skill({ reservationState: 'reserving' }), []),
      ),
    ).toBe(authority('delete', 'does not target a ready skill'))
  })
})

describe('the version an interrupted write was making', () => {
  test('its number and its two places come from the record', () => {
    expect(skillVersionWriteTarget(record())).toEqual({
      skillId: 'sk1',
      operationId: 'op1',
      version: 2,
      stagingReference: 'skills/sk1/files.op-p.staged',
      versionReference: 'skills/sk1/versions/v2/files',
    })
    expect(refusal(() => skillVersionWriteTarget(record({ stagingPath: null })))).toBe(
      'version-write op1 is missing its staging path',
    )
    expect(refusal(() => skillVersionWriteTarget(record({ candidatePath: null })))).toBe(
      'version-write op1 is missing its candidate path',
    )
    expect(refusal(() => skillVersionWriteTarget(record({ targetVersion: null })))).toBe(
      'version-write op1 candidate path does not match its identity/phase payload',
    )
  })

  test('its row is there exactly when it was committed', () => {
    const phase = 'version-write op1 phase disagrees with target version authority'
    expect(refusal(() => assertSkillVersionWritePhase(record(), 'rollback', false))).toBeNull()
    expect(refusal(() => assertSkillVersionWritePhase(record(), 'rollback', true))).toBe(phase)
    expect(refusal(() => assertSkillVersionWritePhase(record(), 'rollforward', true))).toBeNull()
    expect(refusal(() => assertSkillVersionWritePhase(record(), 'rollforward', false))).toBe(phase)
  })

  test('a committed one is published from the snapshot its row describes', () => {
    const committed = { currentVersion: 2, namesTheSameFiles: true, contentHash: 'h' }
    const hash = (patch: Partial<Parameters<typeof committedSkillVersionHash>[1]>) =>
      refusal(() => committedSkillVersionHash(record(), { ...committed, ...patch }))
    expect(committedSkillVersionHash(record(), committed)).toBe('h')
    const superseded = "version-write op1 target is not the skill's current committed version"
    expect(hash({ currentVersion: 3 })).toBe(superseded)
    expect(hash({ currentVersion: null })).toBe(superseded)
    expect(hash({ namesTheSameFiles: false })).toBe(
      'version-write op1 target row files_path does not match its candidate',
    )
    expect(hash({ contentHash: null })).toBe(
      'version-write op1 target version has no content fingerprint',
    )
  })
})

// -----------------------------------------------------------------------------
// What a workflow calls
// -----------------------------------------------------------------------------

function calling(
  ...calls: ReadonlyArray<{ id: string; workflow?: string; workgroup?: string }>
): WorkflowDefinition {
  return {
    $schema_version: 4,
    inputs: [],
    nodes: calls.map(({ id, workflow, workgroup }) =>
      workflow === undefined
        ? { id, kind: 'call-workgroup', workgroupName: workgroup }
        : { id, kind: 'call-workflow', workflowName: workflow },
    ),
    edges: [],
    outputs: [],
  } as unknown as WorkflowDefinition
}

describe('the definitions a workflow calls', () => {
  test('each name once, in the order of the nodes; a call without a name is nobody’s', () => {
    const definition = calling(
      { id: 'a', workflow: 'two' },
      { id: 'b', workflow: 'one' },
      { id: 'c', workflow: 'two' },
      { id: 'd', workgroup: 'team' },
      { id: 'e' },
      { id: 'f', workgroup: 'crew' },
      { id: 'g', workgroup: 'team' },
    )
    expect(calledWorkflowNames(definition)).toEqual(['two', 'one'])
    expect(calledWorkgroupNames(definition)).toEqual(['team', 'crew'])
  })

  const closure = (value: object) => JSON.stringify({ workflows: {}, workgroups: {}, ...value })
  const frozen = (id: string, definition: WorkflowDefinition) => ({ id, version: 1, definition })
  const seen = (references: ReturnType<typeof frozenCallReferences>) => ({
    workflows: [...references!.workflows].map(([key, { id, name }]) => [key, id, name]),
    workgroups: [...references!.workgroupNames],
  })

  test('a frozen closure answers by edge: two calls of one name reach the two they were bound to', () => {
    const root = calling({ id: 'a', workflow: 'same' }, { id: 'b', workflow: 'same' })
    const inner = calling({ id: 'a', workgroup: 'team' }, { id: 'x', workgroup: 'unknown' })
    const json = closure({
      closureVersion: 2,
      workflows: {
        [callEdgeKey('root', 'a')]: frozen('w1', calling()),
        [callEdgeKey('root', 'b')]: frozen('w2', inner),
      },
      workgroups: { [callEdgeKey('w2', 'a')]: { id: 'g1', version: 1, group: {} } },
    })
    expect(seen(frozenCallReferences(json, { id: 'root', definition: root }))).toEqual({
      workflows: [
        ['w1', 'w1', 'same'],
        ['w2', 'w2', 'same'],
        ['same', 'w1', 'same'],
      ],
      workgroups: ['team'],
    })
    // A definition that is not stored yet has no edge in it.
    expect(seen(frozenCallReferences(json, { definition: root }))).toEqual({
      workflows: [],
      workgroups: [],
    })
  })

  test('a workflow whose name reads like an edge is not taken for that edge', () => {
    const json = closure({
      closureVersion: 2,
      workflows: {
        [callEdgeKey('root', 'a')]: frozen('w1', calling()),
        [callEdgeKey('root', 'b')]: frozen('w2', calling()),
      },
    })
    const definition = calling({ id: 'a', workflow: callEdgeKey('root', 'b') })
    expect(seen(frozenCallReferences(json, { id: 'root', definition })).workflows).toEqual([
      ['w1', 'w1', 'root#b'],
      ['root#b', 'w1', 'root#b'],
    ])
  })

  test('calls are followed to the last one, however long the chain, and round once', () => {
    const names = Array.from({ length: 60 }, (_, index) => `w${index}`)
    const after = (index: number) => names[(index + 1) % names.length]!
    const definition = (index: number) => calling({ id: 'next', workflow: after(index) })
    const json = closure({
      closureVersion: 2,
      workflows: Object.fromEntries(
        names.map((name, index) => [
          callEdgeKey(name, 'next'),
          frozen(after(index), definition((index + 1) % names.length)),
        ]),
      ),
    })
    const references = frozenCallReferences(json, { id: names[0]!, definition: definition(0) })
    expect([...references!.workflows.keys()].sort()).toEqual([...names].sort())
  })

  test('an old closure answers by name, and a circle of calls ends', () => {
    const root = calling({ id: 'a', workflow: 'child' }, { id: 'b', workflow: 'gone' })
    const json = closure({
      workflows: { child: frozen('w1', calling({ id: 'a', workflow: 'child' })) },
    })
    expect(seen(frozenCallReferences(json, { id: 'root', definition: root }))).toEqual({
      workflows: [
        ['w1', 'w1', 'child'],
        ['child', 'w1', 'child'],
      ],
      workgroups: [],
    })
  })

  test('a closure that cannot be read is none', () => {
    expect(frozenCallReferences('{', { definition: calling() })).toBeNull()
    expect(frozenCallReferences('{"closureVersion":2}', { definition: calling() })).toBeNull()
  })
})
