import { z } from 'zod'
import { utf16MaxLength } from '@agent-workflow/shared'
import { toInputJsonSchema } from '@/platform/operations/zodJsonSchema'
import {
  canonicalJson,
  cleanTextValues,
  GraphDesignActionRequestSchema,
  GraphDesignDocumentV1Schema,
  GraphViewProposalSchema,
  type GraphDesignActionRequest,
  type GraphProposal,
} from '@agent-workflow/shared'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import {
  applicationWorkAbortCause,
  type ApplicationWork,
} from '@/platform/contracts/applicationWork'
import { withGivenConfirmations } from '../../domain/graph-development/arrangements'
import {
  graphContentRefs,
  graphDigest,
  invalidateGraphViews,
} from '../../domain/graph-development/model'
import { GRAPH_VIEW_CAPABILITIES } from '../../domain/graph-development/viewCapabilities'
import {
  GRAPH_DEFAULT_PLANNING_BUDGET,
  selectGraphViews,
  materializeGraphViewPlan,
  type GraphPlanningBudget,
} from '../../domain/graph-development/selectViews'
import type { GraphDesignCommands } from './designCommands'
import type { GraphDesignAssistPort } from '../ports/graphDesignAssist'
import type { GraphDesignStore, GraphStoredRecord } from '../ports/graphDesignStore'
import {
  GRAPH_DESIGN_AUTHORING_RULES,
  graphAgentDocumentV2Schema,
  graphAgentWatchSchema,
} from './toolContracts'
import type { GraphDesignArtifacts } from '../ports/graphDesignArtifacts'
import { readAcceptedGraphViewPlan } from './viewPlanningHistory'
import {
  graphPlanningScope,
  mergeGraphPlanningDocument,
} from '../../domain/graph-development/localPlanningScope'

const watchForAgent = z.object(graphAgentWatchSchema.shape)
export const GraphAssistOutputSchema = z
  .object({
    document: z.discriminatedUnion('schemaVersion', [
      GraphDesignDocumentV1Schema,
      graphAgentDocumentV2Schema,
    ]),
    candidates: z.array(GraphViewProposalSchema).max(80),
    explanation: z.string().min(1).check(utf16MaxLength(20_000)),
  })
  .strict()

/** Generation sees the same limits and reference rules that selection will enforce. */
export function graphDesignAssistPrompt(request: Parameters<GraphDesignAssistPort['generate']>[0]) {
  return canonicalJson({
    request: request.request,
    document: request.document,
    readSet: request.readSet,
    catalog: JSON.parse(request.capabilityCatalogJson),
    planningBudget: request.planningBudget,
    authoringRules: GRAPH_DESIGN_AUTHORING_RULES,
    outputSchema: toInputJsonSchema(
      GraphAssistOutputSchema.extend({
        document:
          request.document.schemaVersion === 2
            ? graphAgentDocumentV2Schema
            : GraphDesignDocumentV1Schema,
      }),
    ),
    instructions:
      'Generate alternatives according to the request; preserve pinned views and original human source records. Return a proposal only. An anchored local action receives only its dependency-closed scope. Do not invent unseen existing identities or change the global title/goals in a local action. For update-view, return a refreshed candidate with the exact target view ID; a valid candidate may refresh that stale pinned view while keeping it pinned. For other selected-element or selected-path actions, an anchor view ID is only a locator and does not expand the supplied scope.',
  })
}

/** RFC-713: the application work admission's kind for one design-assist generation. */
export const GRAPH_DESIGN_ASSIST_WORK_KIND = 'design-assist'

/** RFC-713: what an action the admission stopped or refused records (it stays retryable as `interrupted`). */
const ADMISSION_STOPPED =
  'the application stopped admitting work (a database provider switch or shutdown)'

