import type { SubjectScheduleReferencePort, SubjectTaskReferencePort } from './required-ports'
import type { SaveWorkgroupReceipt, Workgroup, WorkgroupDetail } from '@agent-workflow/shared'
import { ulid } from 'ulid'
import type { ResourceCatalogAccountReadsFactory } from '../application/ports/accountReads'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { nextResourceCopyName } from '../domain/resourceCopyName'
import { scheduledRowsReferencing } from '../domain/scheduledTaskRefs'
import { monotonicNow } from '@/platform/contracts/monotonicNow'
import type { WorkgroupsRealtimeTopic } from '../infrastructure/realtimeTopics'
import { assertNameUnchangedForEditor } from '../application/resourceAccess'
import { createWorkgroupApplication } from '../application/workgroups/workgroupApplication'
import type {
  WorkgroupAccessPort,
  WorkgroupDeleteResult,
  WorkgroupEventsPort,
  WorkgroupMutationClock,
  WorkgroupProjection,
  WorkgroupRepository,
} from '../application/workgroups/ports'
import {
  createWorkgroupRepository,
  type WorkgroupRepositoryDependencies,
} from '../infrastructure/workgroupRepository'
import {
  listGrantedUserIdsInTransaction,
  resolveAccessInTransaction,
} from '../infrastructure/referenceUsability'
import { composeProviderResourceAclOperationApplication } from './resourceAcl'
import type { ResourceAclChangeNotice } from '../application/ports/resourceAclChangeNotice'
import type { ProviderResourceCatalogComposition } from './providerResourceCatalog'
import { canViewAccess } from '../domain/resourceAccess'
import { createWorkgroupOperationDescriptors } from './catalogOperationDescriptors'
import type { WorkgroupOperationContext } from '../public/participants'
import type { WorkgroupCatalogModule } from '../application/catalogModules'

type WorkgroupAclOperationApplication = Parameters<typeof createWorkgroupOperationDescriptors>[2]

export interface WorkgroupCatalogAdapterCompositionDependencies {
  readonly repository: WorkgroupRepository
  readonly projection: WorkgroupProjection
  readonly access: WorkgroupAccessPort
  readonly acl: WorkgroupAclOperationApplication
  readonly events: WorkgroupEventsPort
  readonly id?: () => string
  readonly now?: () => number
}

/**
 * RFC-359 W4-D18 —— Workgroup 目录一份装配（此前 SQLite / PG 各一份）：仓库是中立的 `createWorkgroupRepository`，
 * 引用可用性 / 访问解析走中立的 `referenceUsability`，访问判定与 ACL 操作经资源目录的 provider 中立应用。
 */
export interface WorkgroupCatalogCompositionDependencies extends Omit<
  WorkgroupCatalogAdapterCompositionDependencies,
  'repository' | 'projection' | 'access' | 'acl' | 'events'
> {
  readonly db: PersistenceDb
  /** RFC-659: identity-access's account reads (bootstrap binds the factory) for the workgroup write participant. */
  readonly accounts: ResourceCatalogAccountReadsFactory
  readonly resourceCatalog: Pick<ProviderResourceCatalogComposition, 'authorization' | 'acl'>
  readonly taskReferences: SubjectTaskReferencePort
  /** RFC-660: integration's scheduled tasks for the delete check (bootstrap binds the factory). */
  readonly scheduleReferences: SubjectScheduleReferencePort
  /** RFC-649: announced after every committed ACL write. */
  readonly aclChangeNotice: ResourceAclChangeNotice
  /** RFC-668: the application's `/ws/workgroups` topic (catalog changes and the ACL-updated frame). */
  readonly realtime: WorkgroupsRealtimeTopic
}

export function createWorkgroupEvents(realtime: WorkgroupsRealtimeTopic): WorkgroupEventsPort {
  return Object.freeze({
    created(workgroup: WorkgroupDetail) {
      realtime.publish({
        type: 'workgroup.created',
        workgroupId: workgroup.id,
        name: workgroup.name,
        version: workgroup.version,
      })
    },
    updated(receipt: SaveWorkgroupReceipt) {
      realtime.publish({
        type: 'workgroup.updated',
        workgroupId: receipt.revision.workgroupId,
        clientMutationId: receipt.clientMutationId,
        version: receipt.revision.version,
        snapshotHash: receipt.revision.snapshotHash,
        updatedAt: receipt.revision.updatedAt,
      })
    },
    deleted(result: WorkgroupDeleteResult) {
      realtime.publish(
        {
          type: 'workgroup.deleted',
          workgroupId: result.receipt.id,
          clientMutationId: result.receipt.clientMutationId,
          deletedVersion: result.receipt.deletedVersion,
        },
        {
          ...result.audience,
          grantedUserIds: new Set(result.audience.grantedUserIds),
        },
      )
    },
  })
}

