// RFC-624: one authoritative migration table for original guards and the shared scan.
// Tuples retain the original destination/export/import contracts; old paths are derived once.

export const RFC571_MOVED: ReadonlyArray<
  readonly [string, string, readonly string[], readonly string[]]
> = [
  ['util/semver', 'platform/contracts/semver', ['compareSemver', 'extractVersion'], []],
  ['util/time', 'platform/contracts/monotonicNow', ['monotonicNow'], []],
  ['util/keyedSerialQueue', 'platform/contracts/keyedSerialQueue', ['KeyedSerialQueue'], []],
  [
    'util/jsonDocument',
    'platform/http/jsonDocument',
    ['JsonDocument', 'jsonDocumentResponse', 'parseJsonDocument'],
    [],
  ],
  [
    'util/zodJsonSchema',
    'platform/operations/zodJsonSchema',
    ['toInputJsonSchema', 'withInputJsonSchema'],
    ['zod'],
  ],
  [
    'util/frontmatter',
    'platform/content/frontmatter',
    ['FrontmatterDoc', 'parseFrontmatter', 'stringifyFrontmatter'],
    ['yaml'],
  ],
  ['util/zip', 'platform/content/zip', ['ZipFile', 'encodeZip'], ['fflate']],
  ['util/version', 'platform/execution/version', ['BUILD_VERSION', 'appVersion'], []],
  // The RFC-571 follow-up: the two leaves left behind at first.
  [
    'util/inFlight',
    'platform/contracts/inFlight',
    ['InFlightCoalescer', 'createInFlightCoalescer'],
    [],
  ],
  ['util/sqlChunk', 'platform/persistence/sqlChunk', ['SQL_IN_CHUNK', 'chunkedAll'], []],
]

export const RFC571_RULE = {
  id: 'RFC-571',
  sourceFile: 'packages/backend/tests/rfc571-util-primitives-into-platform-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  moved: RFC571_MOVED,
  oldPaths: RFC571_MOVED.map(([old]) => old),
} as const

export const RFC572_MOVED: ReadonlyArray<
  readonly [string, string, readonly string[], readonly string[]]
> = [
  [
    'util/platformExec',
    'platform/execution/local/platformExec',
    [
      'EXECUTABLE_SUFFIX_FOR_HOST',
      'GIT_NULL_CONFIG_PATH',
      'NULL_DEVICE_FOR_HOST',
      'SEALED_SHELL_SUPPORTED',
      'buildControlledPath',
      'buildControlledPathForHost',
      'buildScriptPath',
      'controlledSystemPathEntries',
      'disabledShellCommand',
      'disabledShellCommandForHost',
      'executableSuffix',
      'isLexicallyInside',
      'isLexicallyInsideForHost',
      'nullDevice',
      'pathListJoin',
      'pathListJoinForHost',
      'pathListSplit',
      'pathListSplitForHost',
      'platformHomeEnv',
      'platformHomeEnvForHost',
      'platformSpawnOptions',
      'platformSpawnOptionsForHost',
      'resolveGitToolDirectory',
      'toPortableRelativePath',
    ],
    ['node:path'],
  ],
  [
    'util/windowsJobObject',
    'platform/execution/local/windowsJobObject',
    [
      'ProcessTreeOwnership',
      'WIN32_JOB_LAYOUT',
      'adoptProcessTree',
      'processTreeOwnershipAvailable',
      'processTreeOwnershipDiagnosis',
      'resetKernel32CacheForTests',
    ],
    ['bun:ffi'],
  ],
  [
    'util/process',
    'platform/execution/local/process',
    [
      'DEFAULT_VERSION_PROBE_TIMEOUT_MS',
      'KillTreeSignal',
      'ProcessLivenessOptions',
      'STALE_RUN_PID_MAX_AGE_MS',
      'STALE_RUN_QUIESCE_BUDGET_MS',
      'StaleRunKillOpts',
      'StaleRunKillOutcome',
      'TREE_QUIESCE_BUDGET_MS',
      'TreeQuiesceLog',
      'TreeQuiesceOutcome',
      'VersionProbeOpts',
      'VersionProbeResult',
      'adoptSpawnedProcessTree',
      'awaitProcessTreeQuiesced',
      'detachedProcessGroup',
      'isProcessAlive',
      'isProcessTreeAlive',
      'killProcessTree',
      'killStaleRunProcessTree',
      'pidCommandContainsBinary',
      'pidCommandContainsLaunchIdentity',
      'pidCommandLooksLikeAgentChild',
      'processTreeOwnershipStatus',
      'raceWithFallback',
      'readStreamCapped',
      'reapDetachedGroup',
      'releaseProcessTreeOwnership',
      'spawnVersionProbe',
    ],
    [
      '@/platform/execution/local/platformExec',
      '@/platform/execution/local/windowsJobObject',
      '@/platform/logging/logger',
    ],
  ],
  [
    'util/lock',
    'platform/execution/local/daemonLock',
    // RFC-625 adds the shared owner snapshot/token API while retaining every original lock export.
    // Its only new dependencies are the sibling Windows identity adapter and node's UUID primitive.
    [
      'DaemonLockHeldError',
      'DaemonLockOwner',
      'Lock',
      'acquireLock',
      'adoptCurrentProcessLock',
      'createCurrentProcessLockOwner',
      'isDaemonLockOwnerAlive',
      'isProcessAlive',
      'parseDaemonLockOwner',
      'readDaemonLockOwner',
      'readLivePidFromLock',
      'readPidFromLock',
      'sameDaemonLockOwner',
      'serializeDaemonLockOwner',
      'writePidFileForTest',
    ],
    ['./process', './windowsProcessIdentity', 'node:crypto', 'node:fs', 'node:path'],
  ],
  [
    'util/spawnDiagnostics',
    'platform/execution/local/spawnDiagnostics',
    ['SpawnEnoentContext', 'SpawnEnoentProbes', 'explainSpawnEnoent', 'outputTail'],
    ['node:fs', 'node:path'],
  ],
  [
    'util/archive',
    'platform/persistence/archive',
    ['extractTarGz', 'resetTarProbeForTests', 'tarAvailable', 'tarBin', 'tarGz'],
    ['@/platform/execution/local/platformExec', 'node:fs', 'node:path'],
  ],
]

export const RFC572_RULE = {
  id: 'RFC-572',
  sourceFile: 'packages/backend/tests/rfc572-util-process-family-into-platform-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  moved: RFC572_MOVED,
  oldPaths: RFC572_MOVED.map(([old]) => old),
} as const

export const RFC573_MOVED: ReadonlyArray<
  readonly [string, string, readonly string[], readonly string[]]
