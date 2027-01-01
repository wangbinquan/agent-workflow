import { DecisionDetails } from './mindmap/DecisionDetails'
// RFC-128 P4 (T9) — centralized answer pane.
//
// A single page (full-width Dialog) that flattens EVERY unsealed question that is still
// in the 待指派 ('pending') phase of a task, grouped by its originating clarify round, and
// seals them all with ONE submit button. Per user (2026-06-30): "页面和反问界面功能一致、只是只有
// 一个提交按钮" — so it reuses the /clarify primitives wholesale (QuestionForm /
// ClarifyQuestionHandler / Card / Dialog / EmptyState / ErrorBanner / LoadingState) and
// only collapses the per-round submit into one. RFC-137 (用户 2026-07-03): the pane answers
// self and cross rounds UNIFORMLY. RFC-162 removed the scope concept entirely — there is no
// per-question designer↔questioner picker anywhere, and no scopes are ever sent.
//
// Channel = control (defer=true): each round's filled subset is POSTed to
// `/api/clarify/:nodeRunId/answers` with `defer:true` + a `questionIds` cap, which
// seals those questions into 待指派 WITHOUT minting a rerun. The board then picks an
// agent + dispatches. Which questions remain to answer is read from the per-question
// `sealed` DTO field (NOT answerSummary — Codex design gate F3: a partial round leaves
// answerSummary unreliable). RFC-128 P4/P5 (用户 2026-07-01): the pool is now EXPLICITLY
// gated to the 待指派 ('pending') phase — this replaces the earlier "unsealed ⟹ pending"
// assumption the code never actually enforced (an unsealed-but-dispatched entry could leak).

import { CLARIFY_QUERY_KEYS, TASK_QUERY_KEYS } from '@/lib/query-keys'
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { isMindmapRound, withoutStaleClarifySkip } from '@agent-workflow/shared'
import type {
  ClarifyAnswer,
  ClarifyRound,
  SubmitClarifyAnswers,
  WorkflowDefinition,
} from '@agent-workflow/shared'
import { api, type ApiError } from '@/api/client'
import { Card } from '@/components/Card'
import { Dialog } from '@/components/Dialog'
import { EmptyState } from '@/components/EmptyState'
import { ErrorBanner } from '@/components/ErrorBanner'
import { FeedbackStack } from '@/components/FeedbackStack'
import { LoadingState } from '@/components/LoadingState'
import { NoticeBanner } from '@/components/NoticeBanner'
import { QuestionForm, type QuestionFormHandle } from '@/components/clarify/QuestionForm'
import { ClarifyQuestionHandler } from '@/components/clarify/ClarifyQuestionHandler'
import type { TaskQuestionEntry } from '@/components/tasks/TaskQuestionList'
import {
  ClarifyQuestionFrame,
  DamagedAnswerNotice,
  keepBlanks,
  KeptAnswersLine,
  StoppedByQuestionsError,
} from '@/components/clarify/KeptAnswerNotice'
import {
  UnsyncedSubmitConfirm,
  type UnsyncedSubmitConfirmHandle,
} from '@/components/clarify/UnsyncedSubmitConfirm'
import { actorInForce, useActor } from '@/hooks/useActor'
import { isAnswerFilled } from '@/lib/clarify/answers'
import { fetchClarifyRoundAgain } from '@/lib/clarify/fetchRound'
import {
  clarifyRoundQueues,
  shownDraftStatus,
  type ClarifyRoundScope,
  type ClarifyRoundSession,
  type ClarifyRoundView,
} from '@/lib/clarify/roundQueue'
import { resolveNodeNameFromSnapshot } from '@/lib/node-names'

export interface CentralizedAnswerGroup {
  originNodeRunId: string
  questionIds: string[]
  /** RFC-136 — the subset of questionIds that are RE-answers (sealed 待指派 questions,
   *  e.g. moved back out of 待下发): prefilled from the committed answer, resubmission
   *  overwrites in place. Empty when the round only has fresh questions. */
  resubmitQuestionIds: string[]
}

/** Pure oracle (unit-tested): the task's UNSEALED clarify questions grouped by their
 *  originating clarify round (originNodeRunId), in stable first-appearance order.
 *
 *  RFC-128 P5-BC — the pane now surfaces SELF-clarify AND cross (questioner/designer) questions:
 *  the P4 designer-only filter (sourceKind === 'cross') is GONE. P5-BC's self/questioner park +
 *  dispatch path means a defer-sealed self/questioner question is NO LONGER stranded — it parks
 *  its home (loadUndispatchedSelfQuestionerTargets) until board dispatch mints the continuation.
 *  RFC-162: self and cross questions render identically here — no scope picker (scope removed).
 *
 *  Excluded: manual questions (originNodeRunId null — the instruction IS the content,
 *  nothing to answer), and — RFC-128 P4/P5 (用户 2026-07-01) — any entry past the 待指派
 *  ('pending') phase: the defer→待指派→dispatch control channel only applies before
 *  dispatch, so a staged/processing/awaiting_confirm/done entry is out. Dedup is by (round,
 *  questionId): a cross round's questioner + designer entries share a questionId → one render.
 *
 *  RFC-136 (用户 2026-07-02「问题返回待指派应允许修改答案」) — SEALED pending questions are
 *  now INCLUDED as re-answers (`resubmitQuestionIds`): the pane prefills the committed answer
 *  and resubmission overwrites it in place (直接覆盖). The seal state is judged per (round,
 *  question) — every entry of the question carries the same `sealed` (seal stamps all roles).
 *  (Renamed from groupUnsealedQuestions — the pool is no longer unsealed-only.) */
