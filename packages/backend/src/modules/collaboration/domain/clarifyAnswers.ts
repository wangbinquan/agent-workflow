import {
  clarifyDecisionsEqual,
  effectiveClarifyAnswers,
  mergeSealedAnswers,
  type ClarifyAnswer,
  type ClarifyAnswerAttribution,
  type ClarifyAnswerAttributions,
  type ClarifyDirective,
  type ClarifyDraftValue,
  type ClarifyQuestion,
  type TaskActorRole,
} from '@agent-workflow/shared'

/** RFC-395 II-a：按稳定题号建模；历史重复题号的 occurrence / 封口顺序不可丢失。 */
export interface ClarifyAnswerState {
  readonly answers: ReadonlyMap<string, readonly { ordinal: number; value: ClarifyAnswer }[]> | null
  readonly drafts: Record<string, ClarifyDraftValue> | null
  readonly attributions: ClarifyAnswerAttributions | null
}

export function clarifyAnswerState(
  answers: readonly ClarifyAnswer[] | null,
  drafts: Record<string, ClarifyDraftValue> | null = null,
  attributions: ClarifyAnswerAttributions | null = null,
): ClarifyAnswerState {
  if (answers === null) return { answers: null, drafts, attributions }
  const byQuestion = new Map<string, { ordinal: number; value: ClarifyAnswer }[]>()
  answers.forEach((value, ordinal) => {
    // 旧数组解码不校验 value；即使历史值不完整，详情投影也必须原样保留。
    const key = value?.questionId
    const occurrences = byQuestion.get(key) ?? []
    occurrences.push({ ordinal, value })
    byQuestion.set(key, occurrences)
  })
  return { answers: byQuestion, drafts, attributions }
}

/** 唯一数组 / map 投影。数组按 seal 顺序；board 取 first，queue / follow-up 取 last。 */
export function projectClarifyAnswers(state: ClarifyAnswerState) {
  const answers =
    state.answers === null
      ? null
      : [...state.answers.values()]
          .flat()
          .sort((a, b) => a.ordinal - b.ordinal)
          .map((a) => a.value)
  return {
    answers,
    draftAnswers: state.drafts,
    answerAttributions: state.attributions,
    firstAnswer(questionId: string) {
      return answers?.find((answer) => answer.questionId === questionId)
    },
    answerMap(values: readonly ClarifyAnswer[] = answers ?? []) {
      return new Map(values.map((answer) => [answer.questionId, answer]))
    },
    effectiveAnswers(submitted = answers, drafts = state.drafts) {
      return effectiveClarifyAnswers<ClarifyDraftValue>(drafts ?? {}, submitted)
    },
  }
}

/** sealed_at 是逐题封口事实；answered 兼容整轮封口。答案存在性不是封口事实。 */
export function isClarifyQuestionSealed(
  roundStatus: string | undefined,
  sealedAt: number | null,
): boolean {
  return sealedAt !== null || roundStatus === 'answered'
}

/**
 * A round in which a question was given to another node waits on the board as a whole, and one press sends it: the other
 * node goes first, and the node that asked follows with every answer of the round. Both lists hold what was not sent yet.
 */
export function roundWaitsOnTheBoard(
  askers: readonly Readonly<{ questionId: string }>[],
  handlers: readonly Readonly<{ questionId: string }>[],
): boolean {
  const given = new Set(handlers.map((entry) => entry.questionId))
  return askers.some((entry) => given.has(entry.questionId))
}

/** A person has taken it out of 待下发 again: `staged_by` names who put it in there, or took it out. */
export function wasTakenOut(
  entry: Readonly<{ stagedAt: number | null; stagedBy: string | null }>,
): boolean {
  return entry.stagedAt === null && entry.stagedBy !== null
}

export interface ClarifySealEntry {
  readonly questionId: string
  readonly sealedAt: number | null
  readonly stagedAt: number | null
  readonly dispatchedAt: number | null
}

