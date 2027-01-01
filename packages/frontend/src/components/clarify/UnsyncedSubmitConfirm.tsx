// RFC-750 §5.5 step 4 — the question before a submission whose answers could not be saved first.
// Submitting anyway may replace what somebody else has stored, so the user has to say so.

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type RefObject,
} from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import type { ClarifySubmitCheck } from '@/lib/clarify/roundQueue'

export interface UnsyncedRound {
  /** Tells rounds that are submitted together apart: each numbers its questions from 1. */
  title?: string
  questions: readonly { number: number; title: string }[]
}

/** The questions of one round in a sentence. */
export function nameQuestions(t: TFunction, questions: UnsyncedRound['questions']): string {
  return questions
    .map(({ number, title }) => t('clarify.unsynced.question', { n: number, title }))
    .join(t('clarify.unsynced.questionSeparator'))
}

/** 'stopped': a round must not be submitted any more, whatever the user would have said. */
export type UnsyncedChoice = 'submit' | 'back' | 'stopped'

export interface UnsyncedSubmitConfirmHandle {
  /** Always answers: with 'back' if the page has gone, or shows another round by now. */
  ask: (check: ClarifySubmitCheck, rounds: readonly UnsyncedRound[]) => Promise<UnsyncedChoice>
}

export interface UnsyncedSubmitConfirmProps {
  /** Takes the focus afterwards: the button that submits is still disabled at that moment. */
  restoreFocusFallbackRef: RefObject<HTMLElement | null>
}

export const UnsyncedSubmitConfirm = forwardRef<
  UnsyncedSubmitConfirmHandle,
  UnsyncedSubmitConfirmProps
>(function UnsyncedSubmitConfirm({ restoreFocusFallbackRef }, forwardedRef) {
  const { t } = useTranslation()
  /** null: closed. */
  const [rounds, setRounds] = useState<readonly UnsyncedRound[] | null>(null)
  const resolveRef = useRef<((choice: UnsyncedChoice) => void) | null>(null)
  const mountedRef = useRef(false)

  /** Only the first answer counts: the dialog also reports that it closes after a confirmation. */
  const answer = useCallback((choice: UnsyncedChoice): void => {
    resolveRef.current?.(choice)
    resolveRef.current = null
    setRounds(null)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      answer('back')
    }
  }, [answer])

  useImperativeHandle(
    forwardedRef,
    () => ({
      ask: async (check, listed) => {
        const choice = new Promise<UnsyncedChoice>((resolve) => {
          resolveRef.current = resolve
        })
        setRounds(listed)
        const release = check.onStopped(() => answer('stopped'))
        if (!mountedRef.current) answer('back')
        try {
          return await choice
        } finally {
          release()
        }
      },
    }),
    [answer],
  )

  const questions = (rounds ?? [])
    .map((round) => {
      const listed = nameQuestions(t, round.questions)
      return round.title === undefined || rounds?.length === 1
        ? listed
        : t('clarify.unsynced.round', { round: round.title, questions: listed })
    })
    .join(t('clarify.unsynced.roundSeparator'))

  return (
    <ConfirmDialog
      open={rounds !== null}
      // The focus starts on "Go back": who submits with Enter must not confirm this with it.
      tone="danger"
      title={t('clarify.unsynced.title')}
      description={t('clarify.unsynced.body', { questions })}
      cancelLabel={t('clarify.unsynced.goBack')}
      confirmLabel={t('clarify.unsynced.submitAnyway')}
      onConfirm={() => answer('submit')}
      onClose={() => answer('back')}
      restoreFocusFallbackRef={restoreFocusFallbackRef}
    />
  )
})