export function groupAnswerableQuestions(entries: TaskQuestionEntry[]): CentralizedAnswerGroup[] {
  // RFC-136 — a SEALED question is only re-answerable when EVERY entry of its (round,
  // question) is still 待指派: the server re-seal guard rejects a question with any
  // staged/dispatched sibling row (半新半旧守卫), so pooling a half-staged question would
  // build a dead-end UI (editable but guaranteed 409). Pre-compute the blocked keys.
  // (An UNSEALED question can't have a staged sibling — the stage gate requires sealed —
  // so this only ever excludes re-answers; fresh behaviour is untouched.)
  const pastPending = new Set<string>()
  for (const e of entries) {
    if (e.originNodeRunId === null) continue
    if (e.phase !== 'pending') pastPending.add(`${e.originNodeRunId}\x1f${e.questionId}`)
  }
  const order: string[] = []
  const byRound = new Map<string, string[]>()
  const resubmitByRound = new Map<string, Set<string>>()
  for (const e of entries) {
    if (e.originNodeRunId === null) continue
    // RFC-128 P4/P5 (用户 2026-07-01): pool is gated to the 待指派 ('pending') phase. The
    // control channel (defer → 待指派 → board dispatch) only applies BEFORE dispatch, so a
    // past-pending entry (staged/processing/awaiting_confirm/done) is excluded.
    if (e.phase !== 'pending') continue
    if (e.sealed && pastPending.has(`${e.originNodeRunId}\x1f${e.questionId}`)) continue
    let qids = byRound.get(e.originNodeRunId)
    if (qids === undefined) {
      qids = []
      byRound.set(e.originNodeRunId, qids)
      resubmitByRound.set(e.originNodeRunId, new Set())
      order.push(e.originNodeRunId)
    }
    if (!qids.includes(e.questionId)) qids.push(e.questionId)
    if (e.sealed) resubmitByRound.get(e.originNodeRunId)!.add(e.questionId)
  }
  return order.map((originNodeRunId) => ({
    originNodeRunId,
    questionIds: byRound.get(originNodeRunId)!,
    resubmitQuestionIds: [...resubmitByRound.get(originNodeRunId)!],
  }))
}

/** RFC-128 (用户 2026-07-01) — keyboard-nav order oracle (unit-tested). Flattens EVERY round's
 *  questions into a single global navigation order of `${originNodeRunId}:${questionId}` keys,
 *  preserving round order (`groups`) and, WITHIN a round, that round's VISIBLE render order
 *  (reported by each RoundAnswerBlock — round.questions order filtered to the unsealed subset).
 *
 *  Why a reported per-round order instead of `groups[].questionIds`: the render order is the
 *  round's questionsJson order (RoundAnswerBlock filters round.questions), whereas a group's
 *  questionIds is task_questions storage order (listTaskQuestions has no ORDER BY) — the two can
 *  diverge. Keyboard "advance to next" must follow what the reviewer SEES, so we key off the
 *  reported render order; `groups[].questionIds` is the fallback until a round has reported (its
 *  first render), which keeps a just-mounted round navigable. */
export function flattenCentralizedNavKeys(
  groups: readonly CentralizedAnswerGroup[],
  roundVisibleOrder: ReadonlyMap<string, readonly string[]>,
): string[] {
  const keys: string[] = []
  for (const g of groups) {
    const reported = roundVisibleOrder.get(g.originNodeRunId)
    const qids = reported !== undefined && reported.length > 0 ? reported : g.questionIds
    for (const qid of qids) keys.push(`${g.originNodeRunId}:${qid}`)
  }
  return keys
}

/** One round's pending submission, reported up to the dialog by its RoundAnswerBlock. */
interface RoundSubmission {
  /** Holds the answers. They are read from it when the request goes out, not before. */
  session: ClarifyRoundSession
  iteration: number
  /** What the card of the round is titled with, and what it shows. */
  title: string
  view: ClarifyRoundView
  /** Filled answers only (a question with no pick / text is left for later): the subset cap sent
   *  to the backend, each with its number on the card. */
  questions: { id: string; number: number; title: string }[]
  /** RFC-136 (Codex 实现门 P2) — the RE-answer declaration: the subset of the questions the
   *  pane prefilled from a committed answer (the user SAW and edited it). The server only
   *  overwrites a sealed question when it is declared here. */
  resubmitQuestionIds: string[]
}

interface SubmitTarget {
  originNodeRunId: string
  sub: RoundSubmission
}

class PartialRoundSubmitError extends Error {}

export interface CentralizedAnswerDialogProps {
  taskId: string
  open: boolean
  onClose: () => void
}