export function composeWorkgroupCatalogFromAdapters(
  input: WorkgroupCatalogAdapterCompositionDependencies,
): WorkgroupCatalogModule {
  const now = input.now ?? Date.now
  const clock: WorkgroupMutationClock = Object.freeze({
    now,
    nextUpdatedAt: (workgroup: Workgroup) => monotonicNow(workgroup.updatedAt),
  })
  const application = createWorkgroupApplication({
    repository: input.repository,
    projection: input.projection,
    access: input.access,
    events: input.events,
    ids: Object.freeze({ next: input.id ?? ulid }),
    clock,
  })
  const operations = createWorkgroupOperationDescriptors(
    application.commands,
    application.queries,
    input.acl,
  )
  return Object.freeze({ queries: application.queries, operations })
}

/** 仓库依赖一份：引用可用性 / 访问解析 / 授权用户清单 / 定时任务引用 / 复制命名（测试也从这里拿）。 */
export function workgroupRepositoryDependencies(input: {
  readonly taskReferences: SubjectTaskReferencePort
  readonly scheduleReferences: SubjectScheduleReferencePort
  readonly db: PersistenceDb
  readonly accounts: ResourceCatalogAccountReadsFactory
  readonly id?: () => string
  readonly now?: () => number
}): WorkgroupRepositoryDependencies {
  const now = input.now ?? Date.now
  const dependencies: WorkgroupRepositoryDependencies = {
    taskReferences: input.taskReferences,
    scheduleReferences: input.scheduleReferences,
    canViewInTransaction: async (transaction, authority, row) =>
      canViewAccess(await resolveAccessInTransaction(transaction, authority, 'workgroup', row)),
    resolveAccessInTransaction: (transaction, authority, row) =>
      resolveAccessInTransaction(transaction, authority, 'workgroup', row),
    listGrantedUserIdsInTransaction: (transaction, workgroupId) =>
      listGrantedUserIdsInTransaction(transaction, 'workgroup', workgroupId),
    scheduledReferences: (rows, workgroupId) =>
      scheduledRowsReferencing(rows, {
        launchKind: 'workgroup',
        payloadKey: 'workgroupId',
        id: workgroupId,
      }),
    nextCopyName: (sourceName, occupiedNames) =>
      nextResourceCopyName(sourceName, occupiedNames, 'workgroup'),
    assertNameUnchangedForEditor,
    memberId: input.id ?? ulid,
    now,
    accounts: input.accounts,
  }
  return Object.freeze(dependencies)
}

export function composeWorkgroupCatalog(
  input: WorkgroupCatalogCompositionDependencies,
): WorkgroupCatalogModule {
  const now = input.now ?? Date.now
  const { repository, projection } = createWorkgroupRepository(
    input.db,
    workgroupRepositoryDependencies({
      taskReferences: input.taskReferences,
      scheduleReferences: input.scheduleReferences,
      db: input.db,
      accounts: input.accounts,
      id: input.id,
      now,
    }),
  )
  const access = Object.freeze({
    filterVisible: (authority, rows) =>
      input.resourceCatalog.authorization.filterVisibleRows(authority, 'workgroup', rows),
    canView: (authority, row) =>
      input.resourceCatalog.authorization.canViewResource(authority, 'workgroup', row),
    requireResourceEdit: async (authority, row) => {
      await input.resourceCatalog.authorization.requireResourceEdit(authority, 'workgroup', row)
    },
    requireResourceGovern: (authority, row) =>
      input.resourceCatalog.authorization.requireResourceGovern(authority, 'workgroup', row),
  } satisfies WorkgroupAccessPort)
  const events = createWorkgroupEvents(input.realtime)
  const acl = composeProviderResourceAclOperationApplication<
    WorkgroupOperationContext,
    'workgroup',
    Workgroup
  >({
    ...input.resourceCatalog,
    type: 'workgroup',
    load: (id) => repository.get(id),
    aclChangeNotice: input.aclChangeNotice,
    afterUpdated: (workgroupId) => {
      input.realtime.publish({
        type: 'workgroup.acl.updated',
        workgroupId,
      })
    },
  })
  return composeWorkgroupCatalogFromAdapters({
    repository,
    projection,
    access,
    acl,
    events,
    id: input.id,
    now,
  })
}
