import { z } from 'zod'
import { sha256Hex } from '@/platform/contracts/hash'
import { canonicalDigest } from '../../domain/canonicalJson'
import { pipelineEvidenceManifestV1Schema } from '../../domain/pipelineManifest'
import type {
  GraphCareHistory,
  PipelineSnapshot,
} from '../../domain/graph-development/acceptanceReview'
import type { EvidenceArtifactPort } from '../ports/evidenceArtifacts'
import type { GraphStoredRecord } from '../ports/graphDesignStore'
import {
  changeCandidateContextSchema,
  mergeRequestContextSchema,
  pipelineContextSchema,
} from '../employeeTypePackage'

const contexts = z.array(z.object({ typeId: z.string(), stateJson: z.string() }))
const careProjection = z.object({
  case: z.object({ id: z.string() }),
  contexts,
  rounds: z.array(
    z.object({
      id: z.string(),
      caseRevision: z.number(),
      createdAt: z.number(),
      workItemRef: z.string(),
      state: z.string(),
      planJson: z.string(),
      outputJson: z.string().nullable(),
    }),
  ),
})
const roundOutput = z.object({
  status: z.string(),
  roundRef: z.string(),
  contextPatches: z.array(z.object({ contextTypeId: z.string(), stateJson: z.string() })),
})
const mrType = 'development.merge-request'
function readMr(list: z.infer<typeof contexts>) {
  const raw = list.find((c) => c.typeId === mrType)
  return raw ? mergeRequestContextSchema.parse(JSON.parse(raw.stateJson)) : null
}
function roundMr(planJson: string) {
  const envelope = JSON.parse(JSON.parse(planJson).inputEnvelopeJson)
  return readMr(contexts.parse(JSON.parse(envelope.contextsJson)))
}

async function readPipeline(
  store: Pick<EvidenceArtifactPort, 'contents' | 'getBundle' | 'hasBlob'>,
  manifestRef: string,
  expected: z.infer<typeof pipelineContextSchema>,
  round: string,
  order: number,
): Promise<PipelineSnapshot> {
  const raw = await store.contents.readText(manifestRef)
  if (!raw || sha256Hex(raw) !== manifestRef) throw new Error('graph-pipeline-missing')
  const { manifestDigest, ...manifest } = pipelineEvidenceManifestV1Schema.parse(JSON.parse(raw))
  if (
    canonicalDigest(manifest) !== manifestDigest ||
    manifest.headSha !== expected.headSha ||
    manifest.targetSha !== expected.targetSha
  )
    throw new Error('graph-pipeline-binding')
  const required = manifest.gates.filter((g) => g.required)
  const attempts = new Set(required.map((g) => g.attempt))
  const status = required.some((g) => g.status === 'fail')
    ? 'failed'
    : required.length && required.every((g) => g.status === 'pass')
      ? 'passed'
      : required.some((g) => g.status === 'running' || g.status === 'queued')
        ? 'pending'
        : 'unknown'
  const bundle = await store.getBundle(manifest.bundleId)
  let readable =
    manifest.completeness === 'complete' &&
    manifest.redaction === 'complete' &&
    bundle?.bundleId === manifest.bundleId &&
    required.length > 0 &&
    manifest.files.length === bundle?.entries.length &&
    status === expected.status
  const files: string[] = []
  for (const file of manifest.files) {
    const matches = bundle?.entries.some(
      (entry) =>
        entry.relativePath === file.relativePath &&
        entry.bytes === file.bytes &&
        entry.sha256 === file.sha256,
    )
    if (!matches || file.redaction === 'failed' || !(await store.hasBlob(file.sha256))) {
      readable = false
      continue
    }
    const probe = await store.contents.readRange({
      sha256: file.sha256,
      offsetBytes: 0,
      limitBytes: 1,
    })
    if (!probe.ok || probe.totalBytes !== file.bytes) {
      readable = false
      continue
    }
    files.push(file.relativePath + ' · ' + file.sha256)
  }
  return {
    round,
    order,
    head: manifest.headSha,
    target: manifest.targetSha,
    status,
    readable,
    files,
    runIds: [...new Set(required.map((g) => g.runRef))].sort(),
    attempt: attempts.size === 1 ? required[0]!.attempt : null,
  }
}

export function emptyGraphCare(complete = true): GraphCareHistory {
  return { mr: null, ids: [], originalHead: null, pipelines: [], repairs: [], complete }
}

/** Reconstruct facts only from settled outputs of the same Case. A manifest
 * imported before its round was superseded is never a delivery receipt. */
