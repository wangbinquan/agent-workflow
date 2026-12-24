// The writes of one skill: create, save, a file written or deleted, delete. The caller has parsed the request, loaded
// the skill and settled that it may be changed; here is what the write itself demands, in the order it is asked.
//
// What is checked here is checked before the lock is taken, to answer early and in words. The write store checks the
// fence again in the transaction that commits: nothing that happens in between gets lost.

import {
  isProtectedSkillMainFile,
  type CombinedSaveSkill,
  type CreateManagedSkill,
  type DeleteSkill,
  type Skill,
  type SkillContent,
  type WriteSkillFile,
} from '@agent-workflow/shared'

import {
  ConflictError,
  NotFoundError,
  ValidationError,
  staleConflictError,
} from '@/platform/errors/domainErrors'

import { skillChanged, skillNameInUse } from '../../domain/skills/skillConflicts'
import {
  renderSkillMarkdown,
  savedSkillDocument,
  skillMarkdownView,
} from '../../domain/skills/skillMarkdown'
import {
  decodeSkillToken,
  encodeSkillToken,
  skillTokenFence,
  skillTokenMatches,
  type SkillPreconditionToken,
} from '../../domain/skills/skillToken'
import {
  skillVersionCompositeDrifted,
  type SkillVersionCompositeExpectation,
} from '../../domain/skills/skillVersionCommit'
import type { SkillOperationContext } from '../../public/participants'
import type { AgentSkillReferenceLookup, ReferencingResource } from '../ports/referenceLookup'
import { assertInitialResourceOwner } from '../resourceDefaults'
import type { SkillContentReader, SkillContentReference } from './contentReader'
import type { SkillInitialContent } from './creationContentStore'
import type {
  DeleteSkillFileCatalogReceipt,
  WriteSkillFileCatalogReceipt,
} from './operationContracts'
import type { SkillAccessPort, SkillLiveFiles, SkillRowReads, SkillWriteStore } from './ports'
import { skillContentReference, type SkillContentQueries } from './skillContentQueries'
import { decodeSkillText, skillTextBytes, skillTextView } from './textView'

export interface SkillWritePorts {
  readonly rows: Pick<SkillRowReads, 'get' | 'snapshot' | 'nameTaken'>
  readonly reader: SkillContentReader
  readonly liveFiles: SkillLiveFiles
  readonly writes: Pick<SkillWriteStore, 'create' | 'advance' | 'delete'>
  readonly references: AgentSkillReferenceLookup
  readonly access: Pick<SkillAccessPort, 'discloseReferences'>
  readonly pages: Pick<SkillContentQueries, 'read'>
}

function parsedSkillToken(expectedToken: string): SkillPreconditionToken {
  const token = decodeSkillToken(expectedToken)
  if (token !== null) return token
  throw new ValidationError('skill-token-invalid', 'malformed precondition token; reload and retry')
}

/**
 * What the commit checks again: the owner the caller was allowed under, and with a token the state it last saw. Without
 * one the write goes on top of whatever is current.
 */
export function skillWriteFence(
  skill: Skill,
  expectedToken: string | undefined,
): SkillVersionCompositeExpectation {
  return {
    ...(expectedToken === undefined ? {} : skillTokenFence(parsedSkillToken(expectedToken))),
    expectedOwnerUserId: skill.ownerUserId ?? null,
  }
}

/** The token a page goes on with after a write; `null` when the skill is gone again. */
export async function currentSkillToken(
  rows: Pick<SkillRowReads, 'snapshot'>,
  skillId: string,
): Promise<string | null> {
  const row = await rows.snapshot(skillId)
  return row === null ? null : encodeSkillToken(tokenOf(row))
}

function tokenOf(
  row: Omit<SkillPreconditionToken, 'skillId'> & { readonly id: string },
): SkillPreconditionToken {
  return { skillId: row.id, contentVersion: row.contentVersion, metaRevision: row.metaRevision }
}

