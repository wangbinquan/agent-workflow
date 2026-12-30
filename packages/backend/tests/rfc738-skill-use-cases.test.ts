// RFC-738 — the skill use cases, over in-memory ports.
//
// Two things are locked here that no test over a database shows:
//   - which refusal comes first when several apply (design §4.2). For every step of an operation this step and all later
//     ones are made to fail at once, and the answer has to be this step's;
//   - what a use case hands to the write store: the change, the description, the author, and the values the transaction
//     has to find unchanged.
// The answers themselves, the statements and what lies in the files afterwards are in the golden tests
// (`rfc738-skill-*-goldens`). The import of an archive has its own file, `rfc738-skill-zip-use-cases`.
//
// Since RFC-746 the use cases settle which file a typed name means, before a store is asked for it: a name that cannot
// be one is refused here, and the file operations below are called with `./notes.md` for the file `notes.md`.

import { describe, expect, test } from 'bun:test'

import {
  decodeSkillToken,
  encodeSkillToken,
} from '@/modules/resource-catalog/domain/skills/skillToken'
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@/platform/errors/domainErrors'

import {
  bytes,
  caller,
  forbidden,
  NEW_SKILL_ID,
  OWNER,
  SKILL_ID,
  skillRow,
  skillWorld,
  text,
  versionRow,
  type SkillWorld,
} from './helpers/skillPortStandIns'

const json = (body: unknown) => ({
  kind: 'json-body' as const,
  body: typeof body === 'string' ? body : JSON.stringify(body),
})
const TOKEN = encodeSkillToken({ skillId: SKILL_ID, contentVersion: 5, metaRevision: 7 })
const STALE = encodeSkillToken({ skillId: SKILL_ID, contentVersion: 4, metaRevision: 7 })
const FENCE = {
  expectedSkillId: SKILL_ID,
  expectedVersion: 5,
  expectedMetaRevision: 7,
  expectedOwnerUserId: OWNER,
}
const AGENT = { id: 'a1', name: 'reviewer', ownerUserId: OWNER, visibility: 'private' as const }

// ---------------------------------------------------------------- which refusal comes first

/**
 * What a refusal has to look like: its class, its code and, where two steps share those, a word of its text; or the
 * very error a port threw.
 */
type Refusal =
  | readonly [new (...args: never[]) => Error, code: string, says?: string]
  | 'thrown'
  | 'plain'

interface Step<Input> {
  readonly step: string
  readonly breaks: (world: SkillWorld, input: { -readonly [K in keyof Input]: Input[K] }) => void
  readonly refusal: Refusal
}

const failed = (step: string) => new Error(`${step} failed`)

const invisible = <Input>(): Step<Input>[] => [
  {
    step: 'there is such a skill',
    breaks: (world) => world.skills.clear(),
    refusal: [NotFoundError, 'skill-not-found'],
  },
  {
    step: 'the caller may see it',
    breaks: (world) => void (world.visible = false),
    refusal: [NotFoundError, 'skill-not-found'],
  },
]
const editable = <Input>(): Step<Input> => ({
  step: 'the caller may change it',
  breaks: (world) => world.fail('access.requireResourceEdit', forbidden()),
  refusal: [ForbiddenError, 'resource-forbidden'],
})
const port = <Input>(call: Parameters<SkillWorld['fail']>[0]): Step<Input> => ({
  step: call,
  breaks: (world) => world.fail(call, failed(call)),
  refusal: 'thrown',
})
const aName = <Input extends { path: string }>(): Step<Input>[] => [
  port('content.listFiles'),
  {
    step: 'the path can be a name',
    breaks: (_world, input) => void (input.path = '../notes.md'),
    refusal: [ValidationError, 'skill-file-path-invalid'],
  },
]
const notMain = <Input extends { path: string }>(): Step<Input>[] => [
  {
    step: 'the path is not SKILL.md',
    breaks: (_world, input) => void (input.path = 'SKILL.md'),
    refusal: [ConflictError, 'skill-md-protected'],
  },
  ...aName<Input>(),
  {
    step: 'nor another name of it',
    breaks: (world) => void world.aliasesOfMain.add('notes.md'),
    refusal: [ConflictError, 'skill-md-protected'],
  },
]

/** Which members were asked; what a refusal asks for its own answer (who refers to the skill) is no step. */
const askedMembers = (world: SkillWorld): string[] =>
  world.calls
    .map((call) => call.split(' ')[0]!)
    .filter((member) => member !== 'access.discloseReferences')

/**
 * Runs the operation once per step, with that step and every later one failing. The members asked until then are the
 * ones the undisturbed run begins with: a refused operation asked nothing a later step needs, and wrote nothing.
 */
