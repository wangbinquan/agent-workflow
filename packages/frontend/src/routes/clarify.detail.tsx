import { DecisionReviewDialog } from '@/components/clarify/mindmap/DecisionReviewDialog'
import { DecisionDetails } from '@/components/clarify/mindmap/DecisionDetails'
import {
  clarifyAnswerBasis,
  clarifyCategoryPaths,
  clarifyContentKey,
  clarifyFollowupContext,
  ClarifyMindmapConfigSchema,
  clarifySkipStatus,
  effectiveClarifyAnswers,
  clarifyQuestionSetKey,
  isClarifyAnswerConfirmed,
  isMindmapRound,
  withoutStaleClarifySkip,
  WRAPPER_STARTED_ANEW,
  type ClarifyQuestion,
} from '@agent-workflow/shared'
import { MindmapWorkspace } from '@/components/clarify/mindmap/MindmapWorkspace'
// /clarify/$nodeRunId — RFC-023 PR-C T23.
//
// Detail page for one clarify session. Renders:
//   1. Context card (asking agent · iteration · shard if any).
//   2. Truncation warning bar (when the agent over-emitted).
//   3. Shard switcher (only when the same task + clarifyNodeId has ≥ 2
//      awaiting_human sessions across different sourceShardKeys).
//   4. QuestionForm list (each question gets its own QuestionForm; every answer
//      goes to this browser at once and to the server soon after, through the
//      queue of the round in lib/clarify/roundQueue).
//   5. Submit button + draft saving indicator.
//   6. History rows (other answered sessions for the same agent+clarify
//      pair) underneath, read-only.
//
// The session is fetched via `GET /api/clarify/:nodeRunId`. The peer
// awaiting sessions for the shard switcher come from
// `GET /api/clarify?status=awaiting_human&taskId=…`.

import { CLARIFY_QUERY_KEYS, TASK_QUERY_KEYS } from '@/lib/query-keys'
import {
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type MutationState,
} from '@tanstack/react-query'
import { Link, createRoute, useNavigate } from '@tanstack/react-router'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  ClarifyAnswer,
  ClarifyDirective,
  ClarifyRound,
  ClarifyRoundSummary,
  SubmitClarifyAnswers,
  SubmitClarifyAnswersResponse,
  WorkflowDefinition,
} from '@agent-workflow/shared'
import { api, type ApiError } from '@/api/client'
import { AttributionChip } from '@/components/AttributionChip'
import { ErrorBanner } from '@/components/ErrorBanner'
import { FeedbackStack } from '@/components/FeedbackStack'
import { LoadingState } from '@/components/LoadingState'
import { NoticeBanner } from '@/components/NoticeBanner'
import { PageHeader } from '@/components/PageHeader'
import { PeerNav } from '@/components/PeerNav'
import { StatusChip } from '@/components/StatusChip'
import { QuestionForm, type QuestionFormHandle } from '@/components/clarify/QuestionForm'
import { ClarifyQuestionHandler } from '@/components/clarify/ClarifyQuestionHandler'
import { UnsavedChangesGuard } from '@/components/split/UnsavedChangesGuard'
import type { TaskQuestionEntry } from '@/components/tasks/TaskQuestionList'
import {
  ClarifyQuestionFrame,
  DamagedAnswerNotice,
  KeptAnswersLine,
  sendsToTask,
  StoppedByQuestionsError,
  type StoppedByQuestions,
} from '@/components/clarify/KeptAnswerNotice'
import {
  UnsyncedSubmitConfirm,
  type UnsyncedSubmitConfirmHandle,
} from '@/components/clarify/UnsyncedSubmitConfirm'
import { isAnswerFilled } from '@/lib/clarify/answers'
import { useClarifyFollowup } from '@/hooks/useClarifyFollowup'
import { actorInForce, useActor } from '@/hooks/useActor'
import { useExecutionAvailability } from '@/hooks/useExecutionAvailability'
import { useUserLookup } from '@/hooks/useUserLookup'
import { Dialog } from '@/components/Dialog'
import { useClarifyWs } from '@/hooks/useClarifyWs'
import { ClarifyAnswerChangedError } from '@/lib/clarify/durability'
import { fetchClarifyRoundAgain } from '@/lib/clarify/fetchRound'
import {
  clarifyRoundQueues,
  closedRoundView,
  shownDraftStatus,
  type ClarifyRoundSession,
  type ClarifyRoundView,
} from '@/lib/clarify/roundQueue'
import { emptyClarifyAnswer } from '@/lib/clarify/unconfirmed'
import { goToTaskDetail } from '@/lib/nav/taskNav'
import { resolveNodeNameFromSnapshot } from '@/lib/node-names'
import { Route as RootRoute } from './__root'

/** RFC-058: REST returns a single ClarifyRound shape with `kind` discriminator. */
type ClarifyDetailEntry = ClarifyRound

export const Route = createRoute({
  getParentRoute: () => RootRoute,
  path: '/clarify/$nodeRunId',
  component: ClarifyDetailPage,
})

/** Of every round: the page keeps no record of its own, and is gone when it is left (§5.5). */
const SUBMISSIONS = ['clarify', 'submission'] as const

interface Submission {
  roundId: string
  directive: ClarifyDirective
  /** What the page showed at the click. It may have drawn something newer when the mutation starts. */
  clicked: ClarifyRoundView
  /** The questions that could not be answered then. One that is closed since stops the submission. */
  locked: ReadonlySet<string>
}

function isSubmissionOf(
  roundId: string | undefined,
  { variables }: MutationState<unknown, Error, unknown>,
): boolean {
  return (variables as Submission | undefined)?.roundId === roundId
}

interface Submitted {
  resp: SubmitClarifyAnswersResponse
  /** The page may show another one by now. */
  round: ClarifyRound
  /** The round was left before the answers went out, also if the user is back by now. */
  hasLeft: boolean
}

const NO_ANSWERS: Readonly<Record<string, ClarifyAnswer>> = {}
const NO_QUESTIONS: readonly string[] = []

/** The answers in the forms, by question; the same object as `before` while none of them changed. */
function answersInForms(
  view: ClarifyRoundView,
  before: Record<string, ClarifyAnswer>,
): Record<string, ClarifyAnswer> {
  const shown = Object.entries(view.questions)
  const isSame =
    shown.length === Object.keys(before).length &&
    shown.every(([id, { answer }]) => before[id] === answer)
  return isSame ? before : Object.fromEntries(shown.map(([id, { answer }]) => [id, answer]))
}

/** Right above them the page says why nothing was submitted. */
function goToButtons(group: HTMLDivElement | null): void {
  group?.focus()
  group?.scrollIntoView({ block: 'nearest' })
}

