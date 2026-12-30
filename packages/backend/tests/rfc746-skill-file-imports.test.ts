// RFC-746 E: files that are brought into a skill, by their names: in an archive, a resource package, a draft or the
// workspace of a fusion. The file operations are in `rfc746-skill-file-names.test.ts`, a fusion from its start to its
// approval in `rfc370-v20-fusion-orchestration.test.ts`.
//
// Each entrance used to have a rule of its own. An archive with `Docs/a.md` and `docs/A.md` lost one of the two or
// failed with the words of the operating system, and a package could put a file below another file. Now one rule is
// asked everywhere, the message names the file, and the names an older release let in do not stop anything.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CreateAgentSchema,
  INTENT_CHANGESET_SCHEMA_VERSION,
  type ResourceBundle,
  type SkillZipDecision,
} from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import { unzipSync, zipSync } from 'fflate'
import { ulid } from 'ulid'

import { projectIntentSessionDetail } from '@/modules/intent/application/sessionDetail'
import { composeIntentApplyOperations } from '@/modules/intent/composition/apply'
import { composeCrewStationIntentArtifacts } from '@/modules/intent/composition/crewstationArtifacts'
import { composeIntentPersistence } from '@/modules/intent/composition/persistence'
import {
  proposedSkillTree,
  type FusionTreeFile,
} from '@/modules/knowledge-evolution/domain/fusionTree'
import type { ResourcePackageSkillArtifactOwner } from '@/modules/resource-catalog/application/package/artifactOwners'
import { parseResourcePackage } from '@/modules/resource-catalog/application/package/parse'
import { collectPackageRequirements } from '@/modules/resource-catalog/application/package/requirements'
import { readPackageSkillTree } from '@/modules/resource-catalog/application/package/skillTree'
import type { SkillContentBinding } from '@/modules/resource-catalog/application/ports/skillContentBinding'
import { composeIntentContextResourceAuthorizationFactory } from '@/modules/resource-catalog/composition/intentContextAuthorization'
import { createDatabaseSkillArtifactOwners } from '@/modules/resource-catalog/infrastructure/crewstation/skillArtifacts'
import { createFileSkillContentBinding } from '@/modules/resource-catalog/infrastructure/local/fileSkillContentBinding'
import { createDatabaseSkillContent } from '@/modules/resource-catalog/infrastructure/skills/databaseSkillContent'
import { createRuntimeProfileRows } from '@/modules/runtime-management/composition/runtimeProfileRows'
import { sha256Hex } from '@/platform/contracts/hash'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { DomainError } from '@/platform/errors/domainErrors'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'

import { ARCHIVE_MADE_BY_TAR } from './helpers/archiveMadeByTar'
import { buildActor } from './helpers/auth/actor'
import { describeEachProvider } from './helpers/eachProvider'
import { createAgentExecutionQueries } from './helpers/executionResourceQueries'
import { composeStandaloneIntentApply } from './helpers/intentApply'
import { intentResourceCatalogBinding } from './helpers/intentResourceCatalogBinding'
import { createAgent } from './helpers/model/resourceWrites'
import { AuthorityClaimRegistry } from './helpers/operationContext'
import { commitResourcePackageForTest } from './helpers/resourcePackageApply'
import { buildPackagePreview, exportResourcePackage } from './helpers/resourcePackageProvider'
import {
  answer,
  everythingOf,
  nameClash,
  oldNamesIn,
  plantSkill,
  skillFilesOf,
  type FilesByName,
} from './helpers/skillFileNames'
import {
  commitSkillZipBuffer,
  listSkills,
  parseSkillZipBuffer,
  readSkillContent,
} from './helpers/skillUseCases'

const OWNER = 'u_owner'
const actor = buildActor({
  user: { id: OWNER, username: OWNER, displayName: OWNER, role: 'user', status: 'active' },
  source: 'session',
})

const utf8 = (text: string) => new TextEncoder().encode(text)
const zip = (files: FilesByName) =>
  zipSync(Object.fromEntries(Object.entries(files).map(([path, text]) => [path, utf8(text)])))

const main = (name: string) => `---\nname: ${name}\ndescription: d\n---\nbody of ${name}\n`

// ---------------------------------------------------------------- packages

const SLUG = 'packed'
const FOLDER = `skills/${SLUG}/files/`

