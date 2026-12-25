import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  NO_PROCESS_FACT_CHANGES,
  type ProcessFactChangeSink,
} from '@/platform/contracts/processFactChanges'
import type { ExecutionContractParticipant } from '@/modules/execution-contract/public/types'
import type { EventCenterParticipant } from '@/modules/event-center/public/participants'
import {
  DigitalEmployeeAuthoringService,
  type AutomaticTypeUpgradeIssue,
} from './application/authoringService'
import { DigitalEmployeeRuntimeService } from './application/runtimeService'
import { createEmployeeDefinitionViewProjection } from './application/employeeDefinitionView'
import { createAuthoringAccessQueries } from './application/authoringAccess'
import { createAuthoringCommands, createAuthoringQueries } from './application/authoringViews'
import { createEmployeeCaseRuntime } from './application/caseDocuments'
import { createInputUploadOperations } from './application/inputUploads'
import { decodePlatformToolCatalog } from './application/platformToolCatalog'
import { decodeTypePackage } from './application/typePackageCodec'
import type {
  EmployeeInputArtifactPort,
  EmployeeRetryLimitsPort,
  ProgramArtifactPort,
  PlatformWorkItemExecutionPort,
  ReactionDiagnosticsSinkV1,
  ReactionExecutionAdmissionParticipantV1,
  ReactionExecutionPortV1,
  ReactionRetryFeedbackReaderV1,
  ToolConnectionCatalogPort,
} from './composition/required-ports'
export { createFileProgramArtifactStore as createProgramArtifactStore } from './infrastructure/local/fileProgramArtifactStore'
// RFC-616: case, round and type facts offered to process metrics through the platform contract.
export { createProcessEmployeeFacts } from './composition/processFacts'
// RFC-664 (RFC-294 S17 batch 8): the case workspace, round workspace state, approval saga and change candidate rows on this
// context's own tables; bootstrap binds them to development automation's persistence ports
// (`bootstrap/developmentEmployeeStores.ts`). Exported here, not from a composition sub-file: the RFC-310 OS architecture
// manifest admits only this root and `public/*` as entries into digital employee.
export { createEmployeeCaseWorkspaceRows } from './infrastructure/employeeCaseWorkspaceRows'
export { createEmployeePlatformWorkItemRows } from './infrastructure/employeePlatformWorkItemRows'
import { createReactionRoundQueries } from './infrastructure/reactionRoundQueries'
import type { EmployeeReactionRoundQueryPort } from './public/types'
import { createEmployeeInputUploadPersistence } from './infrastructure/inputUploadStore'
import type { EmployeeInputUploadPersistence } from './application/ports/inputUploadStore'
import { createDigitalEmployeeAuthoringPersistence } from './infrastructure/authoringStore'
import type { DigitalEmployeeAuthoringPersistence } from './application/ports/authoringStore'
import { withTypePackageDraftOverlay } from './application/typePackageDraftOverlay'
import { createRuntimePersistence } from './infrastructure/runtimeStore'
import { createReactionArtifactPersistence } from './infrastructure/reactionArtifactStore'
import type { ReactionArtifactPersistence } from './application/ports/reactionArtifacts'
import { composeReactionArtifactPorts } from './composition/reactionArtifacts'
import { createEmployeeAutomationWorkStartProvider as bindEmployeeAutomationWorkStartProvider } from './application/adapters/event-automation-adapter'
import type { RuntimeCasePersistence } from './application/ports/runtimeStore'
import {
  createDigitalEmployeeWriterCutoverOperations,
  type DigitalEmployeeMigrationStatus,
  type DigitalEmployeeWriterCutoverOperations,
} from './composition/writerCutover'
import type { DigitalEmployeeWriterInstallation } from './application/ports/writerCutoverPersistence'
import { createDigitalEmployeeWriterCutoverPersistence } from './infrastructure/writerCutoverPersistence'
import type {
  EmployeeCaseDetailProjectionParticipant,
  EmployeeTypePackageRegistration,
  EmployeeTypeCollaborationCodec,
  EmployeeTypeContextCodec,
  EmployeeTypeReactionCodec,
} from './public/types'
import type {
  DigitalEmployeeModule,
  DigitalEmployeeModuleWithRuntime,
} from './application/ports/digitalEmployeeModule'
import type { DigitalEmployeePlatformToolCatalogParticipant } from './public/types'
import type { DigitalEmployeeMaintenanceCommands } from './public/commands'
import { createDigitalEmployeeIntegrationTriggerParticipantIn } from './infrastructure/integrationTriggerParticipant'

export { createDigitalEmployeeIntegrationTriggerParticipantIn }

