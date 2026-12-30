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

/** After a look at the merge request or at an approval of it, and after the platform has pushed the repair of a conflict. */
export function settleInterruptedWork(json: string, settled: string): string {
  const request = requestSchema.parse(JSON.parse(json))
  const output = outputSchema.parse(JSON.parse(request.outputJson))
  // An approval that was given is followed by a look at the merge request, and that look decides.
  if (output.status !== (request.workItemRef === 'observe-approval' ? 'needs-input' : 'ok'))
    return settled

  const contexts = caseContexts(request.contextsJson)
  function context<T>(typeId: string, schema: { parse(value: unknown): T }) {
    const record = contexts.filter((item) => item.typeId === typeId).at(-1)
    return record ? { record, state: schema.parse(JSON.parse(record.stateJson)) } : null
  }
  const mergeRequest = context('development.merge-request', mergeRequestContextSchema)
  if (!mergeRequest) return settled
  const observed = output.contextPatches.find(
    (patch) => patch.contextTypeId === 'development.merge-request',
  )
  const now = observed
    ? mergeRequestContextSchema.parse(JSON.parse(observed.stateJson))
    : mergeRequest.state
  if (now.status !== 'active') return settled

  const graph = graphContext(request.contextsJson)
  const candidate = context('development.change-candidate', changeCandidateContextSchema)
  const step = request.interruptedWorkItemRef ?? null
  const outcome = interruptedGraphWork({
    step,
    result: graph.value.result,
    verifiedTreeOid: graph.value.candidateTreeOid,
    candidate: candidate?.state ?? null,
    problems: context('development.problem-set', problemSetContextSchema)?.state ?? null,
    head: { before: mergeRequest.state.headSha, now: now.headSha },
  })
  if (outcome === null) return settled
  const settlement = settlementSchema.parse(JSON.parse(settled))
  if (outcome === 'go-on')
    return JSON.stringify({
      ...settlement,
      caseState: 'active',
      blockReason: null,
      nextWorkItemRef: step,
    })
  return JSON.stringify({
    ...settlement,
    caseState: 'blocked',
    blockReason: WORK_LOST,
    nextWorkItemRef: null,
    contextPatches: [
      ...settlement.contextPatches,
      // It is said once: the next look must not find this work waiting, nor a candidate that nobody can publish.
      ...nothingWaits(graph),
      ...(candidate?.state.status === 'prepared'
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
