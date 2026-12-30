// What a repair round gets: the failures of one verification with the logs and reports behind them, the earlier reports on
// the same basis, and what the tool is told first. Everything stays within fixed limits; what does not fit is named.
import type { GraphRepairOmission, GraphVerificationFailure } from '@agent-workflow/shared'
import {
  cutText,
  fitRepairFiles,
  listedFailures,
  repairable,
  REPAIR_LIMITS,
  type GraphNotRunStep,
} from '../../domain/graph-development/verificationFailure'
import { checkCountsAsFailure } from '../../domain/pipelineManifest'
import {
  pipelineContextSchema,
  problemSetContextSchema,
  reviewResolutionContextSchema,
} from '../employeeTypePackage'
import type { EvidenceArtifactPort } from '../ports/evidenceArtifacts'
import type { GraphCaseWork } from '../ports/graphDesignExecution'
import type { GraphStoredLink } from '../ports/graphDesignStore'
import type { GraphStoredExecution, GraphVerificationRecord } from './verificationRecords'

/** The same material in short, inside the input of the round: every kind of tool gets it. */
export interface GraphRepairIndex {
  readonly verificationId: string
  readonly failures: readonly GraphVerificationFailure[]
  readonly forPeople: readonly GraphVerificationFailure[]
  readonly omitted: readonly GraphRepairOmission[]
  /** Repair rounds since the last verification that passed, without this one. */
  readonly rounds: number
}
/** Paths are relative to the folder `verification` of the round. */
export interface GraphRepairMaterial {
  readonly texts: readonly { readonly path: string; readonly content: string }[]
  /** Copied from the evidence store byte by byte: a report need not be text. */
  readonly blobs: readonly { readonly path: string; readonly ref: string }[]
  readonly index: GraphRepairIndex
  readonly instructions: string
}

export interface GraphImplementationReport {
  readonly round: string
  /** Whether a request to repair a verification started the round. */
  readonly repair: boolean
  readonly createdAt: number
  readonly text: string
}
/** What the implementation rounds on one basis reported, newest first. */
export function implementationReports(
  links: readonly GraphStoredLink[],
  basisDigest: string,
): GraphImplementationReport[] {
  return links
    .filter((link) => link.id.startsWith('implementation:'))
    .map((link) => ({
      createdAt: link.createdAt,
      stored: JSON.parse(link.payloadJson) as {
        readonly roundRef: string
        readonly basisDigest: string
        readonly result: unknown
        readonly repair?: unknown
      },
    }))
    .filter(({ stored }) => stored.basisDigest === basisDigest)
    .sort((a, b) => b.createdAt - a.createdAt || b.stored.roundRef.localeCompare(a.stored.roundRef))
    .map(({ createdAt, stored }) => ({
      round: stored.roundRef,
      repair: stored.repair !== undefined,
      createdAt,
      text: readableJson(stored.result),
    }))
}

/** One file of the folder: what it is about, and the path it had before it got a number for a name. */
interface RepairFile {
  readonly file: string
  readonly profile?: string
  readonly step?: string
  readonly path?: string
}
interface EvidenceFile {
  readonly folder: 'logs' | 'reports'
  readonly ref: string
  readonly profileKey: string
  readonly profile: string
  readonly step: string
  readonly path: string
  readonly bytes: number
  readonly failed: boolean
}
export interface GraphRepairFiles {
  readonly texts: GraphRepairMaterial['texts']
  readonly blobs: GraphRepairMaterial['blobs']
  readonly omitted: readonly GraphRepairOmission[]
  readonly files: readonly RepairFile[]
  /** The file each earlier report became, by its round. */
  readonly reports: ReadonlyMap<string, string>
  evidenceOf(failure: GraphVerificationFailure): string[]
}

/** `failure.json` and `care.json`: their size is known only at the end, so their place is kept. */
const OWN_TEXTS = 2

/** Everything one verification and the rounds before it left for a repair, within the limits. Null when a part of what the
 * verification stored cannot be read. */