export function ClarifyDetailPage() {
  const { t } = useTranslation()
  const execution = useExecutionAvailability('task')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const nodeRunId = (Route as any).useParams().nodeRunId as string
  const qc = useQueryClient()
  const navigate = useNavigate()

  const session = useQuery<ClarifyDetailEntry>({
    queryKey: CLARIFY_QUERY_KEYS.detail(nodeRunId),
    queryFn: ({ signal }) => api.get<ClarifyRound>(`/api/clarify/${nodeRunId}`, undefined, signal),
    refetchOnWindowFocus: false,
    // RFC-372 O8: a follow-up generates in the background; the task-channel
    // frame refreshes this early, polling covers a missed frame.
    refetchInterval: (query) => (query.state.data?.followup?.state === 'running' ? 1500 : false),
  })

  // RFC-037: fetch the host task once we know the taskId so the header can
  // render the user-supplied task name as a breadcrumb. Cheap because tasks
  // detail is already React-Query-cached if the user came from /tasks.
  // 用户 2026-07-02: also carries the frozen workflowSnapshot so this page
  // resolves node display names (提问节点 / 处理节点 / 中间节点) instead of raw
  // ids. Same queryKey as ClarifyQuestionHandler (rendered per question below),
  // so the two dedupe to ONE request.
  const taskQuery = useQuery<{
    name: string
    status?: string
    inputs?: Record<string, string>
    workflowSnapshot?: WorkflowDefinition
  }>({
    queryKey: [...TASK_QUERY_KEYS.detail(session.data?.taskId ?? null), 'snapshot'],
    queryFn: ({ signal }) =>
      api.get(`/api/tasks/${session.data?.taskId}`, undefined, signal) as Promise<{
        name: string
        status?: string
        inputs?: Record<string, string>
        workflowSnapshot?: WorkflowDefinition
      }>,
    enabled: typeof session.data?.taskId === 'string',
    refetchOnWindowFocus: false,
  })
  // 节点名解析（title → agentName → id 回退）；快照未载/查无节点时回退原 id。
  const workflowSnapshot = taskQuery.data?.workflowSnapshot
  const nodeName = (id: string) => resolveNodeNameFromSnapshot(workflowSnapshot, id, t) ?? id
  // RFC-490: the categories configured on the frozen clarify node, so one nobody asked
  // about yet still shows. First round only: every round is its own map, and a category
  // without questions in a later round may simply have been covered before.
  const roundIteration = session.data?.iteration
  const gateNodeId = session.data?.intermediaryNodeId
  const mindmapCategoryPaths = useMemo(() => {
    if (roundIteration !== 0) return []
    const gate = (workflowSnapshot?.nodes ?? []).find((node) => node.id === gateNodeId)
    const config = ClarifyMindmapConfigSchema.safeParse(
      (gate as { mindmap?: unknown } | undefined)?.mindmap,
    )
    return config.success ? clarifyCategoryPaths(config.data.categories) : []
  }, [roundIteration, gateNodeId, workflowSnapshot])
  // RFC-490: what the task was launched with, readable from the map's root.
  const launchInputs = taskQuery.data?.inputs
  const mindmapTaskInputs = useMemo(() => {
    if (!launchInputs) return []
    const declared = workflowSnapshot?.inputs ?? []
    const labels = new Map(declared.map((input) => [input.key, input.label]))
    const keys = new Set([...declared.map((input) => input.key), ...Object.keys(launchInputs)])
    return [...keys]
      .filter((key) => launchInputs[key]?.trim())
      .map((key) => ({ label: labels.get(key) ?? key, value: launchInputs[key]! }))
  }, [launchInputs, workflowSnapshot])

  // RFC-128 P4 (T10) — coordination grey-out. Read the task's per-question seal /
  // dispatch state so this page can render any question already sealed/dispatched via
  // the centralized answer pane or the board as read-only AND exclude it from submit —
  // never re-sealing / re-dispatching a sibling another channel already handled
  // (dispatched_at IS NULL CAS is the backend backstop; this is the UX layer).
  // Defensive: retry:false + non-array guard ⇒ a non-member / unmocked response yields
  // an empty locked set ⇒ byte-for-byte the pre-RFC-128 page (golden lock).
  const taskQuestionsQuery = useQuery<TaskQuestionEntry[], ApiError>({
    queryKey: TASK_QUERY_KEYS.questions(session.data?.taskId ?? null),
    queryFn: ({ signal }) =>
      api.get(`/api/tasks/${session.data?.taskId}/questions`, undefined, signal),
    enabled: typeof session.data?.taskId === 'string',
    retry: false,
  })
  const handledQuestionIds = useMemo(() => {
    const data = taskQuestionsQuery.data
    const handled = new Set<string>()
    if (!Array.isArray(data)) return handled
    for (const e of data) {
      // RFC-128 P4 (Codex P2-1): clarify question ids are agent-provided + round-local, so a
      // sibling round can reuse the same id. Only THIS round's entries (originNodeRunId ==
      // this clarify node-run id) may lock a question here — otherwise sealing q1 in another
      // round would wrongly grey out this round's q1.
      if (e.originNodeRunId !== nodeRunId) continue
      // sealed (answered here or via the pane) OR already dispatched (processing /
      // awaiting_confirm / done). dispatched ⇒ sealed, but OR both to match design §6
      // ("已 seal / 已下发的题") and stay robust to any backend skew.
      if (
        e.sealed ||
        e.phase === 'processing' ||
        e.phase === 'awaiting_confirm' ||
        e.phase === 'done'
      ) {
        handled.add(e.questionId)
      }
    }
    return handled
  }, [taskQuestionsQuery.data, nodeRunId])

  // Subscribe to the host task's WS channel for clarify.* events so
  // sibling tabs picking up the same session see a real-time re-fetch
  // when the other tab submits.
  // RFC-099 (D14) — live "X just edited question N" hint, auto-cleared.
  const actorQuery = useActor()
  const userId = actorInForce(actorQuery)?.user.id ?? null
  const [draftHint, setDraftHint] = useState<{ name: string; question: string } | null>(null)
  const draftHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useClarifyWs({
    taskId: session.data?.taskId ?? null,
    intermediaryNodeRunId: nodeRunId,
    onDraftUpdated: (frame) => {
      const myId = actorQuery.data?.user.id
      if (myId !== undefined && frame.editor.userId === myId) return
      const question = session.data?.questions.find((q) => q.id === frame.questionId)
      setDraftHint({ name: frame.editor.displayName, question: question?.title ?? '' })
      if (draftHintTimerRef.current !== null) clearTimeout(draftHintTimerRef.current)
      draftHintTimerRef.current = setTimeout(() => setDraftHint(null), 5000)
    },
  })

  // ----------------------------------------------------------------------
  // RFC-750 §5.2 — what the forms show comes from the queue of the round: the
  // answers of this browser that the server has not confirmed, put next to what
  // the server holds. Neither of the two wins by itself; where they differ, the
  // queue shows the server's and asks (lib/clarify/unconfirmed).
  // ----------------------------------------------------------------------

  const [answers, setAnswers] = useState<Record<string, ClarifyAnswer>>({})
  const [reviewOpen, setReviewOpen] = useState(false)
  const [reviewDirective, setReviewDirective] = useState<ClarifyDirective>('stop')
  const [focusRequest, setFocusRequest] = useState<{ questionId: string; sequence: number }>()
  const [followupError, setFollowupError] = useState<unknown>(null)
  const latestSession = useRef(session.data)
  latestSession.current = session.data
  const latestUserId = useRef(userId)
  latestUserId.current = userId
  // RFC-162: per-question scope (designer ↔ questioner) removed — cross unified with self.
  const [draftLoaded, setDraftLoaded] = useState(false)
  const [openedDraft, setOpenedDraft] = useState<{
    session: ClarifyRoundSession
    view: ClarifyRoundView
  } | null>(null)
  // null: this browser is still being read, or the page has just changed to this round.
  const draft =
    draftLoaded && openedDraft?.session.roundId === session.data?.id ? openedDraft : null
  // A round that takes no answers any more does not wait for that. Its forms have to be there with
  // the first commit: the router then brings the page back to where it was left, and a page without
  // them is too short to be scrolled there.
  const closed = useMemo(() => {
    const view = session.data === undefined ? null : closedRoundView(session.data)
    return view === null ? null : { view, answers: answersInForms(view, {}) }
  }, [session.data])
  /** What the page shows; null: an open round, and this browser is still being read. */
  const view = draft?.view ?? closed?.view ?? null
  // Also while a save is still under way: what the user typed last is not what was submitted.
  const visibleAnswers = closed?.answers ?? (draft === null ? NO_ANSWERS : answers)
  // The route guard tracks LOCAL durability only. Once IndexedDB acks the
  // latest generation it is safe to leave even while server sync/retry remains.
  const localDraftDirtyRef = useRef<string | null>(null)
  // Resolve attribution ids (per-question editors + submitter) to names.
  const attributionUserIds = useMemo(() => {
    const s = session.data
    if (s === undefined) return [] as string[]
    return [
      ...Object.values(s.answerAttributions ?? {}).map((a) => a.userId),
      ...(s.answeredBy !== null ? [s.answeredBy] : []),
    ]
  }, [session.data])
  const attributionLookup = useUserLookup(attributionUserIds)
  // RFC-051: `initialFocusedRef` is declared up here (alongside the other
  // session-scoped refs) instead of further down with the keyboard-nav
  // refs, because the reset-on-nodeRunId effect right below needs to
  // clear it. Same-route nav between two clarify sessions reuses this
  // component, so per-session refs must be reachable by the reset.
  const initialFocusedRef = useRef(false)

  // RFC-051: same-route navigation between two clarify sessions (e.g.
  // clicking through the inbox queue from session A's nodeRunId to
  // session B's) keeps this ClarifyDetailPage mounted — TanStack Router
  // reuses the component when only the path param changes. Without
  // resetting on `nodeRunId` flip, all of this would still be about the
  // previous session. Question ids are unique only within a round: the new
  // session's forms would be missing (the user-reported bug), or show the
  // answers of the old one.
  //
  // We reset state here rather than putting `key={nodeRunId}` on the
  // route component because the surrounding `useClarifyWs` hook prefers
  // a stable mount — remounting tears down + reconnects the WS for the
  // same taskId on every clarify swap, which is wasteful and racy.
  useEffect(() => {
    localDraftDirtyRef.current = null
    setAnswers({})
    setReviewOpen(false)
    setStopClickedAt(null)
    setReviewDirective('stop')
    setFocusRequest(undefined)
    setFollowupError(null)
    setDraftLoaded(false)
    setOpenedDraft(null)
    initialFocusedRef.current = false
    setDraftHint(null)
  }, [nodeRunId])

  const roundId = session.data?.id
  useEffect(() => {
    const round = latestSession.current
    if (round === undefined || round.id !== roundId) return
    const opened = clarifyRoundQueues.open({
      round,
      userId: latestUserId.current,
      fetchRound: () => fetchClarifyRoundAgain(qc, nodeRunId),
    })
    const show = (): void => {
      const view = opened.getView()
      localDraftDirtyRef.current = view.localDirty ? round.id : null
      setOpenedDraft({ session: opened, view })
      setAnswers((before) => answersInForms(view, before))
      setDraftLoaded(view.phase === 'ready')
    }
    show()
    const unsubscribe = opened.subscribe(show)
    return () => {
      unsubscribe()
      opened.close()
    }
  }, [nodeRunId, roundId, qc])

  const openedSession = openedDraft?.session
  useEffect(() => {
    if (session.data !== undefined) openedSession?.loadRound(session.data)
  }, [openedSession, session.data])
  useEffect(() => {
    openedSession?.setUser(userId)
  }, [openedSession, userId])

  const updateAnswer = (questionId: string, nextAnswer: ClarifyAnswer): void => {
    const s = session.data
    if (s === undefined || s.status !== 'awaiting_human' || draft === null) return
    // RFC-490 (design §2.2): a real answer wins over a skip mark left on it.
    nextAnswer = withoutStaleClarifySkip(nextAnswer)
    const question = s.questions.find((q) => q.id === questionId)
    if (
      nextAnswer.confirmedBasis &&
      question &&
      nextAnswer.confirmedBasis !== clarifyAnswerBasis(question, nextAnswer)
    ) {
      const { confirmedBasis: _confirmed, ...changed } = nextAnswer
      nextAnswer = changed
    }
    draft.session.edit(questionId, nextAnswer, draft.view.questions[questionId])
  }

  // RFC-750: the queue hears that a question is submitted before the task's list says so. Where that
  // is true of all of them, the round is over and the whole page is read-only instead.
  const lockedQuestionIds = useMemo(() => {
    if (draft === null || draft.view.status.kind === 'sealed') return handledQuestionIds
    const closed = Object.entries(draft.view.questions).filter(([, { editable }]) => !editable)
    return closed.every(([id]) => handledQuestionIds.has(id))
      ? handledQuestionIds
      : new Set([...handledQuestionIds, ...closed.map(([id]) => id)])
  }, [handledQuestionIds, draft])

  // ----------------------------------------------------------------------
  // RFC-023 shard switcher — peer awaiting_human sessions for the same task +
  // clarifyNodeId. Only renders when there are ≥ 2 in scope.
  // RFC-056 multi-source banner — peer awaiting_human CROSS-clarify sessions
  // for the same task pointing at the same designer. Reuses the same /api/clarify
  // list endpoint (mixed self+cross) and filters client-side.
  // ----------------------------------------------------------------------

  const peerScopeTaskId = session.data?.taskId
  const peers = useQuery<ClarifyRoundSummary[]>({
    queryKey: ['clarify', 'peers', peerScopeTaskId],
    queryFn: ({ signal }) => {
      const taskId = peerScopeTaskId ?? ''
      return api.get<ClarifyRoundSummary[]>(
        `/api/clarify?status=awaiting_human&taskId=${encodeURIComponent(taskId)}`,
        undefined,
        signal,
      )
    },
    enabled: session.data !== undefined,
    refetchInterval: 10000,
  })

  // RFC-058: same task + same intermediary (clarify) node has ≥ 2 awaiting
  // shards → render the shard switcher.
  const shardPeers = useMemo(() => {
    if (session.data === undefined || session.data.kind !== 'self') return []
    const me = session.data
    const list = (peers.data ?? []).filter(
      (p) => p.kind === 'self' && p.intermediaryNodeId === me.intermediaryNodeId,
    )
    if (list.length < 2) return []
    return [...list].sort((a, b) => (a.askingShardKey ?? '').localeCompare(b.askingShardKey ?? ''))
  }, [peers.data, session.data])

  /** RFC-058: cross-clarify peers — awaiting cross rounds targeting the
   *  same designer. Used to render the multi-source waiting banner after
   *  the user submits THIS cross-clarify but ≥ 1 sibling is still awaiting. */
  const crossPeers = useMemo(() => {
    if (session.data === undefined || session.data.kind !== 'cross') return []
    const me = session.data
    if (me.targetConsumerNodeId === null) return []
    return (peers.data ?? []).filter(
      (p) =>
        p.kind === 'cross' &&
        p.intermediaryNodeRunId !== me.intermediaryNodeRunId &&
        p.targetConsumerNodeId === me.targetConsumerNodeId &&
        p.status === 'awaiting_human',
    )
  }, [peers.data, session.data])

  // ----------------------------------------------------------------------
  // submit
  // ----------------------------------------------------------------------

  // RFC-056: when the cross-clarify submit lands but the multi-source
  // readiness scan is still waiting on siblings, the server returns
  // outcome.kind='designer-waiting' with the pending nodeIds. We stash that
  // here so the banner renders even after navigation back to this page (the
  // list refetch fills in the data otherwise). For self-clarify this stays
  // false and the legacy redirect-to-task-detail behavior is preserved.
  const followup = useClarifyFollowup(
    nodeRunId,
    (originNodeRunId) =>
      qc.invalidateQueries({ queryKey: CLARIFY_QUERY_KEYS.detail(originNodeRunId) }),
    session.data?.followup,
  )
  const followupPending = followup.pending
  /** RFC-750 §5.3 — says which questions stopped it. */
  const stoppedError = (
    what: StoppedByQuestions['what'],
    round: ClarifyRound,
    stops: StoppedByQuestions['stops'],
    stopped: ClarifyRoundSession,
  ): StoppedByQuestionsError => {
    const questions = round.questions.map(({ id, title }, index) => ({
      id,
      number: index + 1,
      title,
    }))
    return new StoppedByQuestionsError(t, { what, stops, questions, view: stopped.getView() })
  }
  const startFollowup = async (target: string | readonly string[], instruction: string) => {
    const current = session.data
    if (!current || draft === null || followupPending) return
    const { session: saving, view: clicked } = draft
    // The answers on the screen now, whatever the page shows once they are saved.
    const basis = clarifyContentKey(
      clarifyFollowupContext(
        current.questions,
        effectiveClarifyAnswers(answers, current.answers),
        target,
      ),
    )
    await followup.start(
      {
        ...(typeof target === 'string'
          ? { parentQuestionId: target }
          : { categoryPath: [...target] }),
        basis,
        instruction,
      },
      async () => {
        await saving.flushLocal()
        try {
          await saving.flushServer()
        } catch (error) {
          const ids = current.questions.map(({ id }) => id)
          const isStopped = error instanceof ClarifyAnswerChangedError
          const stops = isStopped ? saving.replacedSince(clicked, ids) : []
          throw stops.length > 0 ? stoppedError('followup', current, stops, saving) : error
        }
      },
    )
  }
  const cancelFollowup = followup.cancel
  const [crossWaiting, setCrossWaiting] = useState<{ roundId: string; pending: string[] } | null>(
    null,
  )
  const submitGroupRef = useRef<HTMLDivElement | null>(null)
  const unsyncedConfirmRef = useRef<UnsyncedSubmitConfirmHandle | null>(null)
  // null: not submitted, because the user went back.
  const submitMut = useMutation<Submitted | null, Error, Submission>({
    mutationKey: SUBMISSIONS,
    mutationFn: async ({ directive, clicked, locked }) => {
      if (directive === 'continue') execution.assertAvailable()
      const s = session.data
      if (s === undefined) throw new Error('no session loaded')
      if (followupPending) throw new Error(t('mindmap.generating'))
      if (draft === null) throw new Error(t('clarify.detail.draftSaveFailed'))
      // RFC-750 §5.5: all of this is about the round and the forms of the click. The page may show
      // another round before it is over.
      const { session: submitting } = draft
      const { current: confirm } = unsyncedConfirmRef
      const open = s.questions.filter((q) => !locked.has(q.id))
      const questionIds = open.map(({ id }) => id)
      const stopIfReplaced = (): void => {
        // The task's list may say that a question is submitted before the round is read again.
        const taken = questionIds.filter((id) => lockedQuestionIds.has(id))
        const stops = [
          ...submitting.replacedSince(clicked, questionIds),
          ...taken.map((questionId) => ({ questionId, reason: 'submitted' as const })),
        ]
        if (stops.length > 0) throw stoppedError('submit', s, stops, submitting)
      }
      if (isMindmapRound(s.questions)) {
        await submitting.flushLocal()
        try {
          await submitting.flushServer()
        } catch (error) {
          stopIfReplaced()
          throw error
        }
        stopIfReplaced()
        const current = latestSession.current
        if (
          current?.id !== s.id ||
          current.status !== 'awaiting_human' ||
          current.followup?.state === 'running' ||
          clarifyQuestionSetKey(current.questions) !== clarifyQuestionSetKey(s.questions)
        ) {
          throw new Error(t('mindmap.review.changed'))
        }
        const { questions } = submitting.getView()
        if (open.some((q) => !isClarifyAnswerConfirmed(q, questions[q.id]?.answer)))
          throw new Error(t('mindmap.review.incomplete'))
      }
      const check = await clarifyRoundQueues.prepareSubmit([
        { session: submitting, view: clicked, questionIds },
      ])
      stopIfReplaced()
      if (check.unsaved.length > 0) {
        const unsaved = check.unsaved.map(({ questionId }) => questionId)
        // Nobody is there to be asked. Whoever comes back finds the round still open, and why.
        if (confirm === null || unsyncedConfirmRef.current !== confirm) {
          const stops = unsaved.map((questionId) => ({ questionId, reason: 'unsaved' as const }))
          throw stoppedError('submit', s, stops, submitting)
        }
        const questions = s.questions
          .map((q, index) => ({ id: q.id, number: index + 1, title: q.title }))
          .filter(({ id }) => unsaved.includes(id))
        const choice = await confirm.ask(check, [{ questions }])
        if (choice === 'back') return null
        stopIfReplaced()
        if (choice !== 'submit') return null
      }
      // From here to the request nothing waits: what is submitted is what the forms show.
      const { questions: shown } = submitting.getView()
      // RFC-128 P4 (T10): exclude any question already sealed/dispatched via another channel
      // (the centralized pane / board) so this quick-channel submit never re-seals it. We do
      // NOT send `questionIds` here: that subset cap is gated to defer=true on the backend
      // (clarify.ts: 'clarify-question-ids-requires-defer'), and it's unnecessary — the quick
      // channel re-merges the already-sealed (locked) answers via loadSealedQuestionIds +
      // mergeSealedAnswers(lockedIds), so sending only the unlocked answers still finalizes the
      // WHOLE round (answered). Excluding locked from `arr` just avoids re-seal attempts.
      const arr = open.map((q) => shown[q.id]?.answer ?? emptyClarifyAnswer(q.id))
      // The answers may have taken a while to be saved, and the user may do something else by now.
      const hasLeft = unsyncedConfirmRef.current !== confirm
      const body: SubmitClarifyAnswers = {
        answers: arr,
        ifMatchIteration: s.iteration,
        ...(isMindmapRound(s.questions)
          ? { questionSetKey: clarifyQuestionSetKey(s.questions) }
          : {}),
        directive,
      }
      // RFC-162: no questionScopes — cross unified with self.
      const resp = await api.post<SubmitClarifyAnswersResponse>(
        `/api/clarify/${s.intermediaryNodeRunId}/answers`,
        body,
      )
      // The server leaves out what somebody submitted before, and does not name it: this browser
      // still keeps the user's own answer to that.
      const taken = new Set(resp.sealedQuestionIds)
      await submitting.submitted(arr.filter(({ questionId }) => taken.has(questionId)))
      // Another round may be on the screen by now, with changes of its own.
      if (localDraftDirtyRef.current === s.id) localDraftDirtyRef.current = null
      return { resp, round: s, hasLeft }
    },
    onSuccess: (submitted) => {
      if (submitted === null) return
      void qc.invalidateQueries({ queryKey: CLARIFY_QUERY_KEYS.list() })
      void qc.invalidateQueries({ queryKey: CLARIFY_QUERY_KEYS.pendingCount() })
      if (submitted.hasLeft) return
      const { id: submittedId, intermediaryNodeRunId, taskId } = submitted.round
      if (latestSession.current?.id === submittedId) setReviewOpen(false)
      // RFC-056: cross-clarify "designer-waiting" outcome — stay on the
      // page and surface the multi-source banner; don't navigate away.
      // The waiting banner tells the user another cross-clarify is still
      // open and the designer rerun is pending the batch.
      const respMaybeCross = submitted.resp as unknown as {
        kind?: string
        outcome?: { kind: string; pendingCrossClarifyNodeIds?: string[] }
      }
      if (respMaybeCross.kind === 'cross' && respMaybeCross.outcome?.kind === 'designer-waiting') {
        setCrossWaiting({
          roundId: submittedId,
          pending: respMaybeCross.outcome.pendingCrossClarifyNodeIds ?? [],
        })
        void qc.invalidateQueries({ queryKey: CLARIFY_QUERY_KEYS.detail(intermediaryNodeRunId) })
        return
      }
      // RFC-023 bugfix #8 — after answering, take the user to the task
      // detail page so they immediately see the agent re-run kick off
      // (via the WS `clarify.answered` → node-runs invalidation in
      // useTaskSync). The previous behavior navigated to /clarify (the
      // list page), which had NO live WS sync, so users believed "nothing
      // happened" until they manually opened the task. Also invalidate
      // the task's queries upfront in case WS is delayed/dropped.
      goToTaskDetail(qc, navigate, taskId)
    },
  })

  // Unified stop-confirm modal state. Both self-clarify and cross-clarify
  // route the secondary "submit & stop" button through this two-step
  // confirmation: click opens the modal, explicit Confirm fires the 'stop'
  // directive, Cancel returns to the form unchanged. Cross-clarify variant
  // uses stronger copy (cross-loop persistence warning); self-clarify uses
  // the milder iteration-scoped copy.
  // The last one of this round. The user may have left while it was waiting, and submitted another
  // round since: whoever comes back finds this one still under way, or why nothing was submitted.
  const submission = useMutationState({ filters: { mutationKey: SUBMISSIONS } })
    .filter((state) => isSubmissionOf(roundId, state))
    .at(-1)
  const isSubmitting = submission?.status === 'pending'
  const submissionError = submission?.error ?? null
  // Whoever was sent to the task has read that when they leave. It is no longer true when they come
  // back.
  useEffect(() => {
    const submissions = qc.getMutationCache()
    return () => {
      const ofThisRound = submissions.findAll({
        mutationKey: SUBMISSIONS,
        predicate: ({ state }) => isSubmissionOf(roundId, state),
      })
      // With it go the attempts before it: one of them would be the last one then.
      if (sendsToTask(ofThisRound.at(-1)?.state.error))
        ofThisRound.forEach((attempt) => submissions.remove(attempt))
    }
  }, [qc, roundId])
  const onScreen: Omit<Submission, 'directive'> | null =
    roundId === undefined || draft === null
      ? null
      : { roundId, clicked: draft.view, locked: lockedQuestionIds }
  const submit = (directive: ClarifyDirective, clickedAt = onScreen): void => {
    if (clickedAt === null) return
    // The buttons are off with the next render only.
    const underWay = qc.isMutating({
      mutationKey: SUBMISSIONS,
      predicate: ({ state }) => isSubmissionOf(roundId, state),
    })
    if (underWay === 0) submitMut.mutate({ directive, ...clickedAt })
  }
  // What was on the screen when "submit & stop" was clicked, while the page asks about it; null: it
  // does not ask. Another answer may come into the form meanwhile, and nobody has read it then.
  const [stopClickedAt, setStopClickedAt] = useState<typeof onScreen>(null)
  // The same for the review of a mind map: when it was opened, or its button was last clicked. An
  // answer that changes in the list while the user reads on has not been read either.
  const [reviewedAt, setReviewedAt] = useState<typeof onScreen>(null)

  // ----------------------------------------------------------------------
  // Keyboard navigation between questions. The reviewer ergonomics flow:
  //   1. On mount (after draft / sealed answers loaded), focus the first
  //      *unanswered* question so digit / Enter hotkeys work without a click.
  //   2. Each QuestionForm calls `onAdvance` after Enter or a single-choice
  //      digit pick → we focus the next QuestionForm; on the last question
  //      we focus the submit button so a follow-up Enter actually submits.
  // ----------------------------------------------------------------------
  const questionRefs = useRef<Map<string, QuestionFormHandle | null>>(new Map())
  // Two submit buttons now (RFC-023 directive iteration): the primary
  // "submit & keep clarifying" gets keyboard focus after the last question's
  // Enter, matching the "continue is default" semantics. Users who actually
  // want to stop can tab once or click the secondary button.
  const submitContinueRef = useRef<HTMLButtonElement | null>(null)
  // `initialFocusedRef` is declared near the top of the component
  // (RFC-051) so the reset-on-nodeRunId effect can reach it.

  function isAnswerEmpty(a: ClarifyAnswer | undefined): boolean {
    return !isAnswerFilled(a)
  }

  const advanceFromQuestion = (currentId: string) => {
    const qs = session.data?.questions ?? []
    const idx = qs.findIndex((q) => q.id === currentId)
    if (idx === -1) return
    const next = qs[idx + 1]
    if (next !== undefined) {
      questionRefs.current.get(next.id)?.focus()
    } else {
      submitContinueRef.current?.focus()
    }
  }

  const isLoaded = draft !== null
  const opensAtTop = view !== null && (view.readFailed || view.damaged.length > 0)
  const noticeQuestionIds = view?.noticeQuestionIds ?? NO_QUESTIONS
  /** What is still to be said of why something was not submitted or generated. */
  const whyNotNow = (error: unknown, isOver: boolean): unknown =>
    StoppedByQuestionsError.now(error, {
      noticeQuestionIds,
      isOver,
      isTaken: (id) => lockedQuestionIds.has(id),
    })
  /** Whoever left after the click finds what has become of it where it was made. */
  const opensAtButtons = isSubmitting || whyNotNow(submissionError, false) !== null
  useEffect(() => {
    if (
      !isLoaded ||
      initialFocusedRef.current ||
      (session.data && isMindmapRound(session.data.questions))
    )
      return
    const s = session.data
    if (s === undefined) return
    if (s.status !== 'awaiting_human') return
    // A question with a notice comes first: its form is filled, so the page would open below it, and
    // nothing in sight would say that it shows another answer than the user's own.
    const noticed = s.questions.find((q) => q.id === noticeQuestionIds[0])
    const target =
      noticed ?? s.questions.find((q) => isAnswerEmpty(answers[q.id])) ?? s.questions[0]
    if (target === undefined) return
    // rAF defers focus until after the QuestionForms have mounted + their
    // refs settled (the ref callbacks fire during the same commit).
    requestAnimationFrame(() => {
      initialFocusedRef.current = true
      // At its top the page says what of the user is missing here. It stays there, and no question
      // gets the focus: a digit would answer one that may be out of sight.
      if (opensAtTop) return
      if (noticed === undefined && opensAtButtons) goToButtons(submitGroupRef.current)
      else questionRefs.current.get(target.id)?.focus()
    })
  }, [answers, noticeQuestionIds, isLoaded, opensAtTop, opensAtButtons, session.data])

  // Why nothing was submitted stands above the buttons and pushes them down, as does a notice that
  // came with it. The button that was pressed has lost the focus.
  useEffect(() => {
    const group = submitGroupRef.current
    const { activeElement } = document
    if (group === null || submissionError === null) return
    // Where the page opens is decided above, also when the reason is there from before. A round that
    // is over opens where the user was reading it.
    if (!initialFocusedRef.current) return
    if (activeElement !== document.body && !group.contains(activeElement)) return
    goToButtons(group)
  }, [submissionError])

  // RFC-162: the Q/W per-question scope shortcut is removed (scope deleted).

  // ----------------------------------------------------------------------
  // render
  // ----------------------------------------------------------------------

  if (session.data === undefined && session.isLoading) {
    return (
      <div className="page">
        <PageHeader title={nodeRunId} />
        <LoadingState />
      </div>
    )
  }
  if (session.data === undefined && session.error !== null && session.error !== undefined) {
    return (
      <div className="page">
        <PageHeader title={nodeRunId} />
        <ErrorBanner
          error={session.error}
          onRetry={() => void session.refetch()}
          testid="clarify-session-error"
        />
      </div>
    )
  }
  const s = session.data
  if (s === undefined) return null

  // Not while this page submits: it leaves right after that.
  const readonly =
    s.status !== 'awaiting_human' || (draft?.view.status.kind === 'sealed' && !isSubmitting)
  // null: nobody can say yet whether everything is saved.
  const draftStatus = readonly ? ({ kind: 'sealed' } as const) : (draft?.view.status ?? null)
  const draftStatusLabel =
    draftStatus === null
      ? undefined
      : draftStatus.kind === 'sealed'
        ? t('clarify.detail.roundSealedFooter')
        : draftStatus.kind === 'saving'
          ? t('clarify.detail.draftSaving')
          : draftStatus.kind === 'saved'
            ? t('clarify.detail.draftSaved')
            : draftStatus.kind === 'local-only'
              ? t('clarify.detail.draftLocalOnly')
              : t('clarify.detail.draftSaveFailed')
  // RFC-128 P4 (T10): every question already sealed/dispatched elsewhere → nothing left
  // to submit here. Disable the submit buttons (the form is all read-only anyway).
  const allLocked = s.questions.length > 0 && s.questions.every((q) => lockedQuestionIds.has(q.id))
  const mindmapMode = isMindmapRound(s.questions)
  const mindmapIncomplete =
    mindmapMode &&
    s.questions.some(
      (q) => !lockedQuestionIds.has(q.id) && !isClarifyAnswerConfirmed(q, visibleAnswers[q.id]),
    )
  const renderQuestion = (q: ClarifyQuestion, idx: number) => {
    // The mindmap itself stays while this browser is read, only the question waits.
    if (view === null) return <LoadingState key={q.id} />
    const ofQueue = view.questions[q.id]
    if (ofQueue === undefined) return null
    const a = visibleAnswers[q.id] ?? ofQueue.answer
    const shown = { ...ofQueue, answer: a }
    // RFC-128 P4 (T10): this question was already sealed/dispatched via another
    // channel (the centralized pane / board) → read-only here + excluded from submit.
    const locked = lockedQuestionIds.has(q.id)
    const formDisabled = readonly || isSubmitting || locked || !shown.editable
    return (
      <ClarifyQuestionFrame
        key={`${s.id}:${q.id}`}
        question={q}
        number={idx + 1}
        draft={shown}
        session={draft?.session ?? null}
        locked={locked}
        disabled={isSubmitting}
        intro={
          <>
            {/* RFC-120 D12: per-question handler echo + picker. Self-filters to
                  designer-domain questions (renders null otherwise) and reads the
                  same override SoT the board edits. RFC-636: the mindmap shows it on
                  the question's number row instead (renderHandler below). */}
            {!mindmapMode && (
              <ClarifyQuestionHandler
                taskId={s.taskId}
                questionId={q.id}
                originNodeRunId={s.intermediaryNodeRunId}
              />
            )}
            {/* RFC-128 P4 (T10): coordination notice for an already-handled question. */}
            {locked && (
              <p className="muted" data-testid={`clarify-locked-note-${q.id}`}>
                {t('clarify.detail.lockedNote')}
              </p>
            )}
          </>
        }
      >
        {/* RFC-162: per-question scope picker removed (scope deleted). */}
        <Fragment key={shown.formKey}>
          <QuestionForm
            ref={(h) => {
              if (h === null) questionRefs.current.delete(q.id)
              else questionRefs.current.set(q.id, h)
            }}
            question={q}
            value={a}
            index={idx + 1}
            hideHeading={mindmapMode}
            hideInactiveCustom={mindmapMode}
            intentResetToken={mindmapMode ? (clarifySkipStatus(a) ?? '') : undefined}
            disabled={formDisabled}
            onChange={(next) => updateAnswer(q.id, next)}
            onAdvance={mindmapMode ? undefined : () => advanceFromQuestion(q.id)}
          />
          {!mindmapMode && a.decision && (
            <DecisionDetails
              answer={a}
              disabled={formDisabled}
              onChange={(next) => updateAnswer(q.id, next)}
            />
          )}
        </Fragment>
        {/* RFC-099 (D7/D8): per-question last editor, live while
                  drafting and frozen after submit. Audit display only. */}
        {(() => {
          const attr = s.answerAttributions?.[q.id]
          if (attr === undefined) return null
          return (
            <div
              className="clarify-question__attribution"
              data-testid={`clarify-attribution-${q.id}`}
            >
              {t('attribution.lastEditedBy')}:{' '}
              <AttributionChip
                userId={attr.userId}
                role={attr.role}
                user={attributionLookup.get(attr.userId)}
              />
            </div>
          )
        })()}
      </ClarifyQuestionFrame>
    )
  }

  // RFC-636: in the mindmap the handler sits on the question's number row. With a single
  // candidate node there is nothing to choose and nothing is shown (RFC-490).
  const renderHandler = (q: ClarifyQuestion) => (
    <ClarifyQuestionHandler
      taskId={s.taskId}
      questionId={q.id}
      originNodeRunId={s.intermediaryNodeRunId}
      hideSingleChoice
    />
  )
  // RFC-636: the mindmap page has no footer. Its two footer items are handed to the
  // workspace, which places them: the review / submit entry at the end of the toolbar,
  // the draft status at the end of the progress row.
  // A sealed or fully handled round has nothing to submit: the same dialog is then only
  // its decision summary, and says so.
  const mindmapActions = (
    <>
      <button
        ref={submitContinueRef}
        type="button"
        className={readonly || allLocked ? 'btn' : 'btn btn--primary'}
        disabled={isSubmitting || view === null}
        onClick={() => {
          setReviewedAt(onScreen)
          setReviewOpen(true)
        }}
        data-testid="mindmap-review-open"
      >
        {t(readonly || allLocked ? 'mindmap.review.openReadonly' : 'mindmap.review.open')}
      </button>
      {/* RFC-490: where the answers went. The result lives on the task page. */}
      {(readonly || allLocked) && (
        <Link
          to="/tasks/$id"
          params={{ id: s.taskId }}
          className="btn"
          data-testid="clarify-view-task"
        >
          {t('mindmap.review.viewResult')}
        </Link>
      )}
    </>
  )
  const shownStatus = readonly || draft === null ? draftStatus : shownDraftStatus(draft.view)
  const draftIndicator =
    shownStatus === null ? null : (
      <span
        className="muted"
        role="status"
        data-draft-status={shownStatus.kind}
        data-testid="clarify-draft-indicator"
      >
        {draftStatusLabel}
      </span>
    )
  const firstNoticeId = noticeQuestionIds[0]
  const showFirstNotice = () => {
    if (firstNoticeId === undefined) return
    if (mindmapMode) setFocusRequest({ questionId: firstNoticeId, sequence: Date.now() })
    else questionRefs.current.get(firstNoticeId)?.focus()
  }
  const isOver = readonly || allLocked
  const waitsFor = crossWaiting?.roundId === s.id ? crossWaiting.pending : null
  const submitError = whyNotNow(submissionError, isOver)
  const submitReviewed = (): void => {
    // What is submitted elsewhere is news until the review has shown it, or the page has said it.
    const told = submitError instanceof StoppedByQuestionsError ? submitError.takenIds : []
    const known = [...lockedQuestionIds].filter(
      (id) => reviewedAt?.locked.has(id) === true || told.includes(id),
    )
    submit(reviewDirective, reviewedAt && { ...reviewedAt, locked: new Set(known) })
    setReviewedAt(onScreen)
  }
  const followupStopped =
    followupError instanceof StoppedByQuestionsError ? whyNotNow(followupError, isOver) : null
  // RFC-058: ClarifyRound unified — intermediary == clarify / clarify-cross
  // node, asking == source agent / questioner, iteration == round counter.
  const nodeId = s.intermediaryNodeId
  const nodeTitle =
    typeof s.intermediaryNodeTitle === 'string' &&
    s.intermediaryNodeTitle.length > 0 &&
    s.intermediaryNodeTitle !== s.intermediaryNodeId
      ? s.intermediaryNodeTitle
      : null
  // 用户 2026-07-02: 提问节点显示节点名（快照解析，查无回退原 id）。
  const sourceName = nodeName(s.askingNodeId)
  const iteration = s.iteration
  const shardKey = s.kind === 'cross' ? null : s.askingShardKey
  const truncationWarnings = s.kind === 'self' ? s.truncationWarnings : undefined
  const isCross = s.kind === 'cross'
  const nodeLabel = nodeTitle ?? nodeName(nodeId)
  const hasTaskName = typeof taskQuery.data?.name === 'string' && taskQuery.data.name.length > 0
  const title = hasTaskName ? (
    <>
      <Link
        to="/tasks/$id"
        params={{ id: s.taskId }}
        className="link"
        data-testid="clarify-detail-task-name"
      >
        {taskQuery.data!.name}
      </Link>
      {` / ${nodeLabel}`}
    </>
  ) : (
    nodeLabel
  )

  return (
    <div
      className={`page page--clarify-detail${mindmapMode ? ' page--mindmap' : ''}`}
      data-testid="clarify-detail-page"
      data-status={s.status}
      data-kind={s.kind}
    >
      {/* RFC-037 + follow-up: lead with the user-supplied task name (when
            loaded), then the clarify node title (workflowSnapshot's
            `WorkflowNode.title`) with a fall-back to the clarify node id —
            same pattern as the review detail page so the two surfaces read
            identically. 用户 2026-07-02: cross-clarify (whose DTO carries no
            intermediaryNodeTitle) now resolves via the frozen snapshot before
            the id fallback. */}
      <PageHeader title={title}>
        <p className="page__hint" data-testid="clarify-context-card">
          {isCross
            ? t('crossClarify.contextCard', { name: sourceName, n: iteration })
            : t('clarify.detail.contextCard', { name: sourceName, n: iteration })}
          {isCross && s.targetConsumerNodeId !== null && (
            <>
              {' · '}
              <span data-testid="cross-clarify-target-designer">
                {t('crossClarify.targetDesigner', { name: nodeName(s.targetConsumerNodeId) })}
              </span>
            </>
          )}
          {!isCross && shardKey !== null && (
            <>
              {' · '}
              <span data-testid="clarify-context-shard">
                {t('clarify.detail.contextCardShard', { shard: shardKey })}
              </span>
            </>
          )}
        </p>
      </PageHeader>

      <FeedbackStack variant="section">
        {session.error !== null && session.error !== undefined && (
          <ErrorBanner
            error={session.error}
            onRetry={() => void session.refetch()}
            testid="clarify-session-error"
          />
        )}

        {/* RFC-319 B62: 同伴（分片邻居）这条是**辅助**信息，它挂掉只出这一条错误条，
            不许把整页顶掉。给它一个独立锚点，测试才能把两条查询的失败分开断言。 */}
        {peers.error !== null && peers.error !== undefined && (
          <ErrorBanner
            error={peers.error}
            onRetry={() => void peers.refetch()}
            testid="clarify-peers-error"
          />
        )}

        {draftStatus?.kind === 'error' && (
          <ErrorBanner
            error={draftStatus.error}
            message={t('clarify.detail.draftSaveFailed')}
            onRetry={() => draft?.session.retryLocal()}
            testid="clarify-draft-local-error"
          />
        )}

        {/* RFC-750 §5.3: what this browser still keeps, and whether that could be read. */}
        {draft !== null && draft.view.readFailed && (
          <ErrorBanner
            error={null}
            message={t('clarify.kept.readFailed')}
            onRetry={() => {
              // Whose the kept answers are may be all that is missing.
              if (userId === null) void actorQuery.refetch()
              draft.session.retryRead()
            }}
            testid="clarify-kept-read-error"
          />
        )}
        {draft !== null &&
          draft.view.damaged.map((row) => (
            <DamagedAnswerNotice
              key={row.rowId}
              row={row}
              onGotIt={() => draft.session.dismissDamaged(row.rowId)}
            />
          ))}
        {firstNoticeId !== undefined && (
          <KeptAnswersLine
            count={noticeQuestionIds.length}
            testid="clarify-kept-summary"
            onShow={showFirstNotice}
          />
        )}
        {/* The mindmap folds the reason of a failed follow-up away, and this one asks for a
            choice. */}
        {followupStopped !== null && (
          <ErrorBanner error={followupStopped} testid="clarify-followup-stopped" />
        )}

        {/* RFC-636: the mindmap page has no footer, which is where a failed submission
            stayed in view once the review dialog was closed. It stays in view here. */}
        {mindmapMode && submitError !== null && submitError !== undefined && (
          <ErrorBanner error={submitError} testid="clarify-submit-error" />
        )}

        {draftStatus?.kind === 'local-only' && (
          <NoticeBanner
            tone="warning"
            size="compact"
            testid="clarify-draft-local-only"
            action={
              draftStatus.canRetryServer ? (
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => draft?.session.retryServer()}
                  data-testid="clarify-draft-server-retry"
                >
                  {t('common.retry')}
                </button>
              ) : undefined
            }
          >
            {t('clarify.detail.draftLocalOnly')}
          </NoticeBanner>
        )}

        {truncationWarnings !== undefined && truncationWarnings.length > 0 && (
          <div data-testid="clarify-truncation-warning">
            <NoticeBanner tone="warning">
              {truncationWarnings.map((w) => (
                <div key={w.code}>
                  [{w.code}] {w.detail}
                </div>
              ))}
            </NoticeBanner>
          </div>
        )}
      </FeedbackStack>

      {!isCross && shardPeers.length > 0 && (
        <section className="clarify-shard-switcher" data-testid="clarify-shard-switcher">
          <span className="muted">{t('clarify.detail.shardSwitcherLabel')}:</span>{' '}
          <PeerNav
            ariaLabel={t('clarify.detail.shardSwitcherLabel')}
            activeKey={s.intermediaryNodeRunId}
            items={shardPeers.map((peer) => ({
              key: peer.intermediaryNodeRunId,
              label: peer.askingShardKey ?? '—',
              peer,
            }))}
            renderDestination={(item, destination) => (
              <Link
                to="/clarify/$nodeRunId"
                params={{ nodeRunId: item.peer.intermediaryNodeRunId }}
                search={(previous) => previous}
                className={destination.className}
                aria-current={destination.ariaCurrent}
                data-shard-key={item.peer.askingShardKey ?? ''}
                data-testid={`clarify-shard-${item.peer.askingShardKey ?? 'main'}`}
              >
                {destination.children}
              </Link>
            )}
          />
        </section>
      )}

      <FeedbackStack variant="section">
        {/* RFC-056: multi-source waiting banner — appears after this
          cross-clarify has been answered but sibling cross-clarify nodes
          targeting the same designer are still awaiting. Sources its data
          either from the just-submitted response (`waitsFor`) or
          from the peers query. */}
        {isCross &&
          (waitsFor !== null || crossPeers.length > 0) &&
          (() => {
            const pending = waitsFor ?? crossPeers.map((p) => p.intermediaryNodeId)
            const pendingPeers = crossPeers.filter((p) => pending.includes(p.intermediaryNodeId))
            if (pending.length === 0) return null
            return (
              <div data-testid="cross-clarify-multi-source-banner">
                <NoticeBanner tone="info" size="compact">
                  <div>{t('crossClarify.multiSourceBanner', { remaining: pending.length })}</div>
                  {pendingPeers.length > 0 && (
                    <ul>
                      {pendingPeers.map((p) => (
                        <li key={p.id}>
                          <Link
                            to="/clarify/$nodeRunId"
                            params={{ nodeRunId: p.intermediaryNodeRunId }}
                            className="link"
                            data-testid={`cross-clarify-multi-source-link-${p.intermediaryNodeId}`}
                          >
                            {/* 用户 2026-07-02: 显示节点名（testid 保持原 id 以稳定测试锚点）。 */}
                            {t('crossClarify.multiSourcePendingLinkLabel')}:{' '}
                            {nodeName(p.intermediaryNodeId)}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  )}
                </NoticeBanner>
              </div>
            )
          })()}

        {/* RFC-202 T6: a sealed round (task-terminal sweep or workgroup
          autonomous dismissal) needs a human-readable reason — the old page
          rendered a bare read-only form whose footer still claimed the draft
          was safely saved. Copy branches on the owning task's status. */}
        {/* RFC-217 T9: terminatedAs is the normalized terminal discriminator —
          non-null exactly for the {canceled, abandoned} pair. */}
        {s.terminatedAs !== null &&
          (() => {
            // Codex impl-gate P2: branch on the TRANSITION-TIME cause the
            // backend recorded (sealedCause), never the task's mutable current
            // status — a canceled-then-retried task would otherwise relabel its
            // historical round as an autonomous dismissal (and vice versa).
            const cause = s.sealedCause
            const copy =
              cause !== undefined && cause.startsWith('task-')
                ? t('clarify.roundSealedByTaskTerminal')
                : cause === 'wg-clarify-disabled'
                  ? t('clarify.roundDismissedNoHuman')
                  : cause === WRAPPER_STARTED_ANEW
                    ? t('clarify.roundTakenBack')
                    : t('clarify.detail.roundSealedFooter')
            return (
              <NoticeBanner tone="info" size="compact" className="clarify-round-sealed">
                {copy}
              </NoticeBanner>
            )
          })()}
      </FeedbackStack>

      {/* RFC-056: abandoned chip — a cross round that was closed before its
          answer was delivered: the task ended, or the wrapper around the
          gate started over (RFC-751). */}
      {isCross && s.status === 'abandoned' && (
        <StatusChip
          kind="danger"
          data-testid="cross-clarify-abandoned-chip"
          title={t('crossClarify.abandonedTooltip')}
        >
          {t('crossClarify.abandonedChip')}
        </StatusChip>
      )}

      {!readonly && !mindmapMode && (
        <p className="muted clarify-detail__keyboard-hint" data-testid="clarify-keyboard-hint">
          {t('clarify.detail.keyboardHint')}
        </p>
      )}
      {draftHint !== null && (
        <div className="clarify-draft-hint" role="status" data-testid="clarify-draft-hint">
          {t('attribution.justEdited', { name: draftHint.name, question: draftHint.question })}
        </div>
      )}
      {/* RFC-099 (D7): sealed rounds show who submitted, with their task role. */}
      {s.status === 'answered' && s.answeredBy !== null && (
        <p className="page__hint" data-testid="clarify-submitter">
          {t('attribution.submittedBy')}:{' '}
          <AttributionChip
            userId={s.answeredBy}
            role={s.submittedByRole ?? null}
            user={attributionLookup.get(s.answeredBy)}
          />
        </p>
      )}
      <section className="clarify-questions">
        {mindmapMode ? (
          <MindmapWorkspace
            key={s.id}
            title={taskQuery.data?.name || nodeLabel}
            focusRequest={focusRequest}
            onFollowupError={setFollowupError}
            questions={s.questions}
            answers={visibleAnswers}
            locked={lockedQuestionIds}
            disabled={readonly || isSubmitting || draft === null}
            roundStatus={s.status}
            followupPending={followupPending}
            followupRunning={followup.running?.target}
            followupFailure={followup.failure}
            categoryPaths={mindmapCategoryPaths}
            // Only a first round reads its categories from the task's frozen workflow.
            categoriesPending={roundIteration === 0 && taskQuery.isPending}
            taskInputs={mindmapTaskInputs}
            actions={mindmapActions}
            // The progress row already says a sealed or fully handled round is over.
            statusNote={readonly || allLocked ? undefined : draftIndicator}
            onChange={updateAnswer}
            onFollowup={startFollowup}
            onCancelFollowup={cancelFollowup}
            renderQuestion={renderQuestion}
            renderHandler={renderHandler}
          />
        ) : view === null ? (
          <LoadingState />
        ) : (
          s.questions.map(renderQuestion)
        )}
      </section>

      {/* RFC-636: the mindmap has no footer; its entries are in the workspace toolbar. */}
      {!mindmapMode && (
        <footer className="clarify-detail__footer">
          {/* Above the buttons: what follows them is mostly below the visible part of the page. */}
          {submitError !== null && submitError !== undefined && (
            <ErrorBanner error={submitError} testid="clarify-submit-error-footer" />
          )}
          {/* A notice may have come after the page was opened, out of sight of who is about to submit. */}
          {!readonly && firstNoticeId !== undefined && (
            <KeptAnswersLine
              count={noticeQuestionIds.length}
              testid="clarify-kept-summary-footer"
              onShow={showFirstNotice}
            />
          )}
          {draftIndicator}
          {/* RFC-162: scope-distribution submit hint removed (scope deleted). */}
          <div
            ref={submitGroupRef}
            tabIndex={-1}
            className="clarify-detail__submit-group"
            data-testid="clarify-submit-group"
          >
            <button
              ref={submitContinueRef}
              type="button"
              className="btn btn--primary"
              disabled={
                readonly ||
                draft === null ||
                isSubmitting ||
                allLocked ||
                followupPending ||
                mindmapIncomplete ||
                !execution.available
              }
              title={execution.unavailableReason}
              onClick={() => submit('continue')}
              data-testid="clarify-submit-continue"
              data-directive="continue"
            >
              {t('clarify.detail.submitContinue')}
            </button>
            {/* Both self- and cross-clarify share one secondary button:
              ghost-styled "Submit & stop clarifying" that opens a confirm
              modal before actually firing the 'stop' directive. The modal
              copy differs per kind (cross is irreversible across loop
              iterations; self is iteration-scoped) but the button surface
              is identical so the two pages read the same. */}
            <button
              type="button"
              className="btn btn--ghost"
              disabled={
                readonly ||
                draft === null ||
                isSubmitting ||
                allLocked ||
                followupPending ||
                mindmapIncomplete
              }
              onClick={() => setStopClickedAt(onScreen)}
              data-testid="clarify-submit-stop"
              data-directive="stop"
            >
              {t('clarify.detail.submitStop')}
            </button>
          </div>
        </footer>
      )}

      {!readonly && (
        <UnsavedChangesGuard
          dirtyRef={localDraftDirtyRef}
          onSaveAndProceed={async () => {
            if (draft === null) throw new Error(t('clarify.detail.draftSaveFailed'))
            await draft.session.flushLocal()
            if (draft.session.getView().localDirty) {
              throw new Error(t('clarify.detail.draftSaveFailed'))
            }
            // UnsavedChangesGuard verifies this synchronously before proceeding.
            localDraftDirtyRef.current = null
          }}
          onDiscard={() => {
            // Only what this browser does not hold yet; the queue goes on with the rest (§5.6).
            draft?.session.discardUnwritten()
            localDraftDirtyRef.current = null
            return true
          }}
        />
      )}

      {mindmapMode && (
        <DecisionReviewDialog
          open={reviewOpen}
          title={taskQuery.data?.name || nodeLabel}
          questions={s.questions}
          answers={visibleAnswers}
          locked={lockedQuestionIds}
          directive={reviewDirective}
          onDirective={setReviewDirective}
          onClose={() => setReviewOpen(false)}
          onEdit={(questionId) => {
            setReviewOpen(false)
            setFocusRequest({ questionId, sequence: Date.now() })
          }}
          onSubmit={submitReviewed}
          readonly={readonly || allLocked}
          disabled={
            readonly ||
            allLocked ||
            mindmapIncomplete ||
            followupPending ||
            draftStatus?.kind !== 'saved' ||
            (reviewDirective === 'continue' && !execution.available)
          }
          busy={isSubmitting}
          blockReason={
            readonly || allLocked
              ? t('mindmap.handled')
              : followupPending
                ? t('mindmap.generating')
                : mindmapIncomplete
                  ? t('mindmap.review.incomplete')
                  : draftStatus?.kind !== 'saved'
                    ? draftStatusLabel
                    : reviewDirective === 'continue'
                      ? execution.unavailableReason
                      : undefined
          }
          notice={
            firstNoticeId !== undefined && (
              <KeptAnswersLine
                count={noticeQuestionIds.length}
                testid="clarify-kept-summary-review"
                disabled={isSubmitting}
                onShow={() => {
                  setReviewOpen(false)
                  showFirstNotice()
                }}
              />
            )
          }
          followupFailed={followupError != null || followup.failure !== undefined}
          error={submitError}
          isCross={isCross}
        />
      )}
      {/* Unified stop-confirm modal. Both kinds share the same dialog
          shell + testids so the two pages look and behave identically;
          only the title / body / confirm-label i18n differs (cross keeps
          the RFC-056 cross-loop persistence warning, self uses milder
          iteration-scoped copy). */}
      <Dialog
        open={stopClickedAt !== null}
        onClose={() => setStopClickedAt(null)}
        title={t(isCross ? 'crossClarify.rejectModal.title' : 'clarify.detail.stopModal.title')}
        data-testid="clarify-stop-modal"
        footer={
          <>
            <button
              type="button"
              className="btn"
              onClick={() => setStopClickedAt(null)}
              data-testid="clarify-stop-cancel"
            >
              {t('clarify.detail.stopModal.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => {
                setStopClickedAt(null)
                submit('stop', stopClickedAt)
              }}
              disabled={draft === null || followupPending || mindmapIncomplete || isSubmitting}
              data-testid="clarify-stop-confirm"
            >
              {t(isCross ? 'crossClarify.rejectModal.confirm' : 'clarify.detail.stopModal.confirm')}
            </button>
          </>
        }
      >
        <p>{t(isCross ? 'crossClarify.rejectModal.body' : 'clarify.detail.stopModal.body')}</p>
      </Dialog>
      {/* Per round: changing to another one while this asks counts as "Go back". */}
      <UnsyncedSubmitConfirm
        key={s.id}
        ref={unsyncedConfirmRef}
        restoreFocusFallbackRef={submitGroupRef}
      />
    </div>
  )
}
