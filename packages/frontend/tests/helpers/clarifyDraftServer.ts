// RFC-750 — the server's side of the clarify answers, for tests (design §8.4).
//
// What the RFC is about happens between a page and a server that refuses a save typed on another version, so a
// fixed answer cannot stand in for it. This one decides as the endpoints do (design §2): the version a draft gets,
// whose it stays, what is looked at first, what a refusal carries, and what a submission, a cancellation and a
// repair do to the drafts. `rfc750-clarify-draft-server.test.ts` walks it through the sequences the real endpoints
// pass, so a page tested against it is tested against what the server does.
//
// Left out, because no case here needs it: permissions, follow-ups, the question set key of a mind map, the task
// board, and the refusal to submit a round once more that was answered and then opened again (design §10).
//
// It reads no file of the backend and uses no test library, because the random walk stands on it as well.
import {
  ClarifyDraftSaveBodySchema,
  SubmitClarifyAnswersSchema,
  clarifyDecisionsEqual,
  mergeSealedAnswers,
  withoutStaleClarifySkip,
  type ClarifyAnswer,
  type ClarifyAnswerAttributions,
  type ClarifyDraftRefusal,
  type ClarifyDraftValue,
  type ClarifyQuestion,
  type ClarifyRound,
  type TaskActorRole,
} from '@agent-workflow/shared'

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

export interface ClarifyAccount {
  readonly role: TaskActorRole
  readonly displayName?: string
}

export interface ServerReply {
  readonly status: number
  readonly body: unknown
}

/** What the server holds of one round. */
export interface StoredClarifyRound {
  status: ClarifyRound['status']
  submittedByRole: TaskActorRole | null
  drafts: Record<string, { answer: ClarifyDraftValue; updatedAt: number }>
  attributions: ClarifyAnswerAttributions
  /** The submitted ones, in the order they were stored. */
  answers: ClarifyAnswer[]
}

/** What the other pages of the task are told when somebody changed a draft. */
export interface ClarifyDraftFrame {
  type: 'clarify.draft.updated'
  nodeRunId: string
  roundId: string
  questionId: string
  editor: { userId: string; displayName: string; role: TaskActorRole }
  ts: number
}

export interface ClarifyDraftServer {
  /** Drafts, attributions and submitted answers in it are taken over as stored. */
  addRound(round: ClarifyRound): void
  addQuestions(nodeRunId: string, questions: readonly ClarifyQuestion[]): void
  /** A draft that is already there when the case begins. `by: null`: nobody is recorded for it. */
  seedDraft(
    nodeRunId: string,
    questionId: string,
    value: Partial<ClarifyDraftValue>,
    from: { by: string | null; updatedAt?: number },
  ): number
  /** PUT /api/clarify/:nodeRunId/draft */
  save(by: string, nodeRunId: string, body: unknown): ServerReply
  /** POST /api/clarify/:nodeRunId/answers */
  submit(by: string, nodeRunId: string, body: unknown): ServerReply
  /** GET /api/clarify/:nodeRunId */
  get(nodeRunId: string): ServerReply
  /** The round as a page gets it now. */
  shown(nodeRunId: string): ClarifyRound
  /** Somebody who has just looked saves this answer; returns its version. */
  write(
    by: string,
    nodeRunId: string,
    questionId: string,
    value: Partial<ClarifyDraftValue>,
  ): number
  /** Somebody submits these questions; the round is answered once every question is. */
  submitQuestions(
    by: string,
    nodeRunId: string,
    answers: Readonly<Record<string, Partial<ClarifyDraftValue>>>,
  ): void
  /** The round is closed without answers. */
  cancel(nodeRunId: string): void
  /** A task repair opens the round again. Submitted answers are gone; the drafts of a canceled round are not. */
  reopen(nodeRunId: string): void
  stored(nodeRunId: string): StoredClarifyRound
  /** Where the task's question list has the questions submitted so far. A repair does not take them out of it. */
  listed(nodeRunId: string): Record<string, 'staged' | 'processing'>
  rounds(): ClarifyRound[]
  /** What the other pages were told, in order. */
  readonly announced: readonly ClarifyDraftFrame[]
}