> = [
  [
    'util/timeoutSignal',
    'platform/contracts/timeoutSignal',
    ['TimeoutSignal', 'timeoutSignal'],
    [],
  ],
  [
    'util/fsReclaim',
    'platform/workspace/local/fsReclaim',
    ['DEFAULT_RECLAIM_DELAYS_MS', 'RemoveDirectoryWithRetryResult', 'removeDirectoryWithRetry'],
    ['@/platform/logging/logger', 'node:fs', 'node:fs/promises'],
  ],
  [
    'util/migrationsFolder',
    'platform/persistence/migration/migrationsFolder',
    [
      'ResolveMigrationsOptions',
      'resolveMigrationsFolder',
      'resolvePostgresqlMigrationsFolder',
      // RFC-705 T2a: NTFS-safe digest normalization helper for embedded migration extraction cache.
      'safeMigrationBundleCacheSegment',
    ],
    [
      '@/platform/configuration/installationPaths',
      '@/platform/embedded/embeddedFiles',
      'node:fs',
      'node:path',
    ],
  ],
]

export const RFC573_DAEMON_INFO = 'util/daemonInfo'

export const RFC573_RULE = {
  id: 'RFC-573',
  sourceFile: 'packages/backend/tests/rfc573-util-small-files-placement-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  moved: RFC573_MOVED,
  oldPaths: [...RFC573_MOVED.map(([old]) => old), RFC573_DAEMON_INFO],
} as const

export const RFC574_MOVED: ReadonlyArray<
  readonly [string, string, readonly string[], readonly string[]]
> = [
  [
    'util/paths',
    'platform/configuration/installationPaths',
    ['Paths', 'appHome'],
    ['node:os', 'node:path'],
  ],
  [
    'util/http',
    'platform/http/requestParsing',
    ['parseBoolQuery', 'safeJsonOrEmpty', 'safeJsonOrThrowInvalid'],
    ['@/platform/errors/domainErrors', 'hono'],
  ],
]

export const RFC574_RULE = {
  id: 'RFC-574',
  sourceFile: 'packages/backend/tests/rfc574-util-paths-and-http-into-platform-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  moved: RFC574_MOVED,
  oldPaths: RFC574_MOVED.map(([old]) => old),
} as const

export const RFC575_MOVED: ReadonlyArray<
  readonly [string, string, readonly string[], readonly string[]]
> = [
  [
    'util/errors',
    'platform/errors/domainErrors',
    [
      'ConflictError',
      'DomainError',
      'ErrorPayload',
      'ForbiddenError',
      'GoneError',
      'NotFoundError',
      // RFC-721: `SkillQuarantinedError` left for resource-catalog's domain (`domain/skillQuarantinedError.ts`).
      'UnauthorizedError',
      'ValidationError',
      'diagnosticTextOf',
      'staleConflictError',
    ],
    // RFC-662: the Hono handler left for platform/http/errorResponse.ts; the error family names only its category,
    // from the vocabulary's own file (`platform/errors/errorCategory.ts`).
    ['./errorCategory'],
  ],
  [
    'util/hash',
    'platform/contracts/hash',
    ['Sha256DigestBuilder', 'createSha256DigestBuilder', 'sha1Hex', 'sha256Hex'],
    ['node:crypto'],
  ],
  [
    'util/log',
    'platform/logging/logger',
    [
      'LogLevel',
      'Logger',
      'configureLogger',
      'createLogger',
      'resetLoggerForTest',
      'setLoggerStdoutWriterForTest',
    ],
    ['node:fs', 'node:path'],
  ],
]

export const RFC575_RULE = {
  id: 'RFC-575',
  sourceFile: 'packages/backend/tests/rfc575-util-errors-hash-log-into-platform-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  moved: RFC575_MOVED,
  oldPaths: RFC575_MOVED.map(([old]) => old),
} as const

export const RFC576_MOVED: ReadonlyArray<readonly [string, string, string]> = [
  ['routes/backup', `modules/system-operations/inbound/http/backupRoutes`, 'mountBackupRoutes'],
  ['routes/restore', `modules/system-operations/inbound/http/restoreRoutes`, 'mountRestoreRoutes'],
  [
    'routes/databaseMigrations',
    `modules/system-operations/inbound/http/databaseMigrationRoutes`,
    'mountDatabaseMigrationRoutes',
  ],
  [
    'routes/overview',
    `modules/system-operations/inbound/http/overviewRoutes`,
    'mountOverviewRoutes',
  ],
  ['routes/daemon', `modules/system-operations/inbound/http/daemonRoutes`, 'mountDaemonRoutes'],
  [
    'routes/maintenance',
    `modules/system-operations/inbound/http/maintenanceRoutes`,
    'mountMaintenanceRoutes',
  ],
  [
    'routes/maintenanceDisk',
    `modules/system-operations/inbound/http/maintenanceDiskRoutes`,
    'mountMaintenanceDiskRoutes',
  ],
]

export const RFC576_RULE = {
  id: 'RFC-576',
  sourceFile:
    'packages/backend/tests/rfc576-system-operations-routes-into-inbound-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  moved: RFC576_MOVED,
  oldPaths: RFC576_MOVED.map(([old]) => old),
} as const

export const RFC577_MOVED: ReadonlyArray<
  readonly [string, string, string, string, string, string]
> = [
  [
    'routes/executionContracts',
    'modules/execution-contract/inbound/http/executionContractRoutes',
    'execution-contract',
    'mountExecutionContractRoutes',
    'modules/execution-contract/public/types',
    'parseExecutionContractRef',
  ],
  [
    'routes/codeHosts',
    'modules/integration/inbound/http/codeHostRoutes',
    'integration',
    'mountCodeHostRoutes',
    'modules/integration/public/types',
    'CodeHostConnectionAdministration',
  ],
]

export const RFC577_RULE = {
  id: 'RFC-577',
  sourceFile: 'packages/backend/tests/rfc577-single-route-families-into-inbound-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  moved: RFC577_MOVED,
  oldPaths: RFC577_MOVED.map(([old]) => old),
} as const

export const RFC578_MOVED: ReadonlyArray<
  readonly [string, string, string, string, readonly string[]]
> = [
  [
    'routes/memories',
    'modules/memory/inbound/http/memoryRoutes',
    'memory',
    'mountMemoryRoutes',
    ['@/modules/identity-access/public/participants', '@/modules/resource-catalog/public/types'],
  ],
  [
    'routes/memoryDistillJobs',
    'modules/memory/inbound/http/memoryDistillJobRoutes',
    'memory',
    'mountMemoryDistillJobRoutes',
    [],
  ],
  [
    'routes/repos',
    'modules/source-control/inbound/http/repoRoutes',
    'source-control',
    'mountRepoRoutes',
    [],
  ],
  [
    'routes/repoGroups',
    'modules/source-control/inbound/http/repoGroupRoutes',
    'source-control',
    'mountRepoGroupRoutes',
    [],
  ],
  [
    'routes/cached-repos',
    'modules/source-control/inbound/http/cachedRepoRoutes',
    'source-control',
    'mountCachedRepoRoutes',
    [],
  ],
]