function refusesInOrder<Input extends object>(
  title: string,
  input: Input,
  call: (world: SkillWorld, input: Input) => Promise<unknown>,
  steps: readonly Step<Input>[],
) {
  describe(title, () => {
    test('undisturbed it goes through', async () => {
      await call(skillWorld(), { ...input })
    })
    for (const [index, { step, refusal }] of steps.entries()) {
      test(`${index + 1}. ${step}`, async () => {
        const undisturbed = skillWorld()
        await call(undisturbed, { ...input })

        const world = skillWorld()
        const bent = { ...input }
        for (const later of steps.slice(index).reverse()) later.breaks(world, bent)
        const error = await call(world, bent).then(
          () => 'it went through',
          (reason: unknown) => reason,
        )
        if (refusal === 'thrown') expect(error).toEqual(failed(step))
        else if (refusal === 'plain') {
          expect(error).toBeInstanceOf(Error)
          expect(error).not.toHaveProperty('code')
        } else {
          expect(error).toBeInstanceOf(refusal[0])
          expect(error).toMatchObject({ code: refusal[1] })
          if (refusal[2] !== undefined) expect((error as Error).message).toContain(refusal[2])
        }
        const members = askedMembers(world)
        expect(members).toEqual(askedMembers(undisturbed).slice(0, members.length))
      })
    }
  })
}

refusesInOrder(
  'create refuses in this order',
  { body: json({ name: 'beta', description: 'd', bodyMd: 'body' }) },
  (world, { body }) => world.application.commands.create(caller(), { submission: body }),
  [
    {
      step: 'the request is one',
      breaks: (_world, input) => void (input.body = json({ name: 'Not A Name' })),
      refusal: [ValidationError, 'skill-invalid'],
    },
    {
      step: 'the caller has no skill of this name',
      breaks: (world) => void (world.taken = true),
      refusal: [ConflictError, 'skill-name-in-use'],
    },
    port('writes.create'),
    {
      step: 'it can be read back',
      breaks: (world) => world.then('writes.create', () => world.skills.delete(NEW_SKILL_ID)),
      refusal: 'plain',
    },
  ],
)

refusesInOrder(
  'save refuses in this order',
  { id: SKILL_ID, body: json({ bodyMd: 'new body', expectedToken: TOKEN }) },
  (world, { id, body }) => world.application.commands.save(caller(), { id, submission: body }),
  [
    {
      step: 'the request is one',
      breaks: (_world, input) => void (input.body = json({ bodyMd: 'new body' })),
      refusal: [ValidationError, 'skill-content-invalid'],
    },
    ...invisible<{ id: string; body: ReturnType<typeof json> }>(),
    editable(),
    {
      step: 'it is still there',
      breaks: (world) => void world.snapshots.set(SKILL_ID, null),
      refusal: [NotFoundError, 'skill-not-found'],
    },
    {
      step: 'the token is one',
      breaks: (_world, input) =>
        void (input.body = json({ bodyMd: 'new body', expectedToken: 'no token' })),
      refusal: [ValidationError, 'skill-token-invalid'],
    },
    {
      step: 'the token is the current one',
      breaks: (_world, input) =>
        void (input.body = json({ bodyMd: 'new body', expectedToken: STALE })),
      refusal: [ConflictError, 'resource-operation-stale'],
    },
    port('content.readMain'),
    port('writes.advance'),
    {
      step: 'it is there after the write',
      breaks: (world) => world.then('writes.advance', () => world.vanish()),
      refusal: [NotFoundError, 'skill-not-found'],
    },
  ],
)

refusesInOrder(
  'writing a file refuses in this order',
  { id: SKILL_ID, path: './notes.md', body: json({ content: 'more', expectedToken: TOKEN }) },
  (world, { id, path, body }) =>
    world.application.fileCommands.write(caller(), { id, path, submission: body }),
  [
    {
      step: 'a path is given',
      breaks: (_world, input) => void (input.path = ''),
      refusal: [ValidationError, 'path-required'],
    },
    {
      step: 'the request is one',
      breaks: (_world, input) => void (input.body = json({ content: 1 })),
      refusal: [ValidationError, 'skill-file-invalid'],
    },
    ...invisible<{ id: string; path: string; body: ReturnType<typeof json> }>(),
    editable(),
    ...notMain<{ id: string; path: string; body: ReturnType<typeof json> }>(),
    {
      step: 'the token is one',
      breaks: (_world, input) =>
        void (input.body = json({ content: 'more', expectedToken: 'no token' })),
      refusal: [ValidationError, 'skill-token-invalid'],
    },
    port('writes.advance'),
    port('rows.snapshot'),
  ],
)

refusesInOrder(
  'deleting a file refuses in this order',
  { id: SKILL_ID, path: './notes.md', body: json({}), token: TOKEN },
  (world, { id, path, body, token }) =>
    world.application.fileCommands.delete(caller(), {
      id,
      path,
      expectedToken: token,
      submission: body,
    }),
  [
    ...invisible<{ id: string; path: string; body: ReturnType<typeof json>; token: string }>(),
    editable(),
    {
      step: 'a path is given',
      breaks: (_world, input) => void (input.path = ''),
      refusal: [ValidationError, 'path-required'],
    },
    {
      step: 'the request is JSON',
      breaks: (_world, input) => void (input.body = json('{')),
      refusal: [ValidationError, 'invalid-json'],
    },
    port('confirmations.assertFile'),
    ...notMain<{ id: string; path: string; body: ReturnType<typeof json>; token: string }>(),
    {
      step: 'there is such a file',
      breaks: (world) => world.files.clear(),
      refusal: [NotFoundError, 'skill-file-not-found'],
    },
    {
      step: 'the token is one',
      breaks: (_world, input) => void (input.token = 'no token'),
      refusal: [ValidationError, 'skill-token-invalid'],
    },
    port('writes.advance'),
    port('rows.snapshot'),
  ],
)

