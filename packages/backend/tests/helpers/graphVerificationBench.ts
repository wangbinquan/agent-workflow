// Verifications of a graph design without a repository and without a process (RFC-748): a test says which files the
// candidate has and what every step answers. The design and its approval, the records, the stored evidence, the list of
// failures, the states of a repair and the requests are the product's own.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  canonicalJson,
  type GraphDesignDocument,
  type GraphVerificationRepair,
} from '@agent-workflow/shared'
import { createGraphDesignCommands } from '@/modules/development-automation/application/graph-development/designCommands'
import { createGraphDesignQueries } from '@/modules/development-automation/application/graph-development/designQueries'
import { createGraphEvidenceAcceptance } from '@/modules/development-automation/application/graph-development/evidenceAcceptance'
import { createGraphRoundStarts } from '@/modules/development-automation/application/graph-development/roundStarts'
import { createGraphVerification } from '@/modules/development-automation/application/graph-development/verification'
import { everyVerification } from '@/modules/development-automation/application/graph-development/verificationRecords'
import { createGraphVerificationRepairs } from '@/modules/development-automation/application/graph-development/verificationRepair'
import type {
  GraphCaseWork,
  GraphReviewReceipt,
} from '@/modules/development-automation/application/ports/graphDesignExecution'
import type { VerificationCommandEffectsFactory } from '@/modules/development-automation/application/ports/verificationCommandEffects'
import {
  verificationProfileContentDigest,
  type VerificationProfileContent,
} from '@/modules/development-automation/domain/verificationProfile'
import { createVerificationProfilePersistence } from '@/modules/development-automation/infrastructure/configResourceStore'
import { EvidenceStore } from '@/modules/development-automation/infrastructure/local/fileEvidenceStore'
import type { ChangeCandidateParticipant } from '@/modules/source-control/public/types'
import { sha1Hex, sha256Hex } from '@/platform/contracts/hash'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { graphFixture } from './graphDesign'
import type { ImplementationResult } from './graphEmployeeJourney'
import { repoRef, wsRef } from './workspaceRefs'

export const DESIGN = 'design-a'
export const BOOKING_TEST = 'test/booking.test.js#booking-test'

type Derived = Awaited<ReturnType<ChangeCandidateParticipant['derive']>>
type Refusal = Omit<Extract<Derived, { ok: false }>, 'ok'>
type Changed = Extract<Derived, { ok: true }>['receipt']['changed']
type Content = string | Uint8Array
type Step = VerificationProfileContent['steps'][number]
/** What one step of a profile leaves. Without an answer a step passes and says nothing. */
export interface StepAnswer {
  /** Null: the program is there and cannot be started. */
  readonly exitCode?: number | null
  readonly timedOut?: boolean
  readonly output?: Content
  /** By their path in the candidate. */
  readonly reports?: Readonly<Record<string, Content>>
}

export const checkStep = (stepId: string, programRef = `repo:checks/${stepId}.js`): Step => ({
  stepId,
  programRef,
  argsRef: null,
  timeoutMs: 60_000,
  networkProfileRef: 'default',
  successExitCodes: [0],
  evidenceSelectors: [
    { kind: 'stdout-tail', value: 4_000 },
    { kind: 'file-glob', value: 'reports/**' },
  ],
})
export const profileOf = (...steps: Step[]): VerificationProfileContent => ({
  schemaVersion: 1,
  steps,
  stopPolicy: 'first-failure',
  maxParallel: 1,
})

/** A report that names what the design of this bench asks for. */
export function bookingReport(change: Partial<ImplementationResult> = {}): ImplementationResult {
  return {
    traceProposals: [
      {
        elementId: 'booking',
        obligationId: 'unique',
        path: 'src/booking.js',
        symbol: 'reserve',
        testRef: BOOKING_TEST,
        reason: '预约规则',
      },
    ],
    testRefs: [BOOKING_TEST],
    limitations: [],
    deliveryContent: { commitMessage: 'feat: 预约', title: '预约', description: '最多一笔' },
    ...change,
  }
}

type ProfileRef = { readonly id: string; readonly revision: number; readonly digest: string }
export interface BenchOptions {
  readonly version?: 1 | 2
  /** By name; the design refers to them through the references it is given. */
  readonly profiles?: Readonly<Record<string, VerificationProfileContent>>
  readonly design?: (
    document: GraphDesignDocument,
    profiles: Readonly<Record<string, ProfileRef>>,
  ) => void
}

export type GraphVerificationBench = Awaited<ReturnType<typeof graphVerificationBench>>