export function createSkillWrites(ports: SkillWritePorts) {
  const { rows, reader, liveFiles, writes, references, access, pages } = ports

  /** The caller owns what it creates. */
  async function createWith(
    authority: SkillOperationContext,
    meta: { readonly name: string; readonly description: string },
    initial: SkillInitialContent,
  ): Promise<Skill> {
    const ownerUserId = authority.user.id
    assertInitialResourceOwner(authority, ownerUserId)
    if (await rows.nameTaken(ownerUserId, meta.name)) throw skillNameInUse(meta.name)
    const id = await writes.create({
      name: meta.name,
      description: meta.description,
      ownerUserId,
      authorUserId: ownerUserId,
      initial,
    })
    const created = await rows.get(id)
    if (created === null) throw new Error('skill disappeared right after create')
    return created
  }

  /**
   * The SKILL.md a save starts from; `null` only when the skill has none, which saving repairs. Any other failure to read
   * it reaches the caller: taken for an empty file, it would write the parts this save does not bring as empty, and the
   * page never brings the rest of the frontmatter.
   */
  async function savedOver(reference: SkillContentReference): Promise<Uint8Array | null> {
    try {
      return await reader.readMain(reference)
    } catch (error) {
      if (error instanceof NotFoundError && error.code === 'skill-md-missing') return null
      throw error
    }
  }

  /** SKILL.md is changed by saving it, not as one of the files: neither by its name nor by another that leads to it. */
  async function assertNotMain(skillId: string, path: string): Promise<void> {
    if (isProtectedSkillMainFile(path) || (await liveFiles.isMain(skillId, path))) {
      throw new ConflictError(
        'skill-md-protected',
        'cannot write or delete SKILL.md; edit content via POST /api/skills/:id/save',
      )
    }
  }

  async function assertUnreferenced(
    authority: SkillOperationContext,
    skill: Skill,
    agents: readonly ReferencingResource[],
  ): Promise<void> {
    if (agents.length === 0) return
    throw new ConflictError(
      'skill-in-use',
      `skill '${skill.name}' is referenced by ${agents.length} agent(s)`,
      await access.discloseReferences(authority, agents),
    )
  }

  return Object.freeze({
    createWith,

    create: (authority: SkillOperationContext, input: CreateManagedSkill): Promise<Skill> =>
      createWith(authority, input, {
        kind: 'main',
        content: skillTextBytes(
          renderSkillMarkdown({
            name: input.name,
            description: input.description,
            bodyMd: input.bodyMd,
            frontmatterExtra: input.frontmatterExtra,
          }),
        ),
      }),

    async save(
      authority: SkillOperationContext,
      skill: Skill,
      input: CombinedSaveSkill,
    ): Promise<SkillContent> {
      const row = await rows.snapshot(skill.id)
      if (row === null) throw skillNotFound(skill.id)
      if (!skillTokenMatches(parsedSkillToken(input.expectedToken), tokenOf(row))) {
        throw staleConflictError(
          'skill',
          `skill '${skill.name}' changed since you loaded it; reload and retry`,
        )
      }
      const old = await savedOver(
        skillContentReference({ ...skill, contentVersion: row.contentVersion }),
      )
      // The old file is read in two ways. What this save does not bring comes from the text the page showed; which bytes
      // stay when nothing changed is decided on the text as it lies there.
      const shown = skillMarkdownView(old === null ? '' : skillTextView(old, reader))
      const next = savedSkillDocument(input, {
        ...shown,
        name: skill.name,
        description: shown.description ?? row.description,
      })
      await writes.advance({
        skillId: skill.id,
        change: {
          kind: 'write-main',
          content: skillTextBytes(
            renderSkillMarkdown(next, old === null ? null : decodeSkillText(old)),
          ),
        },
        ...(input.description === undefined ? {} : { description: input.description }),
        authorUserId: authority.user.id,
        fence: skillWriteFence(skill, input.expectedToken),
      })
      const saved = await rows.get(skill.id)
      if (saved === null) throw skillNotFound(skill.id)
      return pages.read(saved)
    },

    async writeFile(
      authority: SkillOperationContext,
      skill: Skill,
      path: string,
      input: WriteSkillFile,
    ): Promise<WriteSkillFileCatalogReceipt> {
      await assertNotMain(skill.id, path)
      await writes.advance({
        skillId: skill.id,
        change: { kind: 'write-file', path, content: skillTextBytes(input.content) },
        authorUserId: authority.user.id,
        fence: skillWriteFence(skill, input.expectedToken),
      })
      return Object.freeze({
        ok: true as const,
        path,
        token: await currentSkillToken(rows, skill.id),
      })
    },

    async deleteFile(
      authority: SkillOperationContext,
      skill: Skill,
      path: string,
      expectedToken: string | undefined,
    ): Promise<DeleteSkillFileCatalogReceipt> {
      await assertNotMain(skill.id, path)
      if (!(await liveFiles.has(skill.id, path))) {
        throw new NotFoundError(
          'skill-file-not-found',
          `file '${path}' not found in skill '${skill.name}'`,
        )
      }
      await writes.advance({
        skillId: skill.id,
        change: { kind: 'delete-file', path },
        authorUserId: authority.user.id,
        fence: skillWriteFence(skill, expectedToken),
      })
      return Object.freeze({
        deleted: Object.freeze({ skillId: skill.id, name: skill.name, path }),
        token: await currentSkillToken(rows, skill.id),
      })
    },

    async delete(
      authority: SkillOperationContext,
      skill: Skill,
      input: DeleteSkill,
    ): Promise<void> {
      const fence = {
        ...skillWriteFence(skill, input.expectedToken),
        expectedAclRevision: input.expectedAclRevision,
      }
      if (skillVersionCompositeDrifted(await rows.snapshot(skill.id), fence)) {
        throw skillChanged(skill.id)
      }
      await assertUnreferenced(authority, skill, await references.find(skill.id))
      // An agent that began to refer to it in the meantime keeps the skill where it is.
      await assertUnreferenced(authority, skill, await writes.delete({ skillId: skill.id, fence }))
    },
  })
}

function skillNotFound(skillId: string): NotFoundError {
  return new NotFoundError('skill-not-found', `skill '${skillId}' not found`)
}

export type SkillWrites = ReturnType<typeof createSkillWrites>
