// RFC-750: a clarify draft save can name the version its answer was typed on (`ifUpdatedAt`). The server then writes it only
// over that version, and a refusal carries what is stored. Without this a save that was sent long ago and arrives late, or
// one typed over an answer a colleague has replaced since, silently overwrote the newer answer (proposal P1 and P2).
//
// The numbers are those of design §8.2. B-1 is the pure decision and B-2 to B-10 are the draft save, on both engines. B-15
// walks fixtures/rfc750-clarify-draft-sequences.json over HTTP: the stand-in server of the page tests walks the same file,
// so what those tests rely on is what the endpoint does. Names that came with the RFC are not imported by name: on older
// code this file still loads, and each case fails for its own reason.
import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { ulid } from 'ulid'
import {
  ClarifyQuestionSchema,
  type ClarifyAnswer,
  type ClarifyDraftValue,
  type ClarifyRound,
  type TaskActorRole,
} from '@agent-workflow/shared'
import { createClarifyAnswerWritePort } from '@/modules/collaboration/infrastructure/clarifyAnswerWrite'
import { createClarifyRepairParticipant } from '@/modules/collaboration/infrastructure/clarifyRepairParticipant'
import { getClarifyRoundDetail } from '@/modules/collaboration/infrastructure/clarifyRounds'
import { ConflictError } from '@/platform/errors/domainErrors'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import sequenceFile from './fixtures/rfc750-clarify-draft-sequences.json'
import { createSession } from './helpers/auth/sessionStore'
import { createClarifyRound, saveClarifyDraft, sealRoundQuestions } from './helpers/clarifyUseCases'
import { describeEachProvider } from './helpers/eachProvider'
import {
  clarifyRoundFixture,
  nodeRunFixture,
  patchClarifyRoundFixture,
  readClarifyRoundFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { readStoredClarifyDraftRows } from './helpers/model/storedRows'
import { withO2Closure } from './helpers/o2Closure'
import {
  describeEachProviderHttpApplication,
  type ProviderHttpApplicationScope,
} from './helpers/providerHttpApplicationScope'
import { withScopedSpy } from './helpers/scopedSpy'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { createUser } from './helpers/userFixture'

interface Editor {
  readonly userId: string
  readonly displayName: string
  readonly role: TaskActorRole
}
const alice: Editor = { userId: 'rfc750-alice', displayName: 'Alice', role: 'owner' }
const bob: Editor = { userId: 'rfc750-bob', displayName: 'Bob', role: 'user' }
const FIRST: ClarifyDraftValue = { selectedOptionIndices: [0], customText: '' }
const SECOND: ClarifyDraftValue = { selectedOptionIndices: [1], customText: '' }
const THIRD: ClarifyDraftValue = { selectedOptionIndices: [], customText: 'Neither of them' }

/** Whether collaboration's own code reads the clock: the nearest file on the stack that is not this one. */
function drawnByCollaboration(): boolean {
  const frames = (new Error().stack ?? '').replaceAll('\\', '/').split('\n')
  const caller = frames.find((frame) => frame.includes('/') && !frame.includes('/rfc750-clarify-'))
  return caller?.includes('/packages/backend/src/modules/collaboration/') ?? false
}

/**
 * Run with collaboration's clock at `time`. Only its own draws are scripted, as the golden helpers do it: the PostgreSQL
 * runtime's bookkeeping and the session checks keep the real clock.
 */
async function clockAt<T>(time: number, run: () => Promise<T>): Promise<T> {
  const realNow = Date.now
  return await withScopedSpy(async (spies) => {
    spies.spy(Date, 'now').mockImplementation(() => (drawnByCollaboration() ? time : realNow()))
    return await run()
  })
}

// ---------------------------------------------------------------------------
// B-1: the decision
// ---------------------------------------------------------------------------

describe('RFC-750 — may this save replace what is stored', () => {
  const STORED = 2000
  const editor = { userId: alice.userId, role: alice.role }
  const submitted: ClarifyAnswer = {
    questionId: 'a',
    selectedOptionIndices: [1],
    selectedOptionLabels: ['B'],
    customText: '',
  }

  async function decide(input: {
    ifUpdatedAt: number | null | undefined
    value: ClarifyDraftValue
    draft?: { value: ClarifyDraftValue; updatedAt: number; editor: typeof editor | null }
    submitted?: ClarifyAnswer
  }) {
    const { decideClarifyDraftWrite } =
      await import('@/modules/collaboration/domain/clarifyAnswers')
    expect(decideClarifyDraftWrite, 'decideClarifyDraftWrite').toBeFunction()
    return decideClarifyDraftWrite({ draft: undefined, submitted: undefined, ...input })
  }

  const OUTCOMES = {
    write: { kind: 'write' },
    renew: { kind: 'renew', editor },
    none: { kind: 'refuse', stored: { state: 'none' } },
    draft: {
      kind: 'refuse',
      stored: { state: 'draft', answer: FIRST, updatedAt: STORED, editor },
    },
    // without the question id and the option texts, which are not part of what a user answered
    submitted: { kind: 'refuse', stored: { state: 'submitted', answer: SECOND } },
  } as const
  // The version a save was typed on: none sent, "no draft", an older one, the stored one, and one that was never stored.
  const CONDITIONS = [undefined, null, 1000, STORED, 3000]
  const TABLE = [
    ['no draft', undefined, ['write', 'write', 'none', 'none', 'none']],
    ['the same answer', FIRST, ['write', 'draft', 'draft', 'renew', 'draft']],
    ['another answer', SECOND, ['write', 'draft', 'draft', 'write', 'draft']],
  ] as const

  for (const [stored, value, outcomes] of TABLE)
    test(`B-1: over ${stored}, by the version the save was typed on`, async () => {
      const draft = value && { value: FIRST, updatedAt: STORED, editor }
      for (const [index, ifUpdatedAt] of CONDITIONS.entries()) {
        const save = { ifUpdatedAt, value: value ?? FIRST, ...(draft && { draft }) }
        expect(await decide(save), `typed on ${ifUpdatedAt}`).toEqual(OUTCOMES[outcomes[index]!])
        // Once the question is submitted, only a save without a condition still goes through.
        expect(await decide({ ...save, submitted }), `submitted, typed on ${ifUpdatedAt}`).toEqual(
          OUTCOMES[ifUpdatedAt === undefined ? 'write' : 'submitted'],
        )
      }
    })

  test('B-1: an answer is the same when its options, text, confirmation and notes are', async () => {
    const stored: ClarifyDraftValue = {
      selectedOptionIndices: [0, 1],
      customText: 'text',
      confirmedBasis: 'basis',
      decision: { rationale: 'note' },
    }
    const draft = { value: stored, updatedAt: STORED, editor }
    const kindOf = async (change: Partial<ClarifyDraftValue>) =>
      (await decide({ ifUpdatedAt: STORED, value: { ...stored, ...change }, draft })).kind
    expect(await kindOf({ selectedOptionIndices: [1, 0] }), 'only the order of the options').toBe(
      'renew',
    )
    expect(await kindOf({ selectedOptionIndices: [0] }), 'the options').toBe('write')
    expect(await kindOf({ customText: 'other' }), 'the text').toBe('write')
    expect(await kindOf({ confirmedBasis: undefined }), 'only the confirmation').toBe('write')
    expect(await kindOf({ confirmedBasis: 'other' }), 'what was confirmed').toBe('write')
    expect(await kindOf({ decision: undefined }), 'only the notes').toBe('write')
  })

  test('B-1: nobody is named for the draft: the same answer is an ordinary write, a refusal names nobody', async () => {
    const draft = { value: FIRST, updatedAt: STORED, editor: null }
    expect(await decide({ ifUpdatedAt: STORED, value: FIRST, draft })).toEqual(OUTCOMES.write)
    expect(await decide({ ifUpdatedAt: null, value: FIRST, draft })).toEqual({
      kind: 'refuse',
      stored: { ...OUTCOMES.draft.stored, editor: null },
    })
  })

  // The page compares what comes back with its own answer and shows it when they differ: a lost confirmation, or a blank
  // taken off the end, would ask the user about an answer that is the same, and taking a colleague's would drop its notes.
  test('B-1: a refusal hands back all of the stored answer as it was typed, the confirmation and the notes too', async () => {
    const answer: ClarifyDraftValue = {
      selectedOptionIndices: [0, 1],
      customText: '  two\n  lines \n',
      confirmedBasis: 'basis',
      decision: { rationale: 'note' },
    }
    const draft = { value: answer, updatedAt: STORED, editor }
    expect(await decide({ ifUpdatedAt: null, value: SECOND, draft })).toEqual({
      kind: 'refuse',
      stored: { ...OUTCOMES.draft.stored, answer },
    })
    expect(
      await decide({ ifUpdatedAt: null, value: SECOND, submitted: { ...submitted, ...answer } }),
    ).toEqual({ kind: 'refuse', stored: { state: 'submitted', answer } })
  })
})

// ---------------------------------------------------------------------------
// B-2 to B-10: the draft save, on both engines
// ---------------------------------------------------------------------------

/** An open round with the questions `a` and `b`, and what the cases ask of it. */
async function seed(db: PersistenceDb) {
  const id = randomUUID()
  const taskId = randomUUID()
  const origin = randomUUID()
  const source = randomUUID()
  const workflowId = randomUUID()
  const definition = {
    $schema_version: 7,
    inputs: [],
    outputs: [],
    edges: [],
    nodes: [
      { id: 'asking', kind: 'agent-single', agentName: 'asking' },
      { id: 'gate', kind: 'clarify' },
    ],
  }
  await workflowFixture(db, { id: workflowId, name: workflowId, definition, schemaVersion: 7 })
  await taskFixture(db, {
    id: taskId,
    name: 'clarify',
    workflowId,
    workflowSnapshot: definition,
    repoPath: '/tmp/rfc750',
    worktreePath: '',
    baseBranch: 'main',
    branch: 'fixture',
    status: 'running',
    inputs: '{}',
    startedAt: 1,
  })
  await nodeRunFixture(db, { id: source, taskId, nodeId: 'asking', status: 'done' })
  await nodeRunFixture(db, { id: origin, taskId, nodeId: 'gate', status: 'awaiting_human' })
  await clarifyRoundFixture(db, {
    id,
    taskId,
    kind: 'self',
    askingNodeId: 'asking',
    askingNodeRunId: source,
    intermediaryNodeId: 'gate',
    intermediaryNodeRunId: origin,
    questions: ['a', 'b'].map((questionId) =>
      ClarifyQuestionSchema.parse({
        id: questionId,
        title: `Question ${questionId}`,
        kind: 'single',
        options: ['A', 'B'],
      }),
    ),
    status: 'awaiting_human',
    createdAt: 1,
  })

  const messages: unknown[] = []
  const message = (editor: Editor, occurredAt: number, questionId = 'a') => ({
    taskId,
    nodeRunId: origin,
    roundId: id,
    questionId,
    editor,
    occurredAt,
  })
  /** Saves at `at`, as alice unless `by` says otherwise. Without the key `ifUpdatedAt` the save has no condition. */
  const save = (
    value: ClarifyDraftValue,
    options: { at: number; by?: Editor; questionId?: string; ifUpdatedAt?: number | null },
  ) => {
    const { at, by = alice, questionId = 'a', ...condition } = options
    return clockAt(at, () =>
      saveClarifyDraft({
        db,
        draftEvents: {
          publish: async (published) => {
            messages.push(published)
          },
        },
        roundId: id,
        intermediaryNodeRunId: origin,
        questionId,
        value,
        editor: by,
        ...condition,
      }),
    )
  }
  const submit = (
    answers: Record<string, ClarifyDraftValue>,
    { at, by }: { at: number; by: Editor },
  ) =>
    sealRoundQuestions({
      taskExecutionParticipants,
      db,
      originNodeRunId: origin,
      answers: Object.entries(answers).map(([questionId, value]) => ({
        questionId,
        selectedOptionLabels: [],
        ...value,
      })),
      sealedBy: by.userId,
      sealedByRole: by.role,
      now: () => at,
    })
  /** Everything a draft save can touch: the round's own row, its answers and attributions, and the draft rows. */
  const stored = async () => ({
    round: (await readClarifyRoundFixtures(db, { id }))[0]!,
    drafts: await readStoredClarifyDraftRows(db, id),
  })
  const question = async (questionId = 'a') => {
    const { round, drafts } = await stored()
    const row = drafts.find((draft) => draft.questionId === questionId)
    return {
      draft: row && { answer: JSON.parse(row.valueJson) as unknown, updatedAt: row.updatedAt },
      attribution: (JSON.parse(round.answerAttributions ?? '{}') as Record<string, unknown>)[
        questionId
      ],
    }
  }
  const detail = () => getClarifyRoundDetail(db, taskExecutionParticipants, origin)
  return { id, messages, message, save, submit, stored, question, detail }
}

/** A question whose draft is `answer`, saved by `editor` at `updatedAt`. */
const draftOf = (answer: ClarifyDraftValue, { userId, role }: Editor, updatedAt: number) => ({
  draft: { answer, updatedAt },
  attribution: { userId, role, updatedAt },
})

/** What a save is told that was refused because of that draft. */
const refusedBy = (
  answer: ClarifyDraftValue,
  { userId, role }: Editor,
  updatedAt: number,
): object => ({
  resource: 'clarify-draft',
  questionId: 'a',
  state: 'draft',
  answer,
  updatedAt,
  editor: { userId, role },
})

/** The details of a refusal. It is a conflict with the one code of a stale write. */
async function refusalOf(save: Promise<unknown>): Promise<unknown> {
  const outcome = await save.then(
    () => 'the save was written',
    (error: unknown) => error,
  )
  expect(outcome).toBeInstanceOf(ConflictError)
  const { code, details } = outcome as ConflictError
  expect(code).toBe('resource-operation-stale')
  return details
}

describeEachProvider('RFC-750 — a draft save that names the version it was typed on', (h) => {
  test('B-2: on the stored version it is written, counts as the saving account and is announced', async () => {
    const f = await seed(h.db)
    await f.save(FIRST, { at: 1000 })
    expect(await f.save(SECOND, { at: 2000, by: bob, ifUpdatedAt: 1000 })).toEqual({
      roundId: f.id,
      questionId: 'a',
      updatedAt: 2000,
    })
    expect(await f.question()).toEqual(draftOf(SECOND, bob, 2000))
    expect(f.messages).toEqual([f.message(alice, 1000), f.message(bob, 2000)])
  })

  test('B-3: on an older version it is not written, and is told what is stored', async () => {
    const f = await seed(h.db)
    await f.save(FIRST, { at: 1000 })
    await f.save(SECOND, { at: 2000, by: bob, ifUpdatedAt: 1000 })
    const before = await f.stored()
    expect(await refusalOf(f.save(THIRD, { at: 3000, ifUpdatedAt: 1000 }))).toEqual(
      refusedBy(SECOND, bob, 2000),
    )
    expect(await f.stored()).toEqual(before)
    expect(f.messages).toHaveLength(2)
  })

  // Looks superfluous and is not: with the version left as it was, the older save below would be written after all.
  test('B-4: the same answer on the stored version moves the version alone, so an older save is still refused', async () => {
    const f = await seed(h.db)
    await f.save(FIRST, { at: 1000 })
    const again = await f.save(FIRST, { at: 2000, by: bob, ifUpdatedAt: 1000 })
    expect(again.updatedAt).toBe(2000)
    expect(await f.question()).toEqual(draftOf(FIRST, alice, 2000))
    expect(f.messages).toEqual([f.message(alice, 1000)])

    expect(await refusalOf(f.save(SECOND, { at: 3000, ifUpdatedAt: 1000 }))).toEqual(
      refusedBy(FIRST, alice, 2000),
    )
    expect(await f.question()).toEqual(draftOf(FIRST, alice, 2000))
  })

  test('B-5: null fits only a question without a draft, a version only one with a draft', async () => {
    const f = await seed(h.db)
    expect((await f.save(FIRST, { at: 1000, ifUpdatedAt: null })).updatedAt).toBe(1000)
    expect(await f.question()).toEqual(draftOf(FIRST, alice, 1000))
    const before = await f.stored()

    expect(await refusalOf(f.save(SECOND, { at: 2000, by: bob, ifUpdatedAt: null }))).toEqual(
      refusedBy(FIRST, alice, 1000),
    )
    expect(
      await refusalOf(f.save(SECOND, { at: 3000, by: bob, questionId: 'b', ifUpdatedAt: 1000 })),
    ).toEqual({ resource: 'clarify-draft', questionId: 'b', state: 'none' })
    expect(await f.stored()).toEqual(before)
    expect(f.messages).toEqual([f.message(alice, 1000)])
  })

  test('B-6: on an older version not even the stored answer is written', async () => {
    const f = await seed(h.db)
    await f.save(FIRST, { at: 1000 })
    await f.save(SECOND, { at: 2000, by: bob, ifUpdatedAt: 1000 })
    const before = await f.stored()
    expect(await refusalOf(f.save(SECOND, { at: 3000, ifUpdatedAt: 1000 }))).toEqual(
      refusedBy(SECOND, bob, 2000),
    )
    expect(await f.stored()).toEqual(before)
    expect(f.messages).toHaveLength(2)
  })

  test('B-7: a question that was submitted takes no save with a condition, and one without as before', async () => {
    const f = await seed(h.db)
    await f.save(FIRST, { at: 1000 })
    expect((await f.submit({ a: SECOND }, { at: 2000, by: bob })).roundFullySealed).toBe(false)
    const before = await f.stored()
    for (const ifUpdatedAt of [1000, null])
      expect(await refusalOf(f.save(THIRD, { at: 3000, ifUpdatedAt }))).toEqual({
        resource: 'clarify-draft',
        questionId: 'a',
        state: 'submitted',
        answer: SECOND,
      })
    expect(await f.stored()).toEqual(before)
    expect(f.messages).toEqual([f.message(alice, 1000)])

    await f.save(THIRD, { at: 4000 })
    expect(await f.question()).toEqual(draftOf(THIRD, alice, 4000))
    expect((await f.stored()).round.answers).toBe(before.round.answers)
    expect(f.messages).toEqual([f.message(alice, 1000), f.message(alice, 4000)])
  })

  // The agent names its questions, and calls them q1, q2 and so on every time.
  test('B-7: what was submitted in one round says nothing about the question of the same name in another', async () => {
    const before = await seed(h.db)
    await before.submit({ a: SECOND }, { at: 1000, by: bob })
    const f = await seed(h.db)
    expect((await f.save(FIRST, { at: 2000, ifUpdatedAt: null })).updatedAt).toBe(2000)
    expect(await refusalOf(f.save(THIRD, { at: 3000, by: bob, ifUpdatedAt: null }))).toEqual(
      refusedBy(FIRST, alice, 2000),
    )
  })

  test('B-8: a version only grows, while the clock stands still and after it was set back', async () => {
    const f = await seed(h.db)
    for (const [answer, now, version] of [
      [FIRST, 5000, 5000],
      [SECOND, 5000, 5001],
      [THIRD, 5000, 5002],
      [FIRST, 1000, 5003],
    ] as const) {
      expect((await f.save(answer, { at: now })).updatedAt).toBe(version)
      expect(await f.question()).toEqual(draftOf(answer, alice, version))
      expect(f.messages.at(-1)).toEqual(f.message(alice, version))
    }
  })

  test('B-8: a submit of another answer takes a time no older than the draft it replaces', async () => {
    for (const [now, expected] of [
      [5000, 5001],
      [1000, 5001],
      [9000, 9000],
    ] as const) {
      const f = await seed(h.db)
      await f.save(FIRST, { at: 5000 })
      await f.save(SECOND, { at: 5000 })
      const { roundFullySealed } = await f.submit({ a: THIRD, b: FIRST }, { at: now, by: bob })
      expect(roundFullySealed).toBe(true)
      expect((await f.detail()).answerAttributions, `submitted at ${now}`).toEqual({
        a: { userId: bob.userId, role: bob.role, updatedAt: expected },
        // nobody had drafted this one
        b: { userId: bob.userId, role: bob.role, updatedAt: now },
      })
    }
  })

  test('B-9: the detail shows the version of the draft row itself', async () => {
    const f = await seed(h.db)
    await f.save(FIRST, { at: 1000 })
    const attributions = {
      a: { userId: alice.userId, role: alice.role, updatedAt: 9000 },
      b: { userId: bob.userId, role: bob.role, updatedAt: 9000 },
    }
    await patchClarifyRoundFixture(h.db, { id: f.id }, { answerAttributions: attributions })
    const { draftAnswers, answerAttributions } = await f.detail()
    expect(draftAnswers).toEqual({ a: FIRST })
    expect(answerAttributions).toEqual({
      a: { ...attributions.a, updatedAt: 1000 },
      b: attributions.b,
    })

    // Of two drafts each has its own.
    await f.save(SECOND, { at: 2000, by: bob, questionId: 'b' })
    await patchClarifyRoundFixture(h.db, { id: f.id }, { answerAttributions: attributions })
    expect((await f.detail()).answerAttributions).toEqual({
      a: { ...attributions.a, updatedAt: 1000 },
      b: { ...attributions.b, updatedAt: 2000 },
    })
  })

  // A draft converted from an older database can lack its attribution (design §2.3, last point).
  test('B-9: a draft that names nobody shows no version; the first refusal returns it, and it is good from then on', async () => {
    const f = await seed(h.db)
    await f.save(FIRST, { at: 1000 })
    await patchClarifyRoundFixture(h.db, { id: f.id }, { answerAttributions: {} })
    const { draftAnswers, answerAttributions } = await f.detail()
    expect(draftAnswers).toEqual({ a: FIRST })
    expect(answerAttributions).toEqual({})

    expect(await refusalOf(f.save(FIRST, { at: 2000, by: bob, ifUpdatedAt: null }))).toEqual({
      ...refusedBy(FIRST, alice, 1000),
      editor: null,
    })
    await f.save(FIRST, { at: 3000, by: bob, ifUpdatedAt: 1000 })
    expect(await f.question()).toEqual(draftOf(FIRST, bob, 3000))
    expect(f.messages).toEqual([f.message(alice, 1000), f.message(bob, 3000)])
  })

  test('B-10: without a condition the last write wins, and rows, answers and messages are as before', async () => {
    const f = await seed(h.db)
    for (const [answer, by, now] of [
      [FIRST, alice, 1000],
      [SECOND, bob, 1003],
      // the same answer from another account becomes theirs and is announced
      [SECOND, alice, 1006],
    ] as const) {
      expect(await f.save(answer, { at: now, by })).toEqual({
        roundId: f.id,
        questionId: 'a',
        updatedAt: now,
      })
      expect(await f.question()).toEqual(draftOf(answer, by, now))
    }
    const { round, drafts } = await f.stored()
    expect(drafts).toEqual([
      {
        roundId: f.id,
        questionId: 'a',
        occurrence: 0,
        ordinal: 0,
        valueJson: JSON.stringify(SECOND),
        revision: 3,
        questionsRevision: 1,
        updatedAt: 1006,
      },
    ])
    expect(round.answerAttributions).toBe(
      JSON.stringify({ a: { userId: alice.userId, role: alice.role, updatedAt: 1006 } }),
    )
    expect(f.messages).toEqual([
      f.message(alice, 1000),
      f.message(bob, 1003),
      f.message(alice, 1006),
    ])
  })
})

// ---------------------------------------------------------------------------
// B-15: the sequences the page tests' stand-in server walks too
// ---------------------------------------------------------------------------

type SubmittedAnswer = ClarifyDraftValue & { readonly questionId: string }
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
    | { readonly kind: 'submit'; readonly by: string; readonly answers: readonly SubmittedAnswer[] }
    | { readonly kind: 'cancel' }
    | { readonly kind: 'reopen' }
  readonly response?: {
    readonly status: number
    readonly updatedAt?: number
    readonly code?: string
    readonly details?: { readonly state: string }
  }
  readonly stored: object
  readonly shown: object
}
const { accounts, questions, sequences } = sequenceFile as unknown as {
  readonly accounts: Readonly<Record<string, { readonly role: TaskActorRole }>>
  readonly questions: readonly unknown[]
  readonly sequences: readonly { readonly name: string; readonly steps: readonly SequenceStep[] }[]
}

