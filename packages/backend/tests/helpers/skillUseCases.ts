// The skill use cases under the names and parameters the tests have always called them by. Where the code lives and
// which stores it is handed is this file's business; what a case says about a skill stays in the case.
//
// `{ appHome }` stands for a standalone deployment's content: the production binding over the files under that
// directory and the case's database. A case that replaces one store names it beside `appHome`, or hands in a whole
// binding.

import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Skill, SkillVersion } from '@agent-workflow/shared'

import type { Actor } from '@/modules/resource-catalog/application/ports/actor'
import type { SkillContentBinding } from '@/modules/resource-catalog/application/ports/skillContentBinding'
import type { SkillVersionMutation } from '@/modules/resource-catalog/application/ports/skillMutation'
import type { SkillInitialContent } from '@/modules/resource-catalog/application/skills/creationContentStore'
import type {
  SkillVersionContentChange,
  SkillVersionContentStore,
} from '@/modules/resource-catalog/application/skills/versionContentStore'
import type { SkillVersionCompositeExpectation } from '@/modules/resource-catalog/domain/skills/skillVersionCommit'
import * as skill from '@/modules/resource-catalog/infrastructure/legacy/skill'
import * as versions from '@/modules/resource-catalog/infrastructure/legacy/skillVersion'
import * as zip from '@/modules/resource-catalog/infrastructure/legacy/skill-zip'
import { createFileSkillContentBinding } from '@/modules/resource-catalog/infrastructure/local/fileSkillContentBinding'
import {
  createSkillApplyScene,
  type SkillVersionWriteRequest,
} from '@/modules/resource-catalog/infrastructure/skillAtomicApply'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

// --- content -----------------------------------------------------------------

export type SkillTestContent =
  | SkillContentBinding
  | ({ readonly appHome: string } & Partial<SkillContentBinding>)

/** The binding a case means. */
export function skillContentOf(db: PersistenceDb, content: SkillTestContent): SkillContentBinding {
  if (!('appHome' in content)) return content
  const { appHome, ...replaced } = content
  const given = Object.entries(replaced).filter(([, store]) => store !== undefined)
  return { ...createFileSkillContentBinding(db, appHome), ...Object.fromEntries(given) }
}

type Store = Exclude<keyof SkillContentBinding, 'rootReference' | 'contentKind'>
type Step<S extends Store> = Extract<keyof SkillContentBinding[S], string>
type Moment = () => void | Promise<void>

function around<S extends Store>(
  content: SkillContentBinding,
  store: S,
  step: Step<S>,
  moments: { readonly before?: Moment; readonly after?: Moment },
): SkillContentBinding {
  const original = content[store][step] as (...input: unknown[]) => unknown
  return {
    ...content,
    [store]: {
      ...content[store],
      async [step](...input: unknown[]) {
        await moments.before?.()
        const answer = await original(...input)
        await moments.after?.()
        return answer
      },
    },
  }
}

/** The same content, with something happening right before one of its steps. Throw there, and the step never runs. */
export const beforeStep = <S extends Store>(
  content: SkillContentBinding,
  store: S,
  step: Step<S>,
  before: Moment,
): SkillContentBinding => around(content, store, step, { before })

/** The same content, with something happening right after one of its steps has run. */
export const afterStep = <S extends Store>(
  content: SkillContentBinding,
  store: S,
  step: Step<S>,
  after: Moment,
): SkillContentBinding => around(content, store, step, { after })

// --- writes given as a function over a directory -------------------------------

/** Leaves the tree a version should have in the directory it is given: a copy of the live one, empty for a new skill. */
export type SkillTreeProducer = (directory: string) => void

function treeOf(directory: string): SkillVersionContentChange {
  const files: { path: string; content: Uint8Array }[] = []
  let mainContent: Uint8Array | null = null
  const walk = (relative: string): void => {
    for (const name of readdirSync(join(directory, relative)).sort()) {
      const path = relative === '' ? name : `${relative}/${name}`
      const stat = lstatSync(join(directory, path))
      if (stat.isDirectory()) walk(path)
      else if (!stat.isFile()) throw new Error(`skill-use-cases: '${path}' is not a regular file`)
      else {
        const content = new Uint8Array(readFileSync(join(directory, path)))
        if (path === 'SKILL.md') mainContent = content
        else files.push({ path, content })
      }
    }
  }
  walk('')
  if (mainContent === null) throw new Error('skill-use-cases: the producer left no SKILL.md')
  return { kind: 'replace-files', files, mainContent }
}

