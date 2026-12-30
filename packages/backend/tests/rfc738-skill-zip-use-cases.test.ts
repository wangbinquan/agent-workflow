// RFC-738 — importing a skill archive, over in-memory ports: what the preview offers, what becomes of every candidate at
// the commit, in which order an overwrite is refused, and what reaches the write store (design §4.2).

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { strToU8, zipSync } from 'fflate'

import {
  SKILL_ZIP_LIMITS,
  type SkillZipCommitFailureCode,
  type SkillZipDecision,
  type SkillZipDecisionMap,
} from '@agent-workflow/shared'

import {
  decodeSkillToken,
  encodeSkillToken,
} from '@/modules/resource-catalog/domain/skills/skillToken'
import { ConflictError, ValidationError } from '@/platform/errors/domainErrors'
import { resetLoggerForTest, setLoggerStdoutWriterForTest } from '@/platform/logging/logger'

import {
  bytes,
  caller,
  EDITOR,
  importTarget,
  NEW_SKILL_ID,
  OWNER,
  SKILL_ID,
  skillRow,
  skillWorld,
  text,
  type SkillWorld,
} from './helpers/skillPortStandIns'

type Archive = { readonly encoding: 'base64'; readonly content: string }

const base64 = (content: Uint8Array | string): Archive => ({
  encoding: 'base64',
  content: Buffer.from(content).toString('base64'),
})
const zip = (files: Record<string, string>): Archive =>
  base64(
    zipSync(
      Object.fromEntries(Object.entries(files).map(([path, content]) => [path, strToU8(content)])),
    ),
  )