const withoutLabels = (answers: readonly ClarifyAnswer[]) =>
  answers.map(({ selectedOptionLabels: _labels, ...answer }) => answer)

/** A task of the first account with the others as collaborators, and its open round behind the real routes. */
async function openRound(scope: ProviderHttpApplicationScope) {
  const db = scope.harness.db
  const { app } = await scope.open()
  const users: Record<string, { readonly id: string; readonly token: string }> = {}
  for (const username of Object.keys(accounts)) {
    const { id } = await createUser(db, {
      username,
      displayName: username,
      role: 'user',
      password: 'longEnoughPassword',
    })
    users[username] = { id, token: (await createSession({ db, userId: id })).token }
  }
  const taskId = `task_${ulid()}`
  const workflowId = `wf_${taskId}`
  const definition = {
    $schema_version: 3,
    inputs: [],
    outputs: [],
    edges: [],
    nodes: [
      { id: 'designer', kind: 'agent-single', agentName: 'designer' },
      { id: 'c1', kind: 'clarify', title: 'Clarify' },
    ],
  }
  const owner = Object.keys(accounts).find((name) => accounts[name]!.role === 'owner')!
  await workflowFixture(db, { id: workflowId, name: 'wf', definition, schemaVersion: 3 })
  await taskFixture(db, {
    id: taskId,
    name: 'fixture-task',
    ownerUserId: users[owner]!.id,
    workflowId,
    workflowSnapshot: definition,
    repoPath: '/tmp/rfc750',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'awaiting_human',
    inputs: '{}',
    startedAt: Date.now(),
  })
  const { taskCollaborators } = tablesOf(db)
  await db.insert(taskCollaborators).values(
    Object.entries(users).map(([name, { id }]) => ({
      taskId,
      userId: id,
      role: name === owner ? ('owner' as const) : ('collaborator' as const),
      addedBy: users[owner]!.id,
      addedAt: Date.now(),
    })),
  )
  const askingNodeRunId = ulid()
  await nodeRunFixture(db, { id: askingNodeRunId, taskId, nodeId: 'designer', status: 'done' })
  const {
    round: { id: roundId },
    intermediaryNodeRunId,
  } = await createClarifyRound(
    withO2Closure({
      kind: 'self' as const,
      db,
      taskId,
      askingNodeId: 'designer',
      askingNodeRunId,
      askingShardKey: null,
      intermediaryNodeId: 'c1',
      iteration: 0,
      questions: questions.map((question) => ClarifyQuestionSchema.parse(question)),
    }),
  )

  const send = async (by: string, method: string, path = '', body?: object) =>
    app.request(`/api/clarify/${intermediaryNodeRunId}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${users[by]!.token}`,
        'content-type': 'application/json',
      },
      ...(body && { body: JSON.stringify(body) }),
    })
  /** The same value with each account's name in the place of its user id, as the file writes it. */
  const named = <T>(value: T): T => {
    let text = JSON.stringify(value)
    for (const [name, { id }] of Object.entries(users)) text = text.replaceAll(id, name)
    return JSON.parse(text) as T
  }
  const readRound = async () => (await readClarifyRoundFixtures(db, { id: roundId }))[0]!

  return {
    /** Do what the step says; the answer when it is a request. */
    async perform(request: SequenceStep['request']): Promise<object | undefined> {
      switch (request.kind) {
        case 'cancel':
          expect(
            await createClarifyAnswerWritePort(db).transition({ roundId, kind: 'cancel' }),
          ).toBe(true)
          return undefined
        case 'reopen': {
          const { status } = await readRound()
          if (status === 'awaiting_human') throw new Error('only a closed round is reopened')
          expect(
            await createClarifyRepairParticipant(db).reopen({
              taskId,
              roundId,
              expectedStatus: status,
              occurredAt: Date.now(),
            }),
          ).toBe(true)
          return undefined
        }
        case 'submit': {
          const { by, answers } = request
          const response = await send(by, 'POST', '/answers', { defer: true, answers })
          return { status: response.status }
        }
        case 'save': {
          const { kind: _kind, by, answer, ...rest } = request
          const response = await send(by, 'PUT', '/draft', { roundId, ...answer, ...rest })
          const { updatedAt, code, details } = named(
            (await response.json()) as NonNullable<SequenceStep['response']>,
          )
          return { status: response.status, updatedAt, code, details }
        }
      }
    },
    async stored(): Promise<object> {
      const round = await readRound()
      const drafts = await readStoredClarifyDraftRows(db, roundId)
      return named({
        status: round.status,
        submittedByRole: round.submittedByRole,
        drafts: Object.fromEntries(
          drafts.map(({ questionId, valueJson, updatedAt }) => [
            questionId,
            { answer: JSON.parse(valueJson) as unknown, updatedAt },
          ]),
        ),
        attributions: JSON.parse(round.answerAttributions ?? '{}') as unknown,
        answers: withoutLabels(JSON.parse(round.answers ?? '[]') as ClarifyAnswer[]),
      })
    },
    async shown(): Promise<object> {
      const response = await send(owner, 'GET')
      expect(response.status).toBe(200)
      const { status, answers, draftAnswers, answerAttributions, submittedByRole } =
        (await response.json()) as ClarifyRound
      return named({
        status,
        answers: answers && withoutLabels(answers),
        draftAnswers,
        answerAttributions,
        submittedByRole,
      })
    },
  }
}