interface RoundState extends StoredClarifyRound {
  /** Everything of the round that neither a draft nor a submission touches. */
  round: ClarifyRound
  listed: Record<string, 'staged' | 'processing'>
}

function draftValue(answer: Partial<ClarifyDraftValue>): ClarifyDraftValue {
  return {
    selectedOptionIndices: [...(answer.selectedOptionIndices ?? [])],
    customText: answer.customText ?? '',
    ...(answer.decision === undefined ? {} : { decision: answer.decision }),
    ...(answer.confirmedBasis ? { confirmedBasis: answer.confirmedBasis } : {}),
  }
}

/** What a submission goes by when it asks whose answer this was; the confirmation is not part of it. */
function sameChoice(a: ClarifyDraftValue, b: ClarifyDraftValue): boolean {
  const indices = (value: ClarifyDraftValue) =>
    [...value.selectedOptionIndices].sort((x, y) => x - y).join()
  return (
    indices(a) === indices(b) &&
    a.customText === b.customText &&
    clarifyDecisionsEqual(a.decision, b.decision)
  )
}

function sameAnswer(a: ClarifyDraftValue, b: ClarifyDraftValue): boolean {
  return sameChoice(a, b) && a.confirmedBasis === b.confirmedBasis
}

function refusal(status: number, code: string, message: string, details?: unknown): ServerReply {
  return {
    status,
    body: { ok: false, code, message, ...(details === undefined ? {} : { details }) },
  }
}