export function sealedClarifyQuestionIds(
  questions: readonly ClarifyQuestion[],
  status: string,
  entries: readonly ClarifySealEntry[],
): Set<string> {
  const ids = new Set<string>()
  if (isClarifyQuestionSealed(status, null)) for (const q of questions) ids.add(q.id)
  for (const entry of entries) {
    if (isClarifyQuestionSealed(undefined, entry.sealedAt)) ids.add(entry.questionId)
  }
  return ids
}

export function classifyClarifyReseal(
  sealing: ReadonlySet<string>,
  alreadySealed: ReadonlySet<string>,
  entries: readonly ClarifySealEntry[],
  declared: readonly string[] = [],
) {
  const resealed = new Set<string>()
  const fresh = new Set<string>()
  for (const id of sealing) {
    if (!alreadySealed.has(id)) {
      fresh.add(id)
      continue
    }
    const rows = entries.filter((entry) => entry.questionId === id)
    if (
      !declared.includes(id) ||
      rows.length === 0 ||
      !rows.every((entry) => entry.dispatchedAt === null && entry.stagedAt === null)
    ) {
      return { fresh, resealed, rejected: id }
    }
    resealed.add(id)
  }
  return { fresh, resealed, rejected: null }
}

function draftMatchesAnswer(
  draft: ClarifyDraftValue | undefined,
  answer: ClarifyDraftValue,
): boolean {
  if (draft === undefined) return false
  const a = [...(draft.selectedOptionIndices ?? [])].sort((x, y) => x - y)
  const b = [...(answer.selectedOptionIndices ?? [])].sort((x, y) => x - y)
  if (a.length !== b.length || a.some((v, i) => v !== b[i])) return false
  return (
    (draft.customText ?? '') === (answer.customText ?? '') &&
    clarifyDecisionsEqual(draft.decision, answer.decision)
  )
}

/** RFC-750: whose a stored draft is. An attribution's time is left out: a draft's version is its own row's. */
export type ClarifyDraftEditor = Pick<ClarifyAnswerAttribution, 'userId' | 'role'>

/** RFC-750: what is stored for a question; a refused save hands it back. */
export type ClarifyStoredAnswer =
  | { readonly state: 'submitted'; readonly answer: ClarifyDraftValue }
  | {
      readonly state: 'draft'
      readonly answer: ClarifyDraftValue
      readonly updatedAt: number
      readonly editor: ClarifyDraftEditor | null
    }
  | { readonly state: 'none' }

type ClarifyDraftDecision =
  /** The answer becomes the saving user's. */
  | { readonly kind: 'write' }
  /** The answer is the stored one: its version moves on, whose it is does not change, nobody is told. */
  | { readonly kind: 'renew'; readonly editor: ClarifyDraftEditor }
  | { readonly kind: 'refuse'; readonly stored: ClarifyStoredAnswer }

/** The part of an answer its user made: a submitted one also carries its question id and the option labels. */
function draftValueOf(answer: ClarifyDraftValue): ClarifyDraftValue {
  return {
    selectedOptionIndices: answer.selectedOptionIndices ?? [],
    customText: answer.customText ?? '',
    ...(answer.confirmedBasis === undefined ? {} : { confirmedBasis: answer.confirmedBasis }),
    ...(answer.decision === undefined ? {} : { decision: answer.decision }),
  }
}

/** The page's own measure of "the same answer" (`answersEqual`): unlike a submit's, it counts the confirmation. */
function isSameDraft(a: ClarifyDraftValue, b: ClarifyDraftValue): boolean {
  return draftMatchesAnswer(a, b) && a.confirmedBasis === b.confirmedBasis
}

/**
 * RFC-750 design §2.2: may this save replace what is stored for its question? `ifUpdatedAt` is the version the answer
 * was typed on (`null`: there was no draft; absent: the last write wins). The first rule that fits decides.
 */