export function CentralizedAnswerDialog({ taskId, open, onClose }: CentralizedAnswerDialogProps) {
  const { t } = useTranslation()
  const qc = useQueryClient()

  const tqQuery = useQuery<TaskQuestionEntry[], ApiError>({
    queryKey: TASK_QUERY_KEYS.questions(taskId),
    queryFn: ({ signal }) => api.get(`/api/tasks/${taskId}/questions`, undefined, signal),
    enabled: open,
    retry: false,
  })
  const groups = useMemo(
    () => groupAnswerableQuestions(Array.isArray(tqQuery.data) ? tqQuery.data : []),
    [tqQuery.data],
  )

  // Per-round filled submissions, keyed by originNodeRunId. Children show the answers that
  // the queue of their round holds and saves, and report a compact submission up here (stable
  // callback ⇒ no feedback render loop). Stale keys (a round that left `groups`) are ignored
  // at submit because we iterate `groups`, not the raw map.
  const [submissions, setSubmissions] = useState<Record<string, RoundSubmission>>({})
  const sessionsRef = useRef<Map<string, ClarifyRoundSession>>(new Map())
  const completedRoundIdsRef = useRef<ReadonlySet<string>>(new Set())
  const [completedRoundIds, setCompletedRoundIds] = useState<ReadonlySet<string>>(new Set())
  const [roundSubmitErrors, setRoundSubmitErrors] = useState<Record<string, unknown>>({})
  const submitMutatingRef = useRef(false)
  const closePendingRef = useRef(false)
  const [closePending, setClosePending] = useState(false)
  const [closeError, setCloseError] = useState<unknown>(null)
  const onSubmissionChange = useCallback((originNodeRunId: string, sub: RoundSubmission | null) => {
    setSubmissions((prev) => {
      if (sub === null) {
        if (prev[originNodeRunId] === undefined) return prev
        const next = { ...prev }
        delete next[originNodeRunId]
        return next
      }
      return { ...prev, [originNodeRunId]: sub }
    })
  }, [])
  /** RFC-750 — the questions with a notice, by the round that shows them. */
  const [noticeIds, setNoticeIds] = useState<Record<string, readonly string[]>>({})
  const onNoticesChange = useCallback((originNodeRunId: string, questionIds: readonly string[]) => {
    setNoticeIds((previous) => {
      const before = previous[originNodeRunId] ?? []
      const isSame =
        before.length === questionIds.length && before.every((id, i) => id === questionIds[i])
      return isSame ? previous : { ...previous, [originNodeRunId]: questionIds }
    })
  }, [])
  const registerSession = useCallback(
    (originNodeRunId: string, session: ClarifyRoundSession | null) => {
      if (session === null) sessionsRef.current.delete(originNodeRunId)
      else sessionsRef.current.set(originNodeRunId, session)
    },
    [],
  )
  const markRoundCompleted = useCallback(
    (originNodeRunId: string) => {
      if (completedRoundIdsRef.current.has(originNodeRunId)) return
      const next = new Set(completedRoundIdsRef.current)
      next.add(originNodeRunId)
      completedRoundIdsRef.current = next
      setCompletedRoundIds(next)
      onSubmissionChange(originNodeRunId, null)
      setRoundSubmitErrors((previous) => {
        if (!(originNodeRunId in previous)) return previous
        const remaining = { ...previous }
        delete remaining[originNodeRunId]
        return remaining
      })
    },
    [onSubmissionChange],
  )

  useEffect(() => {
    if (!open) {
      completedRoundIdsRef.current = new Set()
      setCompletedRoundIds(new Set())
      setRoundSubmitErrors({})
      closePendingRef.current = false
      setClosePending(false)
      setCloseError(null)
    }
  }, [open])

  const closeAfterLocalSave = useCallback(async () => {
    if (closePendingRef.current || submitMutatingRef.current) return false
    closePendingRef.current = true
    setClosePending(true)
    setCloseError(null)
    try {
      // Save-and-leave intentionally waits for IndexedDB only. Each round's
      // per-question server queue may continue after the dialog unmounts.
      await Promise.all([...sessionsRef.current.values()].map((session) => session.flushLocal()))
      onClose()
      return true
    } catch (error) {
      setCloseError(error)
      return false
    } finally {
      closePendingRef.current = false
      setClosePending(false)
    }
  }, [onClose])

  const activeGroups = useMemo(
    () => groups.filter((group) => !completedRoundIds.has(group.originNodeRunId)),
    [completedRoundIds, groups],
  )
  const filledTotal = useMemo(
    () =>
      activeGroups.reduce((n, g) => n + (submissions[g.originNodeRunId]?.questions.length ?? 0), 0),
    [activeGroups, submissions],
  )
  const keysWithNotice = activeGroups.flatMap(({ originNodeRunId }) =>
    (noticeIds[originNodeRunId] ?? []).map((id) => `${originNodeRunId}:${id}`),
  )
  const firstWithNotice = keysWithNotice[0]

  // RFC-128 (用户 2026-07-01) — cross-round keyboard navigation. The reference (/clarify page,
  // clarify.detail.tsx) drives QuestionForm digit/Enter hotkeys by passing each form a `ref`
  // (into a per-question Map) + an `onAdvance` that focuses the NEXT question. This pane omitted
  // both, so onAdvance was undefined → the hotkeys were a silent no-op. Here we rebuild the SAME
  // mechanism but GLOBAL: one Map spanning EVERY round's questions (keyed `${origin}:${qid}`),
  // navigating the flattened order across round boundaries. QuestionForm itself is unchanged.
  //
  // 用户拍板 (2026-07-01): the shortcut ONLY drives cross-round advance. The earlier "last question →
  // auto-focus submit" convenience (plus its whole pending/flush deferred-focus machinery) is
  // REMOVED — it was the source of a 4-round focus-timing edge (a single-choice DIGIT commits
  // onChange→onAdvance in ONE keydown, so submit was still `disabled` at advance time, forcing a
  // deferred flush that could later steal focus). Advancing off the LAST question is now a NO-OP:
  // focus stays put and submit is NEVER auto-focused — the reviewer clicks / Tabs to submit.
  const questionRefs = useRef<Map<string, QuestionFormHandle | null>>(new Map())
  // Each RoundAnswerBlock reports its VISIBLE question order (round.questions filtered), so the
  // flat nav order matches what the reviewer sees (see flattenCentralizedNavKeys). Written from a
  // child effect (ref only ⇒ no re-render / loop); stale rounds are ignored (advance iterates
  // `groups`).
  const roundOrderRef = useRef<Map<string, string[]>>(new Map())
  // 用户 2026-07-10 — 打开弹框即聚焦第一题（数字/Enter 热键直接可用，同 /clarify 详情页的
  // rAF auto-focus 先例）。时序上 open → groups(tqQuery) → 每轮 detail → QuestionForm 挂载
  // 是多段异步，单次 rAF 必抢跑，故用「一次性 pending 标志 + 事件驱动重试」：open 置位；
  // ref 注册 / 轮序上报 / groups 就绪三个时机各试一次，首 key 的 handle 就绪即消费（focus
  // 恰好一次，不会在后续注册时再抢焦）。关闭清位。
  const pendingInitialFocusRef = useRef(false)
  const tryInitialFocus = useCallback(() => {
    if (!pendingInitialFocusRef.current) return
    const first = flattenCentralizedNavKeys(groups, roundOrderRef.current)[0]
    if (first === undefined) return
    if (!questionRefs.current.get(first)) return
    pendingInitialFocusRef.current = false
    // rAF: QuestionForm 刚挂载的同一 commit 里 ref 先于布局稳定，推迟一帧再落焦。
    // Another form may stand there by then: one that is answered again opens as soon as the round is
    // there. Without a scroll: what the card says about its answers stands above the first question.
    requestAnimationFrame(() => questionRefs.current.get(first)?.focus({ scroll: false }))
  }, [groups])
  // The round of the first card may take longer. Whoever has begun in another one stays there, unless
  // they turn to the first one again, where nothing but its "Retry" can be used by then.
  const noteCardInUse = ({ target }: { target: EventTarget }): void => {
    const first = flattenCentralizedNavKeys(groups, roundOrderRef.current)[0]
    if (first === undefined || questionRefs.current.get(first)) return
    const card = (target as Element).closest('.card')
    if (card === null) return
    const firstTitle = cardTitleRefs.current.get(groups[0]!.originNodeRunId)
    pendingInitialFocusRef.current = firstTitle !== undefined && card.contains(firstTitle)
  }
  useEffect(() => {
    // 只随 open 翻转置/清位——不得依赖 tryInitialFocus（groups 刷新会换其身份，若在此
    // 重跑置位，已消费的 pending 会被复活、下一次 ref 注册再次抢焦）。
    pendingInitialFocusRef.current = open
  }, [open])
  useEffect(() => {
    if (open) tryInitialFocus() // 重开场景：refs/order 都已在缓存，直接消费；已消费则 no-op。
  }, [open, tryInitialFocus])
  const registerQuestionRef = useCallback(
    (key: string, handle: QuestionFormHandle | null) => {
      if (handle === null) questionRefs.current.delete(key)
      else {
        questionRefs.current.set(key, handle)
        tryInitialFocus()
      }
    },
    [tryInitialFocus],
  )
  const reportRoundOrder = useCallback(
    (originNodeRunId: string, questionIds: string[]) => {
      roundOrderRef.current.set(originNodeRunId, questionIds)
      tryInitialFocus()
    },
    [tryInitialFocus],
  )
  const advanceFromQuestion = useCallback(
    (originNodeRunId: string, questionId: string) => {
      const keys = flattenCentralizedNavKeys(groups, roundOrderRef.current)
      const idx = keys.indexOf(`${originNodeRunId}:${questionId}`)
      if (idx === -1) return
      const nextKey = keys[idx + 1]
      // LAST question in the flattened order → NO-OP (用户拍板 2026-07-01): stay put, do NOT
      // auto-focus submit. Otherwise focus the next question — same-round next OR the first
      // question of the next round (one flat order across round boundaries).
      if (nextKey === undefined) return
      questionRefs.current.get(nextKey)?.focus()
    },
    [groups],
  )

  // RFC-750 §5.2 — the focus of a question that leaves the dialog goes to the title. The dialog
  // would put it on the first control it finds, which may belong to another question.
  const titleRef = useRef<HTMLHeadingElement | null>(null)
  const focusTitle = useCallback(() => titleRef.current?.focus(), [])
  const cardTitleRefs = useRef<Map<string, HTMLElement>>(new Map())
  const registerCardTitle = useCallback((originNodeRunId: string, title: HTMLElement | null) => {
    if (title === null) cardTitleRefs.current.delete(originNodeRunId)
    else cardTitleRefs.current.set(originNodeRunId, title)
  }, [])
  const unsyncedConfirmRef = useRef<UnsyncedSubmitConfirmHandle | null>(null)

  // false: a round was held back, and its card says why.
  const submitMut = useMutation<boolean, Error, readonly SubmitTarget[]>({
    mutationFn: async (targets) => {
      // Of the cards that are not part of it, too: what is said is why this attempt did not submit.
      setRoundSubmitErrors({})

      // RFC-750 §5.5: answers whose save has failed, or that were left by an earlier visit, are
      // saved first, of all rounds together, and where that fails the user is asked once. A round
      // whose answers turned out to be others on the server is not submitted, whatever the user
      // says about the rest.
      const { current: confirm } = unsyncedConfirmRef
      const heldBack = new Set<string>()
      const holdBackReplaced = (): void => {
        for (const { originNodeRunId, sub } of targets) {
          const { session, questions } = sub
          const ids = questions.map(({ id }) => id)
          const stops = session.replacedSince(sub.view, ids)
          if (stops.length === 0) continue
          heldBack.add(originNodeRunId)
          const view = session.getView()
          const error = new StoppedByQuestionsError(t, { what: 'submit', stops, questions, view })
          setRoundSubmitErrors((previous) => ({ ...previous, [originNodeRunId]: error }))
        }
      }
      const check = await clarifyRoundQueues.prepareSubmit(
        targets.map(({ sub: { session, view, questions } }) => ({
          session,
          view,
          questionIds: questions.map(({ id }) => id),
        })),
      )
      holdBackReplaced()
      if (check.unsaved.length > 0) {
        const unsaved = targets
          .map(({ sub: { session, title, questions } }) => ({
            title,
            questions: questions.filter(({ id }) =>
              check.unsaved.some(
                ({ roundId, questionId }) => roundId === session.roundId && questionId === id,
              ),
            ),
          }))
          .filter(({ questions }) => questions.length > 0)
        const choice = confirm === null ? 'back' : await confirm.ask(check, unsaved)
        holdBackReplaced()
        if (choice !== 'submit') return false
      }

      // Since the click a card may have left the dialog, too.
      for (const { originNodeRunId, sub } of targets) {
        const isThere = sessionsRef.current.get(originNodeRunId) === sub.session
        if (!isThere) heldBack.add(originNodeRunId)
      }

      // Nothing waits between here and the requests: what is submitted is what the forms show.
      const submitted = targets.filter(({ originNodeRunId }) => !heldBack.has(originNodeRunId))
      const results = await Promise.all(
        submitted.map(async ({ originNodeRunId, sub }) => {
          const { questions } = sub.session.getView()
          const answers = sub.questions
            .map(({ id }) => questions[id]?.answer)
            .filter((a): a is ClarifyAnswer => isAnswerFilled(a))
          const body: SubmitClarifyAnswers = {
            answers,
            questionIds: answers.map(({ questionId }) => questionId),
            directive: 'continue',
            // Control channel: seal into 待指派 without minting a rerun / resuming.
            defer: true,
            ifMatchIteration: sub.iteration,
          }
          // RFC-136 — declare the re-answers so the server may overwrite ONLY those
          // (an undeclared sealed question keeps the exactly-once 409, closing the
          // cross-channel race with a quick submit's seal→dispatch window).
          if (sub.resubmitQuestionIds.length > 0) {
            body.resubmitQuestionIds = sub.resubmitQuestionIds
          }
          // RFC-162: no questionScopes exist — self and cross answers post identically; the
          // asker's own handler entry (self/questioner) reruns to consume the answer.
          try {
            await api.post(`/api/clarify/${originNodeRunId}/answers`, body)
          } catch (error) {
            return { kind: 'failed' as const, originNodeRunId, error }
          }

          // Settle each round independently. A successful round leaves both the visible
          // pane and every future retry target as soon as its own POST fulfills; it must
          // never be replayed merely because a sibling round later fails.
          const settled = sub.session.submitted(answers)
          markRoundCompleted(originNodeRunId)
          void qc.invalidateQueries({ queryKey: TASK_QUERY_KEYS.questions(taskId) })
          void qc.invalidateQueries({ queryKey: CLARIFY_QUERY_KEYS.list() })
          void qc.invalidateQueries({ queryKey: CLARIFY_QUERY_KEYS.pendingCount() })
          void qc.invalidateQueries({ queryKey: TASK_QUERY_KEYS.nodeRuns(taskId) })
          void qc.invalidateQueries({ queryKey: CLARIFY_QUERY_KEYS.detail(originNodeRunId) })
          await settled
          return { kind: 'succeeded' as const }
        }),
      )
      const failed = results.filter(
        (result): result is Extract<(typeof results)[number], { kind: 'failed' }> =>
          result.kind === 'failed',
      )
      if (failed.length > 0) {
        setRoundSubmitErrors((previous) => ({
          ...previous,
          ...Object.fromEntries(failed.map((result) => [result.originNodeRunId, result.error])),
        }))
        throw new PartialRoundSubmitError(
          t('taskQuestions.answerPanePartialFailed', { count: failed.length }),
        )
      }
      return heldBack.size === 0
    },
    onSuccess: (isComplete) => {
      if (isComplete) onClose()
    },
    onSettled: () => {
      submitMutatingRef.current = false
    },
  })
  const submitAll = (): void => {
    if (submitMutatingRef.current || closePendingRef.current) return
    submitMutatingRef.current = true
    // With what the cards show now: they may have drawn something newer when the mutation starts.
    const targets = activeGroups.flatMap(({ originNodeRunId }): SubmitTarget[] => {
      const sub = submissions[originNodeRunId]
      return sub === undefined || completedRoundIdsRef.current.has(originNodeRunId)
        ? []
        : [{ originNodeRunId, sub }]
    })
    submitMut.mutate(targets)
  }

  // Why a round was not submitted stands at the top of its card, which may be out of sight: the
  // dialog has gone back to its own top, because the button that was pressed lost the focus.
  const firstNotSubmitted = activeGroups
    .map(({ originNodeRunId }) => originNodeRunId)
    .find((originNodeRunId) => roundSubmitErrors[originNodeRunId] !== undefined)
  const firstNotSubmittedRef = useRef(firstNotSubmitted)
  firstNotSubmittedRef.current = firstNotSubmitted
  // Tells one attempt from the next.
  const incompleteAt =
    submitMut.isError || submitMut.data === false ? submitMut.submittedAt : undefined
  useEffect(() => {
    if (incompleteAt === undefined || firstNotSubmittedRef.current === undefined) return
    const title = cardTitleRefs.current.get(firstNotSubmittedRef.current)
    title?.focus({ preventScroll: true })
    title?.scrollIntoView({ block: 'start' })
  }, [incompleteAt])

  let body: ReactNode
  if (tqQuery.isLoading) {
    body = <LoadingState />
  } else if (tqQuery.error !== null && tqQuery.error !== undefined) {
    body = <ErrorBanner error={tqQuery.error} />
  } else if (groups.length === 0) {
    body = <EmptyState title={t('taskQuestions.answerPaneEmpty')} />
  } else {
    body = (
      <div
        className="centralized-answer"
        onKeyDownCapture={noteCardInUse}
        onPointerDownCapture={noteCardInUse}
        onFocusCapture={(event) => {
          // Whoever comes from another place of the dialog has begun: with the Tab key, with "Show", or
          // because a card says why it was not submitted.
          if (event.relatedTarget?.closest('[role="dialog"]')) noteCardInUse(event)
        }}
      >
        <p className="muted" data-testid="centralized-answer-hint">
          {t('mindmap.taskEntry.groupHint')}
        </p>
        {activeGroups.map((g) => (
          <RoundAnswerBlock
            key={g.originNodeRunId}
            taskId={taskId}
            originNodeRunId={g.originNodeRunId}
            answerableQuestionIds={g.questionIds}
            resubmitQuestionIds={g.resubmitQuestionIds}
            submitError={roundSubmitErrors[g.originNodeRunId] ?? null}
            disabled={submitMut.isPending || closePending}
            onSubmissionChange={onSubmissionChange}
            onNoticesChange={onNoticesChange}
            registerSession={registerSession}
            registerCardTitle={registerCardTitle}
            registerQuestionRef={registerQuestionRef}
            reportRoundOrder={reportRoundOrder}
            onAdvance={advanceFromQuestion}
            onBeforeLeave={closeAfterLocalSave}
            onGoneWithFocus={focusTitle}
          />
        ))}
        {submitMut.error !== null &&
          submitMut.error !== undefined &&
          !(submitMut.error instanceof PartialRoundSubmitError) && (
            <ErrorBanner error={submitMut.error} />
          )}
        {closeError !== null && closeError !== undefined && (
          <ErrorBanner
            error={closeError}
            message={t('clarify.detail.draftSaveFailed')}
            onRetry={() => void closeAfterLocalSave()}
            testid="centralized-draft-close-error"
          />
        )}
      </div>
    )
  }

  return (
    <>
      <Dialog
        open={open}
        titleRef={titleRef}
        onClose={() => void closeAfterLocalSave()}
        dismissDisabled={closePending || submitMut.isPending}
        title={t('taskQuestions.answerPaneTitle')}
        size="lg"
        data-testid="centralized-answer-dialog"
        footer={
          <>
            {/* The card with the notice may be out of sight of who is about to submit. */}
            {firstWithNotice !== undefined && (
              <KeptAnswersLine
                count={keysWithNotice.length}
                testid="centralized-kept-summary"
                onShow={() => questionRefs.current.get(firstWithNotice)?.focus()}
              />
            )}
            {/* Without the group they would take the height of the line, and part where the row is
                full. */}
            <div className="page__actions">
              <button
                type="button"
                className="btn"
                disabled={closePending || submitMut.isPending}
                onClick={() => void closeAfterLocalSave()}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={filledTotal === 0 || submitMut.isPending || closePending}
                onClick={submitAll}
                data-testid="centralized-answer-submit"
              >
                {filledTotal > 0
                  ? t('taskQuestions.answerPaneSubmitCount', { count: filledTotal })
                  : t('taskQuestions.answerPaneSubmit')}
              </button>
            </div>
          </>
        }
      >
        {body}
      </Dialog>
      {/* A dialog that is closed from outside takes the question with it: nothing is submitted. */}
      {open && (
        <UnsyncedSubmitConfirm ref={unsyncedConfirmRef} restoreFocusFallbackRef={titleRef} />
      )}
    </>
  )
}