export async function selectRepairFiles(input: {
  readonly verification: GraphVerificationRecord
  readonly executions: readonly GraphStoredExecution[]
  readonly reports: readonly GraphImplementationReport[]
  readonly evidence: Pick<EvidenceArtifactPort, 'contents' | 'hasBlob'>
}): Promise<GraphRepairFiles | null> {
  const texts: { path: string; content: string }[] = []
  const files: RepairFile[] = []
  const omitted: GraphRepairOmission[] = []
  function addText(path: string, content: string, about: Omit<RepairFile, 'file'> | null) {
    const bytes = Buffer.byteLength(content)
    if (bytes > REPAIR_LIMITS.textBytes) {
      omitted.push({ path, bytes, reason: 'too-large' })
      return false
    }
    texts.push({ path, content })
    if (about) files.push({ file: path, ...about })
    return true
  }

  // A workspace that gave no candidate was never executed.
  const executions = input.verification.candidate ? input.executions : []
  const left: EvidenceFile[] = []
  const executionFiles = new Map<string, string>()
  for (const [index, { key, label, execution, text }] of executions.entries()) {
    if (execution === null || text === null) return null
    const path = `execution-${index + 1}.json`
    if (addText(path, text, { profile: label })) executionFiles.set(key, path)
    for (const step of execution.receipt?.steps ?? []) {
      const about = { profileKey: key, profile: label, step: step.stepId, failed: !step.ok }
      if (step.outputTailRef) {
        const bytes = await blobBytes(input.evidence, step.outputTailRef)
        if (bytes === null) return null
        left.push({
          ...about,
          folder: 'logs',
          ref: step.outputTailRef,
          path: `${label}/${step.stepId}/output.txt`,
          bytes,
        })
      }
      for (const { sha256: ref, path, bytes } of step.evidenceFiles)
        left.push({ ...about, folder: 'reports', ref, path, bytes })
    }
  }
  const reports = new Map<string, string>()
  for (const [index, { round, text }] of input.reports.entries()) {
    const path = `earlier/${index + 1}.json`
    if (index >= REPAIR_LIMITS.earlierReports)
      omitted.push({ path, bytes: Buffer.byteLength(text), reason: 'too-many' })
    else if (addText(path, text, null)) reports.set(round, path)
  }

  const fitted = fitRepairFiles(left, {
    files: texts.length + OWN_TEXTS,
    bytes:
      texts.reduce((sum, { content }) => sum + Buffer.byteLength(content), 0) +
      OWN_TEXTS * REPAIR_LIMITS.textBytes,
  })
  omitted.push(...fitted.omitted)
  const placed = left.filter((file) => fitted.placed.includes(file))
  const present = await Promise.all(placed.map((file) => input.evidence.hasBlob(file.ref)))
  if (present.includes(false)) return null
  const count = { logs: 0, reports: 0 }
  const numbered = placed.map((file) => ({
    ...file,
    // The names of steps and reports can hold any character, and two steps can collect the same path.
    file: `${file.folder}/${++count[file.folder]}${file.folder === 'logs' ? '.txt' : ''}`,
  }))
  files.push(
    ...numbered.map(({ file, folder, profile, step, path }) => ({
      file,
      profile,
      step,
      ...(folder === 'reports' ? { path } : {}),
    })),
  )
  return {
    texts,
    blobs: numbered.map(({ file, ref }) => ({ path: file, ref })),
    omitted,
    files,
    reports,
    evidenceOf(failure) {
      const about = (key: string) =>
        failure.key === `${failure.kind}:${key}` ||
        failure.key.startsWith(`${failure.kind}:${key}:`)
      if (failure.step !== undefined)
        return numbered
          .filter((file) => file.step === failure.step && about(file.profileKey))
          .map((file) => file.file)
      return [...executionFiles].filter(([key]) => about(key)).map(([, file]) => file)
    },
  }
}

/** The size of a stored file, without a byte of it; null when it is gone. */
async function blobBytes(evidence: Pick<EvidenceArtifactPort, 'contents'>, ref: string) {
  const past = await evidence.contents.readRange({
    sha256: ref,
    offsetBytes: Number.MAX_SAFE_INTEGER,
    limitBytes: 1,
  })
  return past.ok ? past.totalBytes : null
}