interface PackedFile {
  readonly path: string
  /** What the package says the entry is called; left out, the folder of the skill and the path as it is written. */
  readonly ref?: string
  /** What the entry is called, where it is not what the package says; `null` for none. */
  readonly entry?: string | null
}

/** A package that holds one skill. The text of a file is its path, as the package writes it. */
function packageOf(name: string, files: readonly PackedFile[]): Uint8Array {
  const refOf = ({ path, ref }: PackedFile) => ref ?? `${FOLDER}${path}`
  const bundle = {
    bundleVersion: 1,
    ops: [
      {
        opId: 'op-1',
        kind: 'skill-create',
        slug: SLUG,
        payload: {
          name,
          description: 'd',
          frontmatterExtra: {},
          bodyMd: 'packed body',
          files: files.map((file) => ({ path: file.path, ref: refOf(file) })),
        },
      },
    ],
    rootRef: `local:${SLUG}`,
  }
  const skill = { slug: SLUG, type: 'skill', name }
  // JSON is YAML.
  const manifest = {
    formatVersion: 1,
    exportedAt: 0,
    root: skill,
    resources: [skill],
    requirements: collectPackageRequirements(bundle as unknown as ResourceBundle),
    secrets: [],
    danglingCallRefs: [],
    builtins: [],
  }
  const entries: Record<string, string> = {}
  for (const file of files) {
    const entry = file.entry === undefined ? refOf(file) : file.entry
    if (entry !== null) entries[entry] = file.path
  }
  return zip({
    'manifest.yaml': JSON.stringify(manifest),
    'bundle.json': JSON.stringify(bundle),
    ...entries,
  })
}

describe('a package with a file that cannot be stored', () => {
  const REFUSED: readonly (readonly [
    what: string,
    files: readonly PackedFile[],
    message: string,
  ])[] = [
    [
      'a drive letter',
      [{ path: 'C:/x.md' }],
      `skill 'packed': skill file path "C:/x.md" is not allowed: it must not start with a drive letter`,
    ],
    [
      'a name of 258 bytes',
      [{ path: `docs/${'\u6587'.repeat(86)}` }],
      `skill 'packed': skill file path "docs/${'\u6587'.repeat(86)}" is not allowed: each name may have 255 bytes, the whole path 1024`,
    ],
    [
      'only dots and slashes',
      [{ path: './/.' }],
      `skill 'packed': skill file path ".//." is not allowed: it names no file`,
    ],
    [
      // Every text of a package is looked at for this one, before the names are judged (design D2).
      'U+0000',
      [{ path: 'a\u0000.md' }],
      `bundle.json: field 'ops.0.payload.files.0.path' contains the NUL character (U+0000), which text cannot hold: "a\u2400.md"`,
    ],
    [
      'two names that differ only in case',
      [{ path: 'Docs/a.md' }, { path: 'docs/A.md' }],
      `skill 'packed': skill file "docs/A.md" clashes with "Docs/a.md": "docs/A.md" differs from it only in upper/lower case or in how its letters are encoded`,
    ],
    [
      'two folders that differ only in case',
      [{ path: 'Docs/a.md' }, { path: 'docs/b.md' }],
      `skill 'packed': skill file "docs/b.md" clashes with "Docs": "docs" differs from it only in upper/lower case or in how its letters are encoded`,
    ],
    [
      'a file over a folder',
      [{ path: 'docs/a.md' }, { path: 'docs' }],
      `skill 'packed': skill file "docs" clashes with "docs/a.md": one name cannot be both a file and a folder`,
    ],
    [
      'a file below SKILL.md',
      [{ path: 'SKILL.md/x.md' }],
      `skill 'packed': skill file "SKILL.md/x.md" clashes with "SKILL.md": one name cannot be both a file and a folder`,
    ],
    [
      'one file in two spellings',
      [{ path: 'a.md' }, { path: './a.md', entry: null }],
      `skill 'packed': skill file "a.md" is there twice`,
    ],
    [
      'a second SKILL.md',
      [{ path: './skill.md' }],
      `skill 'packed': the file "./skill.md" cannot replace its generated SKILL.md`,
    ],
    [
      'an entry of another name',
      [{ path: 'a.md', ref: `${FOLDER}b.md` }],
      `skill file ref '${FOLDER}b.md' does not match its declared slug/path`,
    ],
    [
      'an entry of another skill',
      [{ path: 'a.md', ref: 'skills/other/files/a.md' }],
      `skill file ref 'skills/other/files/a.md' does not match its declared slug/path`,
    ],
  ]

  test.each(REFUSED)(
    '%s: the package is refused, and the file is named',
    async (_, files, message) => {
      const refusal = await parseResourcePackage(packageOf('named', files)).catch(
        (error: unknown) => error,
      )
      expect(refusal).toBeInstanceOf(DomainError)
      expect(refusal).toMatchObject({ code: 'package-invalid', category: 'validation', message })
    },
  )

  test('`..` is refused with the format, by name too', async () => {
    const refusal = parseResourcePackage(packageOf('named', [{ path: '../x.md', entry: null }]))
    await expect(refusal).rejects.toMatchObject({
      code: 'package-invalid',
      message: expect.stringContaining('../x.md'),
    })
  })
})