refusesInOrder(
  'deleting a skill refuses in this order',
  { id: SKILL_ID, body: json({ expectedToken: TOKEN, expectedAclRevision: 3 }) },
  (world, { id, body }) => world.application.commands.delete(caller(), { id, submission: body }),
  [
    ...invisible<{ id: string; body: ReturnType<typeof json> }>(),
    {
      step: 'the caller may delete it',
      breaks: (world) => world.fail('access.requireResourceGovern', forbidden()),
      refusal: [ForbiddenError, 'resource-forbidden'],
    },
    {
      step: 'the request is JSON',
      breaks: (_world, input) => void (input.body = json('{')),
      refusal: [ValidationError, 'invalid-json'],
    },
    port('confirmations.assertResource'),
    {
      step: 'the request is one',
      breaks: (_world, input) => void (input.body = json({ expectedToken: TOKEN })),
      refusal: [ValidationError, 'skill-delete-invalid'],
    },
    {
      step: 'the token is one',
      breaks: (_world, input) =>
        void (input.body = json({ expectedToken: 'no token', expectedAclRevision: 3 })),
      refusal: [ValidationError, 'skill-token-invalid'],
    },
    {
      step: 'nothing about it has changed',
      breaks: (world) => void world.snapshots.set(SKILL_ID, null),
      refusal: [ConflictError, 'resource-operation-stale'],
    },
    {
      step: 'no agent refers to it',
      breaks: (world) => void world.referencing.push(AGENT),
      refusal: [ConflictError, 'skill-in-use'],
    },
    port('writes.delete'),
    {
      step: 'nor does one when it is about to go',
      breaks: (world) => void world.referencingAtCommit.push(AGENT),
      refusal: [ConflictError, 'skill-in-use'],
    },
  ],
)

refusesInOrder(
  'restoring a version refuses in this order',
  { id: SKILL_ID, version: '2', body: json({ expectedToken: TOKEN }) },
  (world, { id, version, body }) =>
    world.application.versionCommands.restore(caller(), { id, version, submission: body }),
  [
    {
      step: 'the request is one',
      breaks: (_world, input) => void (input.body = json({ reason: 1 })),
      refusal: [ValidationError, 'skill-restore-invalid'],
    },
    ...invisible<{ id: string; version: string; body: ReturnType<typeof json> }>(),
    editable(),
    {
      step: 'the version is a number',
      breaks: (_world, input) => void (input.version = '0'),
      refusal: [ValidationError, 'skill-version-invalid'],
    },
    {
      step: 'there is such a version',
      breaks: (_world, input) => void (input.version = '3'),
      refusal: [NotFoundError, 'skill-version-not-found'],
    },
    {
      step: 'the token is one',
      breaks: (_world, input) => void (input.body = json({ expectedToken: 'no token' })),
      refusal: [ValidationError, 'skill-token-invalid'],
    },
    port('versions.readSnapshot'),
    port('writes.restore'),
    {
      step: 'the new version is on record',
      breaks: (world) => world.then('writes.restore', () => void (world.versions.length = 0)),
      refusal: 'plain',
    },
    port('rows.snapshot'),
  ],
)

refusesInOrder(
  'comparing two versions refuses in this order',
  { id: SKILL_ID, from: '1', to: '2' },
  (world, input) => world.application.versionQueries.diff(caller(), input),
  [
    ...invisible<{ id: string; from: string; to: string }>(),
    {
      step: 'the first is a number',
      breaks: (_world, input) => void (input.from = 'one'),
      refusal: [ValidationError, 'skill-version-invalid', "'from'"],
    },
    {
      step: 'the second is a number',
      breaks: (_world, input) => void (input.to = ''),
      refusal: [ValidationError, 'skill-version-invalid', "'to'"],
    },
    {
      step: 'there is the first',
      breaks: (_world, input) => void (input.from = '3'),
      refusal: [NotFoundError, 'skill-version-not-found', 'version 3'],
    },
    {
      step: 'there is the second',
      breaks: (_world, input) => void (input.to = '4'),
      refusal: [NotFoundError, 'skill-version-not-found', 'version 4'],
    },
    port('versions.readTree'),
  ],
)

refusesInOrder(
  'reading a version refuses in this order',
  { id: SKILL_ID, version: '2' },
  (world, input) => world.application.versionQueries.content(caller(), input),
  [
    ...invisible<{ id: string; version: string }>(),
    {
      step: 'the version is a number',
      breaks: (_world, input) => void (input.version = '1.5'),
      refusal: [ValidationError, 'skill-version-invalid'],
    },
    {
      step: 'there is such a version',
      breaks: (_world, input) => void (input.version = '3'),
      refusal: [NotFoundError, 'skill-version-not-found'],
    },
    port('versions.readSnapshot'),
  ],
)

refusesInOrder(
  'reading the content refuses in this order',
  { id: SKILL_ID },
  (world, input) => world.application.queries.content(caller(), input),
  [
    ...invisible<{ id: string }>(),
    {
      step: 'there is a SKILL.md',
      breaks: (world) => void (world.main = null),
      refusal: [NotFoundError, 'skill-md-missing'],
    },
    {
      step: 'the skill is still there',
      breaks: (world) => void world.snapshots.set(SKILL_ID, null),
      refusal: [ConflictError, 'skill-changed'],
    },
  ],
)