/** One verification as the tool is told about it. */
export interface GraphFailedVerification {
  readonly verification: GraphVerificationRecord
  readonly failures: readonly GraphVerificationFailure[]
  /** Null when there is nothing to compare its candidate with. */
  readonly changedFiles: boolean | null
}

export function buildRepairMaterial(input: {
  readonly verification: GraphVerificationRecord
  readonly failures: readonly GraphVerificationFailure[]
  readonly notRun: readonly GraphNotRunStep[]
  /** The whole comments of the people who judged an acceptance as failed, without their names. */
  readonly comments: readonly { readonly statement: string; readonly comment: string }[]
  readonly files: GraphRepairFiles
  /** The other verifications on this basis that failed, newest first. */
  readonly others: readonly GraphFailedVerification[]
  readonly rounds: number
  readonly superseded: boolean
  readonly workspaceChanged: boolean
  readonly published: boolean
  readonly contexts: GraphCaseWork['contexts']
  /** The folder of the round, relative to the workspace. */
  readonly materialDirectory: string
}): GraphRepairMaterial {
  const { verification, files } = input
  const withFiles = (failure: GraphVerificationFailure): GraphVerificationFailure => {
    const evidenceFiles = files.evidenceOf(failure)
    return evidenceFiles.length ? { ...failure, evidenceFiles } : failure
  }
  const failures = listedFailures(input.failures.filter(repairable)).map(withFiles)
  const forPeople = listedFailures(input.failures.filter((failure) => !repairable(failure)))
  const changed = verification.candidate?.changed
  const failure = fitText(({ items, characters }) => {
    const list = shortened(items)
    return {
      verificationId: verification.id,
      verifiedAt: new Date(verification.createdAt).toISOString(),
      candidateTreeOid: verification.candidate?.treeOid ?? null,
      superseded: input.superseded,
      workspaceChanged: input.workspaceChanged,
      failures,
      forPeople,
      acceptanceComments: input.comments.map(({ statement, comment }) => ({
        statement: cutText(statement, characters),
        comment: cutText(comment, characters),
      })),
      notRun: list('notRun', input.notRun),
      changedPaths: changed
        ? {
            added: list('added paths', changed.added),
            modified: list('modified paths', changed.modified),
            deleted: list('deleted paths', changed.deleted),
          }
        : null,
      report: files.reports.get(verification.implementationRoundRef) ?? null,
      earlierVerifications: list('earlier verifications', input.others).map((other) => ({
        verificationId: other.verification.id,
        verifiedAt: new Date(other.verification.createdAt).toISOString(),
        failures: list('failures of earlier verifications', listedFailures(other.failures)),
        changedFiles: other.changedFiles,
        report: files.reports.get(other.verification.implementationRoundRef) ?? null,
      })),
      files: files.files,
      omitted: list('omitted files', files.omitted),
      ...list.rest(),
    }
  })
  // The changes that these notes explain went away together with the state of the merge request they were made for.
  const care = input.superseded ? null : careNotes(input.contexts)
  return {
    texts: [
      { path: 'failure.json', content: failure },
      ...(care === null ? [] : [{ path: 'care.json', content: care }]),
      ...files.texts,
    ],
    blobs: files.blobs,
    index: {
      verificationId: verification.id,
      failures,
      forPeople,
      omitted: files.omitted.slice(0, REPAIR_LIMITS.failures),
      rounds: input.rounds,
    },
    instructions: repairInstructions({ ...input, care: care !== null }),
  }
}