export const RFC578_RULE = {
  id: 'RFC-578',
  sourceFile:
    'packages/backend/tests/rfc578-memory-source-control-routes-into-inbound-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  moved: RFC578_MOVED,
  oldPaths: RFC578_MOVED.map(([old]) => old),
} as const

export const RFC579_MOVED: ReadonlyArray<
  readonly [string, string, string, string, readonly string[]]
> = [
  [
    'routes/clarify',
    'modules/collaboration/inbound/http/clarifyRoutes',
    'collaboration',
    'mountClarifyRoutes',
    [],
  ],
  [
    'routes/reviews',
    'modules/collaboration/inbound/http/reviewRoutes',
    'collaboration',
    'mountReviewRoutes',
    [],
  ],
  [
    'routes/taskClarifyDirective',
    'modules/collaboration/inbound/http/taskClarifyDirectiveRoutes',
    'collaboration',
    'mountTaskClarifyDirectiveRoutes',
    ['@/modules/task-execution/public/types'],
  ],
  [
    'routes/taskQuestions',
    'modules/collaboration/inbound/http/taskQuestionRoutes',
    'collaboration',
    'mountTaskQuestionRoutes',
    [],
  ],
  [
    'routes/developmentConfig',
    'modules/development-automation/inbound/http/developmentConfigRoutes',
    'development-automation',
    'mountDevelopmentConfigRoutes',
    ['@/modules/identity-access/public/participants'],
  ],
  [
    'routes/developmentMissions',
    'modules/development-automation/inbound/http/developmentMissionRoutes',
    'development-automation',
    'mountDevelopmentMissionRoutes',
    ['@/modules/identity-access/public/participants'],
  ],
  [
    'routes/missionInputUploads',
    'modules/development-automation/inbound/http/missionInputUploadRoutes',
    'development-automation',
    'mountMissionInputUploadRoutes',
    [],
  ],
]

export const RFC579_RULE = {
  id: 'RFC-579',
  sourceFile:
    'packages/backend/tests/rfc579-collaboration-development-automation-routes-into-inbound-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  moved: RFC579_MOVED,
  oldPaths: RFC579_MOVED.map(([old]) => old),
} as const

export const RFC580_MOVED: ReadonlyArray<
  readonly [string, string, string, string, readonly string[]]
> = [
  [
    'routes/workflows',
    'modules/resource-catalog/inbound/http/workflowRoutes',
    'resource-catalog',
    'mountWorkflowRoutes',
    [],
  ],
  // RFC-678: the room's binding moved on into task-execution with the room (old path unchanged).
  [
    'routes/workgroupTasks',
    'modules/task-execution/inbound/http/workgroupTaskRoutes',
    'task-execution',
    'mountWorkgroupTaskRoutes',
    [],
  ],
  [
    'routes/resourcePackages',
    'modules/resource-catalog/inbound/http/resourcePackageRoutes',
    'resource-catalog',
    'registerResourcePackageRoutes',
    ['@/modules/identity-access/public/participants'],
  ],
]

export const RFC580_RULE = {
  id: 'RFC-580',
  sourceFile:
    'packages/backend/tests/rfc580-resource-catalog-workflow-workgroup-routes-into-inbound-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  moved: RFC580_MOVED,
  oldPaths: RFC580_MOVED.map(([old]) => old),
} as const

export const RFC581_MOVED: ReadonlyArray<
  readonly [string, string, string, string, readonly string[]]
> = [
  [
    'routes/mcps',
    'modules/resource-catalog/inbound/http/mcpRoutes',
    'resource-catalog',
    'mountMcpRoutes',
    ['@/modules/identity-access/public/participants'],
  ],
  [
    'routes/skills',
    'modules/resource-catalog/inbound/http/skillRoutes',
    'resource-catalog',
    'mountSkillRoutes',
    [],
  ],
  [
    'routes/plugins',
    'modules/resource-catalog/inbound/http/pluginRoutes',
    'resource-catalog',
    'mountPluginRoutes',
    [],
  ],
]

export const RFC581_RULE = {
  id: 'RFC-581',
  sourceFile:
    'packages/backend/tests/rfc581-resource-catalog-mcp-skill-plugin-routes-into-inbound-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  moved: RFC581_MOVED,
  oldPaths: RFC581_MOVED.map(([old]) => old),
} as const

export const RFC582_MOVED: ReadonlyArray<
  readonly [string, string, string, string, readonly string[]]
> = [
  [
    'routes/port-artifacts',
    'modules/task-execution/inbound/http/portArtifactRoutes',
    'task-execution',
    'mountPortArtifactRoutes',
    [],
  ],
  [
    'routes/worktree-files',
    'modules/task-execution/inbound/http/worktreeFilesRoutes',
    'task-execution',
    'mountWorktreeFilesRoutes',
    ['@/modules/source-control/public/types'],
  ],
]

export const RFC582_RULE = {
  id: 'RFC-582',
  sourceFile:
    'packages/backend/tests/rfc582-task-execution-port-artifact-worktree-file-routes-into-inbound-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  moved: RFC582_MOVED,
  oldPaths: RFC582_MOVED.map(([old]) => old),
} as const

export const RFC583_MOVED: ReadonlyArray<readonly [string, string, readonly string[]]> = [
  ['routes/config', `modules/system-operations/inbound/http/configRoutes`, ['mountConfigRoutes']],
  [
    'routes/docs',
    `modules/system-operations/inbound/http/docsRoutes`,
    ['mountDocsRoutes', 'mountWellKnownRoutes'],
  ],
  [
    'routes/plantuml',
    `modules/system-operations/inbound/http/plantumlRoutes`,
    ['mountPlantumlRoutes'],
  ],
  ['routes/publicOrigin', 'platform/http/publicOrigin', ['derivePublicOrigin', 'publicOriginOf']],
  ['routes/verifiedBodyLimit', 'platform/http/verifiedBodyLimit', ['verifiedBodyLimit']],
]

export const RFC583_RULE = {
  id: 'RFC-583',
  sourceFile:
    'packages/backend/tests/rfc583-system-operations-config-docs-plantuml-routes-and-http-helpers-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  moved: RFC583_MOVED,
  oldPaths: RFC583_MOVED.map(([old]) => old),
} as const

export const RFC587_MOVED: ReadonlyArray<readonly [string, string, string, string, string]> = [
  [
    'routes/health',
    'modules/system-operations/inbound/http/healthRoutes',
    'system-operations',
    'mountHealthRoutes',
    '@/modules/system-operations/composition/routes',
  ],
  [
    'routes/taskArchive',
    'modules/task-execution/inbound/http/taskArchiveRoutes',
    'task-execution',
    'mountTaskArchiveRoutes',
    '@/modules/task-execution/composition',
  ],
  [
    'routes/taskFeedback',
    'modules/collaboration/inbound/http/taskFeedbackRoutes',
    'collaboration',
    'mountTaskFeedbackRoutes',
    '@/modules/collaboration/composition',
  ],
]