export function createGraphViewPlanning(deps: {
  readonly commands: GraphDesignCommands
  readonly store: GraphDesignStore
  readonly artifacts?: GraphDesignArtifacts
  readonly assist: GraphDesignAssistPort
  /**
   * RFC-713: the application's work admission. A generation runs as its abortable work: a provider switch's freeze
   * aborts it and records the action `interrupted` (retryable, as a restart would) instead of `canceled`; a refused
   * launch records it `interrupted` inside the request.
   */
  readonly work: ApplicationWork
  readonly budget?: GraphPlanningBudget
  readonly now?: () => number
  readonly changed?: (caseId: string) => void
}) {
  const now = deps.now ?? Date.now
  const budget = deps.budget ?? GRAPH_DEFAULT_PLANNING_BUDGET
  const active = new Map<string, { controller: AbortController; promise: Promise<void> }>()
  const keyOf = (id: string, requestId: string) => `${id}\0${requestId}`
  async function update(record: GraphStoredRecord, status: string, payload: unknown) {
    const current = await deps.store.record(record.designId, record.id)
    if (current?.status !== 'running' || current.version !== record.version) return
    await deps.commands.finishRecord(current, status, payload)
  }
  return {
    /** Called once in the existing startup program, never a recurring retry queue. */
    async recoverInterrupted() {
      await deps.store.interruptRunningActions(now())
    },
    async start(id: string, raw: GraphDesignActionRequest) {
      const request = GraphDesignActionRequestSchema.parse(raw)
      const record = await deps.commands.beginRecord(
        id,
        `action:${request.requestId}`,
        'action',
        request,
      )
      if (record.status !== 'requested') return record
      const document = await deps.commands.document(id)
      if (document.revision !== request.expectedRevision)
        throw new ConflictError('graph-design-revision-conflict', `当前版本为 ${document.revision}`)
      const ids = new Set(graphContentRefs(document).map((ref) => ref.id))
      if (
        request.anchor &&
        [
          ...request.anchor.elementIds,
          ...request.anchor.relationIds,
          ...(request.anchor.viewId ? [request.anchor.viewId] : []),
        ].some((ref) => !ids.has(ref))
      )
        throw new ValidationError('graph-action-anchor-missing', '所选元素已变化，请重新定位')
      const existingProposal = await deps.store.record(id, `proposal:action:${request.requestId}`)
      if (existingProposal)
        return await deps.commands.finishRecord(record, 'completed', {
          request,
          proposalId: `action:${request.requestId}`,
          proposalStatus: existingProposal.status,
        })
      const controller = new AbortController()
      const scope = graphPlanningScope(document, request)
      const previousPlan = await readAcceptedGraphViewPlan({ ...deps, document: scope.document })
      const running = await deps.commands.finishRecord(record, 'running', {
        request,
        readSet: scope.readSet,
      })
      const key = keyOf(id, request.requestId)
      const generateProposal = async (admission: AbortSignal): Promise<void> => {
        // RFC-713: the admission's abort stops the generation; its reason tells it from a user's cancel.
        const stop = (): void => controller.abort(admission.reason)
        if (admission.aborted) stop()
        else admission.addEventListener('abort', stop, { once: true })
        try {
          const readSet = scope.readSet
          // Let the agent read the original watch contract. Keep the captured
          // values on the server, including for a dependency-closed local plan.
          const watches = scope.document.decisionWatches
          const authored = watches?.map((watch) => watchForAgent.parse(watch))
          const result = await deps.assist.generate({
            caseId: document.caseId,
            request,
            document: authored ? { ...scope.document, decisionWatches: authored } : scope.document,
            readSet,
            capabilityCatalogJson: canonicalJson(GRAPH_VIEW_CAPABILITIES),
            planningBudget: budget,
            signal: controller.signal,
          })
          // A cancel already settled the record; an admission stop records `interrupted` below.
          if (controller.signal.aborted) throw new Error('graph-assist-aborted')
          const current = await deps.store.record(id, running.id)
          if (current?.status !== 'running' || current.version !== running.version) return
          // RFC-746 D: what a model wrote is kept as it can be stored.
          const output = GraphAssistOutputSchema.parse(
            cleanTextValues(JSON.parse(result.outputJson) as unknown),
          )
          if (output.document.id !== id || output.document.caseId !== document.caseId)
            throw new Error('graph-assist-identity-mismatch')
          if (
            graphDigest(output.document.repositoryBaseline) !==
              graphDigest(document.repositoryBaseline) ||
            output.document.repositoryId !== document.repositoryId
          )
            throw new Error('graph-assist-repository-change')
          if (output.document.schemaVersion === 2) {
            if (
              output.document.decisionWatches &&
              graphDigest(output.document.decisionWatches) !== graphDigest(authored ?? [])
            )
              throw new Error('graph-assist-decision-watch-change')
            if (watches) output.document.decisionWatches = watches
          }
          const written = {
            ...output.document,
            obligations: withGivenConfirmations(output.document.obligations, scope.document),
          }
          const planningDocument = { ...written, views: scope.document.views }
          invalidateGraphViews(scope.document, planningDocument)
          const plan = selectGraphViews(planningDocument, output.candidates, budget, previousPlan, {
            ...(request.action === 'update-view' && request.anchor?.viewId
              ? { refreshViewId: request.anchor.viewId }
              : {}),
          })
          const views = materializeGraphViewPlan(planningDocument, plan)
          const proposedDocument = mergeGraphPlanningDocument(document, scope, {
            ...written,
            views,
          })
          const proposal: GraphProposal = {
            schemaVersion: 1,
            id: `action:${request.requestId}`,
            requestId: request.requestId,
            designId: id,
            kind: request.action === 'replan' ? 'view-plan' : 'semantic-change',
            readSet,
            invocationRef: result.invocationRef,
            status: 'proposed',
            explanation: output.explanation,
            document: proposedDocument,
            plan,
            createdAt: now(),
          }
          const saved = await deps.commands.storeProposal(proposal)
          await update(running, 'completed', {
            request,
            invocationRef: result.invocationRef,
            proposalId: saved.id,
            proposalStatus: saved.status,
          })
        } catch (error) {
          const stoppedByAdmission = applicationWorkAbortCause(controller.signal) !== null
          await update(
            running,
            stoppedByAdmission ? 'interrupted' : controller.signal.aborted ? 'canceled' : 'failed',
            {
              request,
              error: stoppedByAdmission
                ? ADMISSION_STOPPED
                : error instanceof Error
                  ? error.message
                  : String(error),
            },
          )
        } finally {
          admission.removeEventListener('abort', stop)
          if (active.get(key)?.controller === controller) active.delete(key)
          deps.changed?.(document.caseId)
        }
      }
      const launched = deps.work.launch(GRAPH_DESIGN_ASSIST_WORK_KIND, generateProposal, {
        abortOnClose: true,
      })
      if (!launched.admitted) {
        // RFC-713: refused while closed — settle the running record inside this request, retryable.
        await update(running, 'interrupted', { request, error: ADMISSION_STOPPED })
        deps.changed?.(document.caseId)
        return (await deps.store.record(id, running.id)) ?? running
      }
      const promise = launched.settled
      // Keep an interrupted persistence update observable through settled(), without an unhandled rejection.
      void promise.catch(() => undefined)
      active.set(key, { controller, promise })
      deps.changed?.(document.caseId)
      return running
    },
    async cancel(id: string, requestId: string) {
      const record = await deps.store.record(id, `action:${requestId}`)
      if (!record) throw new NotFoundError('graph-action-not-found', '调用不存在')
      if (record.status !== 'running') return record
      const canceled = await deps.commands.finishRecord(
        record,
        'canceled',
        JSON.parse(record.payloadJson),
      )
      active.get(keyOf(id, requestId))?.controller.abort()
      return canceled
    },
    async retry(id: string, requestId: string) {
      const record = await deps.store.record(id, `action:${requestId}`)
      if (!record || !['failed', 'interrupted', 'canceled'].includes(record.status))
        throw new ConflictError('graph-action-not-retryable', '仅失败、中断或取消的调用可重试')
      const payload = JSON.parse(record.payloadJson) as { request: GraphDesignActionRequest }
      await deps.commands.finishRecord(record, 'requested', { input: payload.request })
      return await this.start(id, payload.request)
    },
    async settled(id: string, requestId: string) {
      await active.get(keyOf(id, requestId))?.promise
    },
  }
}
