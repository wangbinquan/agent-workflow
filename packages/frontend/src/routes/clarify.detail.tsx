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
  type ClarifyDraftValue,
} from '@agent-workflow/shared'
import { MindmapWorkspace } from '@/components/clarify/mindmap/MindmapWorkspace'
// /clarify/$nodeRunId — RFC-023 PR-C T23.
//
// Detail page for one clarify session. Renders:
//   1. Context card (asking agent · iteration · shard if any).
//   2. Truncation warning bar (when the agent over-emitted).
//   3. Shard switcher (only when the same task + clarifyNodeId has ≥ 2
//      awaiting_human sessions across different sourceShardKeys).
//   4. QuestionForm list (each question gets its own QuestionForm; answers
//      enter a serial IDB writer immediately and a debounced server queue).
//   5. Submit button + draft saving indicator.
//   6. History rows (other answered sessions for the same agent+clarify
//      pair) underneath, read-only.
//
// The session is fetched via `GET /api/clarify/:nodeRunId`. The peer
// awaiting sessions for the shard switcher come from
// `GET /api/clarify?status=awaiting_human&taskId=…`.

import { CLARIFY_QUERY_KEYS, TASK_QUERY_KEYS } from '@/lib/query-keys'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createRoute, useNavigate } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState } from 'react'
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
import { answersEqual, isAnswerFilled } from '@/lib/clarify/answers'
import { useClarifyFollowup } from '@/hooks/useClarifyFollowup'
import { useActor } from '@/hooks/useActor'
import { useExecutionAvailability } from '@/hooks/useExecutionAvailability'
import { useUserLookup } from '@/hooks/useUserLookup'
import { Dialog } from '@/components/Dialog'
import { useClarifyWs } from '@/hooks/useClarifyWs'
import { deleteClarifyDraft, getClarifyDraft, setClarifyDraft } from '@/lib/clarify/draftStore'
import {
  createClarifyDraftDurabilityController,
  projectClarifyDraftStatus,
  type ClarifyDraftDurabilityController,
  type ClarifyDraftGenerationState,
} from '@/lib/clarify/durability'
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

const DRAFT_DEBOUNCE_MS = 500

const INITIAL_DRAFT_GENERATION_STATE: ClarifyDraftGenerationState = {
  latestGeneration: 0,
  localAckGeneration: 0,
  latestQuestionGeneration: {},
  serverAckGenerationByQuestion: {},
  localPending: false,
  serverPending: false,
  localError: null,
  serverError: null,
  serverRetryable: false,
  sealed: false,
}