export { composeDigitalEmployeeTaskCatalogSource } from './application/adapters/task-catalog-adapter'
export { runDigitalEmployeeOsCycle } from './application/osWorker'
export { composeDigitalEmployeeAgentTemplateCatalogParticipant } from './composition/agentTemplateCatalog'
// RFC-370 M2: hosted employee program / input content (CrewStation objects).
export { composeCrewStationEmployeeContent } from './infrastructure/crewstation/crewstationContent'
export type { DigitalEmployeeWriterInstallation } from './composition/writerCutover'
export { createFileEmployeeInputArtifactStore as createEmployeeInputArtifactStore } from './infrastructure/local/fileEmployeeInputArtifactStore'
/**
 * RFC-436: the route-facing handle lives in `application/ports`; bootstrap
 * keeps reaching it through this composition entry.
 */
export type { DigitalEmployeeModuleWithRuntime }
/**
 * RFC-436: this module's HTTP binding and the case authorization it shares
 * with development-automation's case-scoped routes; bootstrap mounts the
 * binding (`httpRoutes.ts`) and connects the case access.
 */
export {
  mountDigitalEmployeeRoutes,
  type DigitalEmployeeAclResourceType,
  type DigitalEmployeeRoutePersistence,
} from './inbound/http/digitalEmployeeRoutes'
export { employeeCaseRouteAccess } from './application/caseAccess'
/**
 * RFC-720: the case membership use case (members panel, replacement, active-account check, the graph design's "case
 * changed" audience); bootstrap binds its ports and hands it to the route persistence and the graph design.
 */
export { createCaseMembership, type CaseMembership } from './application/caseMembership'
/** Bootstrap selects the existing program port through the context composition entry. */
export type { ProgramArtifactPort, EmployeeInputArtifactPort }

/** Worker-bootstrap composition for the context-owned temporary-input cleanup（两个 provider 同一份，RFC-359 W4-D7a）。 */
export function composeDigitalEmployeeMaintenanceCommands(
  db: PersistenceDb,
): DigitalEmployeeMaintenanceCommands {
  const uploads = createEmployeeInputUploadPersistence(db)
  return {
    sweepExpiredInputUploads: (now, limit) => uploads.sweepExpired(now, limit),
  }
}

/** 两个 provider 同一份（RFC-359 W4-D7a）。 */
export function composeDigitalEmployeeWriterCutoverFor(
  _db: PersistenceDb,
  installation?: DigitalEmployeeWriterInstallation,
): DigitalEmployeeWriterCutoverOperations {
  return createDigitalEmployeeWriterCutoverOperations(
    createDigitalEmployeeWriterCutoverPersistence(installation),
  )
}

/**
 * Bootstrap projection owned by Digital Employee: bootstrap consumes this provider-neutral async projection, never a
 * database handle, and never reads the context's tables.
 */
export interface DigitalEmployeeBootstrapReads {
  listTypePackageDescriptorJsons(): Promise<readonly string[]>
}

/** 两个 provider 同一份（RFC-359 W4-D6c）。 */
export function composeDigitalEmployeeBootstrapReadsFor(
  db: PersistenceDb,
): DigitalEmployeeBootstrapReads {
  const authoring = createDigitalEmployeeAuthoringPersistence(db)
  return Object.freeze({
    listTypePackageDescriptorJsons: () => authoring.listTypePackageDescriptorJsons(),
  })
}

type EmployeeTypeRuntimeCodec = EmployeeTypeContextCodec &
  EmployeeTypeReactionCodec &
  EmployeeTypeCollaborationCodec

export interface DigitalEmployeeCompositionOptions {
  readonly appHome: string
  readonly typePackages: readonly EmployeeTypePackageRegistration[]
  readonly connectionCatalog: ToolConnectionCatalogPort
  /** RFC-522: the deployment states both artifact stores; composition never builds a local one. */
  readonly programArtifacts: ProgramArtifactPort
  readonly inputArtifacts: EmployeeInputArtifactPort
  readonly executionContracts: ExecutionContractParticipant
  readonly platformTools: DigitalEmployeePlatformToolCatalogParticipant
  readonly onAutomaticUpgradeIssue?: (issue: AutomaticTypeUpgradeIssue) => void
  /** Read-only projection of Settings -> Limits; never employee-local config. */
  readonly retryLimits: EmployeeRetryLimitsPort
  readonly runtime?: {
    readonly eventCenter: EventCenterParticipant
    readonly reactionExecution: DigitalEmployeeReactionExecutionProvider
    readonly platformWorkItems: PlatformWorkItemExecutionPort
    readonly codecs: readonly EmployeeTypeRuntimeCodec[]
    readonly detailProjectionParticipants: readonly EmployeeCaseDetailProjectionParticipant[]
    readonly workerId?: string
  }
  /**
   * RFC-633 §2.3 / D7: told when a case's facts changed without an event — a published
   * lifecycle outbox entry, rounds, metering receipts, members and owner. A process without
   * statistics says so (`NO_PROCESS_FACT_CHANGES`).
   */
  readonly processFactChanges: ProcessFactChangeSink
  readonly now?: () => number
  readonly id?: () => string
}

