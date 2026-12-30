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
import { skillTokenFence } from '@/modules/resource-catalog/domain/skills/skillToken'
import { digestSortedTree } from '@/modules/resource-catalog/domain/skills/skillTreeDigest'
import { skillHistoryDefect } from '@/modules/resource-catalog/domain/skills/skillVersionHistory'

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
