import {
  CombinedSaveSkillSchema,
  CreateManagedSkillSchema,
  DeleteSkillSchema,
  RestoreSkillVersionSchema,
  WriteSkillFileSchema,
  isProtectedSkillMainFile,
  normalizeSkillFilePath,
} from '@agent-workflow/shared'
import { NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { skillFilePathInvalid, skillMainFileProtected } from '../../domain/skills/skillFiles'
import type {
  CreateSkillCatalogInput,
  DeleteSkillCatalogInput,
  DeleteSkillCatalogReceipt,
  SaveSkillCatalogInput,
} from './operationContracts'
import type { SkillFileCommands, SkillVersionCommands } from './operationContracts'
import type { SkillOperationContext } from '../../public/participants'
import type { SkillFileQueries, SkillQueries, SkillVersionQueries } from '../../public/queries'
import type {
  DiffSkillVersionsCatalogInput,
  GetSkillCatalogInput,
  GetSkillContentCatalogInput,
  GetSkillVersionContentCatalogInput,
  ListSkillFilesCatalogInput,
  ListSkillVersionsCatalogInput,
  ReadSkillFileCatalogInput,
  SkillCatalogResource,
} from '../../public/types'
import type {
  DeleteSkillFileCatalogInput,
  RestoreSkillVersionCatalogInput,
  WriteSkillFileCatalogInput,
} from './operationContracts'
import type { SkillContentBinding } from '../ports/skillContentBinding'
import type { AgentSkillReferenceLookup } from '../ports/referenceLookup'
import type {
  SkillAccessPort,
  SkillDeleteConfirmationPort,
  SkillRowReads,
  SkillWriteStore,
} from './ports'
import { createSkillContentQueries } from './skillContentQueries'
import { createSkillVersions } from './skillVersions'
import { createSkillWrites } from './skillWrites'
import { createSkillZipImportParticipant } from './skillZipImport'

export interface SkillApplicationPorts {
  readonly rows: SkillRowReads
  readonly content: Pick<SkillContentBinding, 'content' | 'versionReader' | 'liveFiles'>
  readonly writes: SkillWriteStore
  readonly references: AgentSkillReferenceLookup
  readonly access: SkillAccessPort
  readonly confirmations: SkillDeleteConfirmationPort
}

function jsonOrEmpty(body: string): unknown {
  if (body.trim() === '') return {}
  try {
    return JSON.parse(body) as unknown
  } catch {
    return {}
  }
}

function jsonOrInvalid(body: string): unknown {
  if (body.trim() === '') return {}
  try {
    return JSON.parse(body) as unknown
  } catch {
    throw new ValidationError('invalid-json', 'request body is not valid JSON')
  }
}

function requirePath(path: string): string {
  if (path.length === 0) {
    throw new ValidationError('path-required', "'path' query parameter is required")
  }
  return path
}

function requireVersion(raw: string, field: string): number {
  const version = Number(raw)
  if (raw === '' || !Number.isInteger(version) || version < 1) {
    throw new ValidationError('skill-version-invalid', `'${field}' must be a positive integer`)
  }
  return version
}

/**
 * The skill operations as the transports call them: each parses its request, finds the skill the caller may see, settles
 * whether the caller may change it, and hands on to the use case.
 */
export function createSkillApplication(ports: SkillApplicationPorts) {
  const { rows, access, confirmations } = ports
  const reader = ports.content.content
  const pages = createSkillContentQueries({ rows, reader })
  const writes = createSkillWrites({ ...ports, reader, liveFiles: ports.content.liveFiles, pages })
  const versions = createSkillVersions({ ...ports, reader: ports.content.versionReader })

  async function loadVisible(
    authority: SkillOperationContext,
    id: string,
  ): Promise<SkillCatalogResource> {
    const skill = await rows.get(id)
    if (skill === null || !(await access.canView(authority, skill))) {
      throw new NotFoundError('skill-not-found', 'skill not found')
    }
    return skill
  }

  async function hasFile(skill: SkillCatalogResource, path: string): Promise<boolean> {
    return (await pages.listFiles(skill)).some(
      (entry) => entry.type === 'file' && entry.path === path,
    )
  }

  /**
   * The file a caller means: the one of exactly this name, also when an older release let in a name the rule no longer
   * does, otherwise the one of its normal form.
   */
  async function fileMeant(skill: SkillCatalogResource, typed: string): Promise<string> {
    const name = normalizeSkillFilePath(typed)
    if (name.ok && name.path === typed) return typed
    if (await hasFile(skill, typed)) return typed
    if (!name.ok) throw skillFilePathInvalid(typed, name.reason)
    return name.path
  }

  /**
   * SKILL.md is changed by saving it, not as one of the files: by none of its spellings, and by no other name that leads
   * to it. An older release may have stored a second file that differs from it in case; that one is a file like any other.
   */
  async function fileToChange(skill: SkillCatalogResource, typed: string): Promise<string> {
    if (
      isProtectedSkillMainFile(typed) &&
      (typed === 'SKILL.md' || !(await hasFile(skill, typed)))
    ) {
      throw skillMainFileProtected()
    }
    const path = await fileMeant(skill, typed)
    if (await ports.content.liveFiles.isMain(skill.id, path)) throw skillMainFileProtected()
    return path
  }

  const queries: SkillQueries = Object.freeze({
    async list(authority: SkillOperationContext): Promise<readonly SkillCatalogResource[]> {
      return access.filterVisible(authority, await rows.list())
    },
    async get(
      authority: SkillOperationContext,
      input: GetSkillCatalogInput,
    ): Promise<SkillCatalogResource | null> {
      const skill = await rows.get(input.id)
      if (skill === null || !(await access.canView(authority, skill))) return null
      return skill
    },
    async content(authority: SkillOperationContext, input: GetSkillContentCatalogInput) {
      return pages.read(await loadVisible(authority, input.id))
    },
  } satisfies SkillQueries)

  const fileQueries: SkillFileQueries = Object.freeze({
    async list(authority: SkillOperationContext, input: ListSkillFilesCatalogInput) {
      return pages.listFiles(await loadVisible(authority, input.id))
    },
    async read(authority: SkillOperationContext, input: ReadSkillFileCatalogInput) {
      const skill = await loadVisible(authority, input.id)
      const path = await fileMeant(skill, requirePath(input.path))
      return Object.freeze({ path, content: await pages.readFile(skill, path) })
    },
  } satisfies SkillFileQueries)

  const versionQueries: SkillVersionQueries = Object.freeze({
    async list(authority: SkillOperationContext, input: ListSkillVersionsCatalogInput) {
      return versions.list(await loadVisible(authority, input.id))
    },
    async diff(authority: SkillOperationContext, input: DiffSkillVersionsCatalogInput) {
      const skill = await loadVisible(authority, input.id)
      return versions.diff(
        skill,
        requireVersion(input.from, 'from'),
        requireVersion(input.to, 'to'),
      )
    },
    async content(authority: SkillOperationContext, input: GetSkillVersionContentCatalogInput) {
      const skill = await loadVisible(authority, input.id)
      return versions.read(skill, requireVersion(input.version, 'v'))
    },
  } satisfies SkillVersionQueries)

  const commands = Object.freeze({
    async create(authority: SkillOperationContext, input: CreateSkillCatalogInput) {
      const parsed = CreateManagedSkillSchema.safeParse(jsonOrEmpty(input.submission.body))
      if (!parsed.success) {
        throw new ValidationError('skill-invalid', 'invalid skill payload', {
          issues: parsed.error.issues,
        })
      }
      return writes.create(authority, parsed.data)
    },
    async save(authority: SkillOperationContext, input: SaveSkillCatalogInput) {
      const parsed = CombinedSaveSkillSchema.safeParse(jsonOrEmpty(input.submission.body))
      if (!parsed.success) {
        throw new ValidationError('skill-content-invalid', 'invalid combined save', {
          issues: parsed.error.issues,
        })
      }
      const current = await loadVisible(authority, input.id)
      await access.requireResourceEdit(authority, current)
      return writes.save(authority, current, parsed.data)
    },
    async delete(
      authority: SkillOperationContext,
      input: DeleteSkillCatalogInput,
    ): Promise<DeleteSkillCatalogReceipt> {
      const current = await loadVisible(authority, input.id)
      await access.requireResourceGovern(authority, current)
      const body = jsonOrInvalid(input.submission.body)
      confirmations.assertResource(body, current.name)
      const parsed = DeleteSkillSchema.safeParse(body)
      if (!parsed.success) {
        throw new ValidationError('skill-delete-invalid', 'invalid skill delete payload', {
          issues: parsed.error.issues,
        })
      }
      await writes.delete(authority, current, parsed.data)
      return Object.freeze({ deleted: current })
    },
  })

  const fileCommands: SkillFileCommands = Object.freeze({
    async write(authority, input: WriteSkillFileCatalogInput) {
      const typed = requirePath(input.path)
      const parsed = WriteSkillFileSchema.safeParse(jsonOrEmpty(input.submission.body))
      if (!parsed.success) {
        throw new ValidationError('skill-file-invalid', 'invalid file write payload', {
          issues: parsed.error.issues,
        })
      }
      const current = await loadVisible(authority, input.id)
      await access.requireResourceEdit(authority, current)
      const path = await fileToChange(current, typed)
      return writes.writeFile(authority, current, path, parsed.data)
    },
    async delete(authority, input: DeleteSkillFileCatalogInput) {
      const current = await loadVisible(authority, input.id)
      await access.requireResourceEdit(authority, current)
      const typed = requirePath(input.path)
      confirmations.assertFile(jsonOrInvalid(input.submission.body), typed, authority.source)
      const path = await fileToChange(current, typed)
      return writes.deleteFile(authority, current, path, input.expectedToken)
    },
  } satisfies SkillFileCommands)

  const versionCommands: SkillVersionCommands = Object.freeze({
    async restore(authority, input: RestoreSkillVersionCatalogInput) {
      const parsed = RestoreSkillVersionSchema.safeParse(jsonOrEmpty(input.submission.body))
      if (!parsed.success) {
        throw new ValidationError('skill-restore-invalid', 'invalid restore payload', {
          issues: parsed.error.issues,
        })
      }
      const current = await loadVisible(authority, input.id)
      await access.requireResourceEdit(authority, current)
      return versions.restore(authority, current, requireVersion(input.version, 'v'), parsed.data)
    },
  } satisfies SkillVersionCommands)

  return Object.freeze({
    commands,
    fileCommands,
    versionCommands,
    queries,
    fileQueries,
    versionQueries,
    zipImport: createSkillZipImportParticipant({
      rows,
      access,
      reader,
      writes: ports.writes,
      create: writes.createWith,
    }),
  })
}
