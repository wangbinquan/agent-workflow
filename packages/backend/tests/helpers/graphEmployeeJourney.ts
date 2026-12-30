// One piece of work of a graph employee, driven step by step (RFC-748). Everything between the request and the merge
// request is what the daemon composes: the runtime, the design, the workspace with real Git, the candidate, real check
// scripts, the care of the merge request. What a tool does is a function of the test; the review a person gives and the
// tasks the tools run in are answered from memory.
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { and, asc, desc, eq } from 'drizzle-orm'
import type { GraphDesignDocument, GraphVerificationRepair } from '@agent-workflow/shared'
import { composeDevelopmentEmployeeStores } from '@/bootstrap/developmentEmployeeStores'
import { GRAPH_DELIVERY_EMPLOYEE_TYPE } from '@/modules/development-automation/application/graph-development/deliveryLifecycle'
import {
  developmentEmployeeRuntimeCodec,
  developmentExecutionContractRegistrations,
} from '@/modules/development-automation/application/employeeTypePackage'
import { everyVerification } from '@/modules/development-automation/application/graph-development/verificationRecords'
import type { VerificationCommandEffectsFactory } from '@/modules/development-automation/application/ports/verificationCommandEffects'
import { composeDevelopmentEmployeePlatformWorkItems } from '@/modules/development-automation/composition/digitalEmployeePlatformWorkItems'
import {
  composeDevelopmentEmployeeWorkspace,
  createDevelopmentEmployeeCaseWorkspaceDetailReader,
} from '@/modules/development-automation/composition/digitalEmployeeWorkspace'
import { composeDevelopmentEmployeeCaseDetailProjection } from '@/modules/development-automation/composition/employeeCaseDetailProjection'
import { developmentEmployeeTypePackage } from '@/modules/development-automation/composition/employeeTypePackage'
import {
  composeGraphDeliveryLifecycleRuntimeCodec,
  composeGraphDeliveryLifecycleTypePackage,
} from '@/modules/development-automation/composition/graphDeliveryLifecycle'
import {
  composeGraphDevelopment,
  createGraphCaseIntake,
  employeeWorkspaceByPlan,
  graphEmployeeRuntimeCodec,
  graphEmployeeTypePackage,
  graphExecutionContractRegistrations,
  platformWorkItemsByPlan,
} from '@/modules/development-automation/composition/graphDevelopment'
import { graphDevelopmentRequestArtifacts } from '@/modules/development-automation/composition/graphDevelopmentBindings'
import { implementationBinding } from '@/modules/development-automation/domain/graph-development/verificationPlan'
import {
  verificationProfileContentDigest,
  type VerificationProfileContent,
} from '@/modules/development-automation/domain/verificationProfile'
import { createVerificationProfilePersistence } from '@/modules/development-automation/infrastructure/configResourceStore'
import { createFileAutomationWorkspaceEffectsFactory } from '@/modules/development-automation/infrastructure/local/fileAutomationWorkspaceEffects'
import { createGraphDesignStore } from '@/modules/development-automation/infrastructure/graph-development/designStore'
import { EvidenceStore } from '@/modules/development-automation/infrastructure/local/fileEvidenceStore'
import { createFileRepositoryBaselineEffectsFactory } from '@/modules/development-automation/infrastructure/local/fileRepositoryBaselineEffects'
import {
  createLocalVerificationCommandEffects,
  createLocalVerificationCommandEffectsFactory,
  createRepoScriptResolver,
} from '@/modules/development-automation/infrastructure/local/verificationCommandEffects'
import {
  composeDigitalEmployee,
  createEmployeeReactionRoundQueries,
} from '@/modules/digital-employee/composition'
import type { ReactionExecutionPlan } from '@/modules/digital-employee/domain/runtimeModel'
import { createFileEmployeeInputArtifactStore } from '@/modules/digital-employee/infrastructure/local/fileEmployeeInputArtifactStore'
import { digitalEmployeeLifecycleEventCatalogJson } from '@/modules/digital-employee/public/events'
import { ExecutionContractService } from '@/modules/execution-contract/application/executionContractService'
import {
  bindCandidateDeliveryParticipant,
  bindChangeCandidateParticipant,
  bindConflictMergeParticipant,
  bindEmployeeCaseWorkspaceParticipant,
  createFileConflictMergeWorkspaceEffects,
  createFileEmployeeCaseWorkspaceEffectsFactory,
  createLocalRepositoryCandidateEffects,
} from '@/modules/source-control/composition'
import { composeLocalRepositoryRevisionContent } from '@/modules/source-control/composition/repositoryRevisionContent'
import { sha256Hex } from '@/platform/contracts/hash'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { openApplicationWork } from './applicationWorkFixture'
import {
  composeStandalonePlatformWorkItemEvidence,
  unusedEmployeePlatformProviders,
} from './developmentAutomation'
import { standaloneDigitalEmployeeSelections } from './digitalEmployeeSelections'
import { composeEventCenter, standaloneEventCenterSelections } from './eventCenter'
import { legacyShapedReactionExecution } from './legacyShapedReactionExecution'
import { staticCachedRepositoryPreparation } from './staticCachedRepositoryPreparation'
import { createTestRepositoryPublicationTransport } from './taskExecutionTestTopology'