/**
 * RFC-368 T17 —— Reaction 执行的装配面，由 TaskExecution 的
 * `composeReactionExecutionProvider` 产出、组合根交进来：
 *   · `admission(tx)` 绑到数字员工 store 的 claim 事务上（record-before-act 同事务）；
 *   · `port(artifacts)` 是执行 port，它消费数字员工持有的反馈 reader 与诊断 sink——由这里把
 *     自己的产物视图交过去，根上不形成装配环。
 */
export interface DigitalEmployeeReactionExecutionProvider {
  readonly admission: (tx: PersistenceDb) => ReactionExecutionAdmissionParticipantV1
  port(artifacts: {
    readonly retryFeedback: ReactionRetryFeedbackReaderV1
    readonly diagnosticsSink: ReactionDiagnosticsSinkV1
  }): ReactionExecutionPortV1
}

type DigitalEmployeeRuntimeBinding = {
  readonly runtime: NonNullable<DigitalEmployeeCompositionOptions['runtime']>
}

export interface ComposeDigitalEmployeeOptions extends DigitalEmployeeCompositionOptions {
  /** 两个 provider 同一份持久化（RFC-359 W4-D6c/D7a/D7b），装配入口收中立句柄。 */
  readonly db: PersistenceDb
  /** RFC-522: the caller composes the writer cutover (the daemon with its installation port). */
  readonly writerCutover: ReturnType<typeof composeDigitalEmployeeWriterCutoverFor>
  /** Explicit Bun-dev escape hatch; normal start and embedded builds stay immutable. */
  readonly typePackageDriftPolicy?: 'reject' | 'draft-overlay'
}

interface DigitalEmployeePersistenceBundle {
  readonly authoring: DigitalEmployeeAuthoringPersistence
  readonly runtime: RuntimeCasePersistence
  readonly reactionArtifacts: ReactionArtifactPersistence
  readonly inputUploads: EmployeeInputUploadPersistence
  readonly migrationStatus: () => Promise<DigitalEmployeeMigrationStatus>
}

/**
 * RFC-317 T41（DE-02）—— 反应轮次只读查询面的装配入口。
 *
 * 走 composition 而不是让调用方直接 import `infrastructure/`：infrastructure 是本
 * context 的私有实现层，装配面才是对外的那一层。development-automation 与 bootstrap
 * 只认这个工厂与 `public/queries.ts` 里的接口。
 */
// RFC-359 AC-6：形参放宽到中立客户端。它与下面那个 PG 孪生的函数体**逐字相同**（都只是把 db
// 转交给中立的 `createReactionRoundQueries`），所以放宽是纯向后兼容；两个名字暂时都留着，
// 合并与否是 RFC-349「provider-selected composition」那条线自己的决定，不该作为一次测试迁移的副作用。
/**
 * RFC-359 AC-1（plan §5ga）—— 两个 provider 唯一的一份。旁边那个
 * `createPostgresqlEmployeeReactionRoundQueries` 的函数体与这里**逐字节相同**
 * （都只是 `createReactionRoundQueries(db)`），只差形参上一个更窄的标注，已退役。
 */
export function createEmployeeReactionRoundQueries(
  db: PersistenceDb,
): EmployeeReactionRoundQueryPort {
  return createReactionRoundQueries(db)
}

// RFC-517: Intent's platform inventory participant (and its authorization face) lives in application.
export { composeDigitalEmployeePlatformInventoryParticipant } from './application/platformInventoryParticipant'

