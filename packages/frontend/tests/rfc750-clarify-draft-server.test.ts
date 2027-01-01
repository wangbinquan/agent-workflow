// RFC-750 — the stand-in server of the page cases and of the random walk does what the real endpoints do
// (design §8.4, the counterpart of B-15).
//
// The backend walks packages/backend/tests/fixtures/rfc750-clarify-draft-sequences.json over HTTP; this file walks
// the stand-in through the same one and compares the answer, what is stored, and the round a page gets after every
// step. Comparing the one decision "written or refused" would not be enough: the pages also rely on how a version
// moves, on whose an answer stays, on what is looked at first and on what a refusal carries.
//
// It is the only case of RFC-750 in this package that reads a backend file, so
// scripts/ci/run-frontend-contract-tests.ts lists it.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  ClarifyQuestionSchema,
  type ClarifyAnswer,
  type ClarifyDraftValue,
} from '@agent-workflow/shared'
import { describe, expect, test } from 'vitest'
import {
  clarifyRound,
  createClarifyDraftServer,
  type ClarifyAccount,
} from './helpers/clarifyDraftServer'

interface SequenceStep {
  readonly title: string
  readonly now: number
  readonly request:
    | {
        readonly kind: 'save'
        readonly by: string
        readonly questionId: string
        readonly answer: ClarifyDraftValue
        readonly ifUpdatedAt?: number | null
      }
    | { readonly kind: 'submit'; readonly by: string; readonly answers: readonly object[] }
    | { readonly kind: 'cancel' }
    | { readonly kind: 'reopen' }
  readonly response?: object
  readonly stored: object
  readonly shown: object
}

const { accounts, questions, sequences } = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../backend/tests/fixtures/rfc750-clarify-draft-sequences.json'),
    'utf8',
  ),
) as {
  readonly accounts: Readonly<Record<string, ClarifyAccount>>
  readonly questions: readonly unknown[]
  readonly sequences: readonly { readonly name: string; readonly steps: readonly SequenceStep[] }[]
}

/** The file leaves out the option texts the server adds to a submitted answer. */
const withoutLabels = (answers: readonly ClarifyAnswer[]) =>
  answers.map(({ selectedOptionLabels: _labels, ...answer }) => answer)

function openRound() {
  let time = 0
  const server = createClarifyDraftServer({ now: () => time, accounts })
  const round = clarifyRound({
    questions: questions.map((question) => ClarifyQuestionSchema.parse(question)),
  })
  const nodeRunId = round.intermediaryNodeRunId
  server.addRound(round)

  return {
    /** Do what the step says; the answer when it is a request. */
    perform(now: number, request: SequenceStep['request']): object | undefined {
      time = now
      switch (request.kind) {
        case 'cancel':
          server.cancel(nodeRunId)
          return undefined
        case 'reopen':
          server.reopen(nodeRunId)
          return undefined
        case 'submit': {
          const { by, answers } = request
          return { status: server.submit(by, nodeRunId, { defer: true, answers }).status }
        }
        case 'save': {
          const { kind: _kind, by, answer, ...rest } = request
          const reply = server.save(by, nodeRunId, { roundId: round.id, ...answer, ...rest })
          const { updatedAt, code, details } = reply.body as Record<string, unknown>
          return { status: reply.status, updatedAt, code, details }
        }
      }
    },
    stored(): object {
      const { answers, ...held } = server.stored(nodeRunId)
      return { ...held, answers: withoutLabels(answers) }
    },
    shown(): object {
      const { status, answers, draftAnswers, answerAttributions, submittedByRole } =
        server.shown(nodeRunId)
      return {
        status,
        answers: answers && withoutLabels(answers),
        draftAnswers,
        answerAttributions,
        submittedByRole,
      }
    },
  }
}

describe('RFC-750 — the stand-in server walks the request sequences of the real endpoints', () => {
  test('the file has sequences', () => {
    expect(sequences.length).toBeGreaterThan(0)
    for (const { name, steps } of sequences) expect(steps.length, name).toBeGreaterThan(0)
  })

  for (const { name, steps } of sequences) {
    test(name, () => {
      const round = openRound()
      for (const [index, { title, now, request, response, stored, shown }] of steps.entries()) {
        const step = `step ${index + 1} (${title})`
        expect(round.perform(now, request), `${step}: the answer`).toEqual(response)
        expect(round.stored(), `${step}: what is stored`).toEqual(stored)
        expect(round.shown(), `${step}: what the page gets`).toEqual(shown)
      }
    })
  }
})