export const RFC587_RULE = {
  id: 'RFC-587',
  sourceFile:
    'packages/backend/tests/rfc587-health-archive-feedback-routes-into-owner-modules-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  moved: RFC587_MOVED,
  oldPaths: RFC587_MOVED.map(([old]) => old),
} as const

export const RFC589_RULE = {
  id: 'RFC-589',
  sourceFile:
    'packages/backend/tests/rfc589-agent-workgroup-routes-split-by-owner-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到两个旧路径',
  oldPaths: ['routes/agents', 'routes/workgroups'],
} as const

export interface ForbiddenNamedImportRule {
  readonly target: string
  readonly names: readonly string[]
}

export interface MigrationReferenceRule {
  readonly id: string
  readonly sourceFile: string
  readonly title: string
  readonly oldPaths: readonly string[]
  readonly oldPrefixes?: readonly string[]
  readonly forbiddenNamedImports?: readonly ForbiddenNamedImportRule[]
}

export const RFC584_RETIRED: ReadonlyArray<readonly [string, string | null]> = [
  [
    'modules/development-automation/infrastructure/actionWorkspace',
    'tests/helpers/developmentActionWorkspace',
  ],
  [
    'modules/development-automation/infrastructure/pipelineEvidenceImport',
    'tests/helpers/developmentPipelineEvidenceImport',
  ],
  [
    'modules/development-automation/infrastructure/verificationRunner',
    'tests/helpers/developmentVerificationRunner',
  ],
  [
    'modules/event-center/infrastructure/customEventObserverProgram',
    'tests/helpers/customEventObserverProgram',
  ],
  ['modules/task-execution/composition/systemAgentRun', 'tests/helpers/preparedSystemAgentRun'],
  ['modules/resource-catalog/infrastructure/mcpDiagnosticsEffects', null],
  ['modules/intent/application/maintenance', null],
]

export const RFC584_RULE: MigrationReferenceRule = {
  id: 'RFC-584',
  sourceFile:
    'packages/backend/tests/rfc584-rfc370-closure-unreachable-production-files-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  oldPaths: RFC584_RETIRED.map(([old]) => old),
}

export const RFC585_MOVED: ReadonlyArray<readonly [string, string]> = [
  [
    'platform/workspace/local/isolation',
    'modules/source-control/infrastructure/local/nodeIsolation',
  ],
  [
    'platform/workspace/local/isolationReferences',
    'modules/source-control/infrastructure/local/isolationReferences',
  ],
  [
    'platform/workspace/local/submoduleParams',
    'modules/source-control/infrastructure/local/submoduleParams',
  ],
  ['services/gitSubmodule', 'modules/source-control/infrastructure/local/gitSubmodule'],
]

export const RFC585_RULE: MigrationReferenceRule = {
  id: 'RFC-585',
  sourceFile:
    'packages/backend/tests/rfc585-node-isolation-family-into-source-control-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  oldPaths: RFC585_MOVED.map(([old]) => old),
}

export const RFC586_RULE: MigrationReferenceRule = {
  id: 'RFC-586',
  sourceFile:
    'packages/backend/tests/rfc586-merge-conflict-resolution-into-source-control-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  oldPaths: ['services/mergeAgent'],
}

export const RFC588_RULE: MigrationReferenceRule = {
  id: 'RFC-588',
  sourceFile: 'packages/backend/tests/rfc588-task-routes-split-by-owner-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径',
  oldPaths: ['routes/tasks'],
}

export const RFC590_RULE: MigrationReferenceRule = {
  id: 'RFC-590',
  sourceFile: 'packages/backend/tests/rfc590-task-catalog-route-into-inbound-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到旧路径或 task-catalog public',
  oldPaths: ['routes/taskCatalog'],
  oldPrefixes: ['modules/task-catalog/public/'],
}

export const RFC591_MOVED_NAMES = [
  'GIT_ABORTED_EXIT_CODE',
  'GIT_TIMEOUT_EXIT_CODE',
  'GitRunResult',
  'nonInteractiveGitEnv',
  'runGit',
] as const

export const RFC591_RULE: MigrationReferenceRule = {
  id: 'RFC-591',
  sourceFile: 'packages/backend/tests/rfc591-git-process-runner-into-platform-boundary.test.ts',
  title: 'src / tests / scripts 里没有任何 import 从 util/git 取这五个名字',
  oldPaths: [],
  forbiddenNamedImports: [{ target: 'util/git', names: RFC591_MOVED_NAMES }],
}

export const RFC592_MOVED_NAMES = ['gitCommitExists', 'gitMetaDirsFor'] as const

export const RFC592_RULE: MigrationReferenceRule = {
  id: 'RFC-592',
  sourceFile:
    'packages/backend/tests/rfc592-git-queries-and-collaboration-rollback-port-boundary.test.ts',
  title: 'src / tests / scripts 里没有任何 import 从 util/git 取这两个名字',
  oldPaths: [],
  forbiddenNamedImports: [{ target: 'util/git', names: RFC592_MOVED_NAMES }],
}

export const RFC593_RULE: MigrationReferenceRule = {
  id: 'RFC-593',
  sourceFile: 'packages/backend/tests/rfc593-util-git-into-source-control-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到 util/git',
  oldPaths: ['util/git'],
}

export const RFC594_RULE: MigrationReferenceRule = {
  id: 'RFC-594',
  sourceFile:
    'packages/backend/tests/rfc594-code-round-contract-into-task-execution-boundary.test.ts',
  title: 'src / tests / scripts 的全部说明符不再解析到 services/codeRoundContract',
  oldPaths: ['services/codeRoundContract'],
}

export const RFC617_MOVED: readonly (readonly [string, string])[] = [
  ['util/redact', 'platform/logging/redact'],
  ['util/safePath', 'platform/workspace/local/safePath'],
  ['util/fileTrust', 'platform/execution/local/fileTrust'],
  ['util/win32Acl', 'platform/execution/local/win32Acl'],
  ['util/gitRef', 'platform/contracts/gitRef'],
  ['util/gitHardening', 'platform/execution/local/gitHardening'],
]

export const RFC617_RULE: MigrationReferenceRule = {
  id: 'RFC-617',
  sourceFile: 'packages/backend/tests/rfc617-util-primitives-into-platform-boundary.test.ts',
  title: 'src / tests / scripts 没有文件再经任何写法取旧位置',
  oldPaths: RFC617_MOVED.map(([old]) => old),
}

export const RFC618_REMOVED = [
  'modules/intent/domain/teaching/reconciliation',
  'modules/resource-catalog/application/portableImportReferences',
  'modules/resource-catalog/composition/portableImportReferences',
  'modules/resource-catalog/infrastructure/legacy/workflow.yaml',
] as const

export const RFC618_RULE: MigrationReferenceRule = {
  id: 'RFC-618',
  sourceFile: 'packages/backend/tests/rfc618-unreachable-production-files-boundary.test.ts',
  title: '没有文件再经任何写法取四个旧位置',
  oldPaths: RFC618_REMOVED,
}