interface RoundAnswerBlockProps {
  taskId: string
  originNodeRunId: string
  /** The answerable (待指派) question ids of this round — fresh AND re-answers (RFC-136). */
  answerableQuestionIds: string[]
  /** RFC-136 — subset of answerableQuestionIds that are RE-answers (sealed, prefilled from
   *  the committed answer; resubmission overwrites). */
  resubmitQuestionIds: string[]
  submitError: unknown | null
  disabled: boolean
  onSubmissionChange: (originNodeRunId: string, sub: RoundSubmission | null) => void
  /** RFC-750 — which questions of the card have a notice, in the order of the card. */
  onNoticesChange: (originNodeRunId: string, questionIds: readonly string[]) => void
  registerSession: (originNodeRunId: string, session: ClarifyRoundSession | null) => void
  registerCardTitle: (originNodeRunId: string, title: HTMLElement | null) => void
  /** RFC-128 (用户 2026-07-01) cross-round keyboard nav — register/unregister this round's
   *  QuestionForm imperative handles into the dialog's global Map (key `${origin}:${qid}`). */
  registerQuestionRef: (key: string, handle: QuestionFormHandle | null) => void
  /** Report this round's VISIBLE question order up so the dialog's flat nav order matches the
   *  reviewer's render order (see flattenCentralizedNavKeys). */
  reportRoundOrder: (originNodeRunId: string, questionIds: string[]) => void
  /** Advance keyboard focus from (round, question) to the next question in the flattened global
   *  order. A NO-OP at the very last question (用户拍板 2026-07-01 — submit is never auto-focused). */
  onAdvance: (originNodeRunId: string, questionId: string) => void
  onBeforeLeave: () => Promise<boolean>
  /** RFC-750 §5.2 — a question, or the whole card, is leaving the dialog and has the focus. */
  onGoneWithFocus: () => void
}