function emptyAnswer(questionId: string): ClarifyAnswer {
  return {
    questionId,
    selectedOptionIndices: [],
    selectedOptionLabels: [],
    customText: '',
  }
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
  const lockedQuestionIds = useMemo(() => {
    const data = taskQuestionsQuery.data
    const locked = new Set<string>()
    if (!Array.isArray(data)) return locked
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
        locked.add(e.questionId)
      }
    }
    return locked
  }, [taskQuestionsQuery.data, nodeRunId])

  // Subscribe to the host task's WS channel for clarify.* events so
  // sibling tabs picking up the same session see a real-time re-fetch
  // when the other tab submits.
  // RFC-099 (D14) — live "X just edited question N" hint, auto-cleared.
  const actorQuery = useActor()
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
  // local answer state — seeded from session.questions, then overwritten
  // by IDB draft if one exists for this (taskId, nodeRunId, sessionId).
  // ----------------------------------------------------------------------

  const [answers, setAnswers] = useState<Record<string, ClarifyAnswer>>({})
  const [reviewOpen, setReviewOpen] = useState(false)
  const [reviewDirective, setReviewDirective] = useState<ClarifyDirective>('stop')
  const [focusRequest, setFocusRequest] = useState<{ questionId: string; sequence: number }>()
  const [followupError, setFollowupError] = useState<unknown>(null)
  const submitInFlight = useRef(false)
  const latestSession = useRef(session.data)
  latestSession.current = session.data
  const answersRef = useRef<Record<string, ClarifyAnswer>>({})
  // RFC-162: per-question scope (designer ↔ questioner) removed — cross unified with self.
  const [draftLoaded, setDraftLoaded] = useState(false)
  const [draftGenerationState, setDraftGenerationState] = useState<ClarifyDraftGenerationState>(
    INITIAL_DRAFT_GENERATION_STATE,
  )
  const durabilityRef = useRef<ClarifyDraftDurabilityController | null>(null)
  const durabilityUnsubscribeRef = useRef<(() => void) | null>(null)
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
  // resetting on `nodeRunId` flip, the one-shot `draftLoaded` flag blocks
  // the seeding effect below from re-running, and the `answers` map
  // keeps stale `question.id` keys from the previous session. The
  // questions-list render then maps the *new* session's questions through
  // the *old* dictionary, every lookup returns `undefined`, the
  // `if (a === undefined) return null` branch fires for every question,
  // and the user sees an empty form (the user-reported bug).
  //
  // We reset state here rather than putting `key={nodeRunId}` on the
  // route component because the surrounding `useClarifyWs` hook prefers
  // a stable mount — remounting tears down + reconnects the WS for the
  // same taskId on every clarify swap, which is wasteful and racy.
  useEffect(() => {
    durabilityUnsubscribeRef.current?.()
    durabilityUnsubscribeRef.current = null
    durabilityRef.current = null
    localDraftDirtyRef.current = null
    answersRef.current = {}
    setAnswers({})
    setReviewOpen(false)
    setReviewDirective('stop')
    setFocusRequest(undefined)
    setFollowupError(null)
    setDraftLoaded(false)
    setDraftGenerationState(INITIAL_DRAFT_GENERATION_STATE)
    initialFocusedRef.current = false
    setDraftHint(null)
    return () => {
      durabilityUnsubscribeRef.current?.()
      durabilityUnsubscribeRef.current = null
      durabilityRef.current = null
    }
  }, [nodeRunId])

  useEffect(() => {
    const s = session.data
    if (s === undefined || draftLoaded) return
    let cancelled = false
    const empty: Record<string, ClarifyAnswer> = {}
    for (const q of s.questions) {
      empty[q.id] = {
        questionId: q.id,
        selectedOptionIndices: [],
        selectedOptionLabels: [],
        customText: '',
      }
    }
    // RFC-023 bugfix #5 — when this session has already been sealed
    // (status != 'awaiting_human' → 'answered' or 'canceled'), pre-fill
    // the form with the submitted answers so the history view shows what
    // the user actually picked. Without this, opening a past session
    // renders an empty form which (a) misrepresents what was answered and
    // (b) is unreviewable.
    if (s.status !== 'awaiting_human' && Array.isArray(s.answers)) {
      for (const a of s.answers) {
        if (empty[a.questionId] !== undefined) empty[a.questionId] = a
      }
      // Sealed sessions never reload from IDB drafts — the answer is what
      // got persisted server-side. Mark loaded immediately and skip the
      // draft restore branch below.
      answersRef.current = empty
      setAnswers(empty)
      setDraftLoaded(true)
      return
    }

    const key = {
      taskId: s.taskId,
      intermediaryNodeRunId: s.intermediaryNodeRunId,
      roundId: s.id,
    }
    const attachController = (
      initial: Record<string, ClarifyAnswer>,
      serverBaseline: Record<string, ClarifyAnswer>,
      initialLocalPersisted: boolean,
    ): void => {
      if (cancelled) return
      initial = effectiveClarifyAnswers(initial, s.answers)
      serverBaseline = effectiveClarifyAnswers(serverBaseline, s.answers)
      // Capture the concrete writers for this controller. Its queues deliberately
      // outlive React subscriptions/unmount, so later module/mock replacement must
      // not redirect already-enqueued work to a different writer.
      const persistDraft = setClarifyDraft
      const putServerDraft = api.put
      const toArray = (record: Record<string, ClarifyAnswer>) =>
        s.questions.map((question) => record[question.id] ?? empty[question.id]!)
      const controller = createClarifyDraftDurabilityController({
        initialAnswers: toArray(initial),
        serverAnswers: toArray(serverBaseline),
        initialLocalPersisted,
        debounceMs: DRAFT_DEBOUNCE_MS,
        writeLocal: ({ answers: next }) => persistDraft(key, next),
        writeServer: async ({ answer }) => {
          await putServerDraft(`/api/clarify/${s.intermediaryNodeRunId}/draft`, {
            roundId: s.id,
            questionId: answer.questionId,
            selectedOptionIndices: answer.selectedOptionIndices,
            customText: answer.customText,
            decision: answer.decision,
            ...(answer.confirmedBasis ? { confirmedBasis: answer.confirmedBasis } : {}),
          })
        },
      })
      durabilityUnsubscribeRef.current?.()
      durabilityRef.current = controller
      durabilityUnsubscribeRef.current = controller.subscribe((state) => {
        localDraftDirtyRef.current =
          !state.sealed && state.latestGeneration > state.localAckGeneration ? s.id : null
        setDraftGenerationState(state)
      })
      answersRef.current = initial
      setAnswers(initial)
      setDraftLoaded(true)
    }

    // RFC-099 (D8): the SERVER draft is the collaborative source of truth.
    // When present it wins over the local IDB copy (another member may have
    // edited from a different machine); IDB stays as the single-user /
    // offline fallback only.
    const serverDrafts = s.draftAnswers ?? null
    if (serverDrafts !== null && Object.keys(serverDrafts).length > 0) {
      const serverBaseline = { ...empty }
      for (const [qid, v] of Object.entries(serverDrafts)) {
        if (serverBaseline[qid] !== undefined) {
          serverBaseline[qid] = {
            questionId: qid,
            selectedOptionIndices: v.selectedOptionIndices ?? [],
            selectedOptionLabels: [],
            customText: v.customText ?? '',
            decision: v.decision,
            ...(v.confirmedBasis ? { confirmedBasis: v.confirmedBasis } : {}),
          }
        }
      }
      attachController(serverBaseline, serverBaseline, false)
      return () => {
        cancelled = true
      }
    }
    // Try to restore the IDB draft (if any) for this session.
    getClarifyDraft(key)
      .then((stored) => {
        if (cancelled) return
        const initial = { ...empty }
        if (stored !== null) {
          for (const a of stored) {
            if (initial[a.questionId] !== undefined) initial[a.questionId] = a
          }
        }
        attachController(initial, empty, stored !== null)
      })
      .catch(() => attachController(empty, empty, false))
    return () => {
      cancelled = true
    }
  }, [draftLoaded, session.data])

  useEffect(() => {
    const current = session.data
    const controller = durabilityRef.current
    if (!current || !draftLoaded || !controller) return
    const additions = current.questions
      .filter((q) => !answersRef.current[q.id])
      .map((q) => ({
        ...emptyAnswer(q.id),
        ...(current.draftAnswers?.[q.id] ?? {}),
      }))
    if (!additions.length) return
    controller.addQuestions(additions)
    const next = { ...answersRef.current }
    for (const answer of additions) next[answer.questionId] = answer
    answersRef.current = next
    setAnswers(next)
  }, [session.data, draftLoaded])

  const updateAnswer = (questionId: string, nextAnswer: ClarifyAnswer): void => {
    const s = session.data
    if (s === undefined || s.status !== 'awaiting_human') return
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
    const next = { ...answersRef.current, [questionId]: nextAnswer }
    answersRef.current = next
    setAnswers(next)
    durabilityRef.current?.recordChange(
      s.questions.map((question) => next[question.id] ?? emptyAnswer(question.id)),
      questionId,
    )
  }

  // RFC-099 (D14) — merge REMOTE draft changes (refetched after a
  // clarify.draft.updated frame) into the form. A remote value is adopted
  // only when the local user hasn't diverged from the last server-acked
  // value for that question — the local editor always wins locally, and
  // their next autosave settles the race server-side (LWW).
  useEffect(() => {
    const s = session.data
    if (s === undefined || !draftLoaded || s.status !== 'awaiting_human') return
    const serverDrafts = effectiveClarifyAnswers<ClarifyDraftValue>(s.draftAnswers ?? {}, s.answers)
    const controller = durabilityRef.current
    if (controller === null) return
    const current = answersRef.current
    const submitted = new Set(s.answers?.map((answer) => answer.questionId) ?? [])
    let changed = false
    const next = { ...current }
    for (const [qid, v] of Object.entries(serverDrafts)) {
      const local = current[qid]
      if (local === undefined) continue
      const remote: ClarifyAnswer = {
        questionId: qid,
        selectedOptionIndices: v.selectedOptionIndices ?? [],
        selectedOptionLabels: [],
        customText: v.customText ?? '',
        decision: v.decision,
        ...(v.confirmedBasis ? { confirmedBasis: v.confirmedBasis } : {}),
      }
      if (!submitted.has(qid) && !controller.tryAdoptRemote(qid, local, remote)) continue
      if (!answersEqual(local, remote)) {
        next[qid] = remote
        changed = true
      }
    }
    if (changed) {
      answersRef.current = next
      setAnswers(next)
    }
  }, [session.data, draftLoaded])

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
  const startFollowup = async (target: string | readonly string[], instruction: string) => {
    const current = session.data
    const controller = durabilityRef.current
    if (!current || !controller || followupPending) return
    // Capture this round's answers before awaiting its durable writers. Never
    // read a shared answersRef after navigation may have replaced its contents.
    const basis = clarifyContentKey(
      clarifyFollowupContext(
        current.questions,
        effectiveClarifyAnswers(answersRef.current, current.answers),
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
        await controller.flushLocal()
        await controller.flushServer()
      },
    )
  }
  const cancelFollowup = followup.cancel
  const [crossWaiting, setCrossWaiting] = useState<{ pending: string[] } | null>(null)
  const submitMut = useMutation<SubmitClarifyAnswersResponse, Error, ClarifyDirective>({
    mutationFn: async (directive) => {
      if (directive === 'continue') execution.assertAvailable()
      const s = session.data
      if (s === undefined) throw new Error('no session loaded')
      if (followupPending) throw new Error(t('mindmap.generating'))
      if (isMindmapRound(s.questions)) {
        const controller = durabilityRef.current
        if (!controller) throw new Error(t('clarify.detail.draftSaveFailed'))
        const snapshot = answersRef.current
        await controller.flushLocal()
        await controller.flushServer()
        const current = latestSession.current
        if (
          current?.id !== s.id ||
          current.status !== 'awaiting_human' ||
          current.followup?.state === 'running' ||
          clarifyQuestionSetKey(current.questions) !== clarifyQuestionSetKey(s.questions) ||
          s.questions.some(
            (q) =>
              !lockedQuestionIds.has(q.id) &&
              (!snapshot[q.id] ||
                !answersRef.current[q.id] ||
                !answersEqual(snapshot[q.id]!, answersRef.current[q.id]!)),
          )
        ) {
          throw new Error(t('mindmap.review.changed'))
        }
        if (
          s.questions.some(
            (q) =>
              !lockedQuestionIds.has(q.id) &&
              !isClarifyAnswerConfirmed(q, answersRef.current[q.id]),
          )
        )
          throw new Error(t('mindmap.review.incomplete'))
      }
      // RFC-128 P4 (T10): exclude any question already sealed/dispatched via another channel
      // (the centralized pane / board) so this quick-channel submit never re-seals it. We do
      // NOT send `questionIds` here: that subset cap is gated to defer=true on the backend
      // (clarify.ts: 'clarify-question-ids-requires-defer'), and it's unnecessary — the quick
      // channel re-merges the already-sealed (locked) answers via loadSealedQuestionIds +
      // mergeSealedAnswers(lockedIds), so sending only the unlocked answers still finalizes the
      // WHOLE round (answered). Excluding locked from `arr` just avoids re-seal attempts.
      const arr = s.questions
        .filter((q) => !lockedQuestionIds.has(q.id))
        .map(
          (q) =>
            answersRef.current[q.id] ?? {
              questionId: q.id,
              selectedOptionIndices: [],
              selectedOptionLabels: [],
              customText: '',
            },
        )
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
      // Stop queued draft writes before deletion. Otherwise an IDB write that
      // began just before submit can finish after delete and recreate a stale
      // draft for this now-sealed round.
      await durabilityRef.current?.seal()
      await deleteClarifyDraft({
        taskId: s.taskId,
        intermediaryNodeRunId: s.intermediaryNodeRunId,
        roundId: s.id,
      })
      localDraftDirtyRef.current = null
      return resp
    },
    onSuccess: (resp) => {
      setReviewOpen(false)
      void qc.invalidateQueries({ queryKey: CLARIFY_QUERY_KEYS.list() })
      void qc.invalidateQueries({ queryKey: CLARIFY_QUERY_KEYS.pendingCount() })
      // RFC-056: cross-clarify "designer-waiting" outcome — stay on the
      // page and surface the multi-source banner; don't navigate away.
      // The waiting banner tells the user another cross-clarify is still
      // open and the designer rerun is pending the batch.
      const respMaybeCross = resp as unknown as {
        kind?: string
        outcome?: { kind: string; pendingCrossClarifyNodeIds?: string[] }
      }
      if (respMaybeCross.kind === 'cross' && respMaybeCross.outcome?.kind === 'designer-waiting') {
        setCrossWaiting({
          pending: respMaybeCross.outcome.pendingCrossClarifyNodeIds ?? [],
        })
        void qc.invalidateQueries({ queryKey: CLARIFY_QUERY_KEYS.detail(nodeRunId) })
        return
      }
      // RFC-023 bugfix #8 — after answering, take the user to the task
      // detail page so they immediately see the agent re-run kick off
      // (via the WS `clarify.answered` → node-runs invalidation in
      // useTaskSync). The previous behavior navigated to /clarify (the
      // list page), which had NO live WS sync, so users believed "nothing
      // happened" until they manually opened the task. Also invalidate
      // the task's queries upfront in case WS is delayed/dropped.
      const taskId = session.data?.taskId
      if (taskId !== undefined) {
        goToTaskDetail(qc, navigate, taskId)
      } else {
        void navigate({ to: '/clarify' })
      }
    },
  })

  // Unified stop-confirm modal state. Both self-clarify and cross-clarify
  // route the secondary "submit & stop" button through this two-step
  // confirmation: click opens the modal, explicit Confirm fires the 'stop'
  // directive, Cancel returns to the form unchanged. Cross-clarify variant
  // uses stronger copy (cross-loop persistence warning); self-clarify uses
  // the milder iteration-scoped copy.
  const submitReviewed = () => {
    if (submitInFlight.current) return
    submitInFlight.current = true
    submitMut.mutate(reviewDirective, {
      onSettled: () => {
        submitInFlight.current = false
      },
    })
  }
  const [stopModalOpen, setStopModalOpen] = useState(false)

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

  useEffect(() => {
    if (
      !draftLoaded ||
      initialFocusedRef.current ||
      (session.data && isMindmapRound(session.data.questions))
    )
      return
    const s = session.data
    if (s === undefined) return
    if (s.status !== 'awaiting_human') return
    const firstUnanswered = s.questions.find((q) => isAnswerEmpty(answers[q.id]))
    const target = firstUnanswered ?? s.questions[0]
    if (target === undefined) return
    // rAF defers focus until after the QuestionForms have mounted + their
    // refs settled (the ref callbacks fire during the same commit).
    requestAnimationFrame(() => {
      questionRefs.current.get(target.id)?.focus()
      initialFocusedRef.current = true
    })
  }, [answers, draftLoaded, session.data])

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

  const readonly = s.status !== 'awaiting_human'
  const draftStatus = readonly
    ? ({ kind: 'sealed' } as const)
    : projectClarifyDraftStatus(draftGenerationState)
  const draftStatusLabel =
    draftStatus.kind === 'sealed'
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
  const visibleAnswers = effectiveClarifyAnswers(answers, s.answers)
  const mindmapIncomplete =
    mindmapMode &&
    s.questions.some(
      (q) => !lockedQuestionIds.has(q.id) && !isClarifyAnswerConfirmed(q, answers[q.id]),
    )
  const renderQuestion = (q: ClarifyQuestion, idx: number) => {
    const a = visibleAnswers[q.id]
    if (a === undefined) return null
    // RFC-128 P4 (T10): this question was already sealed/dispatched via another
    // channel (the centralized pane / board) → read-only here + excluded from submit.
    const locked = lockedQuestionIds.has(q.id)
    return (
      <div
        key={q.id}
        className={'clarify-question-wrapper' + (locked ? ' clarify-question-wrapper--locked' : '')}
        data-question-wrapper-id={q.id}
        data-locked={locked ? 'true' : undefined}
      >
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
        {/* RFC-162: per-question scope picker removed (scope deleted). */}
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
          disabled={readonly || submitMut.isPending || locked}
          onChange={(next) => updateAnswer(q.id, next)}
          onAdvance={mindmapMode ? undefined : () => advanceFromQuestion(q.id)}
        />
        {!mindmapMode && a.decision && (
          <DecisionDetails
            answer={a}
            disabled={readonly || submitMut.isPending || locked}
            onChange={(next) => updateAnswer(q.id, next)}
          />
        )}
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
      </div>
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
        disabled={submitMut.isPending || !draftLoaded}
        onClick={() => setReviewOpen(true)}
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
  const draftIndicator = (
    <span
      className="muted"
      role="status"
      data-draft-status={draftStatus.kind}
      data-testid="clarify-draft-indicator"
    >
      {draftStatusLabel}
    </span>
  )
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

        {draftStatus.kind === 'error' && (
          <ErrorBanner
            error={draftStatus.error}
            message={t('clarify.detail.draftSaveFailed')}
            onRetry={() => {
              void durabilityRef.current?.retryLocal().catch(() => {})
            }}
            testid="clarify-draft-local-error"
          />
        )}

        {/* RFC-636: the mindmap page has no footer, which is where a failed submission
            stayed in view once the review dialog was closed. It stays in view here. */}
        {mindmapMode && submitMut.error !== null && submitMut.error !== undefined && (
          <ErrorBanner error={submitMut.error} testid="clarify-submit-error" />
        )}

        {draftStatus.kind === 'local-only' && (
          <NoticeBanner
            tone="warning"
            size="compact"
            testid="clarify-draft-local-only"
            action={
              draftStatus.canRetryServer ? (
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => durabilityRef.current?.retryServer()}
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
          either from the just-submitted response (crossWaiting state) or
          from the peers query. */}
        {isCross &&
          (crossWaiting !== null || crossPeers.length > 0) &&
          (() => {
            const pending = crossWaiting?.pending ?? crossPeers.map((p) => p.intermediaryNodeId)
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
            disabled={readonly || submitMut.isPending}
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
        ) : (
          s.questions.map(renderQuestion)
        )}
      </section>

      {/* RFC-636: the mindmap has no footer; its entries are in the workspace toolbar. */}
      {!mindmapMode && (
        <footer className="clarify-detail__footer">
          {draftIndicator}
          {/* RFC-162: scope-distribution submit hint removed (scope deleted). */}
          <div className="clarify-detail__submit-group" data-testid="clarify-submit-group">
            <button
              ref={submitContinueRef}
              type="button"
              className="btn btn--primary"
              disabled={
                readonly ||
                submitMut.isPending ||
                allLocked ||
                followupPending ||
                mindmapIncomplete ||
                !execution.available
              }
              title={execution.unavailableReason}
              onClick={() => submitMut.mutate('continue')}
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
                readonly || submitMut.isPending || allLocked || followupPending || mindmapIncomplete
              }
              onClick={() => setStopModalOpen(true)}
              data-testid="clarify-submit-stop"
              data-directive="stop"
            >
              {t('clarify.detail.submitStop')}
            </button>
          </div>
          {submitMut.error !== null && submitMut.error !== undefined && (
            <ErrorBanner error={submitMut.error} />
          )}
        </footer>
      )}

      {!readonly && (
        <UnsavedChangesGuard
          dirtyRef={localDraftDirtyRef}
          onSaveAndProceed={async () => {
            const controller = durabilityRef.current
            if (controller === null) throw new Error(t('clarify.detail.draftSaveFailed'))
            await controller.flushLocal()
            const state = controller.getState()
            if (state.latestGeneration > state.localAckGeneration) {
              throw new Error(t('clarify.detail.draftSaveFailed'))
            }
            // UnsavedChangesGuard verifies this synchronously before proceeding.
            localDraftDirtyRef.current = null
          }}
          onDiscard={() => {
            const controller = durabilityRef.current
            localDraftDirtyRef.current = null
            if (controller !== null) {
              void controller
                .seal()
                .then(() =>
                  deleteClarifyDraft({
                    taskId: s.taskId,
                    intermediaryNodeRunId: s.intermediaryNodeRunId,
                    roundId: s.id,
                  }),
                )
                .catch(() => {})
            }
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
            draftStatus.kind !== 'saved' ||
            (reviewDirective === 'continue' && !execution.available)
          }
          busy={submitMut.isPending}
          blockReason={
            readonly || allLocked
              ? t('mindmap.handled')
              : followupPending
                ? t('mindmap.generating')
                : mindmapIncomplete
                  ? t('mindmap.review.incomplete')
                  : draftStatus.kind !== 'saved'
                    ? draftStatusLabel
                    : reviewDirective === 'continue'
                      ? execution.unavailableReason
                      : undefined
          }
          followupFailed={followupError != null || followup.failure !== undefined}
          error={submitMut.error}
          isCross={isCross}
        />
      )}
      {/* Unified stop-confirm modal. Both kinds share the same dialog
          shell + testids so the two pages look and behave identically;
          only the title / body / confirm-label i18n differs (cross keeps
          the RFC-056 cross-loop persistence warning, self uses milder
          iteration-scoped copy). */}
      <Dialog
        open={stopModalOpen}
        onClose={() => setStopModalOpen(false)}
        title={t(isCross ? 'crossClarify.rejectModal.title' : 'clarify.detail.stopModal.title')}
        data-testid="clarify-stop-modal"
        footer={
          <>
            <button
              type="button"
              className="btn"
              onClick={() => setStopModalOpen(false)}
              data-testid="clarify-stop-cancel"
            >
              {t('clarify.detail.stopModal.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => {
                setStopModalOpen(false)
                submitMut.mutate('stop')
              }}
              disabled={followupPending || mindmapIncomplete || submitMut.isPending}
              data-testid="clarify-stop-confirm"
            >
              {t(isCross ? 'crossClarify.rejectModal.confirm' : 'clarify.detail.stopModal.confirm')}
            </button>
          </>
        }
      >
        <p>{t(isCross ? 'crossClarify.rejectModal.body' : 'clarify.detail.stopModal.body')}</p>
      </Dialog>
    </div>
  )
}
