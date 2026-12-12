// RFC-395 II-a A4: all clarify projections share one decoder and memory consumes the collaboration query.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dir, '../../src')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')
const co = 'modules/collaboration/'
const readers = [
  'infrastructure/clarifyRounds.ts',
  // RFC-684: the round projection (`rowToRound`) left `clarify/service.ts` for the round store.
  'infrastructure/clarify/roundStore.ts',
  'infrastructure/clarify/queue.ts',
  // RFC-688: the board's answer projection read is its read port's member.
  'infrastructure/questions/taskQuestionBoardStore.ts',
  'infrastructure/collaborationCommittedEventWsProjector.ts',
  'infrastructure/clarifyFollowupStore.ts',
  'infrastructure/committedHumanInputQueries.ts',
  'infrastructure/clarifyAnswerQueries.ts',
]

function projectionViolations(text: string) {
  return [
    ...text.matchAll(
      /function (?:parseAnswersArray|parseAnswers|safeParseArray|parseArray|parseJsonRecord)\b/g,
    ),
    ...text.matchAll(/JSON\.parse\([^\n]*(?:answersJson|draftAnswersJson|answerAttributionsJson)/g),
  ].map((match) => match[0])
}
function memoryViolations(text: string) {
  return [...text.matchAll(/\bclarifyRounds\b|\banswersJson\b|\bclarify_rounds\b/g)].map(
    (match) => match[0],
  )
}

test('recorded readers use the same projection, without their former private parsers', () => {
  expect(readers.length).toBe(8)
  for (const path of readers) {
    const source = read(co + path)
    expect(source).toContain(
      path.endsWith('clarifyAnswerQueries.ts')
        ? 'decodeLegacyClarifyAnswerColumns('
        : 'readClarifyAnswerProjection(',
    )
    expect(projectionViolations(source)).toEqual([])
  }
  for (const [path, query] of [
    ['infrastructure/memoryDistillWorkStore.ts', 'listSelfSources'],
    ['infrastructure/memoryDistillReadStore.ts', 'listSelfQuestions'],
  ]) {
    const source = read('modules/memory/' + path)
    expect(source).toContain("from '@/modules/collaboration/public/queries'")
    expect(source).toContain('private readonly clarifyAnswers: ClarifyAnswerQueries')
    expect(source).toContain(`this.clarifyAnswers.${query}(ids)`)
    expect(memoryViolations(source)).toEqual([])
  }
  expect(memoryViolations(read('modules/memory/application/ports/distillWorkStore.ts'))).toEqual([])
  // RFC-485: the clarify answer queries take the node-run and task-gate query factories they read through. RFC-676: the
  // task-gate reads are bound with Collaboration's member task ids subquery.
  expect(read('bootstrap/daemonModules/memory.ts')).toMatch(
    /clarifyAnswers: createClarifyAnswerQueries\(input\.db, \{\s*createNodeRunQueries,\s*(?:\/\/[^\n]*\n\s*)*createTaskGateQueries: bindTaskGateQueries\(taskMembershipSubquery\),?\s*\}\)/,
  )
  expect(read(co + 'public/queries.ts')).not.toContain('export { createClarifyAnswerQueries }')
})

test('negative controls catch both old parsers and the old memory column contract', () => {
  expect(projectionViolations('function parseAnswersArray(raw) {}')).toHaveLength(1)
  expect(projectionViolations('JSON.parse(round.answersJson)')).toHaveLength(1)
  expect(projectionViolations('JSON.parse(round.draftAnswersJson)')).toHaveLength(1)
  expect(
    memoryViolations('db.select({ answersJson: clarifyRounds.answersJson }).from(clarifyRounds)'),
  ).not.toEqual([])
  expect(memoryViolations('readonly answersJson: string | null')).toEqual(['answersJson'])
  expect(projectionViolations('decodeLegacyClarifyAnswerColumns(round).optionalAnswers')).toEqual(
    [],
  )
})

test('seal participant is typed in ports and domain transition commits inside the existing seal transaction', () => {
  // RFC-683: the seal's transaction body is application's (`sealRound.ts`, its session's members in HEAD's order); the
  // members' statements and participant calls are the seal store's (`sealStore.ts`), built on the seal transaction.
  const seal = read(co + 'application/clarify/sealRound.ts')
  const store = read(co + 'infrastructure/clarify/sealStore.ts')
  const writer = read(co + 'infrastructure/clarifyAnswerWrite.ts')
  const participant = read(co + 'application/ports/clarifySealDecisionParticipant.ts')
  expect(participant).toContain('readonly roundFullySealed: boolean')
  expect(participant).not.toContain('answersJson')
  expect(seal).not.toContain('export interface ClarifySealDecisionParticipantInTx')
  expect(seal).toContain('const transition = sealClarifyAnswers({')
  expect(seal).toContain('await session.writeSeal(round.id, transition)')
  expect(store).toContain('return createClarifyAnswerWritePort(db).seal(tx, roundId, transition)')
  expect(seal.indexOf('await session.writeSeal(round.id, transition)')).toBeLessThan(
    seal.indexOf('await session.acceptDecision(args.decisionParticipant, {'),
  )
  expect(store).toContain('return participant?.acceptTx({ tx, ...input })')
  // RFC-482: the participant factory comes from the participant bindings (same factory, same seal transaction).
  expect(store).toMatch(
    /const taskHumanGate = taskExecutionParticipants\.createHumanGatePersistenceParticipantInTx\(tx\)/,
  )
  expect(store).toContain('return lockClarifyRound(tx, roundId)')
  // RFC-693: the draft's round hold is the draft session's member (the draft use case holds before it reads and writes).
  expect(read(co + 'infrastructure/clarify/draftStore.ts')).toContain(
    'holdAggregateRoot(tx, clarifyRounds, clarifyRounds.id, roundId)',
  )
  expect(seal).toContain('if (args.decisionParticipant && roundIdentity)')
  const root = seal.indexOf('await session.lockTask(roundIdentity.taskId)')
  const round = seal.indexOf('await session.lockRound(roundIdentity.id)')
  expect(root).toBeGreaterThan(-1)
  expect(round).toBeGreaterThan(root)
  expect(seal.indexOf('await session.completeClarifyRun(')).toBeGreaterThan(round)
  expect(store).toContain('return taskHumanGate.lockTask(taskId)')
  expect(store).toContain('return taskHumanGate.completeClarifyRun(originNodeRunId, now)')
  expect(seal).not.toContain('getTaskQuestionWriteSem')
  expect(store).not.toContain('getTaskQuestionWriteSem')
  for (const source of [writer, read(co + 'infrastructure/clarifyFollowupStore.ts')]) {
    expect(source).not.toMatch(/\.lockTask\(|getTaskQuestionWriteSem/)
  }
  expect(writer).not.toMatch(
    /answersJson|draftAnswersJson|answerAttributionsJson|saveClarifyQuestionDraft/,
  )
  expect(writer).toContain('eq(clarifyAnswerDrafts.revision, draft.revision)')
  expect(
    read('modules/task-execution/infrastructure/humanGatePersistenceParticipant.ts'),
  ).toContain('lockAggregateRoot(tx, tasks, tasks.id, taskId)')
  expect(read(co + 'domain/clarifyAnswers.ts')).toContain('freezeAnswerAttributions({')
  expect(read(co + 'infrastructure/clarifyRounds.ts')).not.toContain('buildFrozenAttributionSet')
})