type RoundLinkProps = Pick<RoundAnswerBlockProps, 'originNodeRunId' | 'disabled' | 'onBeforeLeave'>

/** To the clarify page of the round. Everything typed in this dialog is saved before it closes. */
function useOpenRound({ originNodeRunId, onBeforeLeave }: RoundLinkProps): () => Promise<void> {
  const navigate = useNavigate()
  return async () => {
    if (await onBeforeLeave())
      await navigate({ to: '/clarify/$nodeRunId', params: { nodeRunId: originNodeRunId } })
  }
}

/** Fresh mindmap rounds must use the same confirmation and decision review as
 * the inbox entry. Save any ordinary rounds in this dialog before navigating. */
function MindmapAnswerEntry(link: RoundLinkProps) {
  const { t } = useTranslation()
  const openRound = useOpenRound(link)
  return (
    <>
      <p className="muted">{t('mindmap.taskEntry.hint')}</p>
      <button
        type="button"
        className="btn btn--primary"
        disabled={link.disabled}
        data-testid={`centralized-open-mindmap-${link.originNodeRunId}`}
        onClick={() => void openRound()}
      >
        {t('mindmap.taskEntry.open')}
      </button>
    </>
  )
}

/** RFC-750 §5.3 — this browser keeps answers of the user to submitted questions that were not used.
 *  The dialog does not list those questions, the clarify page shows them. */