export const RFC619_MOVED: readonly (readonly [string, string])[] = [
  ['util/gitCredentialLease', 'platform/execution/local/gitCredentialLease'],
  ['util/gitCredentialHelper', 'platform/execution/local/gitCredentialHelper'],
  // RFC-639: the failure page followed its one reader, the OIDC login route, into identity-access's inbound/http.
  ['util/oidcResponse', 'modules/identity-access/inbound/http/oidcResponse'],
]

export const RFC619_RULE: MigrationReferenceRule = {
  id: 'RFC-619',
  sourceFile: 'packages/backend/tests/rfc619-util-emptied-boundary.test.ts',
  title: '没有文件再经任何写法取 util/ 下的路径',
  oldPaths: RFC619_MOVED.map(([old]) => old),
  oldPrefixes: ['util/'],
}

export const RFC620_RULE: MigrationReferenceRule = {
  id: 'RFC-620',
  sourceFile: 'packages/backend/tests/rfc620-secret-box-into-platform-boundary.test.ts',
  title: '没有文件再经任何写法取 auth/secretBox',
  oldPaths: ['auth/secretBox'],
}

export const RFC621_OLD = ['auth/systemIdentity', 'auth/token'] as const

export const RFC621_RULE: MigrationReferenceRule = {
  id: 'RFC-621',
  sourceFile: 'packages/backend/tests/rfc621-system-identity-and-token-file-boundary.test.ts',
  title: '没有文件再经任何写法取 auth/systemIdentity 或 auth/token',
  oldPaths: RFC621_OLD,
}

export const RFC622_BINDER_NAMES = [
  'bindChangeCandidateParticipant',
  'bindCandidateDeliveryParticipant',
  'bindRepositoryCommitParticipant',
] as const

export const RFC622_RULE: MigrationReferenceRule = {
  id: 'RFC-622',
  sourceFile:
    'packages/backend/tests/rfc622-source-control-binders-into-application-boundary.test.ts',
  title: '没有文件再取旧的提交绑定文件或从组合层取候选绑定器',
  oldPaths: ['modules/source-control/composition/repositoryCommit'],
  forbiddenNamedImports: [
    {
      target: 'modules/source-control/composition/repositoryCandidate',
      names: RFC622_BINDER_NAMES,
    },
  ],
}

export const RFC638_OLD = [
  'services/repoCredentials',
  'routes/accountRepositoryTransportCredentials',
  'modules/source-control/public/operations',
  'modules/integration/infrastructure/webhookRepositoryResolver',
  'modules/integration/public/types',
] as const

export const RFC638_RULE: MigrationReferenceRule = {
  id: 'RFC-638',
  sourceFile: 'packages/backend/tests/rfc638-source-control-credential-family-boundary.test.ts',
  title:
    '没有文件再经任何写法取 services/repoCredentials、旧的账户推送凭据路由、source-control 的 public/operations、旧的 webhook 仓库认领或 integration 的 public/types',
  oldPaths: RFC638_OLD,
}

export const RFC639_OLD = [
  'auth/composition',
  'auth/passwords',
  'routes/auth',
  'routes/users',
  'routes/oidc',
  'routes/oidc-auth',
  'routes/oidcResponse',
  'modules/identity-access/public/commands',
] as const

export const RFC639_RULE: MigrationReferenceRule = {
  id: 'RFC-639',
  sourceFile:
    'packages/backend/tests/rfc639-identity-access-authentication-family-boundary.test.ts',
  title:
    '没有文件再经任何写法取 auth/ 的应用、基础设施、OIDC、组合与口令文件，旧的五个认证路由或 identity-access 的 public/commands',
  oldPaths: RFC639_OLD,
  oldPrefixes: ['auth/application/', 'auth/infrastructure/', 'auth/oidc/'],
}

export const RFC640_OLD = [
  'routes/registry',
  'routes/operationRoute',
  'routes/operationAuthority',
] as const

export const RFC640_RULE: MigrationReferenceRule = {
  id: 'RFC-640',
  sourceFile: 'packages/backend/tests/rfc640-http-operation-machinery-boundary.test.ts',
  title: '没有文件再经任何写法取旧的路由登记表、操作路由或授权辅助文件',
  oldPaths: RFC640_OLD,
}

export const RFC641_OLD = ['routes/resourceAcl'] as const

export const RFC641_RULE: MigrationReferenceRule = {
  id: 'RFC-641',
  sourceFile: 'packages/backend/tests/rfc641-resource-acl-endpoints-boundary.test.ts',
  title: '没有文件再经任何写法取旧的 ACL 端点挂载，清空的 routes/ 里也不再出现任何文件',
  oldPaths: RFC641_OLD,
  oldPrefixes: ['routes/'],
}

export const RFC642_OLD = ['auth/actor'] as const

export const RFC642_RULE: MigrationReferenceRule = {
  id: 'RFC-642',
  sourceFile: 'packages/backend/tests/rfc642-legacy-actor-retirement-boundary.test.ts',
  title: '没有文件再经任何写法取旧的 actor 文件',
  oldPaths: RFC642_OLD,
}

export const RFC643_OLD = ['auth/tokenRedaction'] as const

export const RFC643_RULE: MigrationReferenceRule = {
  id: 'RFC-643',
  sourceFile: 'packages/backend/tests/rfc643-token-read-redaction-boundary.test.ts',
  title: '没有文件再经任何写法取旧的令牌读面脱敏文件，清空的 auth/ 里也不再出现任何文件',
  oldPaths: RFC643_OLD,
  oldPrefixes: ['auth/'],
}

export const RFC644_OLD = [
  'mcp/operationBindings',
  'mcp/operationClient',
  'mcp/resourceSchemas',
  'mcp/server',
  'mcp/tools',
  'mcp/watch',
] as const

export const RFC644_RULE: MigrationReferenceRule = {
  id: 'RFC-644',
  sourceFile: 'packages/backend/tests/rfc644-mcp-surface-into-platform-boundary.test.ts',
  title: '没有文件再经任何写法取旧的 MCP 面，清空的 mcp/ 里也不再出现任何文件',
  oldPaths: RFC644_OLD,
  oldPrefixes: ['mcp/'],
}

export const RFC650_OLD = [
  'ws/broadcaster',
  'ws/connections',
  'ws/registry',
  'ws/revalidationHook',
  'ws/server',
] as const

export const RFC650_RULE: MigrationReferenceRule = {
  id: 'RFC-650',
  sourceFile: 'packages/backend/tests/rfc650-websocket-into-platform-boundary.test.ts',
  title: '没有文件再经任何写法取旧的 WebSocket 文件，清空的 ws/ 里也不再出现任何文件',
  oldPaths: RFC650_OLD,
  oldPrefixes: ['ws/'],
}