/** A producer runs where the store stages the version, so that one that fails does so at the same point of a write. */
function stagedBy(content: SkillContentBinding, produce: SkillTreeProducer): SkillContentBinding {
  const store = content.versionContent
  const stage: SkillVersionContentStore['stage'] = async (publication, _change, compareLive) => {
    const directory = mkdtempSync(join(tmpdir(), 'aw-skill-producer-'))
    try {
      if (existsSync(publication.liveRef))
        cpSync(publication.liveRef, directory, { recursive: true })
      let change: SkillVersionContentChange
      try {
        produce(directory)
        change = treeOf(directory)
      } catch (error) {
        // What a store that fails half-way leaves behind: a staged tree nobody will publish.
        await store.stage(publication, { kind: 'retain' }, compareLive)
        throw error
      }
      return await store.stage(publication, change, compareLive)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }
  return { ...content, versionContent: { ...store, stage } }
}

// --- skills --------------------------------------------------------------------

export const listSkills = skill.listSkills
export const getSkillById = skill.getSkillById
export const getSkillPreconditionTokenById = skill.getSkillPreconditionTokenById
export const isSkillNameOccupiedForOwner = skill.isSkillNameOccupiedForOwner

/** Where a standalone deployment keeps a skill's live tree. */
export const skillRoot = (row: Pick<Skill, 'id'>, content: { readonly appHome: string }): string =>
  join(content.appHome, 'skills', row.id, 'files')

/** What a use case takes after the database and the content. */
type Rest<F> = F extends (db: never, content: never, ...rest: infer R) => unknown ? R : never

export const createManagedSkill = (
  db: PersistenceDb,
  content: SkillTestContent,
  ...rest: Rest<typeof skill.createManagedSkill>
): Promise<Skill> => skill.createManagedSkill(db, skillContentOf(db, content), ...rest)

export const createManagedSkillWithFiles = (
  db: PersistenceDb,
  content: SkillTestContent,
  meta: { name: string; description: string; ownerUserId?: string; actor?: Actor | null },
  initial: SkillInitialContent | SkillTreeProducer,
): Promise<Skill> => {
  const binding = skillContentOf(db, content)
  return typeof initial === 'function'
    ? skill.createManagedSkillWithFiles(db, stagedBy(binding, initial), meta, {
        kind: 'main',
        content: new Uint8Array(),
      })
    : skill.createManagedSkillWithFiles(db, binding, meta, initial)
}

export const deleteSkill = (
  db: PersistenceDb,
  content: SkillTestContent,
  ...rest: Rest<typeof skill.deleteSkill>
) => skill.deleteSkill(db, skillContentOf(db, content), ...rest)

export const readSkillContent = (
  db: PersistenceDb,
  content: SkillTestContent,
  ...rest: Rest<typeof skill.readSkillContent>
) => skill.readSkillContent(db, skillContentOf(db, content), ...rest)

export const writeSkillContent = (
  db: PersistenceDb,
  content: SkillTestContent,
  ...rest: Rest<typeof skill.writeSkillContent>
) => skill.writeSkillContent(db, skillContentOf(db, content), ...rest)

export const saveSkillWithToken = (
  db: PersistenceDb,
  content: SkillTestContent,
  ...rest: Rest<typeof skill.saveSkillWithToken>
) => skill.saveSkillWithToken(db, skillContentOf(db, content), ...rest)

export const listSkillFiles = (
  db: PersistenceDb,
  content: SkillTestContent,
  ...rest: Rest<typeof skill.listSkillFiles>
) => skill.listSkillFiles(db, skillContentOf(db, content), ...rest)

export const readSkillFile = (
  db: PersistenceDb,
  content: SkillTestContent,
  ...rest: Rest<typeof skill.readSkillFile>
) => skill.readSkillFile(db, skillContentOf(db, content), ...rest)

export const writeSkillFile = (
  db: PersistenceDb,
  content: SkillTestContent,
  ...rest: Rest<typeof skill.writeSkillFile>
) => skill.writeSkillFile(db, skillContentOf(db, content), ...rest)

export const deleteSkillFile = (
  db: PersistenceDb,
  content: SkillTestContent,
  ...rest: Rest<typeof skill.deleteSkillFile>
) => skill.deleteSkillFile(db, skillContentOf(db, content), ...rest)

// --- versions ------------------------------------------------------------------

export interface SkillVersionCommitOptions extends Omit<
  SkillVersionCompositeExpectation,
  'staleMessage'
> {
  readonly source: SkillVersionMutation['source']
  readonly authorUserId: string | null
  readonly summary?: string | null
  readonly fusionId?: string | null
  readonly restoredFromVersion?: number | null
  readonly setDescription?: string
  readonly hooks?: SkillVersionWriteRequest['hooks']
}

/** One version of any source through the skill write scene: an edit or an import that changes nothing adds none. */
export async function commitSkillVersion(
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
  change: SkillVersionContentChange | SkillTreeProducer,
  commit: SkillVersionCommitOptions,
): Promise<SkillVersion> {
  const { source, authorUserId, summary, fusionId, restoredFromVersion, setDescription, hooks } =
    commit
  const binding = skillContentOf(db, content)
  const editor = source === 'editor'
  const written = await createSkillApplyScene({
    db,
    content: typeof change === 'function' ? stagedBy(binding, change) : binding,
  }).version({
    skillId,
    change: typeof change === 'function' ? { kind: 'retain' } : change,
    compareLive: editor,
    mutation: {
      fence: {
        expectedSkillId: commit.expectedSkillId,
        expectedVersion: commit.expectedVersion,
        expectedMetaRevision: commit.expectedMetaRevision,
        expectedOwnerUserId: commit.expectedOwnerUserId,
        expectedAclRevision: commit.expectedAclRevision,
        expectedVisibility: commit.expectedVisibility,
      },
      source,
      summary: summary ?? null,
      fusionId: fusionId ?? null,
      restoredFromVersion: restoredFromVersion ?? null,
      authorUserId,
      ...(setDescription === undefined ? {} : { description: setDescription }),
      advance: editor || source === 'import' ? 'on-change' : 'always',
    },
    ...(hooks === undefined ? {} : { hooks }),
  })
  const row = (await listSkillVersions(db, content, skillId)).find(
    ({ versionIndex }) => versionIndex === written.versionIndex,
  )
  if (row === undefined) throw new Error(`skill '${skillId}' has no version it just wrote`)
  return row
}

export const listSkillVersions = (
  db: PersistenceDb,
  _content: SkillTestContent,
  skillId: string,
): Promise<SkillVersion[]> => versions.listSkillVersions(db, skillId)

export const getSkillVersionContent = (
  db: PersistenceDb,
  content: SkillTestContent,
  ...rest: Rest<typeof versions.getSkillVersionContent>
) => versions.getSkillVersionContent(db, skillContentOf(db, content), ...rest)

export const diffSkillVersions = (
  db: PersistenceDb,
  content: SkillTestContent,
  ...rest: Rest<typeof versions.diffSkillVersions>
) => versions.diffSkillVersions(db, skillContentOf(db, content), ...rest)

export const restoreSkillVersion = (
  db: PersistenceDb,
  content: SkillTestContent,
  ...rest: Rest<typeof versions.restoreSkillVersion>
) => versions.restoreSkillVersion(db, skillContentOf(db, content), ...rest)

// --- ZIP -------------------------------------------------------------------------

export const parseSkillZipBuffer = zip.parseSkillZipBuffer

export const commitSkillZipBuffer = (
  db: PersistenceDb,
  content: SkillTestContent,
  ...rest: Rest<typeof zip.commitSkillZipBuffer>
) => zip.commitSkillZipBuffer(db, skillContentOf(db, content), ...rest)