refusesInOrder(
  'reading a file refuses in this order',
  { id: SKILL_ID, path: './notes.md' },
  (world, input) => world.application.fileQueries.read(caller(), input),
  [
    ...invisible<{ id: string; path: string }>(),
    {
      step: 'a path is given',
      breaks: (_world, input) => void (input.path = ''),
      refusal: [ValidationError, 'path-required'],
    },
    ...aName<{ id: string; path: string }>(),
    {
      step: 'there is such a file',
      breaks: (world) => world.files.clear(),
      refusal: [NotFoundError, 'skill-file-not-found'],
    },
  ],
)

refusesInOrder(
  'listing the files refuses in this order',
  { id: SKILL_ID },
  (world, input) => world.application.fileQueries.list(caller(), input),
  [...invisible<{ id: string }>(), port('content.listFiles')],
)

refusesInOrder(
  'listing the versions refuses in this order',
  { id: SKILL_ID },
  (world, input) => world.application.versionQueries.list(caller(), input),
  [...invisible<{ id: string }>(), port('rows.versions')],
)

// ---------------------------------------------------------------- what goes to the write store, and what comes back

describe('create', () => {
  test('the caller owns the new skill, and SKILL.md is rendered from the four parts', async () => {
    const world = skillWorld()
    const created = await world.application.commands.create(caller(), {
      submission: json({
        name: 'beta',
        description: 'what it does',
        bodyMd: 'body',
        frontmatterExtra: { license: 'MIT' },
      }),
    })
    expect(world.calls).toEqual([
      'rows.nameTaken u_editor beta',
      'writes.create',
      `rows.get ${NEW_SKILL_ID}`,
    ])
    const [request] = world.requests.create
    expect(request).toEqual({
      name: 'beta',
      description: 'what it does',
      ownerUserId: 'u_editor',
      authorUserId: 'u_editor',
      initial: { kind: 'main', content: expect.any(Uint8Array) },
    })
    expect(text((request!.initial as { content: Uint8Array }).content)).toBe(
      '---\nname: beta\ndescription: what it does\nlicense: MIT\n---\nbody',
    )
    expect(created).toMatchObject({ id: NEW_SKILL_ID, name: 'beta', ownerUserId: 'u_editor' })
  })
})