// ---------------------------------------------------------------- fusions

describe('what an agent leaves in the workspace of a fusion', () => {
  const treeOf = (files: FilesByName): FusionTreeFile[] =>
    Object.entries(files).map(([path, text]) => ({ path, content: utf8(text) }))
  const proposed = (left: FilesByName, base: readonly string[]) =>
    Object.fromEntries(
      proposedSkillTree(treeOf(left), base).map(({ path, content }) => [
        path,
        new TextDecoder().decode(content),
      ]),
    )

  test('what it added is brought into the normal form, what was there keeps its name', () => {
    const left = { 'SKILL.md': 'main', 'C:/old.md': 'old', 'notes\\new.md': 'new', 'b.md': 'b' }
    expect(proposed(left, ['SKILL.md', 'C:/old.md', 'deleted.md'])).toEqual({
      'SKILL.md': 'main',
      'C:/old.md': 'old',
      'notes/new.md': 'new',
      'b.md': 'b',
    })
  })

  test('clashes the starting version had already are not held against the agent', () => {
    const old = { 'SKILL.md': 'main', 'Docs/a.md': 'upper', 'docs/A.md': 'lower', docs: 'a file' }
    const base = Object.keys(old)
    expect(proposed({ ...old, 'Docs/b.md': 'b' }, base)).toEqual({ ...old, 'Docs/b.md': 'b' })
  })

  const REFUSED: readonly (readonly [string, FilesByName, readonly string[], string])[] = [
    [
      'two new names that differ only in case',
      { 'SKILL.md': 'main', 'Docs/a.md': 'a', 'docs/A.md': 'b' },
      ['SKILL.md'],
      'skill file "docs/A.md" clashes with "Docs/a.md": "docs/A.md" differs from it only in upper/lower case or in how its letters are encoded',
    ],
    [
      'a new name that clashes with one that was there',
      { 'SKILL.md': 'main', 'Notes.md': 'new', 'notes.md': 'old' },
      ['SKILL.md', 'notes.md'],
      'skill file "Notes.md" clashes with "notes.md": "Notes.md" differs from it only in upper/lower case or in how its letters are encoded',
    ],
    [
      'a name no skill can store',
      { 'SKILL.md': 'main', [`${'n'.repeat(256)}`]: 'long' },
      ['SKILL.md'],
      `skill file path "${'n'.repeat(160)}…" is not allowed: each name may have 255 bytes, the whole path 1024`,
    ],
    [
      'a second SKILL.md',
      { 'SKILL.md': 'main', 'skill.md': 'another' },
      ['SKILL.md'],
      'skill file "skill.md" clashes with "SKILL.md": "skill.md" differs from it only in upper/lower case or in how its letters are encoded',
    ],
  ]
  test.each(REFUSED)('%s: the proposal is refused, and says why', (_, left, base, message) => {
    let refusal: unknown
    try {
      proposed(left, base)
    } catch (error) {
      refusal = error
    }
    expect(refusal).toBeInstanceOf(DomainError)
    expect(refusal).toMatchObject({ code: 'fusion-proposal-invalid', message })
  })

  test('a name of the starting version that is gone stands in nobody’s way', () => {
    const left = { 'SKILL.md': 'main', 'notes.md': 'renamed' }
    expect(proposed(left, ['SKILL.md', 'Notes.md'])).toEqual(left)
  })
})