export function createClarifyDraftServer({
  now,
  accounts,
}: {
  /** The server's clock, in milliseconds. It may stand still or go back. */
  now: () => number
  /** Who may answer, by user id. */
  accounts: Readonly<Record<string, ClarifyAccount>>
}): ClarifyDraftServer {
  const rounds = new Map<string, RoundState>()
  const announced: ClarifyDraftFrame[] = []

  const account = (id: string): ClarifyAccount => {
    const found = accounts[id]
    if (found === undefined) throw new Error(`the test server knows no account '${id}'`)
    return found
  }
  const stateOf = (nodeRunId: string): RoundState => {
    const found = rounds.get(nodeRunId)
    if (found === undefined) throw new Error(`the test server has no round at '${nodeRunId}'`)
    return found
  }
  const noSession = refusal(404, 'clarify-session-not-found', 'clarify session not found')

  const save: ClarifyDraftServer['save'] = (by, nodeRunId, body) => {
    const parsed = ClarifyDraftSaveBodySchema.safeParse(body)
    if (!parsed.success) return refusal(422, 'clarify-draft-invalid', 'invalid clarify draft body')
    const state = rounds.get(nodeRunId)
    if (state === undefined) return noSession
    const { roundId, questionId, ifUpdatedAt } = parsed.data
    if (state.round.id !== roundId) {
      return refusal(404, 'clarify-round-not-found', `clarify round '${roundId}' not found`)
    }
    if (state.status !== 'awaiting_human') {
      return refusal(409, 'clarify-round-not-awaiting', `round '${roundId}' takes no answers now`)
    }
    const named = state.round.questions.filter((question) => question.id === questionId)
    if (named.length === 0) {
      return refusal(404, 'clarify-question-not-found', `no question '${questionId}'`)
    }
    if (named.length > 1) {
      return refusal(409, 'clarify-question-ambiguous', `two questions are called '${questionId}'`)
    }

    const answer = withoutStaleClarifySkip(draftValue(parsed.data))
    const draft = state.drafts[questionId]
    const owner = state.attributions[questionId]
    let renewed = false
    if (ifUpdatedAt !== undefined) {
      const refuse = (stored: StoredAnswer): ServerReply => {
        const details: ClarifyDraftRefusal = { resource: 'clarify-draft', questionId, ...stored }
        return refusal(
          409,
          'resource-operation-stale',
          `question '${questionId}' changed since this answer was typed; the answer was not saved`,
          structuredClone(details),
        )
      }
      const submitted = state.answers.find((entry) => entry.questionId === questionId)
      if (submitted !== undefined) {
        return refuse({ state: 'submitted', answer: draftValue(submitted) })
      }
      if ((draft?.updatedAt ?? null) !== ifUpdatedAt) {
        return refuse(
          draft === undefined
            ? { state: 'none' }
            : {
                state: 'draft',
                answer: draft.answer,
                updatedAt: draft.updatedAt,
                editor: owner === undefined ? null : { userId: owner.userId, role: owner.role },
              },
        )
      }
      // The same answer again moves the version and nothing else: only a newer version turns away an
      // older save that is still on its way.
      renewed = draft !== undefined && owner !== undefined && sameAnswer(draft.answer, answer)
    }

    const time = now()
    const updatedAt = draft === undefined ? time : Math.max(time, draft.updatedAt + 1)
    const { role, displayName = by } = account(by)
    state.drafts[questionId] = { answer, updatedAt }
    state.attributions[questionId] =
      renewed && owner !== undefined ? { ...owner, updatedAt } : { userId: by, role, updatedAt }
    if (!renewed) {
      announced.push({
        type: 'clarify.draft.updated',
        nodeRunId,
        roundId,
        questionId,
        editor: { userId: by, displayName, role },
        ts: updatedAt,
      })
    }
    return { status: 200, body: { ok: true, roundId, questionId, updatedAt } }
  }

  const submit: ClarifyDraftServer['submit'] = (by, nodeRunId, body) => {
    const parsed = SubmitClarifyAnswersSchema.safeParse(body)
    if (!parsed.success) {
      return refusal(422, 'clarify-answers-invalid', 'invalid clarify answers body')
    }
    const state = rounds.get(nodeRunId)
    if (state === undefined) return noSession
    const { round } = state
    const { answers, defer, directive, ifMatchIteration, questionIds } = parsed.data
    const submitted = new Set(state.answers.map((entry) => entry.questionId))
    let incoming = answers.flatMap((entry): ClarifyAnswer[] => {
      const question = round.questions.find((candidate) => candidate.id === entry.questionId)
      if (question === undefined) return []
      const chosen = entry.selectedOptionIndices.filter((index) => index < question.options.length)
      return [
        withoutStaleClarifySkip({
          questionId: entry.questionId,
          ...draftValue({ ...entry, selectedOptionIndices: chosen }),
          selectedOptionLabels: chosen.map((index) => question.options[index]!.label),
        }),
      ]
    })
    if (defer === true) {
      if (state.status === 'canceled' || state.status === 'abandoned') {
        return refusal(409, 'clarify-round-terminal', `round '${round.id}' is closed`)
      }
      if (questionIds !== undefined) {
        incoming = incoming.filter((entry) => questionIds.includes(entry.questionId))
      }
      const declared = parsed.data.resubmitQuestionIds ?? []
      const undeclared = incoming.find(
        ({ questionId }) => submitted.has(questionId) && !declared.includes(questionId),
      )
      if (undeclared !== undefined) {
        return refusal(
          409,
          'clarify-question-already-sealed',
          `question '${undeclared.questionId}' has been submitted`,
        )
      }
    } else {
      if (state.status !== 'awaiting_human') {
        return refusal(409, 'clarify-already-answered', `round '${round.id}' has been answered`)
      }
      if (ifMatchIteration !== undefined && ifMatchIteration !== round.iteration) {
        return refusal(409, 'clarify-iteration-mismatch', `round '${round.id}' has moved on`)
      }
      incoming = incoming.filter(({ questionId }) => !submitted.has(questionId))
    }

    const ids = incoming.map((entry) => entry.questionId)
    for (const id of ids) state.listed[id] = defer === true ? 'staged' : 'processing'
    state.answers = mergeSealedAnswers(state.answers, incoming)
    const complete = round.questions.every(({ id }) =>
      state.answers.some((entry) => entry.questionId === id),
    )
    if (complete && state.status === 'awaiting_human') {
      const time = now()
      const { role } = account(by)
      const attributions: ClarifyAnswerAttributions = {}
      for (const entry of state.answers) {
        const owner = state.attributions[entry.questionId]
        const draft = state.drafts[entry.questionId]
        attributions[entry.questionId] =
          owner !== undefined && draft !== undefined && sameChoice(draft.answer, entry)
            ? owner
            : { userId: by, role, updatedAt: Math.max(time, owner?.updatedAt ?? time) }
      }
      state.attributions = attributions
      state.drafts = {}
      state.status = 'answered'
      state.submittedByRole = role
      Object.assign(round, { answeredAt: time, answeredBy: by, directive })
    }
    const sealed = {
      sealedQuestionIds: ids.filter((id) => !submitted.has(id)),
      roundFullySealed: complete,
    }
    if (defer === true) {
      return {
        status: 200,
        body: {
          ok: true,
          kind: 'seal',
          resealedQuestionIds: ids.filter((id) => submitted.has(id)),
          ...sealed,
        },
      }
    }
    return {
      status: 200,
      body: {
        ok: true,
        kind: 'autodispatch',
        taskId: round.taskId,
        receipt: {
          operationId: `submit-${round.id}`,
          gate: { kind: 'clarify', ref: nodeRunId },
          gateRevision: 1,
          taskRevision: 1,
          acceptedAt: now(),
          replayed: false,
        },
        roundKind: round.kind,
        reruns: [],
        dispatchedEntryIds: [],
        deferred: [],
        ...sealed,
      },
    }
  }

  const shown: ClarifyDraftServer['shown'] = (nodeRunId) => {
    const { round, status, submittedByRole, drafts, attributions, answers } = stateOf(nodeRunId)
    const saved = Object.entries(drafts)
    return structuredClone({
      ...round,
      status,
      submittedByRole,
      ...(answers.length === 0 ? {} : { answers }),
      draftAnswers:
        saved.length === 0
          ? null
          : Object.fromEntries(saved.map(([id, { answer }]) => [id, answer])),
      answerAttributions: Object.keys(attributions).length === 0 ? null : attributions,
    })
  }

  return {
    addRound(given) {
      const {
        answers = [],
        draftAnswers,
        answerAttributions,
        submittedByRole = null,
        ...round
      } = structuredClone(given)
      const attributions = answerAttributions ?? {}
      const drafts: RoundState['drafts'] = {}
      for (const [id, value] of Object.entries(draftAnswers ?? {})) {
        const updatedAt = attributions[id]?.updatedAt ?? now()
        drafts[id] = { answer: draftValue(value), updatedAt }
      }
      rounds.set(round.intermediaryNodeRunId, {
        round,
        status: round.status,
        submittedByRole,
        drafts,
        attributions,
        answers,
        listed: Object.fromEntries(
          answers.map(({ questionId }) => [
            questionId,
            round.status === 'answered' ? 'processing' : 'staged',
          ]),
        ),
      })
    },
    addQuestions(nodeRunId, questions) {
      stateOf(nodeRunId).round.questions.push(...structuredClone(questions))
    },
    seedDraft(nodeRunId, questionId, value, { by, updatedAt = now() }) {
      const state = stateOf(nodeRunId)
      state.drafts[questionId] = { answer: draftValue(value), updatedAt }
      if (by === null) delete state.attributions[questionId]
      else state.attributions[questionId] = { userId: by, role: account(by).role, updatedAt }
      return updatedAt
    },
    save,
    submit,
    get: (nodeRunId) =>
      rounds.has(nodeRunId) ? { status: 200, body: shown(nodeRunId) } : noSession,
    shown,
    write(by, nodeRunId, questionId, value) {
      const { round, drafts } = stateOf(nodeRunId)
      const reply = save(by, nodeRunId, {
        ...draftValue(value),
        roundId: round.id,
        questionId,
        ifUpdatedAt: drafts[questionId]?.updatedAt ?? null,
      })
      if (reply.status !== 200) throw new Error(`not saved: ${JSON.stringify(reply.body)}`)
      return (reply.body as { updatedAt: number }).updatedAt
    },
    submitQuestions(by, nodeRunId, answers) {
      const reply = submit(by, nodeRunId, {
        defer: true,
        answers: Object.entries(answers).map(([questionId, value]) => ({
          questionId,
          selectedOptionLabels: [],
          ...draftValue(value),
        })),
      })
      if (reply.status !== 200) throw new Error(`not submitted: ${JSON.stringify(reply.body)}`)
    },
    cancel(nodeRunId) {
      const state = stateOf(nodeRunId)
      if (state.status !== 'awaiting_human') throw new Error('only an open round is canceled')
      state.status = 'canceled'
      state.round.terminatedAs = 'canceled'
    },
    reopen(nodeRunId) {
      const state = stateOf(nodeRunId)
      if (state.status === 'awaiting_human') throw new Error('only a closed round is opened again')
      state.status = 'awaiting_human'
      state.answers = []
      Object.assign(state.round, { terminatedAs: null, answeredAt: null })
    },
    stored(nodeRunId) {
      const { round: _round, listed: _listed, ...held } = stateOf(nodeRunId)
      return structuredClone(held)
    },
    listed: (nodeRunId) => ({ ...stateOf(nodeRunId).listed }),
    rounds: () => [...rounds.keys()].map(shown),
    announced,
  }
}

