// Two settlements of the merge request phase that look after the work of the graph delivery itself. After a look at the
// merge request, a step that the news had pushed aside comes before anything the news asks for: the repair of a conflict,
// for one, rebuilds the workspace the step still needs. After a publication, nothing waits in that workspace any more.
// The publication of a conflict repair is no such one: it takes along nothing from there, and rebuilds the workspace.
import { z } from 'zod'
import { interruptedGraphWork } from '../../domain/graph-development/interruptedWork'
import {
  changeCandidateContextSchema,
  mergeRequestContextSchema,
  problemSetContextSchema,
  reviewResolutionContextSchema,
} from '../employeeTypePackage'
import { caseContexts, graphContext, type GraphEmployeeContext } from './employeeCodec'

const requestSchema = z
  .object({
    workItemRef: z.string(),
    outputJson: z.string(),
    contextsJson: z.string(),
    interruptedWorkItemRef: z.string().optional(),
  })
  .passthrough()
const outputSchema = z
  .object({
    status: z.string(),
    contextPatches: z.array(
      z.object({ contextTypeId: z.string(), stateJson: z.string() }).passthrough(),
    ),
  })
  .passthrough()
const settlementSchema = z.object({ contextPatches: z.array(z.unknown()) }).passthrough()

const WORK_LOST =
  '合并请求的分支有了新的提交，工作区已经换成那里的代码；上一轮做完、还没有提交到合并请求的修改不在工作区里了。请先看合并请求里的代码：还需要这些修改的话，打开已批准的实现依据，点“按此依据发起实现”重新做一次；不需要的话，点“已处理，继续工作”。'

/** The only stop that a person has to read before the task goes on: nothing else says that finished changes are gone. */
export const saysWorkIsLost = (blockReason: string | null): boolean => blockReason === WORK_LOST

type ContextRecord = ReturnType<typeof caseContexts>[number]
const withState = (record: ContextRecord, state: unknown) => ({
  contextId: record.id,
  contextTypeId: record.typeId,
  schemaVersion: 1,
  expectedRevision: record.revision,
  lifecycleState: 'active',
  stateJson: JSON.stringify(state),
  artifactRefs: record.artifactRefs,
})
/** No change of an implementation waits in the workspace, whatever the context said before. */
const nothingWaits = ({ record, value }: ReturnType<typeof graphContext>) =>
  value.result === 'monitoring'
    ? []
    : [withState(record, { ...value, result: 'monitoring' } satisfies GraphEmployeeContext)]

/** A look decides what comes next, so nobody works any more on a comment that was taken up before it. Without it in the
 * ledger the next step finds it in the merge request like a new one, and it is repaired on the code that is there now. */
function commentsAfterLook(
  record: ContextRecord,
  ledger: z.infer<typeof reviewResolutionContextSchema>,
  headSha: string,
  /** The candidate whose publication was under way, when the merge request is on its commit now. */
  arrived: z.infer<typeof changeCandidateContextSchema> | null,
) {
  // Only the answer is missing.
  if (ledger.publishedHeadSha !== null) return []
  if (ledger.status === 'prepared') {
    // The repair is in the merge request. Somebody can ask for something else before the publication goes on, and the
    // answer has to find its commit then as well.
    if (arrived?.baselineSha === ledger.sourceHeadSha)
      return [withState(record, { ...ledger, publishedHeadSha: headSha })]
    // The repair lies in the workspace, and the ledger itself brings it back. On another commit nothing would.
    if (ledger.sourceHeadSha === headSha) return []
  }
  const threads = ledger.threads.filter((thread) => thread.finalReply !== null)
  if (threads.length === ledger.threads.length) return []
  return [withState(record, { ...ledger, status: 'collected', commitSha: null, threads })]
}

/** After a look at the merge request or at an approval of it, and after the platform has pushed the repair of a conflict.
 * `settle` is the settlement that every merge request gets. */
export function settleInterruptedWork(json: string, settle: (json: string) => string): string {
  const request = requestSchema.parse(JSON.parse(json))
  const output = outputSchema.parse(JSON.parse(request.outputJson))
  // An approval that was given is followed by a look at the merge request, and that look decides.
  if (output.status !== (request.workItemRef === 'observe-approval' ? 'needs-input' : 'ok'))
    return settle(json)

  const contexts = caseContexts(request.contextsJson)
  function context<T>(typeId: string, schema: { parse(value: unknown): T }) {
    const record = contexts.filter((item) => item.typeId === typeId).at(-1)
    if (!record) return null
    const patch = output.contextPatches.find((item) => item.contextTypeId === typeId)
    const state = schema.parse(JSON.parse(record.stateJson))
    return { record, state, after: patch ? schema.parse(JSON.parse(patch.stateJson)) : state }
  }
  const mergeRequest = context('development.merge-request', mergeRequestContextSchema)
  if (mergeRequest?.after.status !== 'active') return settle(json)
  const head = { before: mergeRequest.state.headSha, now: mergeRequest.after.headSha }

  const graph = graphContext(request.contextsJson)
  const candidate = context('development.change-candidate', changeCandidateContextSchema)
  const step = request.interruptedWorkItemRef ?? null
  const outcome = interruptedGraphWork({
    step,
    result: graph.value.result,
    verifiedTreeOid: graph.value.candidateTreeOid,
    candidate: candidate?.state ?? null,
    problems: context('development.problem-set', problemSetContextSchema)?.state ?? null,
    head,
  })
  // The workspace holds the code of the merge request then, and nothing else.
  const rebuilt = head.now !== head.before
  const ledger = context('development.review-resolution', reviewResolutionContextSchema)
  const arrived =
    outcome === 'go-on' && step === 'publish-mr' && candidate?.state.commitSha === head.now
      ? candidate.state
      : null
  const comments = ledger ? commentsAfterLook(ledger.record, ledger.after, head.now, arrived) : []
  const outputJson = JSON.stringify({
    ...output,
    contextPatches: [
      ...output.contextPatches.filter(
        (patch) => !comments.some(({ contextTypeId }) => contextTypeId === patch.contextTypeId),
      ),
      ...comments,
    ],
  })
  const settlement = settlementSchema.parse(
    JSON.parse(settle(JSON.stringify({ ...request, outputJson }))),
  )
  return JSON.stringify({
    ...settlement,
    ...(outcome === 'go-on'
      ? { caseState: 'active', blockReason: null, nextWorkItemRef: step }
      : outcome === 'lost'
        ? { caseState: 'blocked', blockReason: WORK_LOST, nextWorkItemRef: null }
        : {}),
    contextPatches: [
      ...settlement.contextPatches,
      ...(rebuilt ? nothingWaits(graph) : []),
      // The branch can be put back to the commit it was made for, but its changes are gone all the same.
      ...(outcome === 'lost' && candidate?.state.status === 'prepared'
        ? [withState(candidate.record, { ...candidate.state, status: 'obsolete' })]
        : []),
    ],
  })
}

/** After a publication. It takes along everything in the workspace: the repair of a comment, for one, can carry an
 * implementation that had not been published yet. */
export function settlePublication(json: string, settled: string): string {
  const request = requestSchema.parse(JSON.parse(json))
  if (outputSchema.parse(JSON.parse(request.outputJson)).status !== 'ok') return settled
  const settlement = settlementSchema.parse(JSON.parse(settled))
  return JSON.stringify({
    ...settlement,
    contextPatches: [
      ...settlement.contextPatches,
      ...nothingWaits(graphContext(request.contextsJson)),
    ],
  })
}