function composeDigitalEmployeeFromPersistence(
  options: DigitalEmployeeCompositionOptions,
  persistence: DigitalEmployeePersistenceBundle,
): DigitalEmployeeModule {
  const store = persistence.authoring
  const now = options.now ?? Date.now
  const runtimePackages = options.typePackages.map(decodeTypePackage)
  const platformTools = decodePlatformToolCatalog(options.platformTools)
  const service = new DigitalEmployeeAuthoringService({
    store,
    typePackages: runtimePackages,
    connectionCatalog: options.connectionCatalog,
    programArtifacts: options.programArtifacts,
    executionContracts: options.executionContracts,
    platformTools,
    ...(options.onAutomaticUpgradeIssue === undefined
      ? {}
      : { onAutomaticUpgradeIssue: options.onAutomaticUpgradeIssue }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.id === undefined ? {} : { id: options.id }),
  })

  const employeeView = createEmployeeDefinitionViewProjection(store)

  const runtimeService =
    options.runtime === undefined
      ? null
      : new DigitalEmployeeRuntimeService({
          store: persistence.runtime,
          authoringStore: store,
          eventCenter: options.runtime.eventCenter,
          reactionExecution: {
            port: options.runtime.reactionExecution.port(
              composeReactionArtifactPorts(persistence.reactionArtifacts, now),
            ),
            artifacts: persistence.reactionArtifacts,
          },
          platformWorkItems: options.runtime.platformWorkItems,
          runtimeCodecs: options.runtime.codecs,
          detailProjectionParticipants: options.runtime.detailProjectionParticipants,
          currentTypeRefs: runtimePackages.map((runtime) => runtime.descriptor.typeRef),
          executionContracts: options.executionContracts,
          platformTools,
          resolveExecutionPolicy: async () =>
            service.ensureExecutionPolicyFromLimits(await options.retryLimits.current()),
          inputUploads: persistence.inputUploads,
          inputArtifacts: options.inputArtifacts,
          processFactChanges: options.processFactChanges,
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.id === undefined ? {} : { id: options.id }),
          ...(options.runtime.workerId === undefined ? {} : { workerId: options.runtime.workerId }),
        })

  return {
    maintenance: {
      ready: () => service.ready(),
      settleAutomaticUpgrades: () => service.settleAutomaticUpgrades(),
    },
    inputUploads: createInputUploadOperations({
      uploads: persistence.inputUploads,
      artifacts: options.inputArtifacts,
      now,
    }),
    queries: {
      ...createAuthoringQueries(service, employeeView),
      ...createAuthoringAccessQueries({ store, platformTools }),
      getMigrationStatus: () => persistence.migrationStatus(),
    },
    commands: createAuthoringCommands(service, employeeView),
    runtime: runtimeService === null ? null : createEmployeeCaseRuntime(runtimeService),
  }
}

/** Provider-neutral composition（SQLite 与 PostgreSQL 同一份）。 */
export function composeDigitalEmployee(
  options: ComposeDigitalEmployeeOptions & DigitalEmployeeRuntimeBinding,
): DigitalEmployeeModuleWithRuntime
export function composeDigitalEmployee(
  options: ComposeDigitalEmployeeOptions,
): DigitalEmployeeModule
export function composeDigitalEmployee(
  options: ComposeDigitalEmployeeOptions,
): DigitalEmployeeModule {
  const persisted = createDigitalEmployeeAuthoringPersistence(options.db)
  const writerCutover = options.writerCutover
  return composeDigitalEmployeeFromPersistence(options, {
    authoring:
      options.typePackageDriftPolicy === 'draft-overlay'
        ? withTypePackageDraftOverlay(persisted)
        : persisted,
    runtime: createRuntimePersistence(options.db, {
      ...(options.runtime === undefined
        ? {}
        : { reactionAdmission: options.runtime.reactionExecution.admission }),
      processFactChanges: options.processFactChanges,
    }),
    reactionArtifacts: createReactionArtifactPersistence(options.db),
    inputUploads: createEmployeeInputUploadPersistence(options.db),
    migrationStatus: () => writerCutover.analyze(),
  })
}

export { createDigitalEmployeeResourceCatalogAclProviders } from './composition/resourceCatalogAcl'
type EmployeeAutomationWorkStartProviderInput = Parameters<
  typeof bindEmployeeAutomationWorkStartProvider
>[0]

export function createEmployeeAutomationWorkStartProvider(
  input: Omit<EmployeeAutomationWorkStartProviderInput, 'receiptFor'> & {
    readonly db: PersistenceDb
  },
): ReturnType<typeof bindEmployeeAutomationWorkStartProvider> {
  // Only reads, so there is nothing to tell.
  const runtime = createRuntimePersistence(input.db, {
    processFactChanges: NO_PROCESS_FACT_CHANGES,
  })
  return bindEmployeeAutomationWorkStartProvider({
    origins: input.origins,
    contexts: input.contexts,
    launchWork: input.launchWork,
    receiptFor: async (eventDeliveryId) =>
      (await runtime.findCaseByEventDelivery(eventDeliveryId))?.id ?? null,
  })
}

export { composeDigitalEmployeeBuiltinToolCatalog } from './application/builtinToolCatalog'

// RFC-399 B1: bootstrap's maintenance job table takes these handlers via composition.
export { createDigitalEmployeeMaintenanceJobHandlers } from './application/maintenanceJobs'