export async function readGraphCare(input: {
  caseId: string
  projectionJson: string
  records: readonly GraphStoredRecord[]
  artifacts: Pick<EvidenceArtifactPort, 'contents' | 'getBundle' | 'hasBlob'>
  handoffHead: string | null
}): Promise<GraphCareHistory> {
  const value = careProjection.parse(JSON.parse(input.projectionJson))
  const current = readMr(value.contexts)
  if (value.case.id !== input.caseId) return emptyGraphCare(false)
  if (!current)
    return emptyGraphCare(
      !value.rounds.some((r) => r.workItemRef === 'publish-mr' && r.state === 'completed'),
    )
  if (!input.handoffHead) return emptyGraphCare(false)
  const history = emptyGraphCare()
  history.mr = {
    ref: current.mergeRequestRef,
    status: current.status,
    head: current.headSha,
    target: current.targetSha,
    url: current.webUrl,
  }
  const rounds = value.rounds
    .filter((r) => r.state === 'completed')
    .sort((a, b) => a.caseRevision - b.caseRevision || a.createdAt - b.createdAt)
  const saved = input.records
    .filter((r) => r.kind === 'pipeline' && r.status === 'completed')
    .map(
      (r) =>
        JSON.parse(r.payloadJson) as {
          roundRef: string
          mergeRequestRef: string
          manifestRef: string
        },
    )
  let repair: { round: string; head: string } | null = null
  let bound = false
  let lastMr: ReturnType<typeof readMr> = null
  let lastReceiptHead: string | null = null
  for (const [order, r] of rounds.entries()) {
    if (
      ![
        'publish-mr',
        'publish-conflict',
        'observe-mr',
        'repair-pipeline',
        'collect-pipeline',
        'wait-merge',
      ].includes(r.workItemRef)
    )
      continue
    try {
      const output = roundOutput.parse(JSON.parse(r.outputJson ?? 'null'))
      if (output.roundRef !== r.id) {
        history.complete = false
        continue
      }
      if (output.status !== 'ok') continue
      const patch = (key: string) =>
        output.contextPatches.find((p) => p.contextTypeId === key)?.stateJson
      const mrJson = patch(mrType)
      if (mrJson) {
        const mr = mergeRequestContextSchema.parse(JSON.parse(mrJson))
        history.ids.push(mr.mergeRequestRef)
        if (mr.mergeRequestRef !== current.mergeRequestRef) continue
        lastMr = mr
        if (r.workItemRef === 'publish-mr' || r.workItemRef === 'publish-conflict') {
          const candidate = changeCandidateContextSchema.parse(
            JSON.parse(patch('development.change-candidate') ?? 'null'),
          )
          if (candidate.commitSha !== mr.headSha || candidate.status !== 'published') {
            history.complete = false
            continue
          }
          history.originalHead ??= mr.headSha
          if (candidate.commitSha === input.handoffHead) bound = true
          if (
            repair &&
            candidate.baselineSha === repair.head &&
            candidate.commitSha !== repair.head
          )
            history.repairs.push({ ...repair, nextHead: candidate.commitSha, order })
          repair = null
        }
      }
      if (r.workItemRef === 'repair-pipeline') {
        const source = roundMr(r.planJson)
        repair =
          source?.mergeRequestRef === current.mergeRequestRef
            ? { head: source.headSha, round: r.id }
            : null
      }
      if (r.workItemRef !== 'collect-pipeline') continue
      const pipeline = pipelineContextSchema.parse(
        JSON.parse(patch('development.pipeline') ?? 'null'),
      )
      if (pipeline.mergeRequestRef !== current.mergeRequestRef) continue
      lastReceiptHead = pipeline.headSha
      const entries = saved.filter(
        (s) => s.roundRef === r.id && s.mergeRequestRef === current.mergeRequestRef,
      )
      let failure = entries.length ? 'pipeline-receipt-ambiguous' : 'pipeline-receipt-missing'
      const receipt =
        entries.length === 1
          ? await readPipeline(
              input.artifacts,
              entries[0]!.manifestRef,
              pipeline,
              r.id,
              order,
            ).catch((error: unknown) => {
              failure =
                error instanceof Error &&
                ['graph-pipeline-binding', 'graph-pipeline-missing'].includes(error.message)
                  ? error.message
                  : 'pipeline-manifest-unavailable'
              return null
            })
          : null
      // A missing pipeline manifest affects that run only. MR publication
      // history and previously recorded repairs remain independently readable.
      history.pipelines.push(
        receipt ?? {
          round: r.id,
          head: pipeline.headSha,
          target: pipeline.targetSha,
          order,
          status: pipeline.status === 'pending' ? 'pending' : 'unknown',
          readable: false,
          failure,
          attempt: null,
          runIds: [],
          files: [],
        },
      )
    } catch {
      history.complete = false
      if (r.workItemRef === 'collect-pipeline') lastReceiptHead = null
    }
  }
  if (!bound || !lastMr || current.headSha !== lastMr.headSha || current.status !== lastMr.status)
    return emptyGraphCare(false)
  if (lastReceiptHead === null && history.pipelines.length)
    history.pipelines.push({
      round: 'unavailable',
      head: current.headSha,
      target: current.targetSha,
      order: rounds.length,
      status: 'unknown',
      readable: false,
      attempt: null,
      runIds: [],
      files: [],
    })
  return history
}
