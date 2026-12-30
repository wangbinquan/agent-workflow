import { z } from 'zod'
import {
  canonicalJson,
  PLATFORM_WORKSPACE_DIR,
  repositoryMaterializationCommit,
  type RepositoryContentBaseline,
} from '@agent-workflow/shared'
import type {
  EmployeeReactionRoundQueryPort,
  WorkspaceFailureClass,
} from '@/modules/digital-employee/public/types'
import type {
  EmployeeCaseWorkspaceParticipant,
  RepositoryRef,
  WorkspaceRef,
} from '@/modules/source-control/public/types'
import { stableIdentityComponent } from '@/platform/contracts/gitRef'
import { graphDigest } from '../../domain/graph-development/model'
import { sha256Hex } from '@/platform/contracts/hash'
import { ValidationError } from '@/platform/errors/domainErrors'
import type { GraphVerificationWorkspace } from '../../application/graph-development/verification'
import { applicationSceneRoot, sceneLocation, sceneParent } from '../../application/sceneLocations'
import { sceneReady } from '../../application/sceneReady'
import {
  GRAPH_DESIGN_AUTHORING_RULES,
  graphToolResultSchema,
} from '../../application/graph-development/toolContracts'
import { GRAPH_DEFAULT_PLANNING_BUDGET } from '../../domain/graph-development/selectViews'
import type { GraphEmployeeContext } from '../../application/graph-development/employeeCodec'
import { GRAPH_VIEW_CAPABILITIES } from '../../domain/graph-development/viewCapabilities'
import type { GraphDesignArtifacts } from '../../application/ports/graphDesignArtifacts'
import type { GraphDesignStore, GraphStoredRecord } from '../../application/ports/graphDesignStore'
import type { GraphDesignCasePort } from '../../application/ports/graphDesignExecution'
import type { EvidenceArtifactPort } from '../../application/ports/evidenceArtifacts'
import type { AutomationWorkspaceEffectsFactory } from '../../application/ports/automationWorkspaceEffects'
import type { GraphDesignCommands } from '../../application/graph-development/designCommands'
import {
  GraphReactionPlanSchema,
  graphReactionMaterial,
  graphWork,
  type GraphReactionPlan,
} from '../../application/graph-development/reactionMaterial'
import {
  roundScenes,
  type GraphRoundStart,
  type GraphRoundStarts,
} from '../../application/graph-development/roundStarts'
import {
  evidenceUnreadable,
  type GraphVerificationRepairs,
} from '../../application/graph-development/verificationRepair'
import { businessTreeSnapshot, validateWorkspaceOutcome } from '../workspaceValidator'
import { snapshotProtectedRoots } from '../protectedSnapshot'
import {
  reviveProtectedRootSnapshot,
  serializeProtectedRootSnapshot,
  withoutProtectedPaths,
  type SerializedProtectedRootSnapshot,
} from '../../application/protectedSnapshot'
import { GIT_METADATA_SKIP_PREFIXES } from '../../domain/gitMetadataOwnership'
import { withAutomationWorkspaceEffects } from '../automationWorkspaceEffects'

export interface GraphWorkspaceState extends GraphVerificationWorkspace {
  readonly baselineRepoPath: RepositoryRef
  readonly baseline: RepositoryContentBaseline
  readonly targetBranch: string
  readonly remoteHeadSha: string | null
  readonly workspacePath: WorkspaceRef
}
/** What the first start of a round stores. Every later attempt of the round gets the same. */
interface Scene {
  readonly checkpointDigest: string
  readonly baselineSha?: string
  readonly protected: SerializedProtectedRootSnapshot
  readonly business: readonly (readonly [string, string])[]
  readonly projection: { readonly materials: Record<string, unknown> }
  readonly materialInstructions?: string
  readonly planJson: string
  readonly attemptJson: string
}
const inputFolder = (roundRef: string) =>
  `${PLATFORM_WORKSPACE_DIR}/inputs/graph/${stableIdentityComponent(roundRef)}`