describe('what a package takes of a skill', () => {
  const treeOf = (files: FilesByName) =>
    readPackageSkillTree(
      { get: async (id) => ({ id, name: 'named' }) as never },
      {
        readTree: async () =>
          Object.entries(files).map(([path, text]) => ({ path, bytes: utf8(text) })),
      },
      'the-skill',
    )

  // A disk that ignores case may have it as `skill.md`. The package had an empty body then, and no import took it.
  test('the main file as the disk spells it, and SKILL.md where both are there', async () => {
    const alone = await treeOf({ 'skill.md': main('named'), 'a.md': 'a' })
    expect(alone.bodyMd).toBe('body of named')
    expect(alone.files.map(({ path }) => path)).toEqual(['a.md'])
    const both = await treeOf({ 'skill.md': 'another file', 'SKILL.md': main('named') })
    expect(both.bodyMd).toBe('body of named')
    expect(both.files.map(({ path }) => path)).toEqual(['skill.md'])
  })

  test('a name that would lead out of the skill in the archive is refused by name', async () => {
    expect(await answer(treeOf({ 'SKILL.md': main('named'), 'a\\..\\b.md': 'b' }))).toEqual({
      code: 'skill-file-path-invalid',
      category: 'validation',
      details: { skill: 'named', path: 'a\\..\\b.md', reason: 'parent' },
    })
  })
})

// ---------------------------------------------------------------- into a skill

/** What a hosted deployment writes the skills of a draft with. No draft here has a plugin. */
function hostedDraftArtifacts(db: PersistenceDb) {
  const { intent, recovery } = createDatabaseSkillArtifactOwners(db)
  const noPlugin = async (): Promise<never> => {
    throw new Error('a draft without a plugin asked for one')
  }
  return composeCrewStationIntentArtifacts({
    skillArtifacts: intent,
    stageSkillReference: recovery.stageReference,
    publishSkill: recovery.publish,
    discardSkill: recovery.discard,
    pluginArtifacts: { planInstall: noPlugin },
    pluginExists: noPlugin,
    discardPlugin: noPlugin,
  })
}