// RFC-678 (RFC-294 S17 batch 12, entry G): the workgroup task room left resource-catalog for task-execution.
export const RFC678_OLD = [
  'modules/resource-catalog/application/workgroups/taskRoomContracts',
  'modules/resource-catalog/application/workgroups/workgroupRoomProjection',
  'modules/resource-catalog/application/workgroups/workgroupTaskRoom',
  'modules/resource-catalog/composition/workgroupTaskRoom',
  'modules/resource-catalog/inbound/http/workgroupTaskRoutes',
  'modules/resource-catalog/inbound/mcp/workgroupRoomTools',
  'modules/resource-catalog/infrastructure/workgroupTaskRoom',
  'modules/resource-catalog/infrastructure/workgroupTaskRoomCommands',
  'modules/resource-catalog/infrastructure/workgroupTaskRoomQueries',
  'modules/resource-catalog/infrastructure/workgroupTaskSubmission',
] as const

export const RFC678_RULE: MigrationReferenceRule = {
  id: 'RFC-678',
  sourceFile:
    'packages/backend/tests/rfc678-workgroup-task-room-into-task-execution-boundary.test.ts',
  title: '没有文件再经任何写法取工作组任务房在 resource-catalog 的旧位置',
  oldPaths: RFC678_OLD,
}

// RFC-679 (RFC-294 S15 batch 3): the room's use cases left task-execution's infrastructure for its application.
export const RFC679_OLD = [
  'modules/task-execution/infrastructure/workgroupTaskRoomCommands',
  'modules/task-execution/infrastructure/workgroupTaskRoomQueries',
  'modules/task-execution/infrastructure/workgroupTaskSubmission',
] as const

export const RFC679_RULE: MigrationReferenceRule = {
  id: 'RFC-679',
  sourceFile: 'packages/backend/tests/rfc679-workgroup-room-use-cases-application-boundary.test.ts',
  title: '没有文件再经任何写法取工作组任务房用例在 task-execution infrastructure 的旧位置',
  oldPaths: RFC679_OLD,
}

// RFC-680 (RFC-294 S17 batch 13): the development adapter definition store left integration; its statements are
// development automation's definition rows (integration takes them through its factory port).
export const RFC680_OLD = ['modules/integration/infrastructure/developmentAdapterStore'] as const

export const RFC680_RULE: MigrationReferenceRule = {
  id: 'RFC-680',
  sourceFile: 'packages/backend/tests/rfc680-development-adapter-definition-rows-boundary.test.ts',
  title: '没有文件再经任何写法取开发适配器定义存储在 integration 的旧位置',
  oldPaths: RFC680_OLD,
}

// RFC-681 (RFC-294 S15 batch 4a): the task route commands left task-execution's infrastructure for its application, and the
// creation split's persistence-typed port is deleted (its rows are domain types).
export const RFC681_MOVED_NAMES = [
  'retryNodeProjection',
  'syncWorkflow',
  'assertTaskWorkflowSyncable',
  'taskWorkflowSyncPreviewProjection',
  'assertManualExecutionAllowedProjection',
  'loadVisibleWorkflow',
  'requireTaskRow',
  'TaskRetryDependencies',
  'TaskWorkflowSyncDependencies',
] as const

export const RFC681_RULE: MigrationReferenceRule = {
  id: 'RFC-681',
  sourceFile: 'packages/backend/tests/rfc681-task-route-commands-application-boundary.test.ts',
  title: '没有文件再经任何写法取任务路由命令在 infrastructure 的旧位置或已删除的创建拆分端口',
  oldPaths: ['modules/task-execution/application/ports/taskSplit'],
  forbiddenNamedImports: [
    {
      target: 'modules/task-execution/infrastructure/taskRouteOperations',
      names: RFC681_MOVED_NAMES,
    },
  ],
}

// RFC-682 (RFC-294 S15 batch 4b): the task route read projections, their factory and the rest of the route file left
// task-execution's infrastructure route file, which is deleted (no forwarding module): the factory and the read use cases
// are in `application/taskRoutes/`, the statements in `infrastructure/taskRouteReads.ts`, the assembly in
// `composition/taskRouteOperations.ts`.
export const RFC682_OLD = ['modules/task-execution/infrastructure/taskRouteOperations'] as const

export const RFC682_RULE: MigrationReferenceRule = {
  id: 'RFC-682',
  sourceFile: 'packages/backend/tests/rfc682-task-route-queries-application-boundary.test.ts',
  title: '没有文件再经任何写法取已删除的任务路由 infrastructure 文件',
  oldPaths: RFC682_OLD,
}

// RFC-683 (RFC-294 S15 batch 5a; the S17 ledger's last entry): the clarify answer chain left collaboration's
// infrastructure — the seal (`clarify/seal.ts`), the automatic dispatch (`clarify/autoDispatch.ts`) and the rerun ledger
// rules (`clarify/rerunLedger.ts`) are deleted (no forwarding module); the answer normalization and the clarify node
// lookup left `clarify/service.ts` for application (`application/clarify/sealRound.ts`) and domain
// (`domain/clarifyDispatchMerge.ts`).
export const RFC683_OLD = [
  'modules/collaboration/infrastructure/clarify/seal',
  'modules/collaboration/infrastructure/clarify/autoDispatch',
  'modules/collaboration/infrastructure/clarify/rerunLedger',
] as const

export const RFC683_RULE: MigrationReferenceRule = {
  id: 'RFC-683',
  sourceFile: 'packages/backend/tests/rfc683-clarify-answer-chain-application-boundary.test.ts',
  title:
    '没有文件再经任何写法取澄清答复链在 collaboration infrastructure 的旧位置或从 service 取迁走的两个名字',
  oldPaths: RFC683_OLD,
  forbiddenNamedImports: [
    {
      target: 'modules/collaboration/infrastructure/clarify/service',
      names: ['sealAnswersServerSide', 'resolveClarifyNodeFromTaskSnapshot'],
    },
  ],
}

// RFC-684 (RFC-294 S15 batch 5b): the rest of the clarify service (the round open with its same-round gate run lookup, the
// designer rerun readiness, the cross-clarify short circuit) and the workgroup clarify mechanics (the live permit, the
// autonomous dismissal) left collaboration's infrastructure for its application; both files are deleted (no forwarding
// module) and the statements are in `infrastructure/clarify/roundStore.ts`.
export const RFC684_OLD = [
  'modules/collaboration/infrastructure/clarify/service',
  'modules/collaboration/infrastructure/collaborationWorkgroupClarify',
] as const

export const RFC684_RULE: MigrationReferenceRule = {
  id: 'RFC-684',
  sourceFile: 'packages/backend/tests/rfc684-clarify-round-open-application-boundary.test.ts',
  title: '没有文件再经任何写法取澄清开轮与工作组澄清机制在 collaboration infrastructure 的旧位置',
  oldPaths: RFC684_OLD,
}