describe('save', () => {
  const save = (world: SkillWorld, body: Record<string, unknown>) =>
    world.application.commands.save(caller(), {
      id: SKILL_ID,
      submission: json({ expectedToken: TOKEN, ...body }),
    })
  const written = (world: SkillWorld) => {
    const [request] = world.requests.advance
    if (request?.change.kind !== 'write-main') throw new Error('it did not write SKILL.md')
    return text(request.change.content)
  }

  test('reads the skill, its values and the old file once each, then writes and reads the page again', async () => {
    const world = skillWorld()
    const saved = await save(world, { bodyMd: 'new body' })
    expect(world.calls).toEqual([
      'rows.get sk1',
      'access.canView u_editor sk1',
      'access.requireResourceEdit u_editor sk1',
      'rows.snapshot sk1',
      'content.readMain sk1@5',
      'writes.advance',
      'rows.get sk1',
      'content.readMain sk1@6',
      'rows.snapshot sk1',
    ])
    expect(world.requests.advance).toEqual([
      {
        skillId: SKILL_ID,
        change: { kind: 'write-main', content: expect.any(Uint8Array) },
        authorUserId: 'u_editor',
        fence: FENCE,
      },
    ])
    expect(saved).toEqual({
      name: 'alpha',
      description: 'shown description',
      bodyMd: 'new body',
      frontmatterExtra: { license: 'MIT' },
      token: encodeSkillToken({ skillId: SKILL_ID, contentVersion: 6, metaRevision: 7 }),
      contentVersion: 6,
      metaRevision: 7,
    })
  })

  test('what the save does not bring stays as the page showed it', async () => {
    const world = skillWorld()
    await save(world, { bodyMd: 'new body' })
    expect(written(world)).toBe(
      '---\nname: alpha\ndescription: shown description\nlicense: MIT\n---\nnew body',
    )
  })

  test('a description it brings goes into the file and into the row; the row is left alone without one', async () => {
    const brought = skillWorld()
    await save(brought, { description: 'better' })
    expect(brought.requests.advance[0]).toHaveProperty('description', 'better')
    expect(written(brought)).toBe(
      '---\nname: alpha\ndescription: better\nlicense: MIT\n---\nold body\n',
    )
    const kept = skillWorld()
    await save(kept, { frontmatterExtra: {} })
    expect(kept.requests.advance[0]).not.toHaveProperty('description')
    expect(written(kept)).toBe('---\nname: alpha\ndescription: shown description\n---\nold body\n')
  })

  test('a file that declares no description takes the one the row has, in the read the token is compared with', async () => {
    const world = skillWorld()
    world.main = bytes('---\nname: alpha\n---\nold body\n')
    world.snapshots.set(SKILL_ID, { ...snapshot(), description: 'said since' })
    await save(world, { bodyMd: 'new' })
    expect(written(world)).toBe('---\nname: alpha\ndescription: said since\n---\nnew')
  })

  test('the bytes stay as they are when the save changes nothing', async () => {
    const old = '---\ndescription:   "shown description"\nname: alpha\n---\n\nold body\n\n'
    for (const textBom of ['strip', 'preserve'] as const)
      for (const start of ['', '\uFEFF']) {
        const world = skillWorld()
        world.textBom = textBom
        world.main = bytes(start + old)
        await save(world, { bodyMd: 'old body', description: 'shown description' })
        expect(written(world)).toBe(start + old)
      }
  })

  // On a deployment that keeps skills on disk the mark used to hide the frontmatter: the page showed it as the body, and
  // a save put a second one in front of it.
  test('behind a byte order mark the rest of the frontmatter survives, wherever the skill is kept', async () => {
    const old =
      '\uFEFF---\nname: alpha\ndescription: shown description\nlicense: MIT\n---\nold body\n'
    for (const textBom of ['strip', 'preserve'] as const) {
      const world = skillWorld()
      world.textBom = textBom
      world.main = bytes(old)
      await save(world, { bodyMd: 'new' })
      expect(written(world)).toBe(
        '---\nname: alpha\ndescription: shown description\nlicense: MIT\n---\nnew',
      )
    }
  })

  test('a skill without a SKILL.md is repaired by saving it', async () => {
    const world = skillWorld()
    world.main = null
    await save(world, { bodyMd: 'again' })
    expect(written(world)).toBe('---\nname: alpha\ndescription: row description\n---\nagain')
  })

  test('any other failure to read the old file fails the save, and nothing is written', async () => {
    for (const error of [
      new NotFoundError('skill-file-not-found', 'another code'),
      Object.assign(new Error('EIO'), { code: 'skill-md-missing' }),
    ]) {
      const world = skillWorld()
      world.fail('content.readMain', error)
      await expect(save(world, { bodyMd: 'x' })).rejects.toBe(error)
      expect(world.requests.advance).toEqual([])
    }
  })

  test('the token is compared in all three of its parts, against one read of the row', async () => {
    for (const token of [
      { skillId: 'another', contentVersion: 5, metaRevision: 7 },
      { skillId: SKILL_ID, contentVersion: 6, metaRevision: 7 },
      { skillId: SKILL_ID, contentVersion: 5, metaRevision: 8 },
    ]) {
      const world = skillWorld()
      await expect(save(world, { expectedToken: encodeSkillToken(token) })).rejects.toThrow(
        "skill 'alpha' changed since you loaded it; reload and retry",
      )
      expect(world.calls.filter((call) => call.startsWith('rows.snapshot'))).toHaveLength(1)
    }
  })

  test('the old file is that of the version the token was compared with', async () => {
    // Somebody else's version was committed between the two reads: the row the operation began with says 5.
    const world = skillWorld()
    world.snapshots.set(SKILL_ID, { ...snapshot(), contentVersion: 6 })
    await save(world, {
      bodyMd: 'x',
      expectedToken: encodeSkillToken({ skillId: SKILL_ID, contentVersion: 6, metaRevision: 7 }),
    })
    expect(world.calls).toContain('content.readMain sk1@6')
    expect(world.calls).not.toContain('content.readMain sk1@5')
  })
})

const snapshot = () => ({
  id: SKILL_ID,
  contentVersion: 5,
  metaRevision: 7,
  ownerUserId: OWNER as string | null,
  aclRevision: 3,
  visibility: 'private',
  description: 'row description',
})