export const JOURNEY_REPOSITORY = 'repo-booking'
const PERSON = 'person-a'

export function git(cwd: string, ...args: string[]): string {
  const process = Bun.spawnSync({ cmd: ['git', ...args], cwd })
  if (process.exitCode !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${process.stderr.toString()}`)
  return process.stdout.toString().trim()
}

// ---------------------------------------------------------------- the work: a booking rule and the names people read
export const BOOKING_FILES: Readonly<Record<string, string>> = {
  'src/booking.js': 'export const reserve = () => null\n',
  'src/legacy.js': 'export const legacyReserve = () => null\n',
  'src/names.js': "export const names = { booking: 'Booking' }\n",
  // The unit step says what it saw, leaves a report and ends with a code of its own.
  'checks/unit.js': [
    "import { reserve } from '../src/booking.js'",
    'const got = reserve()',
    'console.log(`booking-test: expected booked, got ${got}`)',
    'await Bun.write(\'reports/unit.xml\', `<testcase name="booking-test">${got}</testcase>`)',
    "process.exit(got === 'booked' ? 0 : 7)",
    '',
  ].join('\n'),
  'checks/names.js': [
    "import { labels } from '../src/labels.js'",
    'console.log(`names-test: ${labels.booking}`)',
    "process.exit(labels.booking === '预约' ? 0 : 1)",
    '',
  ].join('\n'),
}
type Step = VerificationProfileContent['steps'][number]
export const step = (stepId: string, program: string, change: Partial<Step> = {}): Step => ({
  stepId,
  programRef: `repo:${program}`,
  argsRef: null,
  timeoutMs: 60_000,
  networkProfileRef: 'default',
  successExitCodes: [0],
  evidenceSelectors: [
    { kind: 'stdout-tail', value: 4_000 },
    { kind: 'file-glob', value: 'reports/*' },
  ],
  ...change,
})
export const BOOKING_STEPS: readonly Step[] = [
  step('unit', 'checks/unit.js'),
  step('names', 'checks/names.js'),
]
const BOOKING_TEST = 'checks/unit.js#booking-test'
const NAMES_TEST = 'checks/names.js#names-test'

/** What the implementing tool says about its work. */
export interface ImplementationResult {
  readonly traceProposals: readonly {
    readonly elementId: string
    readonly obligationId: string | null
    readonly path: string
    readonly symbol: string | null
    readonly testRef: string | null
    readonly reason: string
  }[]
  readonly testRefs: readonly string[]
  readonly limitations: readonly string[]
  readonly deliveryContent: {
    readonly commitMessage: string
    readonly title: string
    readonly description: string
  }
}
/** The report of a round that names everything the design asks for. */
export function wholeReport(
  round: string,
  change: Partial<ImplementationResult> = {},
): { readonly summary: string; readonly result: ImplementationResult } {
  return {
    summary: `${round} 完成`,
    result: {
      traceProposals: [
        {
          elementId: 'booking',
          obligationId: 'unique',
          path: 'src/booking.js',
          symbol: 'reserve',
          testRef: BOOKING_TEST,
          reason: `${round}：预约规则`,
        },
        {
          elementId: 'names',
          obligationId: 'chinese',
          path: 'src/labels.js',
          symbol: 'labels',
          testRef: NAMES_TEST,
          reason: `${round}：界面上的名称`,
        },
      ],
      testRefs: [BOOKING_TEST, NAMES_TEST],
      limitations: [],
      deliveryContent: {
        commitMessage: `feat: ${round}`,
        title: `${round} 的标题`,
        description: `${round} 的说明`,
      },
      ...change,
    },
  }
}

// ---------------------------------------------------------------- the tools
/** A tool ends with a report, or its task crashed or ran out of time: then nobody looks at what it left. */
export type ToolEnd =
  | { readonly report: unknown }
  | { readonly ended: 'execution-failed' | 'execution-canceled'; readonly detail: string }
export interface ToolCall {
  readonly executionRef: string
  readonly plan: ReactionExecutionPlan
  readonly attempt: { readonly ordinal: number; readonly mode: string }
  readonly workspacePath: string
  /** Exactly what the tool gets. */
  readonly input: {
    readonly work: Record<string, unknown>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the material differs from work item to work item
    readonly materials: Record<string, any>
  }
  readonly instructions: string | null
  /** The folders of the platform that a tool gets when it works in a copy of the workspace. */
  readonly inputFolders: readonly string[]
  /** The files of the folder `verification` of the round, as they were when the tool started. */
  readonly failure: ReadonlyMap<string, Buffer>
  write(path: string, content: string): void
  remove(path: string): void
  link(path: string, target: string): void
  read(path: string): string
  /** The files of the workspace that belong to the candidate. */
  files(): string[]
  /** What the platform keeps in the workspace, relative to its own folder. */
  platformFiles(): string[]
}
export type Tool = (call: ToolCall) => ToolEnd | Promise<ToolEnd>
export const crash = (detail = 'the tool crashed'): ToolEnd => ({
  ended: 'execution-failed',
  detail,
})
/** One tool call after the other; one more than expected is an error of the round. */
export function turns(...tools: Tool[]): Tool {
  let turn = 0
  return (call) => {
    const tool = tools[turn++]
    if (!tool) throw new Error('the tool was called once too often')
    return tool(call)
  }
}
/** Answers with the design it was given, and with `edit` made to it. */
export const designWith =
  (edit: (document: GraphDesignDocument) => void = () => {}): Tool =>
  ({ input }) => {
    const document: GraphDesignDocument = structuredClone(input.materials.document)
    // As the platform asks for it: who confirmed a check is not for a tool to say.
    for (const item of document.obligations) delete item.confirmation
    edit(document)
    return { report: { summary: '设计', result: { document, candidates: [] } } }
  }
export const designAsItIs = designWith()
export const WRONG_RULE = "export const reserve = () => 'free'\n"
export const RIGHT_RULE = "export const reserve = () => 'booked'\n"
export const LABELS = "export const labels = { booking: '预约' }\n"

function filesBelow(root: string, skip: readonly string[] = []): string[] {
  return readdirSync(root, { withFileTypes: true, recursive: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .filter((path) => !skip.some((folder) => path.startsWith(`${folder}/`)))
    .sort()
}

export interface JourneyOptions {
  /** Its own empty folder. */
  readonly root: string
  readonly implement: Tool
  /** The tools of the care of the merge request, by work item. */
  readonly care?: Readonly<Record<string, Tool>>
  readonly files?: Readonly<Record<string, string>>
  readonly profile?: Partial<VerificationProfileContent>
  /** A person has to accept the names, besides the checks that run. */
  readonly manualCheck?: boolean
  readonly retries?: { readonly defaultNodeRetries: number; readonly sessionRestartBudget: number }
  /** The commit the work starts on already lies here: the local copy of a repository of a code host. */
  readonly repositoryPath?: string
  /** Files the person uploads with the request. One without a path is only for the tools to read. */
  readonly uploads?: readonly {
    readonly originalName: string
    readonly content: string
    readonly targetPath: string | null
  }[]
  /** With a pipeline or an approval gateway the employee is connected to that one as well. */
  readonly codeHost?: Pick<CodeHostPorts, 'repoRemote' | 'mrEffects' | 'mrFacts'> &
    Partial<Pick<CodeHostPorts, 'pipelineEvidence' | 'approvalGateway'>>
  readonly typeOptions?: Readonly<Record<string, string>>
}
type CodeHostPorts = Parameters<typeof composeDevelopmentEmployeePlatformWorkItems>[0]

/** Checks of a pipeline fail in one way here, so one tool repairs them all. */
const FAILED_CHECKS = [
  { routeRef: 'any', displayName: '检查未通过', description: '修复未通过的检查', fallback: true },
]

/** Reading what the machine has takes seconds and says the same for every test of a file. */
let environment: { readonly digest: string; readonly description: string } | null = null

export type GraphJourney = Awaited<ReturnType<typeof graphJourney>>

/** A piece of work whose design is approved: the next thing is the request to implement it. */
export async function graphJourney(db: PersistenceDb, options: JourneyOptions) {
  const appHome = join(options.root, 'home')
  const repositoryPath = options.repositoryPath ?? join(options.root, 'repository')
  if (options.repositoryPath === undefined) {
    writeFiles(repositoryPath, options.files ?? BOOKING_FILES)
    git(repositoryPath, 'init', '-q', '-b', 'main')
    git(repositoryPath, 'config', 'gc.auto', '0')
    git(repositoryPath, 'config', 'core.autocrlf', 'false')
    git(repositoryPath, 'add', '-A')
    git(
      repositoryPath,
      ...['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test'],
      ...['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-qm', 'baseline'],
    )
  }
  await insertOne(db, tablesOf(db).cachedRepos, {
    id: JOURNEY_REPOSITORY,
    urlHash: 'graph-employee-journey',
    urlEnc: null,
    urlRedacted: 'https://code.example.test/booking.git',
    localPath: repositoryPath,
    defaultBranch: 'main',
    lastFetchedAt: 1,
    createdAt: 1,
  })
  const profile: VerificationProfileContent = {
    schemaVersion: 1,
    steps: [...BOOKING_STEPS],
    stopPolicy: 'first-failure',
    maxParallel: 1,
    ...options.profile,
  }
  const profileRef = {
    id: 'checks',
    revision: 1,
    digest: verificationProfileContentDigest(profile),
  }
  const profiles = createVerificationProfilePersistence(db)
  await profiles.create({
    id: profileRef.id,
    name: 'checks',
    draftJson: JSON.stringify(profile),
    ownerUserId: null,
    now: 1,
    extra: {},
  })
  await profiles.publishRevision({
    resourceId: profileRef.id,
    revision: profileRef.revision,
    contentJson: JSON.stringify(profile),
    contentDigest: profileRef.digest,
    publishedAt: 2,
    publishedBy: null,
  })

  // -------------------------------------------------------------- facts of tasks and people, from memory
  const calls: ToolCall[] = []
  const tasks = new Map<string, { readonly plan: ReactionExecutionPlan; readonly end: ToolEnd }>()
  const decisions = new Map<
    string,
    { readonly receiptId: string; readonly digest: string; readonly decidedAt: number }
  >()
  /** Set by a test: the program that runs the checks cannot be reached, a round of the design cannot keep the copy of the
   * workspace it starts on, Git answers this while a candidate is formed, or it answers this although a push arrived. */
  const faults: {
    verification: Error | null
    checkpoint: Error | null
    candidate: string | null
    push: string | null
  } = { verification: null, checkpoint: null, candidate: null, push: null }
  /** Set by a test: a person took the approval back. */
  const approvals = { withdrawn: false }
  const humanInputs: Parameters<typeof composeGraphDevelopment>[0]['humanInputs'] = {
    clarificationRounds: async () => [],
    async reviewDecision(taskId, nodeRunId) {
      const decision = decisions.get(taskId)
      if (!decision || approvals.withdrawn) return null
      return {
        receiptId: decision.receiptId,
        taskId,
        nodeRunId,
        decision: 'approved',
        decidedAt: decision.decidedAt,
        reason: '同意',
        documentDigests: [decision.digest],
      }
    },
  }
  const executions: Parameters<typeof composeGraphDevelopment>[0]['executions'] = {
    async read({ executionRef }) {
      const task = tasks.get(executionRef)
      return task
        ? {
            taskId: executionRef,
            roundRef: task.plan.roundRef,
            status: 'done',
            artifacts: [],
            reviewRunIds: task.plan.workItemRef === 'review-design' ? ['review'] : [],
          }
        : null
    },
  }
  const reviewTool: Tool = ({ executionRef, input }) => {
    const basis = input.materials.basis as {
      id: string
      digest: string
      files: { path: string; content: string }[]
    }
    const decision = {
      receiptId: `receipt:${executionRef}`,
      digest: sha256Hex(basis.files.find((file) => file.path === 'implementation.md')!.content),
      decidedAt: Date.now(),
    }
    decisions.set(executionRef, decision)
    return {
      report: {
        summary: '批准',
        result: {
          basisId: basis.id,
          basisDigest: basis.digest,
          receipt: {
            schemaVersion: 1,
            receiptId: decision.receiptId,
            taskId: executionRef,
            nodeRunId: 'review',
            decision: 'approved',
            decidedAt: decision.decidedAt,
            reviewIteration: 0,
            reason: '同意',
            documents: [
              {
                docVersionId: 'document-1',
                sourceNodeId: 'review',
                sourcePortName: 'document',
                contentDigest: decision.digest,
              },
            ],
          },
        },
      },
    }
  }
  const tools: Record<string, Tool> = {
    'design-and-clarify': designAsItIs,
    'review-design': reviewTool,
    'implement-change': options.implement,
    ...options.care,
  }

  // -------------------------------------------------------------- the daemon's composition
  const factory = createFileAutomationWorkspaceEffectsFactory()
  const rounds = createEmployeeReactionRoundQueries(db)
  const stores = composeDevelopmentEmployeeStores(db, undefined)
  const inputArtifacts = createFileEmployeeInputArtifactStore(
    join(appHome, 'artifacts', 'employee-inputs'),
  )
  const repositoryPreparation = staticCachedRepositoryPreparation(db)
  const publicationTransport = createTestRepositoryPublicationTransport()
  const sourceControl = bindEmployeeCaseWorkspaceParticipant({
    publicationTransport,
    effects: createFileEmployeeCaseWorkspaceEffectsFactory(),
  })
  const conflictMerge = bindConflictMergeParticipant({
    effects: createFileConflictMergeWorkspaceEffects(),
  })
  const changeCandidates = bindChangeCandidateParticipant({
    candidateEffects: createLocalRepositoryCandidateEffects(),
  })
  const candidateDelivery = bindCandidateDeliveryParticipant({
    candidateEffects: createLocalRepositoryCandidateEffects(),
    publicationTransport,
  })
  const candidates: typeof changeCandidates & typeof candidateDelivery = {
    async derive(input) {
      return faults.candidate === null
        ? await changeCandidates.derive(input)
        : { ok: false, code: 'candidate-workspace-failed', detail: faults.candidate }
    },
    ...candidateDelivery,
    async push(input) {
      const answer = await candidateDelivery.push(input)
      return faults.push === null ? answer : { ok: false, code: 'push-failed', detail: faults.push }
    },
  }
  const evidence = composeStandalonePlatformWorkItemEvidence({ appHome })
  const graphEvidence = new EvidenceStore(join(appHome, 'graph-evidence'))
  const localChecks = createLocalVerificationCommandEffectsFactory()
  const verification: VerificationCommandEffectsFactory = {
    async environment(workspace) {
      if (faults.verification) throw faults.verification
      return (environment ??= await localChecks.environment!(workspace))
    },
    create({ evidence: store }) {
      const scripts = createRepoScriptResolver()
      return createLocalVerificationCommandEffects({
        evidence: store,
        // Every platform can run a script with the runtime of this process; no permission or first line is needed.
        resolver: {
          resolve(request) {
            const found = scripts.resolve(request)
            return found ? { argv: [process.execPath, ...found.argv] } : null
          },
        },
      })
    },
  }
  const eventCenter = await composeEventCenter({
    ...standaloneEventCenterSelections(),
    db,
    typePackageDescriptorJsons: [
      developmentEmployeeTypePackage.descriptorJson,
      graphEmployeeTypePackage.descriptorJson,
      digitalEmployeeLifecycleEventCatalogJson,
    ],
    automation: { kind: 'observation-only' },
  })
  const notUsed = (member: string) => async (): Promise<never> => {
    throw new Error(`${member} is not used by this test`)
  }
  const cases = createGraphCaseIntake({
    readCase: (id) => module.runtime.queries.getCase(id),
    owner: (id) => module.runtime.queries.getCaseAcl(id),
    launchWork: (request) => module.runtime.commands.launchWork(request),
    cancelTask: notUsed('cancelTask'),
    events: eventCenter.participant,
    humanInputs,
    artifacts: graphDevelopmentRequestArtifacts(graphEvidence),
  })
  const graph = composeGraphDevelopment({
    db,
    appHome,
    work: openApplicationWork(),
    cases,
    readCase: (id) => module.runtime.queries.getCase(id),
    artifacts: graphEvidence,
    pipelineArtifacts: evidence,
    rounds,
    humanInputs,
    executions,
    workspace: {
      factory,
      sourceControl: {
        ...sourceControl,
        async checkpoint(input) {
          if (faults.checkpoint) throw faults.checkpoint
          return await sourceControl.checkpoint(input)
        },
      },
      repositoryPreparation,
      inputArtifacts,
    },
    candidates,
    publication: { resolveRepository: notUsed('publication.resolveRepository') },
    content: composeLocalRepositoryRevisionContent(),
    verification,
    assist: { generate: notUsed('assist.generate') },
    stores,
    changed: () => undefined,
  })
  const workspace = employeeWorkspaceByPlan({
    rounds,
    graph: graph.workspace,
    development: composeDevelopmentEmployeeWorkspace({
      automationWorkspaceEffects: factory,
      stores,
      appHome,
      reactionRounds: rounds,
      inputArtifacts,
      repositoryPreparation,
      sourceControl,
      conflictMerge,
      graphDelivery: graph.care,
    }),
  })
  const registrations = [
    ...developmentExecutionContractRegistrations,
    ...graphExecutionContractRegistrations,
  ]
  const executionContracts = new ExecutionContractService({
    registrations,
    resources: {
      async inspect({ implementation }) {
        const ref =
          implementation.kind === 'agent' ? implementation.agentRef : implementation.workflowRef
        return {
          kind: implementation.kind,
          name: ref.id,
          available: true,
          detail: 'a tool of this test',
          declaredContractRefs:
            implementation.kind === 'agent'
              ? registrations.map((registration) => registration.contractRef)
              : null,
        }
      },
    },
    programFixtures: { run: notUsed('programFixtures.run') },
  })
  const execution = {
    async launch(
      plan: ReactionExecutionPlan,
      attempt: { ordinal: number; mode: string; previousError: string | null },
    ) {
      const scene = await workspace.prepare({
        planJson: JSON.stringify(plan),
        attemptJson: JSON.stringify(attempt),
      })
      if (scene.kind !== 'repository') throw new Error(`${plan.workItemRef} needs a repository`)
      const input = JSON.parse(
        executionContracts.projectInput({
          contractRef: plan.workContractRef,
          roundRef: plan.roundRef,
          executionNonce: plan.executionNonce,
          inputEnvelopeJson: plan.inputEnvelopeJson,
          projectionJson: scene.contractProjectionJson ?? null,
        }),
      ) as ToolCall['input']
      const at = (path: string) => join(scene.workspacePath, path)
      const folder =
        typeof input.materials?.materialDirectory === 'string'
          ? at(`${input.materials.materialDirectory}/verification`)
          : null
      const call: ToolCall = {
        executionRef: `task-${calls.length + 1}`,
        plan,
        attempt: { ordinal: attempt.ordinal, mode: attempt.mode },
        workspacePath: scene.workspacePath,
        input,
        instructions: scene.materialInstructions ?? null,
        inputFolders: scene.platformInputPaths,
        failure: new Map(
          folder && input.materials.verificationFailure
            ? filesBelow(folder).map((path) => [path, readFileSync(join(folder, path))])
            : [],
        ),
        write: (path, content) => writeFiles(scene.workspacePath, { [path]: content }),
        remove: (path) => rmSync(at(path)),
        link(path, target) {
          mkdirSync(dirname(at(path)), { recursive: true })
          symlinkSync(target, at(path))
        },
        read: (path) => readFileSync(at(path), 'utf8'),
        files: () => filesBelow(scene.workspacePath, ['.git', '.agent-workflow']),
        platformFiles: () => filesBelow(at('.agent-workflow')),
      }
      calls.push(call)
      const tool = tools[plan.workItemRef]
      if (!tool) throw new Error(`no tool for ${plan.workItemRef}`)
      tasks.set(call.executionRef, { plan, end: await tool(call) })
      return { executionRef: call.executionRef }
    },
    // As Task Execution does it: only a task that ended by itself is judged.
    async inspect(executionRef: string) {
      const task = tasks.get(executionRef)
      const metering = { sourceRef: executionRef, durationMs: 0, totalTokens: 0 }
      if (!task) return { kind: 'pending' as const, executionRef }
      if ('ended' in task.end)
        return {
          kind: 'failed' as const,
          executionRef,
          errorClass: 'infrastructure' as const,
          errorCode: task.end.ended,
          errorDetail: task.end.detail,
          metering,
        }
      const outputJson = JSON.stringify(task.end.report)
      const judged = await workspace.validate({
        roundRef: task.plan.roundRef,
        taskStatus: 'done',
        outputJson,
      })
      return judged.ok
        ? { kind: 'completed' as const, executionRef, outputJson, metering }
        : {
            kind: 'failed' as const,
            executionRef,
            errorClass: judged.errorClass,
            errorCode: judged.errorCode,
            errorDetail: judged.errorDetail,
            metering,
          }
    },
  }
  /** A retry waits seconds. Only the question what is due looks ahead; every stamp says when something really happened, as
   * the stamp of a request does. */
  let skipped = 0
  let ahead = 0
  async function withoutWaiting<T>(take: () => Promise<T>): Promise<T> {
    skipped += 180_000
    ahead = skipped
    try {
      return await take()
    } finally {
      ahead = 0
    }
  }
  function now(): number {
    const at = Date.now() + ahead
    ahead = 0
    return at
  }
  const retries = options.retries ?? { defaultNodeRetries: 0, sessionRestartBudget: 0 }
  const connections = [
    ...(options.codeHost?.pipelineEvidence
      ? [{ laneId: 'care-pipeline', purpose: 'pipeline-gate' as const }]
      : []),
    ...(options.codeHost?.approvalGateway
      ? [{ laneId: 'care-approval', purpose: 'approval-gateway' as const }]
      : []),
  ]
  const module = composeDigitalEmployee({
    ...standaloneDigitalEmployeeSelections({ db, appHome }),
    db,
    appHome,
    typePackages: [
      developmentEmployeeTypePackage,
      graphEmployeeTypePackage,
      composeGraphDeliveryLifecycleTypePackage(graphEmployeeTypePackage),
    ],
    executionContracts,
    inputArtifacts,
    connectionCatalog: {
      async resolve(ref) {
        const connection = connections.find(({ laneId }) => laneId === ref.id)
        return connection
          ? {
              ref,
              purpose: connection.purpose,
              available: true,
              visible: true,
              contentDigest: '0'.repeat(64),
              closureSummary: 'a connection of this test',
            }
          : null
      },
    },
    now,
    retryLimits: { current: () => retries },
    runtime: {
      eventCenter: eventCenter.participant,
      codecs: [
        developmentEmployeeRuntimeCodec,
        composeGraphDeliveryLifecycleRuntimeCodec(graphEmployeeRuntimeCodec),
      ],
      detailProjectionParticipants: [
        composeDevelopmentEmployeeCaseDetailProjection(
          createDevelopmentEmployeeCaseWorkspaceDetailReader(stores),
        ),
        graph.detailProjection,
      ],
      reactionExecution: legacyShapedReactionExecution(execution),
      platformWorkItems: platformWorkItemsByPlan({
        graph: graph.platformWorkItems,
        development: composeDevelopmentEmployeePlatformWorkItems({
          ...unusedEmployeePlatformProviders(),
          automationWorkspaceEffects: factory,
          repositoryBaselines: createFileRepositoryBaselineEffectsFactory(),
          evidenceArtifacts: evidence,
          reactionRounds: rounds,
          stores,
          appHome,
          conflictMerge,
          graphDelivery: graph.care,
          sourceControl: { ...candidates, ...sourceControl },
          repoRemote: { resolve: () => null },
          mrEffects: {
            reply: notUsed('mrEffects.reply'),
            observe: notUsed('mrEffects.observe'),
            ensure: notUsed('mrEffects.ensure'),
          },
          ...options.codeHost,
        }),
      }),
    },
    processFactChanges: NO_PROCESS_FACT_CHANGES,
  })
  const { runtime } = module

  // -------------------------------------------------------------- the employee
  const typeRef = GRAPH_DELIVERY_EMPLOYEE_TYPE
  const { workItems } = (await module.queries.getType(typeRef)).authoringManifest
  async function publishedTool(workItemRef: string, roleRef: string) {
    const id = `tool-${workItemRef}`
    const tool = await module.commands.createTool({
      typeRef,
      workItemRef,
      actorUserId: PERSON,
      body: {
        displayName: id,
        description: 'a tool of this test',
        roleRef,
        implementation:
          workItemRef === 'design-and-clarify' || workItemRef === 'review-design'
            ? { kind: 'workflow', workflowRef: { id, revision: 1 } }
            : { kind: 'agent', agentRef: { id, revision: 1 } },
        ...(workItemRef === 'classify-pipeline' ? { dispatchRouteDefinitions: FAILED_CHECKS } : {}),
        ...(workItemRef === 'repair-pipeline'
          ? {
              acceptedDispatchRoutes: [
                { classifierWorkItemRef: 'classify-pipeline', routeRefs: ['*'] },
              ],
            }
          : {}),
      },
    })
    if (tool.validationReceipt.status !== 'valid')
      throw new Error(`${id}: ${JSON.stringify(tool.validationReceipt.checks)}`)
    return await module.commands.publishTool({
      typeRef,
      workItemRef,
      toolId: tool.id,
      actorUserId: PERSON,
    })
  }
  const defaultToolBindings: {
    workItemRef: string
    slotRef: string
    registrationRef: { id: string; revision: number }
  }[] = []
  for (const { workItemRef, toolRoleGroups } of workItems) {
    if (!tools[workItemRef]) continue
    for (const role of toolRoleGroups)
      for (const slot of role.bindingSlots.filter((candidate) => candidate.required))
        defaultToolBindings.push({
          workItemRef,
          slotRef: slot.slotRef,
          registrationRef: await publishedTool(workItemRef, role.roleRef),
        })
  }
  const job = await module.commands.createJobTemplate({
    typeRef,
    actorUserId: PERSON,
    body: {
      name: '图驱动研发',
      description: '',
      defaultToolBindings,
      defaultAdapterBindings: connections.map(({ laneId }) => ({
        laneId,
        slotRef: 'primary',
        adapterRef: { id: laneId, revision: 1 },
      })),
      ...(tools['repair-pipeline']
        ? {
            orderedDispatchConfigurations: [
              {
                classifierWorkItemRef: 'classify-pipeline',
                routes: await Promise.all(
                  FAILED_CHECKS.map(async (route) => ({
                    ...route,
                    destinationWorkItemRef: 'repair-pipeline',
                    registrationRef: await publishedTool('repair-pipeline', 'repairer'),
                  })),
                ),
              },
            ],
          }
        : {}),
    },
  })
  const employee = await module.commands.createEmployee({
    typeRef,
    actorUserId: PERSON,
    body: {
      name: '图驱动研发员工',
      jobTemplateRef: await module.commands.publishJobTemplate({
        id: job.id,
        actorUserId: PERSON,
      }),
      workScope: { kind: 'repository', repositoryId: JOURNEY_REPOSITORY },
      toolOverrides: [],
    },
  })
  const uploads = await Promise.all(
    (options.uploads ?? []).map(async ({ originalName, content, targetPath }) => {
      writeFiles(join(options.root, 'uploads'), { [originalName]: content })
      const { id: uploadRef } = await module.inputUploads.create({
        absolutePath: join(options.root, 'uploads', originalName),
        originalName,
        actorUserId: PERSON,
        idempotencyKey: null,
      })
      return targetPath === null
        ? { uploadRef, placement: 'temporary' as const, targetPath }
        : { uploadRef, placement: 'repository' as const, targetPath }
    }),
  )
  const caseId = (
    await runtime.commands.launchWork({
      employeeId: employee.id,
      actorUserId: PERSON,
      intake: {
        name: '预约规则',
        kind: uploads.length ? 'body-and-files' : 'body',
        body: '同一时段最多一笔预约；界面用中文名称。',
        uploads,
        target: { repositoryId: JOURNEY_REPOSITORY },
        advanced: { typeOptions: options.typeOptions ?? { 'working-branch': 'main' } },
        executionOptions: {},
        externalId: null,
        idempotencyKey: 'graph-employee-journey',
      },
    })
  ).caseRef.id
  const designId = `design:${caseId}`
  const store = createGraphDesignStore(db)

  // -------------------------------------------------------------- driving
  const { employeeCases, employeeContextRecords, employeeReactionRounds } = tablesOf(db)
  const caseRow = async () =>
    (await db.select().from(employeeCases).where(eq(employeeCases.id, caseId)))[0]!
  /** The rounds of the Case so far, oldest first. */
  const roundRows = async () =>
    await db
      .select()
      .from(employeeReactionRounds)
      .where(eq(employeeReactionRounds.caseId, caseId))
      .orderBy(asc(employeeReactionRounds.createdAt), asc(employeeReactionRounds.id))
  type CaseRow = Awaited<ReturnType<typeof caseRow>>
  const { worker } = runtime
  const steps: readonly (() => Promise<boolean>)[] = [
    () => worker.pumpOneDelivery(),
    async () => (await worker.planOneReaction()) !== null,
    async () => (await withoutWaiting(() => worker.runOneOutbox())) !== 'idle',
    async () => (await withoutWaiting(() => worker.dispatchOneReaction())) !== 'idle',
    async () => !['idle', 'pending'].includes(await worker.inspectOneExecution()),
    async () => (await worker.publishOneChannelResult()) !== 'idle',
  ]
  /** Goes on until the Case has nothing left to do, or until `stop` says so between two steps. */
  async function drive(stop: (row: CaseRow) => boolean = () => false): Promise<CaseRow> {
    for (let turn = 0; turn < 600; turn++) {
      let progress = false
      for (const take of steps) {
        const row = await caseRow()
        if (stop(row)) return row
        if (await take()) progress = true
      }
      const row = await caseRow()
      if (stop(row) || (!progress && row.activeRoundId === null)) return row
      // A stamp of the same millisecond can still lie ahead.
      if (!progress) await Bun.sleep(2)
    }
    throw new Error(`the Case never came to rest: ${JSON.stringify(await caseRow())}`)
  }
  const next =
    (workItemRef: string) =>
    (row: CaseRow): boolean =>
      row.state === 'active' && row.activeRoundId === null && row.currentWorkItemRef === workItemRef
  let requestOrdinal = 0
  const requestId = (kind: string) => `${kind}-${++requestOrdinal}`

  await drive()
  const drafted = await graph.commands.document(designId)
  await graph.commands.change(
    designId,
    {
      requestId: requestId('design'),
      expectedRevision: drafted.revision,
      document: bookingWork(drafted, profileRef, options.manualCheck ?? false),
      confirmIds: ['unique', 'chinese', ...(options.manualCheck ? ['wording'] : [])],
    },
    PERSON,
  )
  /** Freezes the design as it is now and gets it approved. */
  async function approve() {
    const document = await graph.commands.document(designId)
    const { basis } = await graph.commands.preview(designId, {
      requestId: requestId('basis'),
      expectedRevision: document.revision,
      includedElementIds: ['booking', 'names'],
    })
    await graph.commands.requestReview(designId, {
      requestId: requestId('review'),
      basisId: basis.id,
    })
    await drive()
    return { basisId: basis.id, reviewReceiptId: `receipt:${calls.at(-1)!.executionRef}` }
  }
  const approved = await approve()
  return {
    module,
    runtime,
    graph,
    eventCenter,
    caseId,
    designId,
    profileRef,
    repositoryPath,
    graphEvidence,
    store,
    approved,
    approvals,
    faults,
    /** Every call of a tool, oldest first. */
    calls,
    callsOf: (workItemRef: string) => calls.filter((call) => call.plan.workItemRef === workItemRef),
    caseRow,
    roundRows,
    /** What the Case knows about something, or null as long as it has not met it. */
    async contextState<T>(typeId: string): Promise<T | null> {
      const [record] = await db
        .select({ stateJson: employeeContextRecords.stateJson })
        .from(employeeContextRecords)
        .where(
          and(eq(employeeContextRecords.caseId, caseId), eq(employeeContextRecords.typeId, typeId)),
        )
        .orderBy(desc(employeeContextRecords.updatedAt))
        .limit(1)
      return record ? (JSON.parse(record.stateJson) as T) : null
    },
    drive,
    next,
    approve,
    requestId,
    /** The person asks for the implementation, or for the repair of a verification. Nothing runs yet. */
    request: (change: { readonly repair?: { readonly verificationId: string } } = {}) =>
      graph.commands.requestImplementation(designId, {
        requestId: requestId('implementation'),
        ...approved,
        ...change,
      }),
    /** Up to the answer of the platform: stopped again, or passed and ready to be delivered. */
    settle: () => drive(next('deliver-result')),
    /** 「补充澄清」 on the page of the design. */
    async clarify() {
      const { revision } = await graph.commands.document(designId)
      return await graph.commands.requestClarification(designId, {
        requestId: requestId('clarification'),
        expectedRevision: revision,
        instruction: '先把名称说清楚',
        anchor: null,
        previousSourceIds: [],
        withdrawReview: false,
      })
    },
    /** 「请求人工审核」 once more, for the basis that was approved. */
    reviewAgain: () =>
      graph.commands.requestReview(designId, {
        requestId: requestId('review'),
        basisId: approved.basisId,
      }),
    /** What the page shows about a repair. */
    repair: async (): Promise<GraphVerificationRepair | null> =>
      (await graph.evidence(designId)).repair,
    /** The button of the page, pressed on what the page shows. */
    async startRepair() {
      const shown = (await graph.evidence(designId)).repair
      if (shown?.state !== 'available')
        throw new Error(`no repair is offered: ${JSON.stringify(shown)}`)
      return await graph.commands.requestImplementation(designId, {
        requestId: requestId('repair'),
        basisId: shown.basisId,
        reviewReceiptId: shown.reviewReceiptId,
        repair: { verificationId: shown.verificationId },
      })
    },
    /** 「重新验证候选」 on the page of the design. */
    verifyAgain: async () =>
      await graph.requestVerification(
        designId,
        requestId('verification'),
        implementationBinding(await store.links(designId))!.binding,
      ),
    /** 「已处理，继续工作」 on the page of the task. */
    resume: () => runtime.commands.resume(caseId),
    /** The completed verifications, newest first. */
    verifications: async () => everyVerification(await store.records(designId)),
  }
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

/** What the person settles in the design: two requirements with a check each, and one a person has to look at. */
function bookingWork(
  drafted: GraphDesignDocument,
  profileRef: { readonly id: string; readonly revision: number; readonly digest: string },
  manualCheck: boolean,
): GraphDesignDocument {
  const sourceIds = drafted.sources.map((source) => source.id)
  const expectation = (expected: string) => ({ sourceIds, expected, pending: '', inference: '' })
  const requirement = (
    id: string,
    label: string,
    description: string,
    obligationIds: string[],
  ) => ({
    id,
    revision: 1,
    kind: 'requirement' as const,
    label,
    description,
    sourceIds,
    obligationIds,
  })
  const check = (id: string, elementId: string, statement: string) => ({
    id,
    revision: 1,
    stage: 'candidate' as const,
    statement,
    elementIds: [elementId],
    concernIds: [],
    expectation: expectation(statement),
  })
  return {
    ...drafted,
    elements: [
      requirement('booking', '预约', '同一时段最多一笔', ['unique']),
      requirement('names', '界面名称', '界面用中文名称', [
        'chinese',
        ...(manualCheck ? ['wording'] : []),
      ]),
    ],
    obligations: [
      {
        ...check('unique', 'booking', '同一时段只有一笔预约成功'),
        verification: { kind: 'execution', profileRef, testRefs: [BOOKING_TEST] },
      },
      {
        ...check('chinese', 'names', '界面上的名称是中文'),
        verification: { kind: 'execution', profileRef, testRefs: [NAMES_TEST] },
      },
      ...(manualCheck
        ? [
            {
              ...check('wording', 'names', '名称读起来自然'),
              verification: {
                kind: 'manual' as const,
                instructions: '打开界面读一遍',
                owner: null,
                when: null,
              },
            },
          ]
        : []),
    ],
  }
}