const main = (name: string, description = `about ${name}`, body = `${name} body\n`) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`
/** The same as an import writes it: the archive's text without the line break at its end. */
const rendered = (name: string) => main(name, `about ${name}`, `${name} body`)

const preview = (world: SkillWorld, archive: Archive, as = caller()) =>
  world.application.zipImport.parse(as, { archive })
const commit = (world: SkillWorld, archive: Archive, decisions: SkillZipDecisionMap) =>
  world.application.zipImport.commit(caller(), { archive, decisions })

let logged: Record<string, unknown>[] = []
beforeEach(() => {
  logged = []
  setLoggerStdoutWriterForTest((line: string) => {
    logged.push({ line })
  })
})
afterEach(resetLoggerForTest)

const NOTHING = { created: [], updated: [], skipped: [], failed: [] }

describe('an archive that is none', () => {
  test('is refused by both steps with a rejection, before anything is asked', async () => {
    const tooLong = 'A'.repeat(Math.ceil(SKILL_ZIP_LIMITS.totalBytes / 3) * 4 + 4)
    for (const [archive, code] of [
      [{ encoding: 'base64', content: tooLong }, 'zip-limit-exceeded'],
      [{ encoding: 'base64', content: 'not base64!' }, 'zip-decode-failed'],
      [{ encoding: 'base64', content: 'abc' }, 'zip-decode-failed'],
      [base64('no archive'), 'zip-decode-failed'],
    ] as const) {
      const world = skillWorld()
      // Neither step may throw before it has returned its promise.
      const answers = await Promise.allSettled([
        preview(world, archive),
        commit(world, archive, {}),
      ])
      for (const answer of answers)
        expect(answer).toMatchObject({ status: 'rejected', reason: { code } })
      expect(world.calls).toEqual([])
    }
  })
})

const TOO_LONG = 'n'.repeat(256)
/** One good skill, one with two files a disk may not tell apart, one with a name longer than a disk stores. */
const WITH_BAD_NAMES = zip({
  'alpha/SKILL.md': main('alpha'),
  'beta/SKILL.md': main('beta'),
  'beta/Docs/a.md': 'a',
  'beta/docs/A.md': 'b',
  'gamma/SKILL.md': main('gamma'),
  [`gamma/${TOO_LONG}`]: 'n',
})

describe('preview', () => {
  test('offers what is available and may be changed, in the order of owner and id, and asks once', async () => {
    const world = skillWorld()
    world.writable = new Set(['sk_b', 'sk_a', 'sk_0', 'sk_hidden'])
    world.targets = [
      importTarget({ id: 'sk_0', ownerUserId: 'u_z' }),
      importTarget({ id: 'sk_b', ownerUserId: 'u_a' }),
      importTarget({ id: 'sk_a', ownerUserId: 'u_a', visibility: 'public', aclRevision: 9 }),
      importTarget({ id: 'sk_nobody', ownerUserId: null, visibility: 'public' }),
      importTarget({ id: 'sk_hidden', ownerUserId: 'u_a', available: false }),
      importTarget({ id: 'sk_read', ownerUserId: 'u_a', visibility: 'public' }),
    ]
    const { skills, errors } = await preview(
      world,
      zip({ 'alpha/SKILL.md': main('alpha'), 'alpha/a.txt': 'abc', 'beta/SKILL.md': main('beta') }),
    )
    expect(world.calls).toEqual(['rows.importTargets alpha,beta', `access.writableIds ${EDITOR}`])
    expect(errors).toEqual([])
    const [alpha, beta] = skills
    expect(alpha).toMatchObject({
      name: 'alpha',
      description: 'about alpha',
      fileCount: 2,
      totalBytes: main('alpha').length + 3,
      warnings: [],
    })
    // Somebody else's skills of the same name are no conflict.
    expect(alpha).not.toHaveProperty('conflict')
    expect(alpha!.overwriteCandidates.map(({ skillId }) => skillId)).toEqual([
      'sk_a',
      'sk_b',
      'sk_0',
    ])
    expect(alpha!.overwriteCandidates[0]).toEqual({
      skillId: 'sk_a',
      ownerUserId: 'u_a',
      visibility: 'public',
      expectedAclRevision: 9,
      expectedToken: encodeSkillToken({ skillId: 'sk_a', contentVersion: 5, metaRevision: 7 }),
    })
    expect(beta).toMatchObject({ name: 'beta', overwriteCandidates: [] })
  })

  test('says what of a candidate the import will not take as it is written', async () => {
    const { skills } = await preview(
      skillWorld(),
      zip({ 'alpha/SKILL.md': '---\nname: other\ndescription: 7\n---\nbody\n' }),
    )
    expect(skills.map(({ name, warnings }) => [name, warnings])).toEqual([
      [
        'alpha',
        [
          'description must be string; ignored',
          "SKILL.md name='other' will be replaced by directory name 'alpha' on import",
        ],
      ],
    ])
  })

  test('a name the caller has taken is a conflict, also when that skill cannot be used at the moment', async () => {
    for (const available of [true, false]) {
      const world = skillWorld()
      world.targets = [importTarget({ ownerUserId: EDITOR, available })]
      const { skills } = await preview(world, zip({ 'alpha/SKILL.md': main('alpha') }))
      expect(skills[0]).toMatchObject({ conflict: 'managed' })
      expect(skills[0]!.overwriteCandidates).toHaveLength(available ? 1 : 0)
    }
  })

  test('somebody who may change everything is offered everybody’s, a skill of nobody first', async () => {
    const world = skillWorld()
    world.targets = [
      importTarget({ id: 'sk_1', ownerUserId: 'u_1' }),
      importTarget({ id: 'sk_0', ownerUserId: null }),
    ]
    const { skills } = await preview(
      world,
      zip({ 'alpha/SKILL.md': main('alpha') }),
      caller('u_admin', 'admin'),
    )
    expect(skills[0]!.overwriteCandidates.map(({ skillId }) => skillId)).toEqual(['sk_0', 'sk_1'])
  })

  test('what in the archive is no skill is told beside the skills', async () => {
    const { skills, errors } = await preview(
      skillWorld(),
      zip({ 'alpha/SKILL.md': main('alpha'), 'Bad Name/SKILL.md': main('x'), 'empty/a.txt': '' }),
    )
    expect(skills.map(({ name }) => name)).toEqual(['alpha'])
    expect(errors.map(({ path, code }) => [path, code])).toEqual([
      ['Bad Name', 'skill-name-invalid'],
      ['empty', 'skill-md-missing'],
    ])
  })

  // RFC-746 E: such a skill used to be offered; written, it failed with the words of the operating system or lost a file.
  test('a skill with a file name that cannot be stored is not offered, and the file is named; the others are', async () => {
    const { skills, errors } = await preview(skillWorld(), WITH_BAD_NAMES)
    expect(skills.map(({ name }) => name)).toEqual(['alpha'])
    expect(errors.map(({ path, code }) => [path, code])).toEqual([
      ['beta/docs/A.md', 'skill-file-path-conflict'],
      [`gamma/${TOO_LONG}`, 'skill-file-path-invalid'],
    ])
    expect(errors[0]!.message).toContain('skill file "docs/A.md" clashes with "Docs/a.md"')
  })
})

describe('commit: every candidate lands in one list', () => {
  test('left out: not decided, decided against, and decided about something the archive does not hold', async () => {
    const world = skillWorld()
    const outcome = await commit(
      world,
      zip({ 'alpha/SKILL.md': main('alpha'), 'beta/SKILL.md': main('beta') }),
      { nothing: { action: 'import' }, beta: { action: 'skip' } },
    )
    expect(outcome).toEqual({
      ...NOTHING,
      skipped: [
        { name: 'alpha', reason: 'no decision in request' },
        { name: 'beta', reason: 'skipped by user' },
        { name: 'nothing', reason: 'no matching candidate in zip' },
      ],
    })
    expect(world.calls).toEqual([])
  })

  test('asked for a skill the preview did not offer for a file name, it says what the preview said; the rest goes on', async () => {
    const { errors } = await preview(skillWorld(), WITH_BAD_NAMES)
    const world = skillWorld()
    const { created, ...rest } = await commit(world, WITH_BAD_NAMES, {
      alpha: { action: 'import' },
      beta: { action: 'rename', newName: 'delta' },
      gamma: { action: 'skip' },
    })
    expect(created).toHaveLength(1)
    expect(rest).toEqual({
      updated: [],
      skipped: [{ name: 'gamma', reason: 'no matching candidate in zip' }],
      failed: [{ name: 'beta', code: 'skill-file-path-conflict', message: errors[0]!.message }],
    })
    expect(world.requests.create.map(({ name }) => name)).toEqual(['alpha'])
  })

  test('new: the caller owns it, with every file of the directory and a SKILL.md under the name it gets', async () => {
    for (const [decision, name] of [
      [{ action: 'import' }, 'alpha'],
      [{ action: 'rename', newName: 'gamma' }, 'gamma'],
    ] as const) {
      const world = skillWorld()
      const outcome = await commit(
        world,
        zip({ 'alpha/SKILL.md': main('written-by-hand', 'd'), 'alpha/docs/a.txt': 'abc' }),
        { alpha: decision },
      )
      expect(world.calls).toEqual([
        `rows.importTargets ${name}`,
        `rows.nameTaken ${EDITOR} ${name}`,
        'writes.create',
        `rows.get ${NEW_SKILL_ID}`,
      ])
      const [request] = world.requests.create
      expect(request).toMatchObject({
        name,
        description: 'd',
        ownerUserId: EDITOR,
        authorUserId: EDITOR,
      })
      if (request?.initial.kind !== 'files') throw new Error('it did not hand over the files')
      expect(request.initial.files.map(({ path, content }) => [path, text(content)])).toEqual([
        ['SKILL.md', main('written-by-hand', 'd', 'written-by-hand body\n')],
        ['docs/a.txt', 'abc'],
      ])
      expect(text(request.initial.mainContent!)).toBe(
        `---\nname: ${name}\ndescription: d\n---\nwritten-by-hand body`,
      )
      expect(outcome).toEqual({
        ...NOTHING,
        created: [expect.objectContaining({ id: NEW_SKILL_ID, name })],
      })
    }
  })

  test('refused: a name that is none', async () => {
    const outcome = await commit(skillWorld(), zip({ 'alpha/SKILL.md': main('alpha') }), {
      alpha: { action: 'rename', newName: 'Not A Name' },
    })
    expect(outcome.failed).toEqual([
      {
        name: 'alpha',
        code: 'skill-name-invalid',
        message: "target name 'Not A Name' is not a valid skill name",
      },
    ])
  })

  test('refused: a name another candidate of this import took — but only once that one is written', async () => {
    const archive = zip({ 'alpha/SKILL.md': main('alpha'), 'beta/SKILL.md': main('beta') })
    const decisions: SkillZipDecisionMap = {
      alpha: { action: 'rename', newName: 'gamma' },
      beta: { action: 'rename', newName: 'gamma' },
    }
    const both = await commit(skillWorld(), archive, decisions)
    expect(both.created).toHaveLength(1)
    expect(both.failed).toEqual([
      {
        name: 'beta',
        code: 'skill-rename-conflict',
        message: "target name 'gamma' already taken by another candidate in this import",
      },
    ])

    const world = skillWorld()
    let first = true
    const { create } = world.ports.writes
    world.ports.writes.create = async (request) => {
      if (!first) return create(request)
      first = false
      throw new Error('no room')
    }
    const second = await commit(world, archive, decisions)
    expect(second.failed.map(({ name }) => name)).toEqual(['alpha'])
    expect(second.created).toHaveLength(1)
  })

  test('refused: a name the caller has taken; somebody else’s is free', async () => {
    const taken = async (target: Parameters<typeof importTarget>[0]) => {
      const world = skillWorld()
      world.targets = [importTarget(target)]
      return commit(world, zip({ 'alpha/SKILL.md': main('alpha') }), {
        alpha: { action: 'import' },
      })
    }
    expect((await taken({ ownerUserId: EDITOR })).failed).toEqual([
      {
        name: 'alpha',
        code: 'skill-rename-conflict',
        message:
          "skill 'alpha' already exists for this owner; pick a different name or choose Overwrite",
      },
    ])
    expect((await taken({ ownerUserId: EDITOR, available: false })).failed).toEqual([
      {
        name: 'alpha',
        code: 'skill-rename-conflict',
        message:
          "target name 'alpha' is held by an unavailable skill for this owner; pick a different name",
      },
    ])
    expect((await taken({ ownerUserId: OWNER })).created).toHaveLength(1)
  })
})

// ---------------------------------------------------------------- overwrite

const OVERWRITE = {
  action: 'overwrite',
  skillId: SKILL_ID,
  expectedOwnerUserId: OWNER,
  expectedVisibility: 'private',
  expectedAclRevision: 3,
  expectedToken: encodeSkillToken({ skillId: SKILL_ID, contentVersion: 5, metaRevision: 7 }),
} satisfies SkillZipDecision

function overwriteWorld() {
  const world = skillWorld()
  world.targets = [importTarget()]
  return world
}
const ALPHA = zip({ 'alpha/SKILL.md': main('alpha'), 'alpha/a.txt': 'abc' })

describe('commit over an existing skill', () => {
  test('hands the whole tree over, with every value the preview showed', async () => {
    const world = overwriteWorld()
    const outcome = await commit(world, ALPHA, { alpha: OVERWRITE })
    expect(world.calls).toEqual([
      `rows.importTarget ${SKILL_ID}`,
      `access.canView ${EDITOR} ${SKILL_ID}`,
      `access.canEdit ${EDITOR} ${SKILL_ID}`,
      `content.readMain ${SKILL_ID}@5`,
      'writes.advance',
      `rows.get ${SKILL_ID}`,
    ])
    const [request] = world.requests.advance
    expect(request).toMatchObject({
      skillId: SKILL_ID,
      description: 'about alpha',
      authorUserId: EDITOR,
      fence: {
        expectedSkillId: SKILL_ID,
        expectedVersion: 5,
        expectedMetaRevision: 7,
        expectedOwnerUserId: OWNER,
        expectedAclRevision: 3,
        expectedVisibility: 'private',
      },
    })
    if (request?.change.kind !== 'replace-files') throw new Error('it did not replace the files')
    expect(request.change.files.map(({ path }) => path)).toEqual(['SKILL.md', 'a.txt'])
    expect(text(request.change.mainContent!)).toBe(rendered('alpha'))
    expect(outcome).toEqual({
      ...NOTHING,
      updated: [skillRow({ contentVersion: 6, description: 'about alpha' })],
    })
  })

  const gone = 'the previewed overwrite target is no longer available; review the ZIP again'
  const steps: readonly [
    step: string,
    breaks: (world: SkillWorld) => void,
    code: SkillZipCommitFailureCode,
    message: string,
  ][] = [
    ['it is there', (w) => void (w.targets = []), 'resource-operation-stale', gone],
    ['the caller may see it', (w) => void (w.visible = false), 'resource-operation-stale', gone],
    [
      'the caller may change it',
      (w) => void (w.editable = false),
      'skill-overwrite-forbidden',
      'you can no longer overwrite the previewed skill; review the ZIP again',
    ],
    [
      'it can be used',
      (w) => void (w.targets = w.targets.map((row) => ({ ...row, available: false }))),
      'resource-operation-stale',
      gone,
    ],
    [
      'it is what the preview showed',
      (w) => void (w.targets = w.targets.map((row) => ({ ...row, contentVersion: 6 }))),
      'resource-operation-stale',
      'the previewed overwrite target changed; review the ZIP again',
    ],
    [
      'the write goes through',
      (w) => w.fail('writes.advance', new Error('no room')),
      'skill-write-failed',
      'no room',
    ],
  ]
  for (const [index, [step, , code, message]] of steps.entries()) {
    test(`refuses in this order: ${index + 1}. ${step}`, async () => {
      const world = overwriteWorld()
      for (const [, breaks] of steps.slice(index).reverse()) breaks(world)
      expect(await commit(world, ALPHA, { alpha: OVERWRITE })).toEqual({
        ...NOTHING,
        failed: [{ name: 'alpha', code, message }],
      })
      expect(world.requests.advance).toEqual([])
    })
  }

  test('every value the preview showed is compared, and so is the name', async () => {
    const token = (part: object) =>
      encodeSkillToken({ skillId: SKILL_ID, contentVersion: 5, metaRevision: 7, ...part })
    const drifted: [Partial<typeof OVERWRITE>, Parameters<typeof importTarget>[0]?][] = [
      [{ expectedToken: 'no token' }],
      [{ expectedToken: token({ skillId: 'another' }) }],
      [{ expectedToken: token({ contentVersion: 4 }) }],
      [{ expectedToken: token({ metaRevision: 6 }) }],
      [{ expectedAclRevision: 2 }],
      [{}, { ownerUserId: null }],
      [{}, { visibility: 'public' }],
      [{}, { name: 'renamed' }],
    ]
    for (const [decided, now] of drifted) {
      const world = overwriteWorld()
      world.targets = [importTarget(now)]
      const { failed } = await commit(world, ALPHA, { alpha: { ...OVERWRITE, ...decided } })
      expect(failed).toEqual([
        {
          name: 'alpha',
          code: 'resource-operation-stale',
          message: 'the previewed overwrite target changed; review the ZIP again',
        },
      ])
    }
    expect(decodeSkillToken(OVERWRITE.expectedToken)).not.toBeNull()
  })

  test('the old bytes of SKILL.md stay where they say the same, and an unreadable old file is no obstacle', async () => {
    const written = async (bend: (world: SkillWorld) => void) => {
      const world = overwriteWorld()
      bend(world)
      expect((await commit(world, ALPHA, { alpha: OVERWRITE })).failed).toEqual([])
      const change = world.requests.advance[0]!.change
      return change.kind === 'replace-files' ? text(change.mainContent!) : change.kind
    }
    const same = '\uFEFF---\ndescription: "about alpha"\nname: alpha\n---\n\nalpha body\n\n'
    expect(await written((world) => void (world.main = bytes(same)))).toBe(same)
    expect(await written((world) => void (world.main = null))).toBe(rendered('alpha'))
    expect(await written((world) => world.fail('content.readMain', new Error('EIO')))).toBe(
      rendered('alpha'),
    )
  })

  test('a skill that is gone right after it was written is in no list', async () => {
    const world = overwriteWorld()
    world.then('writes.advance', () => world.vanish())
    expect(await commit(world, ALPHA, { alpha: OVERWRITE })).toEqual(NOTHING)
    expect(world.requests.advance).toHaveLength(1)
  })
})

describe('a write that fails', () => {
  const conflict = (code: string) => new ConflictError(code, `${code} came back`)

  test('is told by the code a check before it would have used, and the rest goes on', async () => {
    for (const [error, overNew, overExisting] of [
      [conflict('skill-name-in-use'), 'skill-rename-conflict', 'skill-rename-conflict'],
      [conflict('resource-operation-stale'), 'skill-write-failed', 'resource-operation-stale'],
      [conflict('skill-operation-busy'), 'skill-write-failed', 'skill-write-failed'],
      // A disk may take fewer names than the rule, or fold more of them together.
      [
        conflict('skill-file-path-conflict'),
        'skill-file-path-conflict',
        'skill-file-path-conflict',
      ],
      [
        new ValidationError('skill-file-path-invalid', 'not on this disk'),
        'skill-file-path-invalid',
        'skill-file-path-invalid',
      ],
      [new Error('no room'), 'skill-write-failed', 'skill-write-failed'],
      ['just text', 'skill-write-failed', 'skill-write-failed'],
    ] as const) {
      const message = error instanceof Error ? error.message : error
      const world = overwriteWorld()
      world.fail('writes.create', error)
      world.fail('writes.advance', error)
      const outcome = await commit(
        world,
        zip({
          'new/SKILL.md': main('new'),
          'alpha/SKILL.md': main('alpha'),
          'zeta/SKILL.md': main('zeta'),
        }),
        { new: { action: 'import' }, alpha: OVERWRITE, zeta: { action: 'skip' } },
      )
      expect(outcome).toEqual({
        ...NOTHING,
        skipped: [{ name: 'zeta', reason: 'skipped by user' }],
        failed: [
          { name: 'new', code: overNew, message },
          { name: 'alpha', code: overExisting, message },
        ],
      })
    }
  })

  test('leaves one line in the log, naming the candidate and where it was to go', async () => {
    const world = skillWorld()
    world.fail('writes.create', new Error('no room'))
    await commit(world, zip({ 'alpha/SKILL.md': main('alpha') }), {
      alpha: { action: 'rename', newName: 'gamma' },
    })
    expect(logged).toHaveLength(1)
    const [{ line }] = logged as [{ line: string }]
    expect(line).toContain('skill-zip')
    expect(line).toContain('zip-commit: skill write failed')
    for (const field of ['alpha', 'gamma', 'no room']) expect(line).toContain(field)
  })
})