describe('files', () => {
  const write = (world: SkillWorld, path: string) =>
    world.application.fileCommands.write(caller(), {
      id: SKILL_ID,
      path,
      submission: json({ content: 'x' }),
    })
  const remove = (world: SkillWorld, path: string) =>
    world.application.fileCommands.delete(caller(), { id: SKILL_ID, path, submission: json({}) })
  const read = (world: SkillWorld, path: string) =>
    world.application.fileQueries.read(caller(), { id: SKILL_ID, path })
  const changes = (world: SkillWorld): string[] =>
    world.requests.advance.map(({ change }) =>
      'path' in change ? `${change.kind} ${change.path}` : change.kind,
    )

  test('a file written is one version, and the answer carries the token to go on with', async () => {
    const world = skillWorld()
    const receipt = await world.application.fileCommands.write(caller(), {
      id: SKILL_ID,
      path: 'docs/a.md',
      submission: json({ content: 'héllo', expectedToken: TOKEN }),
    })
    expect(world.calls).toEqual([
      'rows.get sk1',
      'access.canView u_editor sk1',
      'access.requireResourceEdit u_editor sk1',
      'liveFiles.isMain sk1 docs/a.md',
      'writes.advance',
      'rows.snapshot sk1',
    ])
    expect(world.requests.advance).toEqual([
      {
        skillId: SKILL_ID,
        change: { kind: 'write-file', path: 'docs/a.md', content: expect.any(Uint8Array) },
        authorUserId: 'u_editor',
        fence: FENCE,
      },
    ])
    const { change } = world.requests.advance[0]!
    expect(change.kind === 'write-file' && text(change.content)).toBe('héllo')
    expect(receipt).toEqual({
      ok: true,
      path: 'docs/a.md',
      token: encodeSkillToken({ skillId: SKILL_ID, contentVersion: 6, metaRevision: 7 }),
    })
  })

  test('a file deleted is one version too', async () => {
    const world = skillWorld()
    const receipt = await world.application.fileCommands.delete(caller(), {
      id: SKILL_ID,
      path: 'notes.md',
      expectedToken: TOKEN,
      submission: json({}),
    })
    expect(world.calls).toEqual([
      'rows.get sk1',
      'access.canView u_editor sk1',
      'access.requireResourceEdit u_editor sk1',
      'confirmations.assertFile notes.md session',
      'liveFiles.isMain sk1 notes.md',
      'liveFiles.has sk1 notes.md',
      'writes.advance',
      'rows.snapshot sk1',
    ])
    expect(world.requests.advance).toEqual([
      {
        skillId: SKILL_ID,
        change: { kind: 'delete-file', path: 'notes.md' },
        authorUserId: 'u_editor',
        fence: FENCE,
      },
    ])
    expect(receipt).toEqual({
      deleted: { skillId: SKILL_ID, name: 'alpha', path: 'notes.md' },
      token: encodeSkillToken({ skillId: SKILL_ID, contentVersion: 6, metaRevision: 7 }),
    })
  })

  test('without a token the write goes on top of what is current, but still under the owner it was allowed under', async () => {
    const world = skillWorld()
    world.skills.set(SKILL_ID, skillRow({ ownerUserId: undefined }))
    await world.application.fileCommands.write(caller(), {
      id: SKILL_ID,
      path: 'a.md',
      submission: json({ content: '' }),
    })
    await world.application.fileCommands.delete(caller(), {
      id: SKILL_ID,
      path: 'notes.md',
      submission: json({}),
    })
    // A skill of nobody is expected to be one of nobody.
    expect(world.requests.advance.map(({ fence }) => fence)).toEqual([
      { expectedOwnerUserId: null },
      { expectedOwnerUserId: null },
    ])
  })

  test('the skill is gone right after the write: the write stands and there is no token', async () => {
    const world = skillWorld()
    world.then('writes.advance', () => world.vanish())
    expect(
      await world.application.fileCommands.write(caller(), {
        id: SKILL_ID,
        path: 'a.md',
        submission: json({ content: 'x' }),
      }),
    ).toEqual({ ok: true, path: 'a.md', token: null })
  })

  test('SKILL.md is refused by every spelling of its name before the files are asked', async () => {
    for (const path of ['SKILL.md', './SKILL.md', 'skill.MD', '.\\SKILL.md', '\u017fKILL.md']) {
      const world = skillWorld()
      await expect(write(world, path)).rejects.toMatchObject({ code: 'skill-md-protected' })
      await expect(remove(world, path)).rejects.toMatchObject({ code: 'skill-md-protected' })
      expect(world.calls.filter((call) => call.startsWith('liveFiles'))).toEqual([])
    }
  })

  test('a second SKILL.md in other letters, let in by an older release, is a file like any other', async () => {
    const world = skillWorld()
    world.files = new Map([
      ['SKILL.md', bytes('the main file')],
      ['skill.md', bytes('the second one')],
    ])
    expect(await write(world, 'skill.md')).toMatchObject({ path: 'skill.md' })
    expect((await remove(world, 'skill.md')).deleted).toMatchObject({ path: 'skill.md' })
    expect(changes(world)).toEqual(['write-file skill.md', 'delete-file skill.md'])
    // By its exact name only, and the main file itself never.
    for (const path of ['./skill.md', 'Skill.md', 'SKILL.md'])
      await expect(write(world, path)).rejects.toMatchObject({ code: 'skill-md-protected' })
  })

  test('a name written another way means the file it is stored by: in the write, the deletion, the read and every answer', async () => {
    const world = skillWorld()
    world.files.set('docs/a.md', bytes('a'))
    for (const path of ['./docs/a.md', 'docs//a.md', 'docs\\a.md', 'docs/a.md/']) {
      expect(await write(world, path)).toMatchObject({ path: 'docs/a.md' })
      expect((await remove(world, path)).deleted).toMatchObject({ path: 'docs/a.md' })
      expect(await read(world, path)).toEqual({ path: 'docs/a.md', content: 'a' })
      // What a program has to repeat is what it sent.
      expect(world.calls).toContain(`confirmations.assertFile ${path} session`)
    }
    expect(new Set(changes(world))).toEqual(
      new Set(['write-file docs/a.md', 'delete-file docs/a.md']),
    )
  })

  test('a name an older release let in is used as it is: read, changed under it, deleted', async () => {
    const stored = ['C:/d.md', 'a\\b.md', 'a/../c.md', 'n'.repeat(300)]
    const world = skillWorld()
    // `a/b.md` is what the second of them would be called today.
    world.files = new Map([...stored, 'a/b.md'].map((path) => [path, bytes(`in ${path}`)]))
    for (const path of stored) {
      expect(await read(world, path)).toEqual({ path, content: `in ${path}` })
      expect(await write(world, path)).toMatchObject({ path })
      expect((await remove(world, path)).deleted).toMatchObject({ path })
    }
    expect(changes(world)).toEqual(
      stored.flatMap((path) => [`write-file ${path}`, `delete-file ${path}`]),
    )
    expect(await read(world, './a\\b.md')).toEqual({ path: 'a/b.md', content: 'in a/b.md' })
  })

  test('a name that cannot be one says which and why, and the store is not asked to write', async () => {
    const world = skillWorld()
    for (const [path, reason] of [
      ['a/../b.md', 'parent'],
      ['/a.md', 'absolute'],
      ['\\a.md', 'absolute'],
      ['C:/a.md', 'drive'],
      ['./', 'empty'],
      ['n'.repeat(256), 'too-long'],
      ['a\u0000.md', 'nul'],
    ] as const) {
      const refusal = { code: 'skill-file-path-invalid', details: { path, reason } }
      for (const operation of [read, write, remove])
        await expect(operation(world, path)).rejects.toMatchObject(refusal)
    }
    expect(
      world.calls.filter((call) => /^(?:liveFiles|writes|content\.readFile)/.test(call)),
    ).toEqual([])
  })
})