describeEachProvider('RFC-746 files brought into a skill', (harness) => {
  const box = createSecretBoxFromKey(randomBytes(32))
  let home: string
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'aw-skill-imports-'))
    const { users } = tablesOf(harness.db)
    await insertOne(harness.db, users, { ...actor.user, createdAt: 1, updatedAt: 1 })
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  interface Deployment {
    readonly store: 'disk' | 'rows'
    /** How the pages read and write the files of a skill. */
    readonly content: () => SkillContentBinding
    /** How a package and a draft write them; what is left out is a standalone deployment's. */
    readonly packages: () => { readonly skillArtifacts?: ResourcePackageSkillArtifactOwner }
    readonly drafts: () => Partial<ReturnType<typeof hostedDraftArtifacts>>
  }
  const diskContent = () => createFileSkillContentBinding(harness.db, home)
  const STANDALONE: Deployment = {
    store: 'disk',
    content: diskContent,
    packages: () => ({}),
    drafts: () => ({}),
  }
  const rowContent = () => createDatabaseSkillContent({ db: harness.db })
  const rowPackages = () => ({
    skillArtifacts: createDatabaseSkillArtifactOwners(harness.db).packages,
  })
  const rowDrafts = () => hostedDraftArtifacts(harness.db)
  const HOSTED: Deployment = {
    store: 'rows',
    content: rowContent,
    packages: rowPackages,
    drafts: rowDrafts,
  }
  const DEPLOYMENTS = { 'a standalone deployment': STANDALONE, 'a hosted deployment': HOSTED }

  const NAME = 'named'
  /** The skill `named`, with these files beside its SKILL.md, whatever they are called. */
  const planted = async ({ content }: Deployment, files: FilesByName) =>
    skillFilesOf(harness.db, content(), await plantSkill(harness.db, content(), NAME, files, OWNER))
  const everything = (id: string) => everythingOf(harness.db, home, id)

  type Into =
    | { readonly action: 'new'; readonly finalName?: string }
    | { readonly action: 'overwrite'; readonly targetId: string }

  /** The skill the package was brought into. */
  async function importPackage(deployment: Deployment, archive: Uint8Array, into: Into) {
    const { db } = harness
    const pkg = await parseResourcePackage(archive)
    const { previewToken } = await buildPackagePreview(db, actor, pkg, { box, importId: ulid() })
    const receipt = await commitResourcePackageForTest(
      { db, appHome: home, box, ...deployment.packages() },
      actor,
      { pkg, previewToken, decisions: [{ localSlug: pkg.manifest.root.slug, ...into }] },
    )
    return receipt.applied[0]!.resourceId
  }

  /** The skill, or an agent that uses it, as a package. */
  const exported = async (
    { content }: Deployment,
    root: { readonly type: 'skill' | 'agent'; readonly id: string },
  ) =>
    (
      await exportResourcePackage(harness.db, actor, root, {
        appHome: home,
        skillPackageContent: content().packageContent,
      })
    ).zip

  /** An agent's draft that changes the skill `named`, as it lies there when its owner opens the session. */
  async function storedDraft(deployment: Deployment, id: string, files: FilesByName) {
    const { db } = harness
    const { token } = await readSkillContent(db, deployment.content(), id)
    const changesetJson = JSON.stringify({
      $schema_version: INTENT_CHANGESET_SCHEMA_VERSION,
      ops: [
        {
          opId: 'op-1',
          action: 'update',
          resourceType: 'skill',
          target: 'res#skill#1',
          payload: {
            name: NAME,
            description: 'd',
            bodyMd: 'drafted body',
            files: Object.entries(files).map(([path, content]) => ({ path, content })),
          },
        },
      ],
    })
    const manifest = [
      {
        handle: 'res#skill#1',
        resourceType: 'skill',
        resourceId: id,
        root: true,
        detail: true,
        fence: { kind: 'skill', token },
      },
    ]
    const [sessionId, draftId] = [ulid(), ulid()]
    const draftHash = `sha256:${sha256Hex(changesetJson)}`
    const { intentSessions, intentDrafts } = tablesOf(db)
    await insertOne(db, intentSessions, {
      id: sessionId,
      ownerUserId: OWNER,
      title: 'names',
      createdAt: 1,
      updatedAt: 1,
    })
    await insertOne(db, intentDrafts, {
      id: draftId,
      sessionId,
      revision: 1,
      changesetJson,
      validationJson: '{"errors":[],"credentialFindings":[]}',
      draftHash,
      contextRevision: 0,
      createdAt: 1,
    })
    await db
      .update(intentSessions)
      .set({ currentDraftId: draftId, contextManifestJson: JSON.stringify(manifest) })
      .where(eq(intentSessions.id, sessionId))
    return { sessionId, draftHash }
  }

  async function applyDraft(deployment: Deployment, id: string, files: FilesByName) {
    const { db } = harness
    const { sessionId, draftHash } = await storedDraft(deployment, id, files)
    return composeIntentApplyOperations({
      db,
      ...composeStandaloneIntentApply({ db, appHome: home, ...deployment.drafts() }),
    }).apply({
      actor,
      authority: new AuthorityClaimRegistry().mintLocalAuthority({
        userId: OWNER,
        source: 'session',
      }),
      command: { sessionId, clientMutationId: ulid(), draftRevision: 1, draftHash, decisions: [] },
    })
  }

  /** The two ways to change files of a skill that is there without the page. */
  const UPDATES: Readonly<
    Record<string, (deployment: Deployment, id: string, files: FilesByName) => Promise<unknown>>
  > = {
    'a package': (deployment, id, files) =>
      importPackage(
        deployment,
        packageOf(
          NAME,
          Object.keys(files).map((path) => ({ path })),
        ),
        { action: 'overwrite', targetId: id },
      ),
    'a draft': applyDraft,
  }

  for (const [where, deployment] of Object.entries(DEPLOYMENTS)) {
    test(`${where}: a skill with a bad name in an archive is left out by name, the one beside it arrives whole`, async () => {
      const { db } = harness
      const archive = zip({
        'good/SKILL.md': main('good'),
        './good/docs//a.md': 'a',
        'cases/SKILL.md': main('cases'),
        'cases/Docs/a.md': 'upper',
        'cases/docs/A.md': 'lower',
        'both/SKILL.md': main('both'),
        'both/docs': 'a file',
        'both/docs/a.md': 'below it',
        'long/SKILL.md': main('long'),
        [`long/${'\u6587'.repeat(86)}`]: '258 bytes',
        'drive/SKILL.md': main('drive'),
        'drive/C:/x.md': 'x',
      })
      const { response } = await parseSkillZipBuffer(db, actor, archive)
      expect(response.skills.map(({ name }) => name)).toEqual(['good'])
      expect(response.errors.map(({ path, code }) => [path, code])).toEqual([
        ['cases/docs/A.md', 'skill-file-path-conflict'],
        ['both/docs/a.md', 'skill-file-path-conflict'],
        [`long/${'\u6587'.repeat(86)}`, 'skill-file-path-invalid'],
        ['drive/C:/x.md', 'skill-file-path-invalid'],
      ])

      const wanted = Object.fromEntries(
        ['good', 'cases', 'both', 'long', 'drive'].map((name) => [
          name,
          { action: 'import' } satisfies SkillZipDecision,
        ]),
      )
      const content = deployment.content()
      const outcome = await commitSkillZipBuffer(db, content, archive, wanted, { actor })
      expect(outcome.failed).toEqual(
        response.errors.map(({ path, code, message }) => ({
          name: path.split('/')[0]!,
          code,
          message,
        })) as typeof outcome.failed,
      )
      expect(outcome.created.map(({ name }) => name)).toEqual(['good'])
      expect((await listSkills(db)).map(({ name }) => name)).toEqual(['good'])
      const good = skillFilesOf(db, content, outcome.created[0]!.id)
      expect(await good.contents()).toMatchObject({ 'docs/a.md': 'a' })
      expect(await good.names()).toEqual(['SKILL.md', 'docs/a.md'])
    }, 30_000)

    test(`${where}: an archive that tar made of the folder it stood in is imported`, async () => {
      const { db } = harness
      const content = deployment.content()
      const { created, failed } = await commitSkillZipBuffer(
        db,
        content,
        ARCHIVE_MADE_BY_TAR,
        { 'tar-made': { action: 'import' } },
        { actor },
      )
      expect(failed).toEqual([])
      expect(created.map(({ name, description }) => [name, description])).toEqual([
        ['tar-made', 'packed with tar'],
      ])
      const skill = skillFilesOf(db, content, created[0]!.id)
      expect(await skill.names()).toEqual(['SKILL.md', 'docs/a.md'])
      expect(await skill.contents()).toMatchObject({ 'docs/a.md': 'a\n' })
    }, 30_000)

    test(`${where}: a package may write its names otherwise, they are stored in their normal form`, async () => {
      const archive = packageOf(NAME, [
        { path: './docs//a.md' },
        { path: 'b\\c.md' },
        // Whoever packed it wrote the entries properly, only the list of files is spelled otherwise.
        { path: './d.md', entry: `${FOLDER}d.md` },
        { path: 'e.md', entry: `./${FOLDER}/e.md` },
      ])
      const id = await importPackage(deployment, archive, { action: 'new' })
      const skill = skillFilesOf(harness.db, deployment.content(), id)
      expect(await skill.names()).toEqual(['SKILL.md', 'b/c.md', 'd.md', 'docs/a.md', 'e.md'])
      expect(await skill.contents()).toMatchObject({
        'docs/a.md': './docs//a.md',
        'b/c.md': 'b\\c.md',
        'd.md': './d.md',
        'e.md': 'e.md',
      })
    }, 30_000)

    for (const [what, update] of Object.entries(UPDATES)) {
      // Only when it is written is it known which files the skill has by then.
      test(`${where}: ${what} that clashes with a file of the skill is refused, and changes not one byte`, async () => {
        const skill = await planted(deployment, { 'docs/a.md': 'a', 'notes.md': 'n' })
        const before = await everything(skill.id)
        for (const [path, refusal] of [
          ['docs', nameClash('docs', 'docs/a.md', 'file-folder')],
          ['notes.md/x.md', nameClash('notes.md/x.md', 'notes.md', 'file-folder')],
          ['Notes.md', nameClash('Notes.md', 'notes.md', 'case')],
          ['Docs/b.md', nameClash('Docs', 'docs', 'case')],
        ] as const) {
          // The good file before it is not kept either.
          const files = { 'good.md': 'g', [path]: 'clash' }
          expect([path, await answer(update(deployment, skill.id, files))]).toEqual([path, refusal])
          expect([path, await everything(skill.id)]).toEqual([path, before])
        }
        expect(await answer(update(deployment, skill.id, { 'docs/b.md': 'b' }))).not.toHaveProperty(
          'code',
        )
        expect(await skill.names()).toEqual(['SKILL.md', 'docs/a.md', 'docs/b.md', 'notes.md'])
      }, 60_000)

      test(`${where}: ${what} still changes a skill that has old names, and leaves those as they are`, async () => {
        const old = oldNamesIn(deployment.store)
        const skill = await planted(deployment, { ...old, 'keep.md': 'kept', 'stay.md': 'stayed' })
        await update(deployment, skill.id, { 'keep.md': 'changed', 'new/file.md': 'new' })
        const contents = await skill.contents()
        expect(contents).toMatchObject({ ...old, 'stay.md': 'stayed' })
        expect(Object.keys(contents).sort()).toEqual(
          [...Object.keys(old), 'SKILL.md', 'keep.md', 'new/file.md', 'stay.md'].sort(),
        )
        expect(contents['keep.md']).not.toBe('kept')
        expect(await skill.versions()).toBe(2)
      }, 60_000)
    }

    test(`${where}: a skill with old names is exported; the import says which of them it does not take`, async () => {
      const { db } = harness
      const content = deployment.content()
      const exportedNew = async (name: string, files: FilesByName) =>
        exported(deployment, {
          type: 'skill',
          id: await plantSkill(db, content, name, files, OWNER),
        })

      const old = oldNamesIn(deployment.store)
      const texts = Object.values(unzipSync(await exportedNew('everything', old))).map((bytes) =>
        new TextDecoder().decode(bytes),
      )
      expect(texts).toEqual(expect.arrayContaining(Object.values(old)))

      const twins = Object.keys(old).filter((name) => name.toLowerCase() === 'case.md')
      const refused: readonly (readonly string[])[] = [
        ['C:/d.md'],
        ...(twins.length === 2 ? [twins] : []),
        ...(deployment.store === 'rows' ? [['docs', 'docs/a.md'], ['n'.repeat(300)]] : []),
      ]
      for (const [index, names] of refused.entries()) {
        const files = Object.fromEntries(names.map((name) => [name, name]))
        const refusal = await parseResourcePackage(
          await exportedNew(`refused-${index}`, files),
        ).catch((error: unknown) => error)
        expect([names, refusal]).toMatchObject([names, { code: 'package-invalid' }])
        for (const name of names)
          expect((refusal as DomainError).message).toContain(`"${name.slice(0, 160)}`)
      }

      // A backslash is no obstacle: here too it becomes the slash it stood for.
      const archive = await exportedNew('backslash', { 'a\\b.md': 'backslash' })
      const id = await importPackage(deployment, archive, { action: 'new', finalName: 'copied' })
      expect(await skillFilesOf(db, content, id).contents()).toMatchObject({
        'a/b.md': 'backslash',
      })
    }, 60_000)

    // An archive writes both names as `a/b.md`. The export used to end in a 500 that named nothing, for the skill and for
    // every agent that uses it, and the skill's own package was enough to get there.
    test(`${where}: two files that a package would give one name are told by name, until one of them is deleted`, async () => {
      const { db } = harness
      const skill = await planted(deployment, { 'a\\b.md': 'backslash' })
      const agent = await createAgent(
        db,
        CreateAgentSchema.parse({
          name: 'uses-it',
          skills: [{ kind: 'managed', skillId: skill.id }],
        }),
        { ownerUserId: OWNER },
      )
      const roots = [
        { type: 'skill', id: skill.id },
        { type: 'agent', id: agent.id },
      ] as const
      const archive = await exported(deployment, roots[0])
      await importPackage(deployment, archive, { action: 'overwrite', targetId: skill.id })
      expect(await skill.names()).toEqual(['SKILL.md', 'a/b.md', 'a\\b.md'])

      for (const root of roots)
        expect([root.type, await answer(exported(deployment, root))]).toEqual([
          root.type,
          {
            code: 'skill-file-path-conflict',
            category: 'conflict',
            details: { skill: NAME, path: 'a\\b.md', existing: 'a/b.md', kind: 'package' },
          },
        ])
      expect(await skill.remove('a\\b.md')).toBe('a\\b.md')
      for (const root of roots)
        expect(Object.keys(unzipSync(await exported(deployment, root)))).toContain(
          `skills/skill-${NAME}/files/a/b.md`,
        )
    }, 60_000)
  }

  // The package refers to a file by its path with the folder of the skill in front, and both had one limit.
  test('the longest path the rule takes goes through a package, whatever the skill is called', async () => {
    const longest = [...Array.from({ length: 4 }, () => 'n'.repeat(204)), 'n'.repeat(204)].join('/')
    expect(longest).toHaveLength(1024)
    const name = 's'.repeat(64)
    const id = await plantSkill(harness.db, rowContent(), name, { [longest]: 'far down' }, OWNER)
    const archive = await exported(HOSTED, { type: 'skill', id })
    const copy = await importPackage(HOSTED, archive, { action: 'new', finalName: 'copied' })
    expect(await skillFilesOf(harness.db, rowContent(), copy).contents()).toMatchObject({
      [longest]: 'far down',
    })
  }, 30_000)

  // It was shown as a draft without content that could be applied, and applying it was refused.
  test('a draft of an older release that the rule refuses says why as soon as it is opened', async () => {
    const { db } = harness
    const skill = await planted(STANDALONE, { 'notes.md': 'n' })
    const { sessionId } = await storedDraft(STANDALONE, skill.id, {
      'Docs/a.md': 'a',
      'docs/b.md': 'b',
    })
    const { currentDraft, session } = await projectIntentSessionDetail(
      composeIntentPersistence({
        createRuntimeRows: createRuntimeProfileRows,
        db,
        createAgentExecutionQueries,
        contextAuthorization: composeIntentContextResourceAuthorizationFactory(),
      }),
      actor,
      sessionId,
      intentResourceCatalogBinding(db, actor),
    )
    const [error, ...others] = currentDraft!.validation.errors
    expect(others).toEqual([])
    expect(error).toContain('skill file "docs/b.md" clashes with "Docs"')
    expect(session.journey).toMatchObject({ reason: 'draft-invalid' })
    const applied = await answer(
      applyDraft(STANDALONE, skill.id, { 'Docs/a.md': 'a', 'docs/b.md': 'b' }),
    )
    expect(applied).toMatchObject({ code: 'intent-changeset-invalid' })
  }, 30_000)

  // A disk cannot hold a file and a folder of one name, so nothing else can be written there. This is the way out
  // where a skill has several such pairs.
  const PLACES: Readonly<Record<string, readonly [written: Deployment, used: Deployment]>> = {
    'on a disk': [STANDALONE, STANDALONE],
    'in rows': [HOSTED, HOSTED],
    'in rows that a standalone deployment took over': [HOSTED, STANDALONE],
  }
  for (const [where, [written, used]] of Object.entries(PLACES)) {
    test(`an archive replaces a skill that has old names, clashes and all, ${where}`, async () => {
      const { db } = harness
      const { id } = await planted(written, oldNamesIn(written.store))
      const archive = zip({ [`${NAME}/SKILL.md`]: main(NAME), [`${NAME}/docs/a.md`]: 'replaced' })
      const { response } = await parseSkillZipBuffer(db, actor, archive)
      const [target] = response.skills[0]!.overwriteCandidates
      expect(target?.skillId).toBe(id)
      const { updated, failed } = await commitSkillZipBuffer(
        db,
        used.content(),
        archive,
        {
          [NAME]: {
            action: 'overwrite',
            skillId: id,
            expectedOwnerUserId: target!.ownerUserId,
            expectedVisibility: target!.visibility,
            expectedAclRevision: target!.expectedAclRevision,
            expectedToken: target!.expectedToken,
          },
        },
        { actor },
      )
      expect(failed).toEqual([])
      expect(updated.map((skill) => skill.id)).toEqual([id])
      const skill = skillFilesOf(db, used.content(), id)
      expect(await skill.names()).toEqual(['SKILL.md', 'docs/a.md'])
      expect(await skill.contents()).toMatchObject({ 'docs/a.md': 'replaced' })
    }, 30_000)
  }
})