test('B-15: the sequences reach every answer a draft save can get, on an open, closed and reopened round', () => {
  const reached = sequences.flatMap(({ steps }) =>
    steps.map(({ request, response }) =>
      request.kind === 'save'
        ? (response?.details?.state ?? response?.code ?? 'written')
        : request.kind,
    ),
  )
  expect([...new Set(reached)].sort()).toEqual([
    'cancel',
    'clarify-round-not-awaiting',
    'draft',
    'none',
    'reopen',
    'submit',
    'submitted',
    'written',
  ])
})

describeEachProviderHttpApplication(
  'RFC-750 — the request sequences the stand-in server of the page tests walks too',
  {
    token: 'a'.repeat(64),
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-rfc750-',
  },
  (scope) => {
    for (const { name, steps } of sequences)
      test(`B-15: ${name}`, async () => {
        const f = await openRound(scope)
        for (const [index, { title, now, request, response, stored, shown }] of steps.entries()) {
          const step = `step ${index + 1} (${title})`
          expect(await clockAt(now, () => f.perform(request)), `${step}: the answer`).toEqual(
            response,
          )
          expect(await f.stored(), `${step}: what is stored`).toEqual(stored)
          expect(await f.shown(), `${step}: what the page gets`).toEqual(shown)
        }
      }, 30_000)
  },
)