export function decideClarifyDraftWrite(input: {
  readonly ifUpdatedAt: number | null | undefined
  readonly submitted: ClarifyDraftValue | undefined
  readonly draft:
    | {
        readonly value: ClarifyDraftValue
        readonly updatedAt: number
        readonly editor: ClarifyDraftEditor | null
      }
    | undefined
  readonly value: ClarifyDraftValue
}): ClarifyDraftDecision {
  const { ifUpdatedAt, submitted, draft, value } = input
  if (ifUpdatedAt === undefined) return { kind: 'write' }
  if (submitted !== undefined)
    return { kind: 'refuse', stored: { state: 'submitted', answer: draftValueOf(submitted) } }
  if ((draft?.updatedAt ?? null) !== ifUpdatedAt)
    return {
      kind: 'refuse',
      stored:
        draft === undefined
          ? { state: 'none' }
          : {
              state: 'draft',
              answer: draftValueOf(draft.value),
              updatedAt: draft.updatedAt,
              editor: draft.editor,
            },
    }
  // The same answer is written all the same: only a newer version turns away an older save that is still on its way.
  if (draft !== undefined && draft.editor !== null && isSameDraft(draft.value, value))
    return { kind: 'renew', editor: draft.editor }
  return { kind: 'write' }
}

export function freezeAnswerAttributions(args: {
  answers: readonly ClarifyAnswer[]
  draftAnswers: Record<string, ClarifyDraftValue> | null
  draftAttributions: ClarifyAnswerAttributions | null
  submitter: { userId: string; role: TaskActorRole }
  now: number
}): ClarifyAnswerAttributions {
  const out: ClarifyAnswerAttributions = {}
  for (const answer of args.answers) {
    const draft = args.draftAnswers?.[answer.questionId]
    const draftAttr = args.draftAttributions?.[answer.questionId]
    out[answer.questionId] =
      draftAttr !== undefined && draftMatchesAnswer(draft, answer)
        ? draftAttr
        : {
            userId: args.submitter.userId,
            role: args.submitter.role,
            // RFC-750: the page compares this time with draft versions; it is never older than the draft it replaces.
            updatedAt: Math.max(args.now, draftAttr?.updatedAt ?? args.now),
          }
  }
  return out
}

export function sealClarifyAnswers(input: {
  state: ClarifyAnswerState
  questions: readonly ClarifyQuestion[]
  status: string
  alreadySealed: ReadonlySet<string>
  incoming: ClarifyAnswer[]
  directive: ClarifyDirective | null
  requestedDirective?: ClarifyDirective
  sealedBy?: string
  sealedByRole?: TaskActorRole
  now: number
}) {
  const merged = mergeSealedAnswers(
    projectClarifyAnswers(input.state).answers ?? [],
    input.incoming,
  )
  const sealed = new Set([...input.alreadySealed, ...input.incoming.map((a) => a.questionId)])
  const fullySealed = input.questions.every((q) => sealed.has(q.id))
  const flipNow = fullySealed && input.status !== 'answered'
  const directive =
    input.status === 'answered'
      ? (input.directive ?? 'continue')
      : (input.requestedDirective ?? input.directive ?? 'continue')
  const freeze = flipNow && input.sealedBy !== undefined && input.sealedByRole !== undefined
  const attributions = freeze
    ? freezeAnswerAttributions({
        answers: merged,
        draftAnswers: input.state.drafts,
        draftAttributions: input.state.attributions,
        submitter: { userId: input.sealedBy!, role: input.sealedByRole! },
        now: input.now,
      })
    : input.state.attributions
  return {
    incoming: input.incoming,
    state: clarifyAnswerState(merged, freeze ? null : input.state.drafts, attributions),
    fullySealed,
    flipNow,
    directive,
    freeze,
    sealedBy: input.sealedBy,
    sealedByRole: input.sealedByRole,
    now: input.now,
  }
}

/** 重开只清答案与 answeredAt；取消 / 放弃只改轮次终态。其余字段继续保留。 */
export function clarifyRoundTransition(kind: 'reopen' | 'cancel' | 'abandon', now: number) {
  switch (kind) {
    case 'reopen':
      return { status: 'awaiting_human' as const, answers: null, answeredAt: null }
    case 'cancel':
      return { status: 'canceled' as const }
    case 'abandon':
      return { status: 'abandoned' as const, abandonedAt: now }
  }
}