// RFC-685 (RFC-294 S15 batch 6a): the review decision family left collaboration's `infrastructure/review.ts` for
// application (`application/review/reviewDecision.ts`), the comment renderer and the row mapper for domain, the body read
// for `infrastructure/review/reviewDocumentBodies.ts`. `review.ts` stays (the dispatch, the route operations and the
// prompt context, RFC-686 / RFC-687), so the rule forbids the moved names on it (no forwarding re-export). Its only consumer
// gone, the infrastructure wrapper of the workspace rollback plan (it defaulted the git snapshot inspector) is deleted: the
// decision's dependencies supply the inspector and the use case calls the application function.
export const RFC685_RULE: MigrationReferenceRule = {
  id: 'RFC-685',
  sourceFile: 'packages/backend/tests/rfc685-review-decision-application-boundary.test.ts',
  title:
    '没有文件再从 collaboration infrastructure 的 review.ts 取迁走的评审决定族、评论渲染、行映射与正文读取，也不再取已删除的回滚计划包装',
  oldPaths: ['modules/collaboration/infrastructure/prepareWorkspaceRollbackPlan'],
  forbiddenNamedImports: [
    {
      target: 'modules/collaboration/infrastructure/review',
      names: [
        'submitReviewDecision',
        'SubmitReviewDecisionArgs',
        'SubmitReviewDecisionResult',
        'ReviewBatchComment',
        'renderCommentsForPrompt',
        'RenderCommentsForPromptOptions',
        'rowToDocVersion',
        'readDocVersionBody',
      ],
    },
  ],
}

// RFC-686 (RFC-294 S15 batch 6b): the review reads, comments, selection and rerun prompt context left collaboration's
// `infrastructure/review.ts` for application (`application/review/reviewQueries.ts`, `reviewComments.ts`,
// `reviewPromptContext.ts`), the badge count for its read model file (`infrastructure/review/pendingReviewCount.ts`).
// `review.ts` stays (the dispatch, RFC-687), so the rule forbids the moved names on it (no forwarding re-export), and the
// three exports it no longer offers (`docVersionRelativePath` stays private to the dispatch; `getDocVersion` and
// `selectPendingDocVersion` went private with their one caller each).
export const RFC686_RULE: MigrationReferenceRule = {
  id: 'RFC-686',
  sourceFile: 'packages/backend/tests/rfc686-review-route-operations-application-boundary.test.ts',
  title:
    '没有文件再从 collaboration infrastructure 的 review.ts 取迁走的评审读、徽标计数、评论、选择与重跑提示上下文，也不再取它不再导出的三个名字',
  oldPaths: [],
  forbiddenNamedImports: [
    {
      target: 'modules/collaboration/infrastructure/review',
      names: [
        'ListReviewSummariesFilter',
        'listReviewSummaries',
        'countPendingReviews',
        'getReviewDetail',
        'listDocVersionsForReview',
        'getDocVersion',
        'getDocVersionDetail',
        'listReviewRounds',
        'AddReviewCommentArgs',
        'AddReviewCommentResult',
        'addReviewComment',
        'selectPendingDocVersion',
        'ReviewCommentAuthz',
        'updateReviewCommentText',
        'deleteReviewComment',
        'setDocumentSelection',
        'buildReviewPromptContext',
        'buildSiblingOutputsBlock',
        'docVersionRelativePath',
      ],
    },
  ],
}

// RFC-687 (RFC-294 S15 batch 6c): the review dispatch — the last family of collaboration's `infrastructure/review.ts` —
// left it for application (`application/review/reviewDispatch.ts`, the use case, the freshest review run pick and the
// upstream port kind), its statements and the document body write for `infrastructure/review/reviewDispatchStore.ts`.
// `review.ts` is deleted (no forwarding module): no file takes anything from it any more.
export const RFC687_RULE: MigrationReferenceRule = {
  id: 'RFC-687',
  sourceFile: 'packages/backend/tests/rfc687-review-dispatch-application-boundary.test.ts',
  title:
    '没有文件再经任何写法取 collaboration infrastructure 已删除的 review.ts（评审派发归 application）',
  oldPaths: ['modules/collaboration/infrastructure/review'],
}

// RFC-688 (RFC-294 S15 batch 7a): the question board left collaboration's infrastructure — `taskQuestions.ts` is deleted
// (no forwarding module): the use cases for application (`application/questions/taskQuestionBoard.ts`), the task admission
// rule for domain (`domain/taskQuestionAdmission.ts`), the entries' write protocol for
// `infrastructure/questions/taskQuestionEntries.ts`, the per-role park oracles (no production caller) for a test helper.
// The manual question open writer is the open's store now: its writer class and port interface are gone.
export const RFC688_RULE: MigrationReferenceRule = {
  id: 'RFC-688',
  sourceFile: 'packages/backend/tests/rfc688-question-board-application-boundary.test.ts',
  title:
    '没有文件再经任何写法取提问看板在 collaboration infrastructure 的旧位置，也不再取打开写面已删除的写面类与端口接口',
  oldPaths: ['modules/collaboration/infrastructure/taskQuestions'],
  forbiddenNamedImports: [
    {
      target: 'modules/collaboration/infrastructure/manualQuestionOpenWriter',
      names: ['DatabaseManualQuestionOpenWriter'],
    },
    {
      target: 'modules/collaboration/application/ports/manualQuestionOpenWriter',
      names: ['ManualQuestionOpenWriter'],
    },
  ],
}

// RFC-689 (RFC-294 S15 batch 7b): the question dispatch left collaboration's infrastructure — `taskQuestionDispatch.ts` is
// deleted (no forwarding module): the use cases for application (`application/questions/questionDispatch.ts`), the pure
// rules for domain (`domain/questionDispatchPlan.ts`), the statements for `infrastructure/questions/questionDispatchStore.ts`.
export const RFC689_RULE: MigrationReferenceRule = {
  id: 'RFC-689',
  sourceFile: 'packages/backend/tests/rfc689-question-dispatch-application-boundary.test.ts',
  title: '没有文件再经任何写法取问题派发在 collaboration infrastructure 的旧位置',
  oldPaths: ['modules/collaboration/infrastructure/taskQuestionDispatch'],
}

// RFC-692 (RFC-294 S15 batch 8): the task cancel and the task delete left task-execution's infrastructure — the cancel for
// application (`application/taskCancel.ts`, over `infrastructure/taskCancelStore.ts`; the participant's `cancel` member
// calls it), the delete for application (`application/taskDeletion.ts`, over `infrastructure/taskDeletionStore.ts`).
// `taskDelete.ts` is deleted (no forwarding module); the participant file no longer declares the cancel's names.
export const RFC692_RULE: MigrationReferenceRule = {
  id: 'RFC-692',
  sourceFile: 'packages/backend/tests/rfc692-task-cancel-delete-application-boundary.test.ts',
  title:
    '没有文件再经任何写法取 task-execution infrastructure 已删除的 taskDelete.ts，也不再从参与者文件取取消的名字',
  oldPaths: ['modules/task-execution/infrastructure/taskDelete'],
  forbiddenNamedImports: [
    {
      target: 'modules/task-execution/infrastructure/childTaskLifecycleParticipant',
      names: ['cancelTaskProjection', 'TaskCancelDependencies', 'TaskCancelOptions'],
    },
  ],
}