type WithoutTarget<T> = T extends unknown ? Omit<T, 'resource' | 'questionId'> : never
type StoredAnswer = WithoutTarget<ClarifyDraftRefusal>

// ---------------------------------------------------------------------------
// The way there and back
// ---------------------------------------------------------------------------

/**
 * One request. What the server does with it and what the page hears of it are two things: an answer can get lost
 * after the request was handled, and a request the page has given up on can still arrive.
 */
export class ClarifyRequest {
  /** The server's answer, once the request has arrived there. Until `answer()` a case can put another in its place. */
  reply: ServerReply | null = null
  /** The page has heard how it ended. */
  over = false
  /** What the page hears; rejects when it gets no answer. */
  readonly outcome: Promise<ServerReply>
  private resolve!: (reply: ServerReply) => void
  private reject!: (reason: Error) => void

  constructor(
    readonly kind: string,
    /** The account that sent it; null when nobody is signed in. */
    readonly by: string | null,
    readonly nodeRunId: string,
    readonly body: unknown,
    private readonly handle: () => ServerReply,
  ) {
    this.outcome = new Promise((resolve, reject) => {
      this.resolve = resolve
      this.reject = reject
    })
  }

  /** The server handles it, once. The page hears nothing yet. */
  arrive(): ServerReply {
    this.reply ??= this.handle()
    return this.reply
  }

