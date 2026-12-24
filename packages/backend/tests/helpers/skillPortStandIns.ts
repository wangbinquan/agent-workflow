// In-memory stand-ins for the ports of the skill use cases (RFC-738). Each member records that it was asked and answers
// from the world the case describes, so that a case can say in which order a use case asks, what it hands to the write
// store, and which refusal comes first when several apply.

import type { Skill, SkillVersion } from '@agent-workflow/shared'

import type { ReferencingResource } from '@/modules/resource-catalog/application/ports/referenceLookup'
import type {
  SkillAdvanceRequest,
  SkillCreateRequest,
  SkillDeleteRequest,
  SkillImportTarget,
  SkillRestoreRequest,
  SkillRowSnapshot,
} from '@/modules/resource-catalog/application/skills/ports'
import {
  createSkillApplication,
  type SkillApplicationPorts,
} from '@/modules/resource-catalog/application/skills/skillApplication'
import type { SkillOperationContext } from '@/modules/resource-catalog/public/participants'
import { ForbiddenError, NotFoundError } from '@/platform/errors/domainErrors'

import { buildActor } from './auth/actor'

export const SKILL_ID = 'sk1'
export const NEW_SKILL_ID = 'sk_new'
export const OWNER = 'u_owner'
export const EDITOR = 'u_editor'

export function caller(id: string = EDITOR, role: 'admin' | 'user' = 'user') {
  return buildActor({
    user: { id, username: id, displayName: id, role, status: 'active' },
    source: 'session',
  }) as unknown as SkillOperationContext
}

export function skillRow(over: Partial<Skill> = {}): Skill {
  return {
    id: SKILL_ID,
    name: 'alpha',
    description: 'row description',
    ownerUserId: OWNER,
    visibility: 'private',
    aclRevision: 3,
    sourceKind: 'managed',
    schemaVersion: 1,
    contentVersion: 5,
    metaRevision: 7,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  }
}

export function versionRow(versionIndex: number, over: Partial<SkillVersion> = {}): SkillVersion {
  return {
    id: `sv${versionIndex}`,
    skillName: 'alpha',
    versionIndex,
    source: 'editor',
    summary: null,
    fusionId: null,
    restoredFromVersion: null,
    authorUserId: null,
    contentHash: null,
    createdAt: versionIndex,
    ...over,
  }
}

export function importTarget(over: Partial<SkillImportTarget> = {}): SkillImportTarget {
  return {
    id: SKILL_ID,
    name: 'alpha',
    ownerUserId: OWNER,
    visibility: 'private',
    aclRevision: 3,
    contentVersion: 5,
    metaRevision: 7,
    available: true,
    ...over,
  }
}

export const text = (bytes: Uint8Array): string =>
  new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
export const bytes = (content: string): Uint8Array => new TextEncoder().encode(content)

export type PortCall =
  | 'rows.list'
  | 'rows.get'
  | 'rows.snapshot'
  | 'rows.nameTaken'
  | 'rows.versions'
  | 'rows.importTargets'
  | 'rows.importTarget'
  | 'content.readMain'
  | 'content.listFiles'
  | 'content.readFile'
  | 'versions.readSnapshot'
  | 'versions.readTree'
  | 'liveFiles.has'
  | 'liveFiles.isMain'
  | 'writes.create'
  | 'writes.advance'
  | 'writes.restore'
  | 'writes.delete'
  | 'references.find'
  | 'access.filterVisible'
  | 'access.canView'
  | 'access.canEdit'
  | 'access.writableIds'
  | 'access.requireResourceEdit'
  | 'access.requireResourceGovern'
  | 'access.discloseReferences'
  | 'confirmations.assertResource'
  | 'confirmations.assertFile'

export type SkillWorld = ReturnType<typeof skillWorld>