// RFC-694 (RFC-294 S15 batch 9): the task resume, the repository preparation retry and RFC-681's two guards left
// task-execution's infrastructure — `repositoryPreparationRetryCommand.ts` and `frozenTaskTriggerPreflight.ts` are deleted
// (no forwarding modules): the resume for application (`application/taskResume.ts`), the retry for application
// (`application/repositoryPreparationRetry.ts`), the history check for application (`application/taskHistoryExecutable.ts`)
// and the trigger preflight for the route gates (`application/taskRoutes/taskRouteGates.ts`). The participant file and
// `taskRecoveryOperations.ts` offer none of those names any more.
export const RFC694_RULE: MigrationReferenceRule = {
  id: 'RFC-694',
  sourceFile: 'packages/backend/tests/rfc694-task-resume-retry-application-boundary.test.ts',
  title:
    '没有文件再取 task-execution infrastructure 已删除的 repositoryPreparationRetryCommand.ts / frozenTaskTriggerPreflight.ts，也不再从参与者文件取续跑的名字、从 taskRecoveryOperations 取历史守卫',
  oldPaths: [
    'modules/task-execution/infrastructure/repositoryPreparationRetryCommand',
    'modules/task-execution/infrastructure/frozenTaskTriggerPreflight',
  ],
  forbiddenNamedImports: [
    {
      target: 'modules/task-execution/infrastructure/childTaskLifecycleParticipant',
      names: [
        'resumeTaskProjection',
        'prepareResumeTaskProjection',
        'drivePreparedTaskResume',
        'assertResumeTaskBusinessAdmission',
        'TaskResumeDependencies',
        'TaskResumeProjectionOptions',
        'PreparedTaskResume',
        'DurableTaskResumeCommand',
      ],
    },
    {
      target: 'modules/task-execution/infrastructure/taskRecoveryOperations',
      names: ['assertTaskHistoryExecutableInTx'],
    },
  ],
}

// RFC-693 (RFC-294 S15 batch 11): the clarify remainder left collaboration's infrastructure — `clarifyDecision.ts` is
// deleted (no forwarding module): the quick decision's replay and preparation for application
// (`application/clarify/clarifyDecision.ts`), its payload for domain, its reads and session for
// `infrastructure/clarify/clarifyDecisionStore.ts`. The draft save left `clarifyRounds.ts` and the ask gate's rule left
// `workgroupClarifyAskGate.ts` for application: neither offers those names any more.
export const RFC693_RULE: MigrationReferenceRule = {
  id: 'RFC-693',
  sourceFile: 'packages/backend/tests/rfc693-clarify-remainder-application-boundary.test.ts',
  title:
    '没有文件再取 collaboration infrastructure 已删除的 clarifyDecision.ts，也不再从 clarifyRounds / workgroupClarifyAskGate 取迁走的名字',
  oldPaths: ['modules/collaboration/infrastructure/clarifyDecision'],
  forbiddenNamedImports: [
    {
      target: 'modules/collaboration/infrastructure/clarifyRounds',
      names: ['saveClarifyDraft', 'SaveClarifyDraftArgs', 'SaveClarifyDraftResult'],
    },
    {
      target: 'modules/collaboration/infrastructure/workgroupClarifyAskGate',
      names: [
        'resolveWorkgroupClarifyAllowed',
        'countWorkgroupClarifyAsks',
        'WorkgroupClarifyAskInput',
        'WorkgroupClarifyAskGate',
      ],
    },
  ],
}

// RFC-695 (RFC-294 S15 batch 10): the child task launch and the fusion engine task operations left task-execution's
// infrastructure — `childExecutionLaunchOperations.ts`, `fusionEngineTaskOperations.ts` and `fusionWorkspaceLaunch.ts` are
// deleted (no forwarding module): the use cases for application (`application/launch/childTaskLaunch.ts`,
// `application/launch/fusionEngineTasks.ts`), the statements for `infrastructure/taskLaunchStore.ts`; the pure repository
// mount codec moved to `domain/taskRepositoryCodec.ts`.
export const RFC695_RULE: MigrationReferenceRule = {
  id: 'RFC-695',
  sourceFile: 'packages/backend/tests/rfc695-child-fusion-launch-application-boundary.test.ts',
  title:
    '没有文件再经任何写法取子任务启动、融合启动与仓库挂载编解码在 task-execution infrastructure 的旧位置',
  oldPaths: [
    'modules/task-execution/infrastructure/childExecutionLaunchOperations',
    'modules/task-execution/infrastructure/fusionEngineTaskOperations',
    'modules/task-execution/infrastructure/fusionWorkspaceLaunch',
    'modules/task-execution/infrastructure/taskRepositoryCodec',
  ],
}

export const MIGRATION_REFERENCE_RULES: readonly MigrationReferenceRule[] = [
  RFC571_RULE,
  RFC572_RULE,
  RFC573_RULE,
  RFC574_RULE,
  RFC575_RULE,
  RFC576_RULE,
  RFC577_RULE,
  RFC578_RULE,
  RFC579_RULE,
  RFC580_RULE,
  RFC581_RULE,
  RFC582_RULE,
  RFC583_RULE,
  RFC584_RULE,
  RFC585_RULE,
  RFC586_RULE,
  RFC587_RULE,
  RFC588_RULE,
  RFC589_RULE,
  RFC590_RULE,
  RFC591_RULE,
  RFC592_RULE,
  RFC593_RULE,
  RFC594_RULE,
  RFC617_RULE,
  RFC618_RULE,
  RFC619_RULE,
  RFC620_RULE,
  RFC621_RULE,
  RFC622_RULE,
  RFC638_RULE,
  RFC639_RULE,
  RFC640_RULE,
  RFC641_RULE,
  RFC642_RULE,
  RFC643_RULE,
  RFC644_RULE,
  RFC650_RULE,
  RFC678_RULE,
  RFC679_RULE,
  RFC680_RULE,
  RFC681_RULE,
  RFC682_RULE,
  RFC683_RULE,
  RFC684_RULE,
  RFC685_RULE,
  RFC686_RULE,
  RFC687_RULE,
  RFC688_RULE,
  RFC689_RULE,
  RFC692_RULE,
  RFC693_RULE,
  RFC694_RULE,
  RFC695_RULE,
] as const

export const RFC575_UTIL_REMAINDER: string[] = [
  // RFC-593: git.ts moved into source-control's local infrastructure.
  // RFC-617: fileTrust, win32Acl, gitHardening, gitRef, redact and safePath moved into platform.
  // RFC-619: the git credential lease and its helper entry moved into platform/execution/local, the OIDC failure page next
  // to its route in routes/.
]