  /** The page gets the server's answer. */
  answer(): void {
    if (this.over) return
    const reply = this.arrive()
    this.over = true
    this.resolve(reply)
  }

  /** The page gets an error from somewhere before the server. */
  refuse(status: number, code = `http-${status}`): void {
    if (this.over) return
    this.over = true
    this.resolve(refusal(status, code, `refused with ${status}`))
  }

  /** The page gets no answer: the connection broke, or it waited too long. The request can still arrive. */
  lose(): void {
    if (this.over) return
    this.over = true
    this.reject(new TypeError('Failed to fetch'))
  }
}

// ---------------------------------------------------------------------------
// What to put in
// ---------------------------------------------------------------------------

export function clarifyQuestion(
  id: string,
  over: Partial<ClarifyQuestion> & { labels?: readonly string[] } = {},
): ClarifyQuestion {
  const { labels = ['First', 'Second'], ...rest } = over
  return {
    id,
    title: `Question ${id}`,
    kind: 'single',
    recommended: false,
    options: labels.map((label) => ({
      label,
      description: '',
      recommended: false,
      recommendationReason: '',
    })),
    ...rest,
  }
}

/** An open round with the questions `q1` and `q2`, no draft and nothing submitted. */
export function clarifyRound(over: Partial<ClarifyRound> = {}): ClarifyRound {
  return {
    id: 'round-1',
    taskId: 'task-1',
    kind: 'self',
    askingNodeId: 'designer',
    askingNodeRunId: 'run-designer',
    askingShardKey: null,
    intermediaryNodeId: 'clarify',
    intermediaryNodeRunId: 'run-clarify',
    intermediaryNodeTitle: null,
    targetConsumerNodeId: null,
    loopIter: 0,
    iteration: 0,
    questions: [clarifyQuestion('q1'), clarifyQuestion('q2')],
    status: 'awaiting_human',
    terminatedAs: null,
    directive: null,
    sessionMode: null,
    designerRunTriggeredAt: null,
    abandonedAt: null,
    createdAt: 1_700_000_000_000,
    answeredAt: null,
    answeredBy: null,
    submittedByRole: null,
    draftAnswers: null,
    answerAttributions: null,
    ...over,
  }
}