function UnusedAnswersLine({
  lineRef,
  ...link
}: RoundLinkProps & { lineRef: RefObject<HTMLDivElement | null> }) {
  const { t } = useTranslation()
  const openRound = useOpenRound(link)
  return (
    <div
      ref={lineRef}
      tabIndex={-1}
      onKeyDown={keepBlanks}
      data-testid={`centralized-unused-answers-${link.originNodeRunId}`}
    >
      <NoticeBanner
        tone="warning"
        size="compact"
        action={
          <button
            type="button"
            className="btn btn--sm"
            disabled={link.disabled}
            onClick={() => void openRound()}
          >
            {t('clarify.kept.viewOnPage')}
          </button>
        }
      >
        {t('clarify.kept.unusedInRound')}
      </NoticeBanner>
    </div>
  )
}

/** One clarify round's answer block. Its answers come from the queue of the round, the one the
 *  /clarify page uses too (RFC-750), so drafts are shared across both entry points; it reports its
 *  filled subset up. RFC-137/RFC-162: a CROSS round answers
 *  uniformly with a SELF round — no per-question scope UI, and scope no longer exists. The
 *  asker's own handler entry (self/questioner) reruns to consume the answer; "let the upstream
 *  revise" is a separate manual reassign that adds a designer handler row on the board. */