function repairInstructions(input: {
  readonly materialDirectory: string
  readonly superseded: boolean
  readonly published: boolean
  readonly care: boolean
}): string {
  const folder = `${input.materialDirectory}/verification`
  const start = input.superseded
    ? '这次失败之后工作区变了：合并请求有了新的提交，或又做完了一轮。先看这些失败在现在的代码上还成不成立，不成立的不用改。'
    : '在现有改动上继续，不要从头重写；'
  const delivery = input.published
    ? '提交说明写这次修复改了什么；合并请求的标题与说明已经发布，不会再改。'
    : '交付说明写全部改动：它会成为提交说明与合并请求的标题和说明。'
  const care = input.care ? '工作区里还没有提交的改动是为 `care.json` 里的意见做的，保留它们。' : ''
  return [
    `这是一次修复：上一次整次验证没有通过。先读 \`${folder}/failure.json\`，再看其中列出的文件，找出原因。日志里的绝对路径来自校验用的副本，对应当前工作区里的同名相对路径。${start}不要放宽需求，不要删除或跳过测试。`,
    `平台只采用本轮的报告：追溯和测试引用要写全部改动，不能只写这次修复。以前各轮的报告在 \`${folder}/earlier/\`，仍然正确的部分照抄；每一份缺了什么，\`failure.json\` 里写着。完成后平台会重新执行整次验证。${delivery}${care}`,
  ].join('\n')
}

/** Whom the uncommitted changes of the workspace are for. Null when there are none that a merge request asked for. */
function careNotes(contexts: GraphCaseWork['contexts']): string | null {
  function latest<T>(typeId: string, schema: { parse(value: unknown): T }): T | null {
    const context = contexts.filter((item) => item.typeId === typeId).at(-1)
    return context ? schema.parse(JSON.parse(context.stateJson)) : null
  }
  const problems = latest('development.problem-set', problemSetContextSchema)
  const pipeline = latest('development.pipeline', pipelineContextSchema)
  const resolution = latest('development.review-resolution', reviewResolutionContextSchema)
  // A review repair calls its comments resolved as soon as it ends. They are answered only when a commit is published.
  const replies =
    resolution?.status === 'prepared' && resolution.publishedHeadSha === null
      ? resolution.threads.filter((thread) => thread.finalReply === null)
      : []
  const comments =
    problems?.source === 'review' && (problems.status === 'active' || replies.length > 0)
      ? problems.problems
      : []
  const failed = pipeline?.status === 'failed' ? pipeline : null
  if (!comments.length && !replies.length && !failed) return null
  return fitText(({ items, characters }) => {
    const list = shortened(items)
    return {
      reviewComments: list('review comments', comments).map(({ summary, reviewThread }) => ({
        threadRef: reviewThread?.threadRef ?? null,
        path: reviewThread?.path ?? null,
        summary,
        body: cutText(reviewThread?.body ?? '', characters),
        messages: list('messages of review comments', reviewThread?.messages ?? []).map(
          ({ authorClass, path, body }) => ({ authorClass, path, body: cutText(body, characters) }),
        ),
      })),
      replies: list('replies', replies).map(({ threadRef, disposition, replyBody }) => ({
        threadRef,
        disposition,
        reply: cutText(replyBody ?? '', characters),
      })),
      pipeline: failed && {
        failedChecks: list('failed checks', failed.checks.filter(checkCountsAsFailure)).map(
          ({ name, summary }) => ({ name, summary: summary ?? null }),
        ),
        problems: list(
          'pipeline problems',
          problems?.source === 'pipeline' ? problems.problems : [],
        ).map(({ type, summary }) => ({ type, summary })),
      },
      ...list.rest(),
    }
  })
}

/** Lists of at most `limit` items that remember what they left out. */
function shortened(limit: number) {
  const dropped: Record<string, number> = {}
  function list<T>(name: string, items: readonly T[]): readonly T[] {
    if (items.length > limit) dropped[name] = (dropped[name] ?? 0) + items.length - limit
    return items.slice(0, limit)
  }
  return Object.assign(list, {
    rest: () => (Object.keys(dropped).length ? { notListed: dropped } : {}),
  })
}

/** The fullest version of a text within the limit of one text: its lists and quotations get shorter until it fits. */
function fitText(
  build: (limit: { readonly items: number; readonly characters: number }) => unknown,
): string {
  let limit = { items: 5_000, characters: 20_000 }
  for (;;) {
    const text = readableJson(build(limit))
    if (Buffer.byteLength(text) <= REPAIR_LIMITS.textBytes || limit.items === 1) return text
    limit = { items: Math.ceil(limit.items / 2), characters: Math.ceil(limit.characters / 2) }
  }
}

/** Tools show a file line by line and cut long lines. */
const readableJson = (value: unknown): string => JSON.stringify(value, null, 2)