export function createGraphEmployeeWorkspace(deps: {
  readonly appHome: string
  readonly factory: AutomationWorkspaceEffectsFactory
  readonly store: GraphDesignStore
  readonly artifacts: GraphDesignArtifacts
  readonly commands: GraphDesignCommands
  readonly rounds: EmployeeReactionRoundQueryPort
  readonly cases: Pick<GraphDesignCasePort, 'work'>
  readonly roundStart: GraphRoundStarts
  readonly repairs: Pick<GraphVerificationRepairs, 'start' | 'material'>
  readonly evidence: Pick<EvidenceArtifactPort, 'materializeBlob'>
  readonly sourceControl: EmployeeCaseWorkspaceParticipant
  readonly repositoryPreparation: {
    prepare(input: {
      repositoryId: string
    }): Promise<{ id: string; localPath: RepositoryRef; defaultBranch: string | null }>
  }
  readonly inputArtifacts: { copyBlobTo(blobRef: string, target: string): void | Promise<void> }
  readonly consumeResult: (input: { planJson: string; outputJson: string }) => Promise<void>
  readonly verificationProfiles: () => Promise<readonly unknown[]>
  /** After MR handoff, graph edits and verification share the care workspace's current head. */
  readonly continuationWorkspace?: (designId: string) => Promise<GraphWorkspaceState | null>
}) {
  const factory = deps.factory
  async function resolveBaseline(repositoryId: string, targetBranch: string | null) {
    const repository = await deps.repositoryPreparation.prepare({ repositoryId })
    const baseline = await deps.sourceControl.resolveBaseline({
      baselineRepoPath: repository.localPath,
      preferredBranch: targetBranch ?? repository.defaultBranch,
      sourceBranch: null,
      allowUnborn: true,
    })
    if (!baseline.contentBaseline) throw new Error('graph-repository-baseline-missing')
    return { repository, baseline }
  }
  async function state(designId: string): Promise<GraphWorkspaceState> {
    const continuation = await deps.continuationWorkspace?.(designId)
    if (continuation) return continuation
    const record = await deps.store.record(designId, 'workspace')
    if (!record || record.status !== 'ready') throw new Error('graph-workspace-not-ready')
    return JSON.parse(record.payloadJson) as GraphWorkspaceState
  }
  async function initialize(work: GraphEmployeeContext) {
    const existing = await deps.store.record(work.designId, 'workspace')
    if (existing?.status === 'ready') return await state(work.designId)
    const document = await deps.commands.document(work.designId)
    if (!document.repositoryBaseline) throw new Error('graph-repository-baseline-missing')
    const repository = await deps.repositoryPreparation.prepare({ repositoryId: work.repositoryId })
    const caseRoot = sceneLocation(
      factory,
      applicationSceneRoot(factory, deps.appHome),
      'graph-development',
      stableIdentityComponent(work.caseId),
    )
    const workspace = await deps.sourceControl.materialize({
      caseRoot,
      baselineRepoPath: repository.localPath,
      baselineSha: repositoryMaterializationCommit(document.repositoryBaseline),
    })
    const entries: NonNullable<GraphVerificationWorkspace['uploadPlan']>['entries'][number][] = []
    const value: GraphWorkspaceState = {
      baselineRepoPath: repository.localPath,
      baseline: document.repositoryBaseline,
      targetBranch: work.request.targetBranch ?? repository.defaultBranch ?? 'main',
      remoteHeadSha:
        document.repositoryBaseline.kind === 'commit'
          ? document.repositoryBaseline.commitSha
          : null,
      workspacePath: workspace.workspacePath,
    }
    await withAutomationWorkspaceEffects(factory, async (effects) => {
      const root = factory.resolve(
        workspace.workspacePath,
        PLATFORM_WORKSPACE_DIR,
        'inputs',
        'graph',
      )
      await effects.createDirectory(root, true)
      await effects.writeText(factory.resolve(root, 'request.md'), work.request.body ?? '')
      for (const upload of work.request.uploads) {
        // The request names the place of a temporary file as well, to the tools and on the page.
        const relative = upload.targetPath
        if (
          !relative ||
          relative.startsWith('/') ||
          relative.split(/[\\/]/).some((part) => part === '..' || part === '')
        )
          throw new Error('graph-upload-target-invalid')
        const target = factory.resolve(workspace.workspacePath, relative)
        if (upload.placement === 'repository') {
          const existing = await effects.exists(target)
          const same = existing && sha256Hex(await effects.readBytes(target)) === upload.sha256
          entries.push({
            targetPath: relative,
            contentPolicy: 'agent-editable',
            fileMode: 'regular',
            disposition: same ? 'already-present' : existing ? 'replace' : 'create',
            uploadSha256: upload.sha256,
          })
        }
        // Repository input files are explicit intake material, not speculative model output.
        await effects.createDirectory(factory.parent(target), true)
        await deps.inputArtifacts.copyBlobTo(
          upload.artifactRef.slice('employee-input:'.length),
          target,
        )
      }
    })
    const record = await deps.commands.beginRecord(work.designId, 'workspace', 'workspace', {
      baseline: document.repositoryBaseline,
      repositoryId: work.repositoryId,
    })
    const ready = { ...value, uploadPlan: { planDigest: graphDigest(entries), entries } }
    await deps.commands.finishRecord(record, 'ready', ready)
    return ready
  }
  /** A tool that works in a copy of the workspace gets only the folders it is given. A task that an earlier version began
   * has its temporary files below `inputs/graph`. */
  async function temporaryFileFolders(work: GraphEmployeeContext, workspacePath: WorkspaceRef) {
    const folders = new Set(
      work.request.uploads.flatMap(({ placement, targetPath }) =>
        placement === 'temporary' && targetPath
          ? [targetPath.split('/').slice(0, -1).join('/')]
          : [],
      ),
    )
    return await withAutomationWorkspaceEffects(factory, async (effects) => {
      const present: string[] = []
      for (const folder of folders)
        if (await effects.exists(factory.resolve(workspacePath, folder))) present.push(folder)
      return present
    })
  }
  const roots = (workspacePath: string) => ({
    'git-meta': factory.resolve(workspacePath, '.git'),
    evidence: factory.resolve(workspacePath, PLATFORM_WORKSPACE_DIR),
  })
  const skips = { 'git-meta': GIT_METADATA_SKIP_PREFIXES }
  const checkpointRoot = (workspacePath: WorkspaceRef, checkpoint: string) =>
    sceneLocation(
      factory,
      sceneParent(factory, sceneParent(factory, workspacePath)),
      'checkpoints',
      checkpoint,
    )
  const restore = (
    workspace: GraphWorkspaceState,
    start: Pick<GraphRoundStart, 'checkpoint' | 'checkpointDigest'>,
  ) =>
    deps.sourceControl.restore({
      caseRoot: sceneParent(factory, workspace.workspacePath),
      baselineRepoPath: workspace.baselineRepoPath,
      baselineSha: repositoryMaterializationCommit(workspace.baseline),
      checkpointRoot: checkpointRoot(workspace.workspacePath, start.checkpoint),
      expectedCheckpointDigest: start.checkpointDigest,
    })
  /** Every other round of a graph Case only reads the code. */
  const writes = (round: { readonly workItemRef: string }) =>
    round.workItemRef === 'implement-change'
  /** The rules every round of a graph Case is held to, whichever way it ended. */
  const judge = (
    workspacePath: WorkspaceRef,
    round: {
      readonly workItemRef: string
      readonly outcome: 'changed' | 'no-change'
      readonly business: Scene['business']
      readonly protected: SerializedProtectedRootSnapshot
      /** Below the platform's own folder: what the platform itself wrote after the round. */
      readonly platformPaths?: readonly string[]
    },
  ) =>
    validateWorkspaceOutcome(
      {
        workspacePath,
        preProtected: withoutProtectedPaths(
          reviveProtectedRootSnapshot(round.protected),
          'evidence',
          round.platformPaths ?? [],
        ),
        protectedRoots: roots(workspacePath),
        protectedSkipPrefixesByRoot: { ...skips, evidence: round.platformPaths ?? [] },
        preBusinessTree: new Map(round.business),
        outcome: round.outcome,
        workspaceMode: writes(round) ? 'edit-business-files' : 'read-only',
        writablePrefixes: [],
        preservePaths: [],
        editablePaths: [],
        budget: { maxChangedFiles: 10_000, maxTotalBytes: 128 * 1024 * 1024 },
      },
      factory,
    )
  /** Whether a round started on the commit the workspace is based on now: a copy of another one would undo what came in
   * between. Scenes of earlier versions do not name it; until the handoff there is only one. */
  function onSameCommit(
    records: readonly GraphStoredRecord[],
    workspace: GraphWorkspaceState,
    start: GraphRoundStart,
  ) {
    const first = JSON.parse(
      records.find((row) => row.id === 'workspace')!.payloadJson,
    ) as GraphWorkspaceState
    return (
      (start.baselineSha ?? repositoryMaterializationCommit(first.baseline)) ===
      repositoryMaterializationCommit(workspace.baseline)
    )
  }
  /** False when there is no copy of the workspace to go back to. */
  async function goBackTo(
    records: readonly GraphStoredRecord[],
    workspace: GraphWorkspaceState,
    start: GraphRoundStart,
  ): Promise<boolean> {
    if (!onSameCommit(records, workspace, start)) return false
    const kept = await withAutomationWorkspaceEffects(factory, (effects) =>
      effects.exists(checkpointRoot(workspace.workspacePath, start.checkpoint)),
    )
    if (kept) await restore(workspace, start)
    return kept
  }
  /** A round that crashed, timed out or was refused can leave symbolic links, or files where it may not write. No later
   * round could keep a copy of such a workspace, so everything that round changed goes. The answer is what the workspace
   * was put back to, null when it stays as it is. */
  async function clearForbidden(
    next: { readonly caseId: string; readonly roundRef: string },
    records: readonly GraphStoredRecord[],
    currentWorkspace: () => GraphWorkspaceState | Promise<GraphWorkspaceState>,
  ): Promise<GraphRoundStart | null> {
    const { rounds } = await deps.cases.work(next.caseId)
    const since = [next.roundRef]
    // Newest first. The last round that started is the only one whose leavings nobody has looked at.
    for (const round of rounds.slice(rounds.findIndex(({ id }) => id === next.roundRef) + 1)) {
      const start = await deps.roundStart(records, round.id)
      if (!start) {
        since.push(round.id)
        continue
      }
      if (round.state === 'completed') return null
      const workspace = await currentWorkspace()
      if (start.protected) {
        const checked = await judge(workspace.workspacePath, {
          workItemRef: round.workItemRef,
          outcome: 'changed',
          business: start.business,
          protected: start.protected,
          platformPaths: [
            'pipeline',
            'inputs/requirements',
            ...since.map((id) => inputFolder(id).slice(PLATFORM_WORKSPACE_DIR.length + 1)),
          ],
        })
        if (checked.ok || checked.kind !== 'boundary') return null
        // These two only refuse the result of that round; the next one can start with what it left.
        if (writes(round) && ['hardlink-created', 'budget-exceeded'].includes(checked.code))
          return null
      } else {
        // A care round wrote under rules of its own; a link stops the next round whoever left it.
        const tree = await businessTreeSnapshot(workspace.workspacePath, factory)
        if (![...tree.values()].some((signature) => signature.startsWith('l:'))) return null
      }
      return (await goBackTo(records, workspace, start)) ? start : null
    }
    return null
  }
  /** The first start of a round: the workspace is put in order, the input written, and both are kept. */
  async function begin(
    input: { readonly planJson: string; readonly attemptJson: string },
    plan: GraphReactionPlan,
    material: Awaited<ReturnType<typeof graphReactionMaterial>>,
    workspace: GraphWorkspaceState,
    records: readonly GraphStoredRecord[],
  ): Promise<Scene> {
    const { designId } = material.work
    const order = material.implementation
    if (order?.continued) await deps.commands.assertImplementationApproved(designId, order)
    const materialDirectory = inputFolder(plan.roundRef)
    const roundPath = factory.resolve(workspace.workspacePath, materialDirectory)
    const repair = order?.repair && {
      ...order.repair,
      ...(await deps.repairs.start(designId, { ...order.repair, roundRef: plan.roundRef })),
    }
    // Going on keeps what the stopped round left; a repair starts from the candidate that failed.
    const startedOn =
      repair?.unfinished &&
      !order?.continued &&
      (await goBackTo(records, workspace, repair.unfinished))
        ? repair.unfinished
        : await clearForbidden(
            { caseId: plan.caseRef.id, roundRef: plan.roundRef },
            records,
            () => workspace,
          )
    const failure = repair
      ? await deps.repairs.material(designId, {
          verificationId: repair.verificationId,
          directory: materialDirectory,
          superseded: repair.superseded,
          workspaceChanged:
            repair.workspaceChanged ||
            (repair.unfinished !== null && startedOn?.checkpoint !== repair.unfinished.checkpoint),
        })
      : null
    await withAutomationWorkspaceEffects(factory, async (effects) => {
      await effects.createDirectory(roundPath, true)
      await effects.writeText(
        factory.resolve(roundPath, 'design.json'),
        canonicalJson(material.document),
      )
      const inFolder = async (path: string) => {
        const target = factory.resolve(roundPath, path)
        await effects.createDirectory(factory.parent(target), true)
        return target
      }
      for (const file of material.basis?.basis.files ?? [])
        await effects.writeText(await inFolder(file.path), file.content)
      for (const file of failure?.texts ?? [])
        await effects.writeText(await inFolder(`verification/${file.path}`), file.content)
      for (const file of failure?.blobs ?? [])
        if (
          !(await deps.evidence.materializeBlob(
            file.ref,
            await inFolder(`verification/${file.path}`),
          ))
        )
          throw evidenceUnreadable()
    })
    const projection = {
      materials: {
        document: material.document,
        request: material.request,
        capabilityCatalog: GRAPH_VIEW_CAPABILITIES,
        authoringRules: GRAPH_DESIGN_AUTHORING_RULES,
        planningBudget: GRAPH_DEFAULT_PLANNING_BUDGET,
        verificationProfiles: await deps.verificationProfiles(),
        basis: material.basis?.basis ?? null,
        // Workflow nodes run in their selected workspace; paths in the contract
        // must survive materialization into a different local or hosted root.
        materialDirectory,
        reviewDocumentPath: material.basis ? `${materialDirectory}/implementation.md` : null,
        ...(failure ? { verificationFailure: failure.index } : {}),
      },
    }
    return {
      ...(await deps.sourceControl.checkpoint({
        workspacePath: workspace.workspacePath,
        checkpointRoot: checkpointRoot(
          workspace.workspacePath,
          stableIdentityComponent(plan.roundRef),
        ),
      })),
      baselineSha: repositoryMaterializationCommit(workspace.baseline),
      protected: serializeProtectedRootSnapshot(
        await snapshotProtectedRoots(
          roots(workspace.workspacePath),
          { skipPrefixesByRoot: skips },
          factory,
        ),
      ),
      business: [...(await businessTreeSnapshot(workspace.workspacePath, factory))],
      projection,
      ...(failure ? { materialInstructions: failure.instructions } : {}),
      planJson: input.planJson,
      attemptJson: input.attemptJson,
    }
  }
  return {
    state,
    initialize,
    /** For a step that looks into the workspace; whoever only asks what it is based on takes `state`. */
    async open(designId: string): Promise<GraphWorkspaceState> {
      const workspace = await state(designId)
      await sceneReady(factory, deps.sourceControl, workspace.workspacePath)
      return workspace
    },
    resolveBaseline,
    /** For the rounds of the merge request care: another adapter prepares them, in the same workspace. */
    async clearForbidden(
      designId: string,
      next: { readonly caseId: string; readonly roundRef: string },
    ): Promise<void> {
      await clearForbidden(next, await deps.store.records(designId), () => state(designId))
    },
    async prepare(input: { planJson: string; attemptJson: string }) {
      const plan = GraphReactionPlanSchema.parse(JSON.parse(input.planJson))
      const material = await graphReactionMaterial(plan, deps)
      const workspace = await initialize(material.work)
      await sceneReady(factory, deps.sourceControl, workspace.workspacePath)
      const attempt = z
        .object({ ordinal: z.number(), mode: z.string() })
        .passthrough()
        .parse(JSON.parse(input.attemptJson))
      const records = await deps.store.records(material.work.designId)
      const stored = (row: GraphStoredRecord | undefined) =>
        row && (JSON.parse(row.payloadJson) as Scene)
      const first = stored(roundScenes(records, plan.roundRef)[0])
      const checkpoint = stableIdentityComponent(plan.roundRef)
      if (attempt.mode === 'fresh-scene') {
        if (!first) throw new Error('graph-workspace-checkpoint-missing')
        await restore(workspace, { checkpoint, checkpointDigest: first.checkpointDigest })
      }
      const recordId = `scene:${plan.roundRef}:${attempt.ordinal}`
      const before = stored(records.find((row) => row.id === recordId))
      const scene =
        before ??
        (first
          ? { ...first, attemptJson: input.attemptJson }
          : await begin(input, plan, material, workspace, records))
      if (!before)
        await deps.store.insertRecord({
          designId: material.work.designId,
          id: recordId,
          kind: 'scene',
          requestDigest: graphDigest(input),
          status: 'prepared',
          version: 1,
          payloadJson: canonicalJson(scene),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
      return {
        kind: 'repository' as const,
        workspacePath: workspace.workspacePath,
        baselineSha: repositoryMaterializationCommit(workspace.baseline),
        platformInputPaths: [
          `${PLATFORM_WORKSPACE_DIR}/inputs/graph`,
          ...(await temporaryFileFolders(material.work, workspace.workspacePath)),
        ],
        contractProjectionJson: canonicalJson(scene.projection),
        ...(scene.materialInstructions ? { materialInstructions: scene.materialInstructions } : {}),
      }
    },
    async validate(input: { roundRef: string; taskStatus: string; outputJson: string | null }) {
      const frozen = await deps.rounds.frozenPlan(input.roundRef)
      if (!frozen)
        return {
          ok: false as const,
          errorClass: 'infrastructure' as WorkspaceFailureClass,
          errorCode: 'graph-plan-missing',
          errorDetail: input.roundRef,
        }
      const plan = GraphReactionPlanSchema.parse(JSON.parse(frozen.planJson))
      const work = graphWork(plan),
        workspace = await state(work.designId)
      const records = await deps.store.records(work.designId)
      const scene = roundScenes(records, input.roundRef).at(-1)
      if (!scene || !input.outputJson)
        return {
          ok: false as const,
          errorClass: 'infrastructure' as WorkspaceFailureClass,
          errorCode: 'graph-scene-output-missing',
          errorDetail: input.roundRef,
        }
      const snapshot = JSON.parse(scene.payloadJson) as Scene
      let parsed: unknown
      try {
        parsed = JSON.parse(input.outputJson)
      } catch {
        return {
          ok: false as const,
          errorClass: 'semantic' as WorkspaceFailureClass,
          errorCode: 'graph-output-invalid',
          errorDetail: 'Expected business JSON',
        }
      }
      const result = graphToolResultSchema(
        plan.workItemRef,
        plan.employeeTypeRef.revision >= 4 ? 2 : 1,
      ).safeParse(parsed)
      if (!result.success)
        return {
          ok: false as const,
          errorClass: 'semantic' as WorkspaceFailureClass,
          errorCode: 'graph-output-invalid',
          errorDetail: result.error.message.slice(0, 4000),
        }
      const writing = writes(plan)
      // What an earlier round wrote is still there, also when it stopped before its report; nothing may be left to change.
      const followsAnother =
        writing &&
        (await deps.cases.work(plan.caseRef.id)).rounds.some(
          (round) =>
            writes(round) &&
            round.id !== input.roundRef &&
            roundScenes(records, round.id).length > 0,
        )
      const preBusinessTree = new Map(snapshot.business)
      const currentBusiness = followsAnother
        ? await businessTreeSnapshot(workspace.workspacePath, factory)
        : null
      const unchanged =
        currentBusiness !== null &&
        currentBusiness.size === preBusinessTree.size &&
        [...preBusinessTree].every(([path, signature]) => currentBusiness.get(path) === signature)
      const checked = await judge(workspace.workspacePath, {
        workItemRef: plan.workItemRef,
        outcome: writing && !unchanged ? 'changed' : 'no-change',
        business: snapshot.business,
        protected: snapshot.protected,
      })
      if (!checked.ok)
        return {
          ok: false as const,
          errorClass: checked.kind as WorkspaceFailureClass,
          errorCode: `graph-workspace-${checked.code}`,
          errorDetail: checked.detail,
        }
      try {
        await deps.consumeResult({ planJson: frozen.planJson, outputJson: input.outputJson })
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error
        return {
          ok: false as const,
          errorClass: 'semantic' as WorkspaceFailureClass,
          errorCode: error.code,
          errorDetail: error.message.slice(0, 4000),
        }
      }
      return { ok: true as const }
    },
  }
}