/** One skill, `alpha`, owned by somebody else than the caller, who may change it. A case bends it before it calls. */
export function skillWorld() {
  const calls: string[] = []
  const failing = new Map<PortCall, unknown>()
  const after = new Map<PortCall, () => void>()
  const requests = {
    create: [] as SkillCreateRequest[],
    advance: [] as SkillAdvanceRequest[],
    restore: [] as SkillRestoreRequest[],
    delete: [] as SkillDeleteRequest[],
  }

  /** Records the call; throws what `fail` put there; runs what `then` put there once the member has done its work. */
  function asked<T>(call: PortCall, detail: string, answer: () => T): T {
    calls.push(detail === '' ? call : `${call} ${detail}`)
    if (failing.has(call)) throw failing.get(call)
    const value = answer()
    after.get(call)?.()
    return value
  }

  const world = {
    calls,
    requests,
    skills: new Map<string, Skill>([[SKILL_ID, skillRow()]]),
    /** What stands beside the row, where a case wants the two to differ. */
    snapshots: new Map<string, SkillRowSnapshot | null>(),
    versions: [versionRow(1), versionRow(2), versionRow(5)] as SkillVersion[],
    targets: [] as SkillImportTarget[],
    taken: false,
    visible: true,
    editable: true as boolean | ((id: string) => boolean),
    writable: new Set<string>(),
    /** The bytes of SKILL.md, or `null` when the current version has none. */
    main: bytes(
      '---\nname: alpha\ndescription: shown description\nlicense: MIT\n---\nold body\n',
    ) as Uint8Array | null,
    files: new Map<string, Uint8Array>([['notes.md', bytes('some notes')]]),
    trees: new Map<number, Map<string, Uint8Array>>([
      [1, new Map([['SKILL.md', bytes('---\nname: alpha\ndescription: first\n---\none\n')]])],
      [2, new Map([['SKILL.md', bytes('---\nname: alpha\ndescription: second\n---\ntwo\n')]])],
      [5, new Map([['SKILL.md', bytes('---\nname: alpha\ndescription: fifth\n---\nfive\n')]])],
    ]),
    textBom: undefined as 'preserve' | 'strip' | undefined,
    aliasesOfMain: new Set<string>(),
    referencing: [] as ReferencingResource[],
    /** Who refers to the skill when its deletion commits. */
    referencingAtCommit: [] as ReferencingResource[],
    unfused: [] as string[],
    /** From now on this member throws `error`. */
    fail(call: PortCall, error: unknown) {
      failing.set(call, error)
    },
    /** Runs right after this member answered. */
    then(call: PortCall, effect: () => void) {
      after.set(call, effect)
    },
    /** The skill is gone: neither its row nor its values are found. */
    vanish(id: string = SKILL_ID) {
      world.skills.delete(id)
      world.snapshots.set(id, null)
    },
  }

  function snapshotOf(id: string): SkillRowSnapshot | null {
    const own = world.snapshots.get(id)
    if (own !== undefined) return own
    const row = world.skills.get(id)
    return row === undefined
      ? null
      : {
          id: row.id,
          contentVersion: row.contentVersion,
          metaRevision: row.metaRevision,
          ownerUserId: row.ownerUserId ?? null,
          aclRevision: row.aclRevision ?? 0,
          visibility: row.visibility ?? 'public',
          description: row.description,
        }
  }

  function nextVersion(id: string, description: string | undefined): number {
    const row = world.skills.get(id)
    const versionIndex = (row?.contentVersion ?? 0) + 1
    if (row !== undefined) {
      world.skills.set(id, {
        ...row,
        contentVersion: versionIndex,
        ...(description === undefined ? {} : { description }),
      })
    }
    return versionIndex
  }

  const ports: SkillApplicationPorts = {
    rows: {
      list: async () => asked('rows.list', '', () => [...world.skills.values()]),
      get: async (id) => asked('rows.get', id, () => world.skills.get(id) ?? null),
      snapshot: async (id) => asked('rows.snapshot', id, () => snapshotOf(id)),
      nameTaken: async (owner, name) =>
        asked('rows.nameTaken', `${owner} ${name}`, () => world.taken),
      versions: async (skill) => asked('rows.versions', skill.id, () => [...world.versions]),
      importTargets: async (names) =>
        asked('rows.importTargets', names.join(','), () =>
          world.targets.filter(({ name }) => names.includes(name)),
        ),
      importTarget: async (id) =>
        asked('rows.importTarget', id, () => world.targets.find((row) => row.id === id) ?? null),
    },
    content: {
      content: {
        get textBom() {
          return world.textBom
        },
        readMain: async (reference) =>
          asked('content.readMain', `${reference.id}@${reference.contentVersion}`, () => {
            if (world.main !== null) return world.main
            throw new NotFoundError('skill-md-missing', 'SKILL.md is missing')
          }),
        listFiles: async (reference) =>
          asked('content.listFiles', `${reference.id}@${reference.contentVersion}`, () =>
            [...world.files.keys()].map((path) => ({ path, type: 'file' as const })),
          ),
        readFile: async (reference, path) =>
          asked('content.readFile', `${reference.id}@${reference.contentVersion} ${path}`, () => {
            const file = world.files.get(path)
            if (file !== undefined) return file
            throw new NotFoundError('skill-file-not-found', `no '${path}'`)
          }),
      },
      versionReader: {
        get textBom() {
          return world.textBom
        },
        readSnapshot: async ({ skillId, version }) =>
          asked('versions.readSnapshot', `${skillId}@${version}`, () => ({
            main: world.trees.get(version)?.get('SKILL.md') ?? null,
            files: [...(world.trees.get(version)?.keys() ?? [])].map((path) => ({
              path,
              type: 'file' as const,
            })),
          })),
        readTree: async ({ skillId, version }) =>
          asked(
            'versions.readTree',
            `${skillId}@${version}`,
            () => world.trees.get(version) ?? new Map<string, Uint8Array>(),
          ),
      },
      liveFiles: {
        has: async (id, path) =>
          asked('liveFiles.has', `${id} ${path}`, () => world.files.has(path)),
        isMain: async (id, path) =>
          asked('liveFiles.isMain', `${id} ${path}`, () => world.aliasesOfMain.has(path)),
      },
    },
    writes: {
      create: async (request) =>
        asked('writes.create', '', () => {
          requests.create.push(request)
          world.skills.set(
            NEW_SKILL_ID,
            skillRow({
              id: NEW_SKILL_ID,
              name: request.name,
              description: request.description,
              ownerUserId: request.ownerUserId,
              contentVersion: 1,
              metaRevision: 0,
              aclRevision: 0,
            }),
          )
          return NEW_SKILL_ID
        }),
      advance: async (request) =>
        asked('writes.advance', '', () => {
          requests.advance.push(request)
          nextVersion(request.skillId, request.description)
          if (request.change.kind === 'write-main') world.main = request.change.content
        }),
      restore: async (request) =>
        asked('writes.restore', '', () => {
          requests.restore.push(request)
          const versionIndex = nextVersion(request.skillId, request.description)
          world.versions.push(
            versionRow(versionIndex, {
              source: 'restore',
              summary: request.summary,
              restoredFromVersion: request.version,
              authorUserId: request.authorUserId,
            }),
          )
          return { versionIndex, unfusedMemoryIds: world.unfused }
        }),
      delete: async (request) =>
        asked('writes.delete', '', () => {
          requests.delete.push(request)
          if (world.referencingAtCommit.length === 0) world.vanish(request.skillId)
          return world.referencingAtCommit
        }),
    },
    references: {
      find: async (id) => asked('references.find', id, () => world.referencing),
    },
    access: {
      filterVisible: async (authority, rows) =>
        asked('access.filterVisible', `${authority.user.id} ${rows.length}`, () =>
          world.visible ? rows : [],
        ),
      canView: async (authority, row) =>
        asked('access.canView', `${authority.user.id} ${row.id}`, () => world.visible),
      canEdit: async (authority, row) =>
        asked('access.canEdit', `${authority.user.id} ${row.id}`, () =>
          typeof world.editable === 'function' ? world.editable(row.id) : world.editable,
        ),
      writableIds: async (authority) =>
        asked('access.writableIds', authority.user.id, () => world.writable),
      requireResourceEdit: async (authority, row) =>
        asked('access.requireResourceEdit', `${authority.user.id} ${row.id}`, () => undefined),
      requireResourceGovern: async (authority, row) =>
        asked('access.requireResourceGovern', `${authority.user.id} ${row.id}`, () => undefined),
      discloseReferences: async (authority, references) =>
        asked(
          'access.discloseReferences',
          `${authority.user.id} ${references.map(({ id }) => id).join(',')}`,
          () => ({
            visible: references.slice(0, 1).map(({ id, name }) => ({ id, name })),
            hiddenCount: Math.max(references.length - 1, 0),
          }),
        ),
    },
    confirmations: {
      assertResource: (_body, expectedName) =>
        asked('confirmations.assertResource', expectedName, () => undefined),
      assertFile: (_body, expectedPath, source) =>
        asked('confirmations.assertFile', `${expectedPath} ${source}`, () => undefined),
    },
  }
  return Object.assign(world, { ports, application: createSkillApplication(ports) })
}

export const forbidden = () => new ForbiddenError('resource-forbidden', 'not yours to change')