/** An approved design with one check that the profile `checks` answers. The Case waits for the person. */
export async function graphVerificationBench(
  db: PersistenceDb,
  /** An empty folder. */
  root: string,
  options: BenchOptions = {},
) {
  const f = await graphFixture(db, undefined, options.version ?? 1)
  const evidence = new EvidenceStore(join(root, 'evidence'))
  let time = Date.now()
  /** Every stamp is later than the one before, however fast the test runs. */
  const clock = () => ++time

  // ------------------------------------------------------------------ what the test decides
  const world = {
    files: {
      'src/booking.js': 'export const reserve = () => null\n',
      'test/booking.test.js': '// booking-test\n',
    } as Record<string, string>,
    changed: { added: [], modified: ['src/booking.js'], deleted: [] } as Changed,
    /** Why the workspace gives no candidate. */
    refusal: null as Refusal | null,
    /** By step. */
    answers: {} as Record<string, StepAnswer>,
    missing: new Set<string>(),
    environment: 'environment-1' as string | null,
    /** What the program of a behaviour check observes. */
    behavior: {} as unknown,
  }
  /** What the workspace is based on; once published, the merge request says it. */
  const head = { baselineSha: 'a'.repeat(40), published: false }
  let kept = 0
  async function keep(content: Content) {
    const file = join(root, `kept-${++kept}`)
    writeFileSync(file, content)
    return await evidence.putBlobFromFile(file)
  }
  const treeOid = () => sha1Hex(canonicalJson(world.files))
  const candidates: Parameters<typeof createGraphVerification>[0]['candidates'] = {
    async derive(input) {
      if (world.refusal) return { ok: false, ...world.refusal }
      const receipt = {
        baselineSnapshotRef: `git:${input.baselineSha}`,
        treeOid: treeOid(),
        changed: world.changed,
        excludePolicyDigest: input.excludePolicyDigest,
        agentOutcomeRef: input.agentOutcomeRef,
        uploadLineage: null,
      }
      return {
        ok: true,
        receipt: { ...receipt, candidateRef: sha256Hex(canonicalJson(receipt)) },
      }
    },
    async stage() {
      return {
        ok: true,
        ws: wsRef('/candidate'),
        treeOid: treeOid(),
        cleanup: async () => undefined,
      }
    },
    async commit(): Promise<never> {
      throw new Error('nothing is delivered here')
    },
    async push(): Promise<never> {
      throw new Error('nothing is delivered here')
    },
  }
  const content = {
    bind: () => ({
      readRevision: async ({ paths }: { readonly paths: readonly string[] }) =>
        new Map(
          paths.map((path): [string, unknown] => {
            const text = world.files[path]
            return [
              path,
              text === undefined
                ? { kind: 'absent' }
                : { kind: 'text', content: text, size: text.length },
            ]
          }),
        ),
    }),
  } as unknown as Parameters<typeof createGraphVerification>[0]['content']
  const effects: VerificationCommandEffectsFactory = {
    // A deployment that cannot describe its machines has no such member.
    get environment() {
      const digest = world.environment
      return digest === null
        ? undefined
        : async () => ({ digest: sha256Hex(digest), description: digest })
    },
    create() {
      let running = ''
      return {
        invokeBehavior: async () => ({
          exitCode: 0,
          timedOut: false,
          outputJson: JSON.stringify(world.behavior),
          error: '',
        }),
        resolveProgram: ({ programRef }) => (world.missing.has(programRef) ? null : {}),
        async execute({ step }) {
          running = step.stepId
          const { exitCode = 0, timedOut = false, output } = world.answers[running] ?? {}
          return {
            exitCode,
            timedOut,
            outputTailRef: output === undefined ? null : (await keep(output)).sha256,
          }
        },
        collectFiles: async ({ pattern }) =>
          await Promise.all(
            Object.entries(world.answers[running]?.reports ?? {}).map(async ([path, report]) => ({
              selector: `file-glob:${pattern}`,
              path,
              ...(await keep(report)),
            })),
          ),
      }
    },
  }

  // ------------------------------------------------------------------ the product
  const profiles = createVerificationProfilePersistence(db)
  const repairs = createGraphVerificationRepairs({
    artifacts: f.artifacts,
    profiles,
    store: f.store,
    commands: f.commands,
    cases: f.cases,
    evidence,
    roundStart: createGraphRoundStarts({ roundState: async () => null }),
    continuationHead: async () => (head.published ? { ...head } : null),
    workspaceState: async () => ({
      baseline: { kind: 'commit', commitSha: head.baselineSha, treeOid: 'b'.repeat(40) },
    }),
    now: () => time,
  })
  const commands = createGraphDesignCommands({ ...f, now: clock, repairs })
  const queries = createGraphDesignQueries({ ...f, commands })
  const workspace = {
    workspacePath: wsRef('/workspace'),
    baselineRepoPath: repoRef('/repository'),
    baseline: (await f.commands.document(DESIGN)).repositoryBaseline!,
  }
  const dependencies = {
    store: f.store,
    artifacts: f.artifacts,
    commands,
    candidates,
    content,
    profiles,
    verification: effects,
    evidence,
  }
  const verification = createGraphVerification(dependencies)
  const acceptance = createGraphEvidenceAcceptance({
    ...dependencies,
    queries,
    cases: f.cases,
    continuationWorkspace: async () => null,
    workspaceState: async () => workspace,
    repairs,
  })

  // ------------------------------------------------------------------ the approved design
  const refs: Record<string, ProfileRef> = {}
  for (const [name, profile] of Object.entries(
    options.profiles ?? { checks: profileOf(checkStep('unit'), checkStep('lint')) },
  )) {
    const digest = verificationProfileContentDigest(profile)
    const contentJson = JSON.stringify(profile)
    refs[name] = { id: `profile-${name}`, revision: 1, digest }
    await profiles.create({
      id: refs[name].id,
      name,
      draftJson: contentJson,
      ownerUserId: null,
      now: 1,
      extra: {},
    })
    await profiles.publishRevision({
      resourceId: refs[name].id,
      revision: 1,
      contentJson,
      contentDigest: digest,
      publishedAt: 2,
      publishedBy: null,
    })
  }
  async function change(edit: (document: GraphDesignDocument) => void) {
    const document = await commands.document(DESIGN)
    const { revision } = document
    edit(document)
    await commands.change(
      DESIGN,
      {
        requestId: `change-${revision}`,
        expectedRevision: revision,
        document,
        ...(document.schemaVersion === 2
          ? { confirmIds: document.obligations.map((obligation) => obligation.id) }
          : {}),
      },
      'owner',
    )
  }
  await change((document) => {
    document.obligations.find((obligation) => obligation.id === 'unique')!.verification = {
      kind: 'execution',
      profileRef: Object.values(refs)[0]!,
      testRefs: [BOOKING_TEST],
    }
    options.design?.(document, refs)
  })
  async function approve() {
    const document = await commands.document(DESIGN)
    const { basis } = await commands.preview(DESIGN, {
      requestId: `basis-${document.revision}`,
      expectedRevision: document.revision,
      includedElementIds: document.elements
        .filter((element) => element.kind === 'requirement')
        .map((element) => element.id),
    })
    const receipt: GraphReviewReceipt = {
      id: `receipt-${document.revision}`,
      caseId: document.caseId,
      taskId: 'review-task',
      nodeRunId: 'review',
      basisDigest: basis.digest,
      decision: 'approved',
      reason: '同意',
      decidedAt: clock(),
    }
    f.setReview(receipt)
    await commands.recordReview(DESIGN, receipt)
    return { basis, receipt }
  }
  const approved = await approve()

  // ------------------------------------------------------------------ what the Case does
  type Round = GraphCaseWork['rounds'][number]
  function ran(workItemRef: string, id: string, state: Round['state'] = 'completed'): Round {
    const round = { id, workItemRef, state, createdAt: clock() }
    // Newest first, as the Case tells them.
    f.caseWork.rounds = [round, ...f.caseWork.rounds]
    return round
  }
  let requested = 0
  return {
    ...f,
    commands,
    queries,
    profiles,
    evidence,
    verification,
    repairs,
    acceptance,
    dependencies,
    workspace,
    world,
    head,
    approved,
    clock,
    keep,
    change,
    approve,
    ran,
    /** A tool finished an implementation round with this report. */
    async implement(
      round: string,
      result: ImplementationResult = bookingReport(),
      repair?: { readonly verificationId: string },
      { basis } = approved,
    ) {
      ran('implement-change', round)
      await f.store.insertLink({
        designId: DESIGN,
        id: `implementation:${round}`,
        kind: 'execution',
        createdAt: clock(),
        payloadJson: canonicalJson({
          kind: 'implementation',
          roundRef: round,
          basisId: basis.id,
          basisDigest: basis.digest,
          result,
          requestId: `request-of-${round}`,
          ...(repair ? { repair } : {}),
        }),
      })
    },
    /** The platform verifies the candidate as it is; the Case then rests as the result says. */
    async verify(round: string, input: Partial<Parameters<typeof verification.run>[0]> = {}) {
      ran(input.startedBy ?? 'verify-change', round)
      const result = await verification.run({
        designId: DESIGN,
        roundRef: round,
        workspace,
        ...input,
      })
      Object.assign(f.host, { state: result.passed ? 'active' : 'blocked' })
      return result
    },
    /** The stored verifications, newest first. */
    verifications: async () => everyVerification(await f.store.records(DESIGN)),
    /** What the page shows about a repair. */
    repair: async (): Promise<GraphVerificationRepair | null> => await repairs.state(DESIGN),
    /** The body of a request to repair, as the page sends it. */
    repairRequest: (verificationId: string, change: Record<string, unknown> = {}) => ({
      requestId: `repair-${++requested}`,
      basisId: approved.basis.id,
      reviewReceiptId: approved.receipt.id,
      repair: { verificationId },
      ...change,
    }),
    accept: (
      obligationId: string,
      result: 'passed' | 'failed' | 'inconclusive',
      comment: string,
      actorUserId = 'person-a',
    ) =>
      acceptance.accept(
        DESIGN,
        {
          requestId: `acceptance-${++requested}`,
          basisId: approved.basis.id,
          candidateTreeOid: treeOid(),
          obligationIds: [obligationId],
          result,
          comment,
        },
        actorUserId,
      ),
  }
}