describe('delete', () => {
  const remove = (world: SkillWorld) =>
    world.application.commands.delete(caller(), {
      id: SKILL_ID,
      submission: json({ expectedToken: TOKEN, expectedAclRevision: 3 }),
    })

  test('asks for its agents before it takes the lock, and hands over the five values', async () => {
    const world = skillWorld()
    const receipt = await remove(world)
    expect(world.calls).toEqual([
      'rows.get sk1',
      'access.canView u_editor sk1',
      'access.requireResourceGovern u_editor sk1',
      'confirmations.assertResource alpha',
      'rows.snapshot sk1',
      'references.find sk1',
      'writes.delete',
    ])
    expect(world.requests.delete).toEqual([
      { skillId: SKILL_ID, fence: { ...FENCE, expectedAclRevision: 3 } },
    ])
    expect(receipt).toEqual({ deleted: skillRow() })
  })

  test('each of the five values is compared before the lock is taken', async () => {
    for (const change of [
      { id: 'another' },
      { contentVersion: 6 },
      { metaRevision: 8 },
      { ownerUserId: null },
      { aclRevision: 4 },
    ]) {
      const world = skillWorld()
      world.snapshots.set(SKILL_ID, { ...snapshot(), ...change })
      await expect(remove(world)).rejects.toMatchObject({
        code: 'resource-operation-stale',
        message: "skill 'sk1' changed since this operation started; reload and retry",
      })
      expect(world.calls).not.toContain('references.find sk1')
    }
  })

  test('who refers to it is told as far as the caller may see it, before the lock and at the commit alike', async () => {
    const agents = [AGENT, { ...AGENT, id: 'a2', name: 'hidden' }]
    for (const moment of ['referencing', 'referencingAtCommit'] as const) {
      const world = skillWorld()
      world[moment].push(...agents)
      await expect(remove(world)).rejects.toMatchObject({
        code: 'skill-in-use',
        message: "skill 'alpha' is referenced by 2 agent(s)",
        details: { visible: [{ id: 'a1', name: 'reviewer' }], hiddenCount: 1 },
      })
      expect(world.calls.at(-1)).toBe('access.discloseReferences u_editor a1,a2')
      expect(world.requests.delete).toHaveLength(moment === 'referencing' ? 0 : 1)
    }
  })
})