function RoundAnswerBlock({
  taskId,
  originNodeRunId,
  answerableQuestionIds,
  resubmitQuestionIds,
  submitError,
  disabled,
  onSubmissionChange,
  onNoticesChange,
  registerSession,
  registerCardTitle,
  registerQuestionRef,
  reportRoundOrder,
  onAdvance,
  onBeforeLeave,
  onGoneWithFocus,
}: RoundAnswerBlockProps) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const actorQuery = useActor()
  const userId = actorInForce(actorQuery)?.user.id ?? null
  const roundQuery = useQuery<ClarifyRound, ApiError>({
    queryKey: CLARIFY_QUERY_KEYS.detail(originNodeRunId),
    queryFn: ({ signal }) => api.get(`/api/clarify/${originNodeRunId}`, undefined, signal),
    retry: false,
  })
  // Frozen workflow snapshot — resolves the header's asking-node display name. Same
  // queryKey as ClarifyQuestionHandler (below), so the two share one cache entry.
  const task = useQuery<{ workflowSnapshot?: WorkflowDefinition }>({
    queryKey: [...TASK_QUERY_KEYS.detail(taskId), 'snapshot'],
    queryFn: () => api.get<{ workflowSnapshot?: WorkflowDefinition }>(`/api/tasks/${taskId}`),
  })
  const round = roundQuery.data
  const isCross = round?.kind === 'cross'
  // Re-answering a sealed question retains the existing defer/resubmit channel.
  const openInMindmap =
    round?.status === 'awaiting_human' &&
    isMindmapRound(round.questions) &&
    resubmitQuestionIds.length === 0

  const answerableSet = useMemo(() => new Set(answerableQuestionIds), [answerableQuestionIds])
  const resubmitSet = useMemo(() => new Set(resubmitQuestionIds), [resubmitQuestionIds])
  const visibleQuestions = useMemo(
    () => (openInMindmap ? [] : (round?.questions ?? []).filter((q) => answerableSet.has(q.id))),
    [openInMindmap, round?.questions, answerableSet],
  )
  // Report this round's visible render order up for the dialog's cross-round nav order. Ref-only
  // write in the parent (no state) ⇒ no re-render / loop. Runs whenever the visible set changes.
  useEffect(() => {
    reportRoundOrder(
      originNodeRunId,
      visibleQuestions.map((q) => q.id),
    )
  }, [originNodeRunId, visibleQuestions, reportRoundOrder])

  // RFC-750 §5.2 — the dialog answers for the first time what the list calls open, and again what
  // it calls submitted (RFC-136). A re-answer starts from the committed answer and is not saved as
  // a draft: closing the dialog discards it, same as any unsaved form. Of a mindmap round that is
  // answered on the clarify page the dialog shows no question, so it leaves their answers alone.
  const scope = useMemo<ClarifyRoundScope>(
    () => ({
      questionIds: openInMindmap
        ? []
        : answerableQuestionIds.filter((id) => !resubmitQuestionIds.includes(id)),
      reanswerIds: resubmitQuestionIds,
    }),
    [openInMindmap, answerableQuestionIds, resubmitQuestionIds],
  )
  const [opened, setOpened] = useState<{
    session: ClarifyRoundSession
    view: ClarifyRoundView
  } | null>(null)
  const { isFetchedAfterMount: isRoundFresh } = roundQuery
  const latest = useRef({ round, isRoundFresh, userId, scope })
  latest.current = { round, isRoundFresh, userId, scope }
  const roundId = round?.id
  useEffect(() => {
    const { round, isRoundFresh, userId, scope } = latest.current
    if (round === undefined || round.id !== roundId) return
    const session = clarifyRoundQueues.open({
      ...scope,
      round,
      isRoundFresh,
      userId,
      fetchRound: () => fetchClarifyRoundAgain(qc, originNodeRunId),
      onSubmittedElsewhere: () =>
        void qc.invalidateQueries({ queryKey: TASK_QUERY_KEYS.questions(taskId) }),
    })
    const show = (): void => setOpened({ session, view: session.getView() })
    show()
    const unsubscribe = session.subscribe(show)
    registerSession(originNodeRunId, session)
    return () => {
      unsubscribe()
      registerSession(originNodeRunId, null)
      session.close()
      setOpened(null)
    }
  }, [originNodeRunId, roundId, taskId, qc, registerSession])

  // Before the next paint: once the list calls a question submitted, the user's own answer to it
  // must not stand there as if it were the start of the next one.
  const session = opened?.session
  const { dataUpdatedAt: roundFetchedAt } = roundQuery
  useLayoutEffect(() => {
    if (round !== undefined) session?.loadRound(round)
  }, [session, round, roundFetchedAt])
  useLayoutEffect(() => {
    session?.setScope(scope)
  }, [session, scope])
  useEffect(() => {
    session?.setUser(userId)
  }, [session, userId])

  // null: this browser is still being read.
  const ready = opened?.view.phase === 'ready' ? opened : null
  const updateAnswer = (questionId: string, nextAnswer: ClarifyAnswer): void => {
    if (ready === null) return
    // RFC-490 (design §2.2): re-answering a skipped question drops the skip mark.
    const answer = withoutStaleClarifySkip(nextAnswer)
    ready.session.edit(questionId, answer, ready.view.questions[questionId])
  }

  // 用户 2026-07-02: 分组头显示提问节点的节点名（title → agentName → id 回退）。快照查询与
  // ClarifyQuestionHandler 共用同一 queryKey，React Query 去重为一次请求。
  const askingNodeName =
    round === undefined
      ? null
      : (resolveNodeNameFromSnapshot(task.data?.workflowSnapshot, round.askingNodeId, t) ??
        round.askingNodeId)
  const header =
    round === undefined
      ? originNodeRunId
      : isCross
        ? t('crossClarify.contextCard', { name: askingNodeName, n: round.iteration })
        : t('clarify.detail.contextCard', { name: askingNodeName, n: round.iteration })

  // Report the filled subset up so the dialog's single submit can collect it.
  const iteration = round?.iteration
  useEffect(() => {
    const questions = visibleQuestions.flatMap(({ id, title }, index) => {
      const shown = ready?.view.questions[id]
      return shown !== undefined && shown.editable && isAnswerFilled(shown.answer)
        ? [{ id, number: index + 1, title }]
        : []
    })
    onSubmissionChange(
      originNodeRunId,
      ready === null || iteration === undefined || questions.length === 0
        ? null
        : {
            session: ready.session,
            iteration,
            title: header,
            view: ready.view,
            questions,
            // RFC-136 — declare which of the filled ids are re-answers (prefilled from the
            // committed answer); the server only overwrites declared ids.
            resubmitQuestionIds: questions.map(({ id }) => id).filter((id) => resubmitSet.has(id)),
          },
    )
  }, [ready, iteration, header, visibleQuestions, resubmitSet, originNodeRunId, onSubmissionChange])

  const noticeQuestionIds = ready?.view.noticeQuestionIds
  useEffect(() => {
    onNoticesChange(originNodeRunId, noticeQuestionIds ?? [])
  }, [originNodeRunId, noticeQuestionIds, onNoticesChange])
  const whyNotSubmitted = StoppedByQuestionsError.now(submitError, {
    noticeQuestionIds: noticeQuestionIds ?? [],
    // Called off: its questions stay for a while, locked.
    isOver: round !== undefined && round.terminatedAs !== null,
    // A question that is submitted leaves the dialog.
    isTaken: (id) => !answerableSet.has(id),
  })

  // Drop this round's contribution when it unmounts (left `groups`).
  useEffect(
    () => () => {
      onSubmissionChange(originNodeRunId, null)
      onNoticesChange(originNodeRunId, [])
    },
    [originNodeRunId, onSubmissionChange, onNoticesChange],
  )

  // The card may leave as a whole, with the focus on something else than a question.
  const cardTitleRef = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const { current: title } = cardTitleRef
    const card = title?.closest('.card')
    registerCardTitle(originNodeRunId, title)
    return () => {
      registerCardTitle(originNodeRunId, null)
      if (card?.contains(document.activeElement)) onGoneWithFocus()
    }
  }, [originNodeRunId, registerCardTitle, onGoneWithFocus])
  const unusedAnswersRef = useRef<HTMLDivElement | null>(null)

  // About first answers only: a re-answer is saved nowhere before it is submitted. The questions of
  // a submitted round leave the dialog; those of one that was called off stay for a while, locked.
  const draftStatus =
    round?.status !== 'answered' && visibleQuestions.some(({ id }) => !resubmitSet.has(id))
      ? ready && shownDraftStatus(ready.view)
      : null

  return (
    <Card data-testid={`centralized-round-${originNodeRunId}`}>
      <div className="card__title" ref={cardTitleRef} tabIndex={-1}>
        {header}
      </div>
      {whyNotSubmitted !== null && (
        <ErrorBanner
          error={whyNotSubmitted}
          testid={`centralized-submit-error-${originNodeRunId}`}
        />
      )}
      {roundQuery.isLoading && <LoadingState />}
      {roundQuery.error !== null && roundQuery.error !== undefined && (
        // A question that is answered again stays closed until the round has been read.
        <ErrorBanner
          error={roundQuery.error}
          onRetry={() => void roundQuery.refetch()}
          testid={`centralized-round-error-${originNodeRunId}`}
        />
      )}
      {openInMindmap && (
        <MindmapAnswerEntry
          originNodeRunId={originNodeRunId}
          disabled={disabled}
          onBeforeLeave={onBeforeLeave}
        />
      )}
      {round !== undefined && !openInMindmap && ready === null && <LoadingState />}
      {ready !== null && (
        <FeedbackStack>
          {ready.view.readFailed && (
            <ErrorBanner
              error={null}
              message={t('clarify.kept.readFailed')}
              onRetry={() => {
                // Whose the kept answers are may be all that is missing.
                if (userId === null) void actorQuery.refetch()
                ready.session.retryRead()
              }}
              testid={`centralized-kept-read-error-${originNodeRunId}`}
            />
          )}
          {ready.view.damaged.map((row) => (
            <DamagedAnswerNotice
              key={row.rowId}
              row={row}
              onGotIt={() => ready.session.dismissDamaged(row.rowId)}
            />
          ))}
          {ready.view.unusedAnswers && (
            <UnusedAnswersLine
              lineRef={unusedAnswersRef}
              originNodeRunId={originNodeRunId}
              disabled={disabled}
              onBeforeLeave={onBeforeLeave}
            />
          )}
          {draftStatus?.kind === 'error' && (
            <ErrorBanner
              error={draftStatus.error}
              message={t('clarify.detail.draftSaveFailed')}
              onRetry={() => ready.session.retryLocal()}
              testid={`centralized-draft-local-error-${originNodeRunId}`}
            />
          )}
          {draftStatus?.kind === 'local-only' && (
            <NoticeBanner
              tone="warning"
              size="compact"
              testid={`centralized-draft-local-only-${originNodeRunId}`}
              action={
                draftStatus.canRetryServer ? (
                  <button
                    type="button"
                    className="btn btn--sm"
                    onClick={() => ready.session.retryServer()}
                    data-testid={`centralized-draft-server-retry-${originNodeRunId}`}
                  >
                    {t('common.retry')}
                  </button>
                ) : undefined
              }
            >
              {t('clarify.detail.draftLocalOnly')}
            </NoticeBanner>
          )}
          {draftStatus !== null && (
            <p
              className="muted"
              role="status"
              data-draft-status={draftStatus.kind}
              data-testid={`centralized-draft-indicator-${originNodeRunId}`}
            >
              {draftStatus.kind === 'sealed'
                ? t('clarify.detail.roundSealedFooter')
                : draftStatus.kind === 'saving'
                  ? t('clarify.detail.draftSaving')
                  : draftStatus.kind === 'saved'
                    ? t('clarify.detail.draftSaved')
                    : draftStatus.kind === 'local-only'
                      ? t('clarify.detail.draftLocalOnly')
                      : t('clarify.detail.draftSaveFailed')}
            </p>
          )}
        </FeedbackStack>
      )}
      {ready !== null &&
        visibleQuestions.map((q, idx) => {
          const shown = ready.view.questions[q.id]
          if (shown === undefined) return null
          const { answer: a } = shown
          const isResubmit = resubmitSet.has(q.id)
          const formDisabled = disabled || !shown.editable
          return (
            <ClarifyQuestionFrame
              key={q.id}
              question={q}
              number={idx + 1}
              draft={shown}
              session={ready.session}
              disabled={disabled}
              // For what was submitted meanwhile, the line on the card takes the place of a notice.
              explanationRef={isResubmit || !shown.editable ? unusedAnswersRef : undefined}
              onGoneWithFocus={onGoneWithFocus}
              intro={
                <>
                  {/* designer-domain reassign picker — scoped to THIS round (Codex P2-2) so it
                      never matches a sibling round's designer entry that reused the same id;
                      self-degrades to null until the question is sealed (post-seal, on the board). */}
                  <ClarifyQuestionHandler
                    taskId={taskId}
                    questionId={q.id}
                    originNodeRunId={originNodeRunId}
                  />
                  {/* RFC-136 — 重答提示：预填的是已提交答案，重新提交将就地覆盖。 */}
                  {isResubmit && (
                    <p className="muted" data-testid={`centralized-resubmit-hint-${q.id}`}>
                      {t('taskQuestions.answerPaneResubmitHint')}
                    </p>
                  )}
                </>
              }
            >
              {/* RFC-137/RFC-162: no per-question scope UI — self and cross questions answer
                  identically here (scope removed entirely). */}
              <Fragment key={shown.formKey}>
                <QuestionForm
                  ref={(h) => registerQuestionRef(`${originNodeRunId}:${q.id}`, h)}
                  question={q}
                  value={a}
                  index={idx + 1}
                  disabled={formDisabled}
                  onChange={(next) => updateAnswer(q.id, next)}
                  onAdvance={() => onAdvance(originNodeRunId, q.id)}
                />
                {a.decision && (
                  <DecisionDetails
                    answer={a}
                    disabled={formDisabled}
                    onChange={(next) => updateAnswer(q.id, next)}
                  />
                )}
              </Fragment>
            </ClarifyQuestionFrame>
          )
        })}
    </Card>
  )
}