describe('versions', () => {
  test('the list starts with the latest', async () => {
    const world = skillWorld()
    world.versions = [versionRow(2), versionRow(10), versionRow(1)]
    const listed = await world.application.versionQueries.list(caller(), { id: SKILL_ID })
    expect(listed.map(({ versionIndex }) => versionIndex)).toEqual([10, 2, 1])
  })

  test('a version is shown with its files; one without a SKILL.md with empty text', async () => {
    const world = skillWorld()
    world.trees.set(5, new Map([['notes.md', bytes('x')]]))
    const read = (version: string) =>
      world.application.versionQueries.content(caller(), { id: SKILL_ID, version })
    expect(await read('2')).toEqual({
      versionIndex: 2,
      content: { name: 'alpha', description: 'second', bodyMd: 'two\n', frontmatterExtra: {} },
      files: [{ path: 'SKILL.md', type: 'file' }],
    })
    expect(await read('5')).toEqual({
      versionIndex: 5,
      content: { name: 'alpha', description: '', bodyMd: '', frontmatterExtra: {} },
      files: [{ path: 'notes.md', type: 'file' }],
    })
  })

  test('two versions are compared in the direction asked, after one read of the versions', async () => {
    const world = skillWorld()
    const compared = await world.application.versionQueries.diff(caller(), {
      id: SKILL_ID,
      from: '2',
      to: '1',
    })
    expect(world.calls).toEqual([
      'rows.get sk1',
      'access.canView u_editor sk1',
      'rows.versions sk1',
      'versions.readTree sk1@2',
      'versions.readTree sk1@1',
    ])
    expect(compared).toMatchObject({ from: 2, to: 1 })
    expect(compared.diff).toContain('-two')
    expect(compared.diff).toContain('+one')
  })

  test('of a file that is no text a comparison says only that it differs', async () => {
    const world = skillWorld()
    for (const [version, last] of [
      [1, 1],
      [2, 2],
    ] as const) {
      world.trees.get(version)!.set('logo.png', new Uint8Array([80, 0, last]))
      world.trees.get(version)!.set('same.png', new Uint8Array([81, 0, 0]))
    }
    const { diff } = await world.application.versionQueries.diff(caller(), {
      id: SKILL_ID,
      from: '1',
      to: '2',
    })
    expect(diff).toContain('Binary files a/logo.png and b/logo.png differ')
    expect(diff).not.toContain('P\0')
    expect(diff).not.toContain('same.png')
  })

  test('going back adds a version, takes the description of the restored file, and says so in the list', async () => {
    const world = skillWorld()
    world.unfused = ['m1', 'm2']
    const receipt = await world.application.versionCommands.restore(caller(), {
      id: SKILL_ID,
      version: '2',
      submission: json({ expectedToken: TOKEN }),
    })
    expect(world.calls).toEqual([
      'rows.get sk1',
      'access.canView u_editor sk1',
      'access.requireResourceEdit u_editor sk1',
      'rows.versions sk1',
      'versions.readSnapshot sk1@2',
      'writes.restore',
      'rows.versions sk1',
      'rows.snapshot sk1',
    ])
    expect(world.requests.restore).toEqual([
      {
        skillId: SKILL_ID,
        version: 2,
        summary: 'Restored from v2',
        description: 'second',
        authorUserId: 'u_editor',
        fence: FENCE,
      },
    ])
    expect(receipt).toEqual({
      version: versionRow(6, {
        source: 'restore',
        summary: 'Restored from v2',
        restoredFromVersion: 2,
        authorUserId: 'u_editor',
      }),
      unfusedMemoryIds: ['m1', 'm2'],
      token: encodeSkillToken({ skillId: SKILL_ID, contentVersion: 6, metaRevision: 7 }),
    })
  })

  test('the reason given becomes the summary; a file that declares nothing leaves the description empty', async () => {
    const world = skillWorld()
    world.trees.set(1, new Map([['SKILL.md', bytes('no frontmatter')]]))
    world.trees.set(2, new Map([['SKILL.md', bytes('---\nname: alpha\n---\nnone')]]))
    const restore = (version: string, reason: string) =>
      world.application.versionCommands.restore(caller(), {
        id: SKILL_ID,
        version,
        submission: json({ reason }),
      })
    await restore('1', 'it was better')
    await restore('2', '')
    expect(
      world.requests.restore.map(({ summary, description }) => [summary, description]),
    ).toEqual([
      ['it was better', ''],
      ['Restored from v2', ''],
    ])
  })

  // It used to succeed: the skill was left without a SKILL.md, and so without everything it says.
  test('a version whose files are gone is refused, and the skill stays as it is', async () => {
    const world = skillWorld()
    world.trees.set(2, new Map())
    const restored = world.application.versionCommands.restore(caller(), {
      id: SKILL_ID,
      version: '2',
      submission: json({ expectedToken: TOKEN }),
    })
    await expect(restored).rejects.toBeInstanceOf(NotFoundError)
    await expect(restored).rejects.toMatchObject({ code: 'skill-md-missing' })
    expect(world.calls).not.toContain('writes.restore')
  })
})

describe('pages', () => {
  test('the content comes from the version the row names, with a token for the state it shows', async () => {
    const world = skillWorld()
    // The row moved on between the two reads: the text shown is that of version 5, and so is the token.
    world.snapshots.set(SKILL_ID, { ...snapshot(), contentVersion: 6, metaRevision: 8 })
    const page = await world.application.queries.content(caller(), { id: SKILL_ID })
    expect(world.calls).toEqual([
      'rows.get sk1',
      'access.canView u_editor sk1',
      'content.readMain sk1@5',
      'rows.snapshot sk1',
    ])
    expect(page).toEqual({
      name: 'alpha',
      description: 'shown description',
      bodyMd: 'old body\n',
      frontmatterExtra: { license: 'MIT' },
      token: expect.any(String),
      contentVersion: 5,
      metaRevision: 8,
    })
    expect(decodeSkillToken(page.token!)).toEqual({
      skillId: SKILL_ID,
      contentVersion: 5,
      metaRevision: 8,
    })
  })

  test('the name shown is the skill’s, and an undeclared description is the row’s', async () => {
    const world = skillWorld()
    world.main = bytes('---\nname: somebody-else\n---\nbody')
    // Said since the skill was loaded: it goes with the revision of the token, or the next save would take it back.
    world.snapshots.set(SKILL_ID, { ...snapshot(), metaRevision: 8, description: 'said since' })
    expect(await world.application.queries.content(caller(), { id: SKILL_ID })).toMatchObject({
      name: 'alpha',
      description: 'said since',
      frontmatterExtra: {},
      metaRevision: 8,
    })
  })

  test('a file is shown as the store shows text', async () => {
    const world = skillWorld()
    world.files.set('bom.md', bytes('\uFEFFtext'))
    const read = async () =>
      (await world.application.fileQueries.read(caller(), { id: SKILL_ID, path: 'bom.md' })).content
    expect(await read()).toBe('\uFEFFtext')
    world.textBom = 'strip'
    expect(await read()).toBe('text')
  })

  test('a list is what the caller may see; one skill it may not see is none', async () => {
    const world = skillWorld()
    const { queries } = world.application
    expect(await queries.list(caller())).toEqual([skillRow()])
    expect(await queries.get(caller(), { id: SKILL_ID })).toEqual(skillRow())
    world.visible = false
    expect(await queries.list(caller())).toEqual([])
    expect(await queries.get(caller(), { id: SKILL_ID })).toBeNull()
    expect(await queries.get(caller(), { id: 'nothing' })).toBeNull()
  })
})
