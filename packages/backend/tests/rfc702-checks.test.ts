import { test, expect, describe } from 'bun:test'
import {
  pendingReviewReceipt,
  type ReviewRunIntent,
  type ReviewRunReceipt,
  type ReviewJudgmentInput,
  type ReviewTrialRequest,
  type ReviewCheckSourceRef,
} from '@agent-workflow/shared'
import { createReviewChecks } from '@/modules/memory/application/reviewChecks'
import { createReviewCheckStore } from '@/modules/memory/infrastructure/reviewCheckStore'
import { checkDigest, trialRelationship } from '@/modules/memory/domain/reviewCheck'
import { committedReviewComment } from '@/modules/collaboration/domain/archivedReview'
import { createReviewRuns } from '@/modules/task-execution/application/reviewRuns'
import { observationFromReceipt } from '@/modules/task-execution/domain/reviewExperiment'
import {
  author,
  reviewer,
  source,
  manual,
  taskTarget,
  method,
  prepared,
  settled,
  budget,
} from './helpers/reviewExperiment'
import { describeEachProvider } from './helpers/eachProvider'

const ref: ReviewCheckSourceRef = {
  repoId: 'repo',
  taskId: 'origin',
  docVersionId: 'v1',
  commentId: 'c1',
}
const opening = { ...ref, requestId: 'create' }
const target = { taskId: 'next', repoId: 'repo', paths: ['notification.ts'] }
const input = { target, budget, revision: 2 }
const judgment: ReviewJudgmentInput = {
  requestId: 'judge',
  expectedSequence: 0,
  classification: 'new-finding',
  explanation: 'two valid keys',
  observedFailure: 'delivery log shows 1 sent',
  independentExpectation: '2 per contract 5',
  originalCheckEvidence: 'all previous cases passed',
  originalCandidate: taskTarget('next').candidate,
  evidenceRefs: ['original.log'],
  replacementReason: '',
  confirmed: true,
}

describe('RFC-702 exact submitted archive', () => {
  test('two identical comments remain distinct when live rows have been removed', () => {
    const comments = [source.comment, { ...source.comment, id: 'c2' }]
    for (const decision of ['approved', 'rejected', 'iterated']) {
      const row = { id: 'v1', taskId: 'origin', commentsJson: JSON.stringify(comments), decision }
      expect(committedReviewComment(row, { ...ref, commentId: 'c2' })).toEqual(comments[1]!)
      for (const bad of [
        '{',
        '[]',
        JSON.stringify([{}, source.comment]),
        JSON.stringify([source.comment, source.comment]),
        JSON.stringify([{ ...source.comment, id: undefined }]),
        JSON.stringify([{ ...source.comment, docVersionId: 'v2' }]),
      ]) {
        expect(committedReviewComment({ ...row, commentsJson: bad }, ref)).toBeNull()
      }
      expect(committedReviewComment({ ...row, decision: 'pending' }, ref)).toBeNull()
      expect(committedReviewComment({ ...row, decision: 'superseded' }, ref)).toBeNull()
      expect(committedReviewComment(row, { ...ref, taskId: 'other' })).toBeNull()
    }
  })
  test('lineage, copies and unknown inputs never become independent by changing the task id', () => {
    const next = taskTarget('new')
    expect(trialRelationship([source], source.target).relation).toBe('original')
    for (const v of [
      { ...next, ancestry: ['origin', 'new'] },
      { ...next, inputDigest: source.target.inputDigest },
      { ...next, family: source.target.family },
    ])
      expect(trialRelationship([source], v).relation).toBe('regression')
    expect(trialRelationship([source], { ...next, family: null }).relation).toBe('unknown')
    expect(trialRelationship([source], next).relation).toBe('independent')
    const empty = { family: null, inputDigest: checkDigest({}) }
    expect(
      trialRelationship([{ ...source, target: { ...source.target, ...empty } }], {
        ...next,
        ...empty,
      }).relation,
    ).toBe('unknown')
  })
  test('output must match sample identity and the complete review contract', () => {
    expect(observationFromReceipt('{"actual":"yes"}', 's').output).toBeNull()
    const plan = prepared('one', 's', taskTarget('next'))
    const raw = JSON.stringify(settled(plan).output)
    expect(observationFromReceipt(raw, 'different').error).toBe('sample-id-mismatch')
    expect(observationFromReceipt(raw, 's').output?.actual).toBe('1 delivery')
  })
})
describeEachProvider('RFC-702 durable check revisions, observations and effects', (h) => {
  function fixture() {
    const store = createReviewCheckStore(h.db)
    const state = {
      readable: true,
      stamp: 'before',
      candidate: false,
      invocations: 0,
      finish: true,
      unavailable: '',
      unverified: '',
      handoffs: [] as Array<{ candidateId: string; title: string }>,
      reads: 0,
      hidden: new Set<string>(),
    }
    const open = () =>
      createReviewChecks({
        store,
        designTargets: async () => [],
        watchDestination: async (_actor, repoId, ref, marker) =>
          repoId === 'repo' && ref.revision === 5 && marker.includes('/2/')
            ? {
                ...ref,
                caseId: 'case',
                sourceRevision: 3,
                anchor: 'decision',
                requirementId: 'requirement',
              }
            : null,
        source: async (_actor, key) =>
          state.readable
            ? {
                ...source,
                taskId: key.taskId,
                target: taskTarget(key.taskId),
                commentId: key.commentId,
                comment: { ...source.comment, id: key.commentId },
              }
            : null,
        runs: {
          visible: async (_actor, taskId) => !state.hidden.has(taskId),
          target: async (_actor, ref) => {
            state.reads++
            return {
              target: taskTarget(ref.taskId, ref.paths, state.stamp),
              files: ref.paths.map((path) => ({
                path,
                digest: checkDigest(path),
                content: 'send(event)',
              })),
            }
          },
          method: async () => method(),
          planTrial: async (_actor, request, _ref, _example, id) =>
            prepared(
              'run-' + id,
              id,
              taskTarget(request.target.taskId, request.target.paths, state.stamp),
            ),
          async reconcile(intent) {
            state.invocations++
            if (intent.plan.sampleId === state.unavailable) throw new Error('receipt-offline')
            if (intent.plan.sampleId === state.unverified)
              return { ...intent.receipt, state: 'unverified' }
            return state.finish ? settled(intent.plan) : { ...intent.receipt, state: 'running' }
          },
          commentOrigin: async () => undefined,
        },
        async suggest() {
          return { expected: 'suggestion only' }
        },
        async handoff(_actor, options) {
          state.handoffs.push(options)
          if (!state.candidate) throw new Error('link unavailable')
          return 'memory-id'
        },
        memoryStatus: async () => 'candidate',
      })
    async function ready(automatic = false, origin = opening) {
      const commands = open()
      const created = await commands.create(author, origin)
      const methodChoice = method().method
      const content = automatic
        ? {
            ...manual,
            method: {
              kind: 'workflow' as const,
              workflow: {
                id: methodChoice.id,
                revision: methodChoice.revision,
                digest: methodChoice.digest,
              },
            },
          }
        : manual
      const draft = await commands.revise(author, created.id, {
        requestId: 'save',
        expectedVersion: 1,
        expectedRevision: 1,
        content,
      })
      return commands.action(author, draft.id, {
        requestId: 'confirm',
        action: 'confirm',
        expectedRevision: 2,
        expectedVersion: 2,
        activeRevision: null,
      })
    }
    async function request(id: string, key = 'trial'): Promise<ReviewTrialRequest> {
      const plan = await open().preview(reviewer, id, input)
      return {
        ...input,
        expectedVersion: 3,
        requestId: key,
        targetDigest: plan.target.digest,
        methodDigest: plan.methodDigest,
      }
    }
    return { open, state, ready, store, request }
  }
  test('stable source, draft and suggestions, failure then a linked candidate, never active by implication', async () => {
    const f = fixture(),
      cmd = f.open()
    const row = await cmd.create(author, opening)
    expect((await f.open().create(author, { ...opening, requestId: 'again' })).id).toBe(row.id)
    await expect(cmd.create(author, { ...opening, commentId: 'c2' })).rejects.toThrow()
    const other = await cmd.create(author, { ...opening, requestId: 'other', commentId: 'c2' })
    expect(other.id).not.toBe(row.id)
    await expect(
      cmd.action(author, row.id, {
        action: 'confirm',
        activeRevision: null,
        expectedVersion: 1,
        expectedRevision: 1,
        requestId: 'bad',
      }),
    ).rejects.toThrow()
    await cmd.suggest(author, row.id, {
      action: 'suggest',
      expectedRevision: 1,
      expectedVersion: 1,
      requestId: 'suggest',
    })
    const save = { content: manual, expectedRevision: 1, expectedVersion: 1, requestId: 'saved' }
    const saved = await cmd.revise(author, row.id, save)
    expect(saved.suggestions[0]?.fields.expected).toBe('suggestion only')
    expect(saved.revisions[1]?.content.expected).toBe('2 deliveries')
    expect((await cmd.revise(author, row.id, save)).editHead).toBe(2)
    await expect(
      cmd.revise(author, row.id, { ...save, content: { ...manual, name: 'other' } }),
    ).rejects.toThrow()
    const action = {
      action: 'handoff' as const,
      kind: 'memory' as const,
      revision: 2,
      body: 'remember contract',
      reference: '',
      requestId: 'link',
      expectedVersion: 2,
    }
    expect((await cmd.action(author, row.id, action)).handoffs[0]?.state).toBe('failed')
    f.state.candidate = true
    const linked = await cmd.action(author, row.id, action)
    expect(linked.handoffs).toHaveLength(1)
    expect(linked.handoffs[0]?.candidateStatus).toBe('candidate')
    expect(linked.activeRevision).toBeNull()
    f.state.readable = false
    expect((await cmd.detail(author, row.id)).sourceAvailable).toBe(false)
    await expect(
      cmd.action(author, row.id, {
        action: 'confirm',
        expectedRevision: 2,
        expectedVersion: 3,
        requestId: 'approve',
        activeRevision: null,
      }),
    ).rejects.toThrow()
  })
  test('original receipt selector returns only other checks on the same task, preserving the exact candidate', async () => {
    const f = fixture(),
      cmd = f.open(),
      one = await f.ready(),
      two = await f.ready(false, { ...opening, commentId: 'c2', requestId: 'another-comment' })
    const early = await cmd.start(reviewer, one.id, await f.request(one.id))
    await cmd.trialCommand(reviewer, early.trialId, {
      requestId: 'record',
      expectedSequence: 0,
      actual: 'first review',
      result: 'passed',
      evidence: [
        { name: 'delivery log', content: 'log' },
        { name: 'original checks', content: 'green' },
      ],
    })
    const current = await cmd.start(reviewer, two.id, await f.request(two.id))
    const read = await cmd.detail(reviewer, two.id, current.trialId)
    expect(read.originalReceipts).toMatchObject([
      { actual: 'first review', candidate: taskTarget('next').candidate },
    ])
    expect(read.originalReceipts![0]!.ref).toContain(early.trialId)
    expect((await cmd.detail(reviewer, one.id, early.trialId)).originalReceipts).toEqual([])
  })
  // RFC-739: the checks ask the review runs which tasks a person may see; until then no test had a task somebody cannot see.
  test('what belongs to a task that somebody cannot see is left out for them: receipts, sources, trials, the check itself', async () => {
    const f = fixture(),
      cmd = f.open(),
      one = await f.ready(),
      two = await f.ready(false, { ...opening, commentId: 'c2', requestId: 'another-comment' }),
      list = { repoId: 'repo', page: 1, size: 10, filter: 'all' as const }
    await cmd.action(author, one.id, {
      action: 'link-source',
      expectedVersion: 3,
      requestId: 'attach',
      source: { ...ref, taskId: 'second-origin', commentId: 'c3' },
    })
    const early = await cmd.start(reviewer, one.id, {
      ...(await f.request(one.id)),
      expectedVersion: 4,
    })
    await cmd.trialCommand(reviewer, early.trialId, {
      requestId: 'record',
      expectedSequence: 0,
      actual: 'first review',
      result: 'passed',
      evidence: [
        { name: 'delivery log', content: 'log' },
        { name: 'original checks', content: 'green' },
      ],
    })
    const current = await cmd.start(reviewer, two.id, await f.request(two.id))
    const read = () => cmd.detail(reviewer, one.id)
    expect((await read()).sources.map((s) => s.taskId)).toEqual(['origin', 'second-origin'])
    expect((await read()).trials.map((t) => t.id)).toEqual([early.trialId])
    expect((await cmd.preview(reviewer, one.id, input)).priorTrials).toBe(1)
    // A trial counts for the task whatever files are chosen, and for no other task.
    const priorOf = async (change: Partial<typeof input.target>) =>
      (await cmd.preview(reviewer, one.id, { ...input, target: { ...input.target, ...change } }))
        .priorTrials
    expect(await priorOf({ paths: ['another.ts'] })).toBe(1)
    expect(await priorOf({ taskId: 'later' })).toBe(0)

    f.state.hidden.add('second-origin')
    expect((await read()).sources.map((s) => s.taskId)).toEqual(['origin'])
    f.state.hidden.add('next')
    expect((await read()).trials).toEqual([])
    expect((await cmd.preview(reviewer, one.id, input)).priorTrials).toBe(0)
    await expect(
      cmd.trialCommand(reviewer, early.trialId, { requestId: 'cancel' }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    f.state.hidden.delete('next')

    const receipts = async () =>
      (await cmd.detail(reviewer, two.id, current.trialId)).originalReceipts?.map((r) => r.actual)
    expect(await receipts()).toEqual(['first review'])
    // The receipts of a check that came from a task they cannot see, for a check that came from one they can.
    const three = await f.ready(false, {
      ...opening,
      taskId: 'another-origin',
      commentId: 'c4',
      requestId: 'from-another-task',
    })
    const third = await cmd.start(reviewer, three.id, await f.request(three.id))
    const ofThird = async () =>
      (await cmd.detail(reviewer, three.id, third.trialId)).originalReceipts?.map((r) => r.actual)
    expect(await ofThird()).toEqual(['first review'])
    f.state.hidden.add('origin')
    expect(await ofThird()).toEqual([])
    f.state.hidden.delete('origin')
    expect((await cmd.list(reviewer, list)).total).toBe(3)
    f.state.hidden.add('origin')
    await expect(read()).rejects.toMatchObject({ code: 'review-check-not-found' })
    expect((await cmd.list(reviewer, list)).total).toBe(1)
  })
  test('a preview shows the workflow an automatic check would run, and none for a check done by hand', async () => {
    const f = fixture(),
      byWorkflow = await f.ready(true),
      byHand = await f.ready(false, { ...opening, commentId: 'c2', requestId: 'by-hand' })
    const planOf = (id: string) => f.open().preview(reviewer, id, input)
    expect((await planOf(byWorkflow.id)).executionMethod).toEqual(method().method)
    expect(await planOf(byHand.id)).not.toHaveProperty('executionMethod')
  })
  test('no stale previews, incomplete proof remains unverified, grouped attempts and superseding judgments', async () => {
    const f = fixture(),
      cmd = f.open(),
      row = await f.ready()
    const request = await f.request(row.id)
    // The plan shows the files that were read together with the target.
    expect((await cmd.preview(reviewer, row.id, input)).files).toEqual([
      { path: 'notification.ts', digest: checkDigest('notification.ts'), content: 'send(event)' },
    ])
    f.state.stamp = 'after'
    await expect(cmd.start(reviewer, row.id, request)).rejects.toThrow()
    f.state.stamp = 'before'
    const { trialId, check } = await cmd.start(reviewer, row.id, request)
    expect(check.trials[0]?.receipt.state).toBe('awaiting-observation')
    expect((await f.open().start(reviewer, row.id, request)).trialId).toBe(trialId)
    const evidence = [
      { name: 'delivery log', content: 'sent 1' },
      { name: 'original checks', content: 'green at same head' },
    ]
    const observation = {
      requestId: 'observe',
      expectedSequence: 0,
      result: 'failed' as const,
      actual: '1 sent',
      evidence,
    }
    await expect(
      cmd.trialCommand(reviewer, trialId, { ...observation, evidence: evidence.slice(1) }),
    ).rejects.toThrow()
    await cmd.trialCommand(reviewer, trialId, observation)
    const partial = await cmd.trialCommand(reviewer, trialId, {
      ...judgment,
      originalCandidate: '',
    })
    expect(partial.trials[0]?.judgments[0]?.missing).toContain('same-candidate')
    expect(partial.stats.newFindings).toBe(0)
    await expect(cmd.confirmed(reviewer, row.id, 2, trialId)).rejects.toMatchObject({
      code: 'review-trial-unavailable',
    })
    const valid = await cmd.trialCommand(reviewer, trialId, {
      ...judgment,
      requestId: 'supplement',
      replacementReason: 'same tree verified',
      expectedSequence: 1,
    })
    expect(valid.stats.newFindings).toBe(1)
    expect(valid.stats.automatic).toBe(0)
    expect((await cmd.confirmed(reviewer, row.id, 2, trialId)).trial).toMatchObject({
      id: trialId,
      sequence: 2,
      digest: taskTarget('next', target.paths).digest,
      independentExpectation: judgment.independentExpectation,
    })
    await expect(cmd.confirmed(reviewer, row.id, 1, trialId)).rejects.toThrow()
    f.state.hidden.add('next')
    await expect(cmd.confirmed(reviewer, row.id, 2, trialId)).rejects.toMatchObject({
      code: 'review-trial-unavailable',
    })
    f.state.hidden.delete('next')
    const second = await cmd.start(reviewer, row.id, { ...request, requestId: 'another-trial' })
    expect(second.check.stats.independent).toBe(1)
    expect(second.check.stats.attempts).toBe(2)
    const replaced = await cmd.trialCommand(reviewer, trialId, {
      ...judgment,
      requestId: 'correct',
      replacementReason: 'old check found it too',
      classification: 'already-covered',
      expectedSequence: 2,
    })
    expect(replaced.stats.newFindings).toBe(0)
    expect(replaced.stats.groups[0]?.first).toBe('new-finding')
    expect(replaced.trials[0]?.judgments).toHaveLength(3)
    await cmd.tick()
    expect(f.state.invocations).toBe(0)
  })

  test('a rejected edit leaves the active method unchanged, replacement and disable keep in-flight receipts', async () => {
    const f = fixture(),
      cmd = f.open(),
      row = await f.ready(true)
    const request = await f.request(row.id)
    const started = await cmd.start(reviewer, row.id, request)
    await cmd.revise(author, row.id, {
      expectedRevision: 2,
      expectedVersion: 3,
      content: manual,
      requestId: 'edit',
    })
    const rejected = await cmd.action(author, row.id, {
      action: 'reject',
      reason: 'keep workflow',
      expectedVersion: 4,
      expectedRevision: 3,
      requestId: 'reject',
    })
    expect(rejected.activeRevision).toBe(2)
    await cmd.revise(author, row.id, {
      expectedRevision: 3,
      expectedVersion: 5,
      content: manual,
      requestId: 'edit-again',
    })
    const activated = await cmd.action(author, row.id, {
      action: 'confirm',
      expectedVersion: 6,
      expectedRevision: 4,
      activeRevision: 2,
      requestId: 'activate',
    })
    expect(activated.activeRevision).toBe(4)
    await expect(cmd.start(reviewer, row.id, { ...request, requestId: 'stale' })).rejects.toThrow()
    await cmd.action(author, row.id, {
      action: 'disable',
      expectedRevision: 4,
      expectedVersion: 7,
      reason: 'retire',
      requestId: 'retire',
    })
    await f.open().tick()
    await cmd.tick()
    const done = await cmd.detail(reviewer, row.id)
    expect(done.activeRevision).toBeNull()
    expect(done.trials[0]?.revision).toBe(2)
    expect(done.trials[0]?.id).toBe(started.trialId)
    expect(done.trials[0]?.receipt.state).toBe('completed')
    expect(f.state.invocations).toBe(1)
    f.state.stamp = 'changed'
    expect((await cmd.detail(reviewer, row.id)).trials[0]?.stale).toBe(true)
  })
  test('four notification examples preserve observations, corrections and distinct denominators', async () => {
    const f = fixture(),
      cmd = f.open(),
      ready = await f.ready()
    const cases = [
      ['collision', 'failed', 'new-finding', 'one sent on shared key'],
      ['pair-encoded', 'passed', 'no-issue', 'two distinct deliveries'],
      ['reject-colons', 'inconclusive', 'not-applicable', 'all public inputs reject the separator'],
      ['origin', 'passed', 'no-issue', 'the booking fix passes the original pair'],
    ] as const
    for (const [taskId, result, classification, actual] of cases) {
      const selected = { ...input, target: { ...target, taskId } }
      const sample = await cmd.preview(reviewer, ready.id, selected)
      const started = await cmd.start(reviewer, ready.id, {
        ...selected,
        requestId: 'try-' + taskId,
        expectedVersion: 3,
        targetDigest: sample.target.digest,
        methodDigest: sample.methodDigest,
      })
      const trialId = started.trialId
      await cmd.trialCommand(reviewer, trialId, {
        requestId: 'see-' + taskId,
        expectedSequence: 0,
        result,
        actual,
        evidence: [
          { name: 'delivery log', content: actual },
          { name: 'original checks', content: 'passed' },
        ],
      })
      const after = await cmd.trialCommand(reviewer, trialId, {
        ...judgment,
        requestId: 'judge-' + taskId,
        classification,
        explanation: actual,
        originalCandidate: sample.target.candidate,
      })
      expect(after.trials.at(-1)?.observation?.actual).toBe(actual)
      expect(after.trials.at(-1)?.judgments[0]?.effective).toBe(classification)
    }
    const row = await f.open().detail(author, ready.id)
    expect(row.stats).toMatchObject({
      manual: 4,
      automatic: 0,
      independent: 3,
      verified: 2,
      newFindings: 1,
      originals: 1,
      regressions: 0,
    })
    expect(row.stats.groups.flatMap((g) => g.trialIds)).toHaveLength(4)
    expect(f.state.invocations).toBe(0)
  })
  test('manual cancellation, pending selection, recorded-only and evidence requests retain their reasons', async () => {
    const f = fixture(),
      cmd = f.open(),
      ready = await f.ready()
    for (const action of ['shown', 'selected'] as const) {
      const event = { action, requestId: action, revision: 2, targetTaskId: target.taskId }
      await cmd.action(reviewer, ready.id, event)
      await cmd.action(reviewer, ready.id, event)
    }
    const started = await cmd.start(reviewer, ready.id, await f.request(ready.id))
    expect(
      (await cmd.trialCommand(reviewer, started.trialId, { requestId: 'cancel' })).trials[0]
        ?.receipt.state,
    ).toBe('canceled')
    await cmd.revise(author, ready.id, {
      requestId: 'new',
      expectedRevision: 2,
      expectedVersion: 3,
      content: manual,
    })
    await cmd.action(author, ready.id, {
      action: 'needs-evidence',
      requestId: 'more',
      expectedVersion: 4,
      expectedRevision: 3,
      reason: 'show the original logs',
    })
    const closed = await cmd.action(author, ready.id, {
      action: 'file',
      requestId: 'file',
      expectedVersion: 5,
      expectedRevision: 3,
      reason: 'one-time input',
    })
    expect(closed.activeRevision).toBe(2)
    expect(
      closed.revisions
        .at(-1)
        ?.events.map((e) => e.reason)
        .slice(-2),
    ).toEqual(['show the original logs', 'one-time input'])
    expect(closed.stats).toMatchObject({ shown: 1, selected: 1, unavailable: 1, newFindings: 0 })
  })
  test('recording a list impression does not load target workspaces, move a page or promote a filed draft', async () => {
    const f = fixture(),
      cmd = f.open(),
      row = await f.ready()
    const started = await cmd.start(reviewer, row.id, await f.request(row.id))
    const reads = f.state.reads
    await cmd.encounter(reviewer, row.id, {
      action: 'shown',
      requestId: 'page2',
      targetTaskId: target.taskId,
      revision: 2,
    })
    expect(f.state.reads).toBe(reads)
    const list = { repoId: row.repoId, page: 1, size: 10, filter: 'active' as const }
    expect((await cmd.list(author, list)).items[0]?.updatedAt).toBe(started.check.updatedAt)
    await cmd.revise(author, row.id, {
      requestId: 'edit',
      expectedRevision: 2,
      expectedVersion: 3,
      content: { ...manual, name: 'The replacement' },
    })
    expect(
      (await cmd.list(author, { ...list, filter: 'draft', q: 'replacement' })).items[0]?.name,
    ).toBe('The replacement')
    expect((await cmd.list(author, list)).items[0]?.name).toBe(manual.name)
    await cmd.action(author, row.id, {
      action: 'file',
      expectedRevision: 3,
      expectedVersion: 4,
      reason: 'private note',
      requestId: 'file',
    })
    expect((await cmd.list(author, { ...list, filter: 'draft' })).total).toBe(0)
  })
  test('a reconsideration stays pending until a saved same-repository decision is verified, external text is only a reference', async () => {
    const f = fixture(),
      cmd = f.open(),
      row = await f.ready()
    const action = {
      action: 'handoff' as const,
      kind: 'reconsider' as const,
      revision: 2,
      expectedVersion: row.version,
      body: 'Review duplicate subscriptions',
      reference: '',
      requestId: 'propose',
    }
    const draft = await cmd.action(author, row.id, action)
    const handoffId = draft.handoffs[0]!.id
    const link = {
      action: 'resume-handoff' as const,
      handoffId,
      requestId: 'link',
      watch: { designId: 'destination', revision: 4, watchId: 'watch' },
    }
    await expect(cmd.action(author, row.id, link)).rejects.toMatchObject({
      code: 'review-watch-unavailable',
    })
    expect((await cmd.detail(author, row.id)).handoffs[0]?.state).toBe('draft')
    const linked = await cmd.action(author, row.id, {
      ...link,
      watch: { ...link.watch, revision: 5 },
    })
    expect(linked.handoffs[0]?.design).toMatchObject({
      caseId: 'case',
      anchor: 'decision',
      sourceRevision: 3,
      revision: 5,
    })
    const external = await cmd.action(author, row.id, {
      ...action,
      expectedVersion: linked.version,
      reference: 'doc:external',
      requestId: 'external',
    })
    expect(external.handoffs[1]?.design).toBeUndefined()
    const again = await cmd.action(author, row.id, {
      ...action,
      expectedVersion: external.version,
      requestId: 'second',
    })
    const declined = await cmd.action(author, row.id, {
      action: 'resume-handoff',
      handoffId: again.handoffs[2]!.id,
      decline: 'Out of scope',
      requestId: 'decline',
    })
    expect(declined.handoffs[2]).toMatchObject({
      state: 'declined',
      declinedReason: 'Out of scope',
    })
  })

  test('a candidate reservation survives a new revision, an unknown handoff reply and resume from history', async () => {
    const f = fixture(),
      cmd = f.open(),
      row = await f.ready()
    const draft = await cmd.action(author, row.id, {
      action: 'handoff',
      kind: 'memory',
      revision: 2,
      body: 'save this rule',
      reference: '',
      requestId: 'memory',
      expectedVersion: 3,
    })
    const reserved = draft.handoffs[0]!
    await cmd.revise(author, row.id, {
      requestId: 'rewrite',
      expectedRevision: 2,
      expectedVersion: 4,
      content: { ...manual, name: 'replacement' },
    })
    f.state.candidate = true
    const retry = { action: 'resume-handoff' as const, handoffId: reserved.id, requestId: 'retry' }
    await f.open().action(author, row.id, retry)
    const linked = await f.open().action(author, row.id, { ...retry, requestId: 'retry-again' })
    expect(linked.handoffs).toHaveLength(1)
    expect(linked.handoffs[0]).toMatchObject({ revision: 2, reference: 'memory-id' })
    expect(f.state.handoffs.map((h) => [h.title, h.candidateId])).toEqual([
      [manual.name, reserved.id],
      [manual.name, reserved.id],
    ])
  })
  test('resuming an external handoff binds the previous revision exactly once', async () => {
    const f = fixture(),
      cmd = f.open(),
      row = await f.ready()
    const saved = await cmd.action(author, row.id, {
      action: 'handoff',
      kind: 'rule',
      revision: 2,
      body: 'same deliveries',
      reference: '',
      requestId: 'rule',
      expectedVersion: 3,
    })
    await cmd.revise(author, row.id, {
      requestId: 'new-edit',
      expectedVersion: 4,
      expectedRevision: 2,
      content: { ...manual, name: 'other' },
    })
    const input = {
      action: 'resume-handoff' as const,
      requestId: 'link',
      handoffId: saved.handoffs[0]!.id,
      reference: 'rule-17',
    }
    await f.open().action(author, row.id, input)
    const linked = await f.open().action(author, row.id, input)
    expect(linked.handoffs).toHaveLength(1)
    expect(linked.handoffs[0]).toMatchObject({
      revision: 2,
      reference: 'rule-17',
      state: 'linked',
      body: 'same deliveries',
    })
    await expect(
      f.open().action(author, row.id, { ...input, requestId: 'another', reference: 'rule-18' }),
    ).rejects.toThrow('already linked')
  })
  for (const link of ['link-source', 'merge'] as const) {
    test('late ' + link + ' excludes an origin without rewriting the trial', async () => {
      const f = fixture(),
        cmd = f.open(),
        row = await f.ready()
      const { trialId } = await cmd.start(reviewer, row.id, await f.request(row.id))
      await cmd.trialCommand(reviewer, trialId, {
        requestId: 'observe',
        expectedSequence: 0,
        result: 'failed',
        actual: 'sent 1',
        evidence: [
          { name: 'delivery log', content: 'one' },
          { name: 'original checks', content: 'green' },
        ],
      })
      const late = { ...ref, taskId: target.taskId, commentId: 'earlier' }
      if (link === 'link-source') {
        await cmd.action(author, row.id, {
          action: link,
          expectedVersion: row.version,
          requestId: 'link',
          source: late,
        })
        const judged = await cmd.trialCommand(reviewer, trialId, judgment)
        expect(judged.trials[0]?.judgments[0]).toMatchObject({
          effective: 'unverified',
          missing: ['independent-target'],
        })
      } else {
        const prior = await cmd.trialCommand(reviewer, trialId, judgment)
        expect(prior.stats.newFindings).toBe(1)
        const from = await cmd.create(author, { ...late, requestId: 'other' })
        await cmd.action(author, from.id, {
          action: link,
          expectedVersion: from.version,
          requestId: 'merge',
          reason: 'identified original task',
          destination: row.id,
        })
      }
      expect((await cmd.preview(reviewer, row.id, input)).relation).toBe('original')
      const latest = await f.open().detail(reviewer, row.id)
      expect(latest.trials[0]).toMatchObject({
        relation: 'independent',
        currentRelation: 'original',
        judgments: [{ effective: link === 'merge' ? 'new-finding' : 'unverified' }],
      })
      expect(latest.stats).toMatchObject({
        attempts: 1,
        originals: 1,
        independent: 0,
        verified: 0,
        newFindings: 0,
        groups: [{ relation: 'original', classification: 'unverified' }],
      })
    })
  }
  test('a historical trial follows subsequent merges and late sources on the final check', async () => {
    const f = fixture(),
      cmd = f.open(),
      row = await f.ready()
    const { trialId } = await cmd.start(reviewer, row.id, await f.request(row.id))
    await cmd.trialCommand(reviewer, trialId, {
      requestId: 'observe',
      expectedSequence: 0,
      result: 'failed',
      actual: 'sent 1',
      evidence: [
        { name: 'delivery log', content: 'one' },
        { name: 'original checks', content: 'green' },
      ],
    })
    const prior = await cmd.trialCommand(reviewer, trialId, judgment)
    expect(prior.stats.newFindings).toBe(1)
    let current = row
    for (const taskId of ['bridge', 'final']) {
      const next = await cmd.create(author, {
        ...ref,
        taskId,
        commentId: taskId,
        requestId: taskId,
      })
      await cmd.action(author, current.id, {
        action: 'merge',
        expectedVersion: current.version,
        requestId: 'merge-' + taskId,
        reason: 'same failure',
        destination: next.id,
      })
      current = await cmd.detail(author, next.id)
    }
    expect((await cmd.detail(reviewer, row.id)).stats.newFindings).toBe(1)
    await cmd.action(author, current.id, {
      action: 'link-source',
      expectedVersion: current.version,
      requestId: 'link',
      source: { ...ref, taskId: target.taskId, commentId: 'earlier' },
    })
    const latest = await f.open().detail(reviewer, row.id)
    expect(latest.sources).toEqual(prior.sources)
    expect(latest.trials[0]).toMatchObject({
      relation: 'independent',
      currentRelation: 'original',
      judgments: [{ effective: 'new-finding' }],
    })
    expect(latest.stats).toMatchObject({
      originals: 1,
      independent: 0,
      newFindings: 0,
      unjudged: 1,
      groups: [{ first: 'new-finding', latest: 'new-finding', classification: 'unverified' }],
    })
    const pending = await cmd.list(reviewer, {
      repoId: 'repo',
      filter: 'pending',
      page: 1,
      size: 10,
    })
    expect(pending.items.map((item) => item.id)).toContain(row.id)
    const again = await cmd.trialCommand(reviewer, trialId, {
      ...judgment,
      requestId: 'retry',
      expectedSequence: 1,
      replacementReason: 'check again',
    })
    expect(again.trials[0]?.judgments[1]).toMatchObject({
      effective: 'unverified',
      missing: ['independent-target'],
    })
  })
  test('one declaration governs every attempt, a reasoned correction preserves history and never overrides a linked origin', async () => {
    const f = fixture(),
      row = await f.ready()
    const first = await f
      .open()
      .start(reviewer, row.id, { ...(await f.request(row.id, 'first')), declareRelated: true })
    const preview = () => f.open().preview(reviewer, row.id, input)
    expect(await preview()).toMatchObject({
      priorTrials: (await f.open().detail(reviewer, row.id)).trials.length,
      relation: 'regression',
      reasons: ['declared-related'],
      priorTrialId: first.trialId,
    })
    await expect(
      f.open().start(reviewer, row.id, {
        ...(await f.request(row.id, 'stale')),
        expectedRelation: 'independent',
      }),
    ).rejects.toMatchObject({ code: 'review-relation-changed' })
    const second = await f
      .open()
      .start(reviewer, row.id, { ...(await f.request(row.id, 'second')), declareRelated: false })
    expect(second.check.trials.map((t) => [t.relation, t.currentRelation])).toEqual([
      ['regression', 'regression'],
      ['regression', 'regression'],
    ])
    for (const id of [first.trialId, second.trialId]) {
      await f.open().trialCommand(reviewer, id, {
        requestId: 'observe-' + id,
        expectedSequence: 0,
        result: 'failed',
        actual: 'sent 1',
        evidence: [
          { name: 'delivery log', content: 'one' },
          { name: 'original checks', content: 'green' },
        ],
      })
      const judged = await f
        .open()
        .trialCommand(reviewer, id, { ...judgment, requestId: 'judge-' + id })
      expect(judged.trials.find((t) => t.id === id)?.judgments[0]).toMatchObject({
        effective: 'unverified',
        missing: ['independent-target'],
      })
      expect(judged.stats).toMatchObject({
        attempts: 2,
        independent: 0,
        regressions: 1,
        unjudged: 1,
        newFindings: 0,
      })
    }
    const pending = async () =>
      (
        await f.open().list(reviewer, { repoId: 'repo', filter: 'pending', page: 1, size: 10 })
      ).items.map((t) => t.id)
    expect(await pending()).toContain(row.id)
    const correction = {
      action: 'correct-relation' as const,
      trialId: second.trialId,
      related: false,
      requestId: 'correct',
      expectedVersion: row.version,
      reason: '核对两份独立工单',
    }
    await expect(f.open().action(reviewer, row.id, correction)).rejects.toThrow()
    await expect(f.open().action(author, row.id, { ...correction, reason: '  ' })).rejects.toThrow()
    const corrected = await f.open().action(author, row.id, correction)
    expect((await f.open().action(author, row.id, correction)).version).toBe(corrected.version)
    expect(corrected.stats).toMatchObject({ independent: 1, newFindings: 0, unjudged: 1 })
    for (const trial of corrected.trials) {
      expect(trial).toMatchObject({
        relation: 'regression',
        currentRelation: 'independent',
        relationHistory: [
          { actor: 'reviewer', related: true },
          { actor: 'author', related: false, reason: correction.reason },
        ],
      })
      expect(trial.judgments[0]!.effective).toBe('unverified')
      await f.open().trialCommand(reviewer, trial.id, {
        ...judgment,
        requestId: 'recheck-' + trial.id,
        expectedSequence: 1,
        replacementReason: '重新核实来源',
      })
    }
    expect((await preview()).relation).toBe('independent')
    expect((await f.open().detail(author, row.id)).stats.newFindings).toBe(1)
    expect(await pending()).not.toContain(row.id)
    const declared = await f.open().action(author, row.id, {
      ...correction,
      related: true,
      requestId: 'related',
      expectedVersion: corrected.version,
      reason: '补充历史工单',
    })
    expect(declared.stats.newFindings).toBe(0)
    expect(await pending()).toContain(row.id)
    f.state.stamp = 'new candidate'
    expect((await preview()).relation).toBe('independent')
    f.state.stamp = 'before'
    const linked = await f.open().action(author, row.id, {
      action: 'link-source',
      requestId: 'link',
      expectedVersion: declared.version,
      source: { ...ref, taskId: target.taskId, commentId: 'earlier' },
    })
    expect(linked.trials[0]?.currentRelation).toBe('original')
    await expect(
      f.open().action(author, row.id, {
        ...correction,
        requestId: 'override',
        expectedVersion: linked.version,
      }),
    ).rejects.toMatchObject({ code: 'review-relation-changed' })
  })
  test('legacy declarations bind earlier and later attempts of the same target', async () => {
    const f = fixture(),
      row = await f.ready()
    await f.open().start(reviewer, row.id, await f.request(row.id, 'earlier'))
    await f
      .open()
      .start(reviewer, row.id, { ...(await f.request(row.id, 'declare')), declareRelated: true })
    await f.store.update(row.id, (record) => {
      delete record.relationChanges
    })
    const next = await f.open().start(reviewer, row.id, await f.request(row.id, 'again'))
    expect(next.check.trials.map((t) => t.currentRelation)).toEqual([
      'regression',
      'regression',
      'regression',
    ])
    expect(next.check.stats).toMatchObject({ attempts: 3, independent: 0, regressions: 1 })
  })
  test('re-reading sources never upgrades a trial explicitly declared related', async () => {
    const f = fixture(),
      row = await f.ready()
    const { check } = await f.open().start(reviewer, row.id, {
      ...(await f.request(row.id)),
      declareRelated: true,
    })
    expect(check.trials[0]?.currentRelation).toBe('regression')
    expect(check.stats.independent).toBe(0)
  })
  test('source aliases and merges resolve to the exact destination and exclude all origins from holdout', async () => {
    const f = fixture(),
      cmd = f.open(),
      row = await f.ready()
    const extra = { ...opening, taskId: 'another-source', commentId: 'second' }
    await cmd.action(author, row.id, {
      action: 'link-source',
      expectedVersion: 3,
      requestId: 'attach',
      source: extra,
    })
    expect((await f.open().source(author, extra)).existing?.id).toBe(row.id)
    expect((await f.open().create(author, { ...extra, requestId: 'another-open' })).id).toBe(row.id)
    const origin = await cmd.create(author, {
      ...opening,
      taskId: 'third-task',
      commentId: 'third',
      requestId: 'third',
    })
    await cmd.action(author, origin.id, {
      action: 'merge',
      destination: row.id,
      expectedVersion: 1,
      requestId: 'merge',
      reason: 'same scenario',
    })
    expect((await f.open().confirmed(reviewer, row.id, 2)).sources.map((s) => s.taskId)).toEqual([
      'origin',
      'another-source',
      'third-task',
    ])
    expect(
      (
        await f
          .open()
          .preview(reviewer, row.id, { ...input, target: { ...target, taskId: 'third-task' } })
      ).relation,
    ).toBe('original')
    expect(
      (await cmd.source(author, { ...opening, taskId: 'third-task', commentId: 'third' })).existing
        ?.id,
    ).toBe(row.id)
  })
  test('an automatic trial survives a lost POST response, fresh IDs and a reopened workspace', async () => {
    const f = fixture(),
      cmd = f.open(),
      row = await f.ready(true)
    f.state.finish = false
    const intent = await f.request(row.id, 'initial')
    const { trialId } = await cmd.start(reviewer, row.id, intent)
    for (const id of ['second-tab', 'after-refresh']) {
      const result = await f.open().start(reviewer, row.id, { ...intent, requestId: id })
      expect(result.trialId).toBe(trialId)
      expect(result.check.trials).toHaveLength(1)
      await cmd.tick()
    }
    await expect(
      cmd.start(reviewer, row.id, {
        ...intent,
        requestId: 'different',
        budget: { ...budget, maxTotalTokens: 4000 },
      }),
    ).rejects.toMatchObject({ code: 'review-trial-reconcile' })
    f.state.finish = true
    await cmd.tick()
    const replay = await f.open().start(reviewer, row.id, { ...intent, requestId: 'after-refresh' })
    expect(replay.trialId).toBe(trialId)
    const fresh = await f.open().start(reviewer, row.id, { ...intent, requestId: 'next-attempt' })
    expect(fresh.trialId).not.toBe(trialId)
    expect(fresh.check.trials).toHaveLength(2)
  })
  test('one lost receipt cannot starve another trial or allow a duplicate run on the same candidate', async () => {
    const f = fixture(),
      cmd = f.open(),
      row = await f.ready(true)
    const first = await cmd.start(reviewer, row.id, await f.request(row.id))
    const changed = { ...input, target: { ...target, taskId: 'further' } }
    const preview = await cmd.preview(reviewer, row.id, changed)
    await cmd.start(reviewer, row.id, {
      ...changed,
      expectedVersion: 3,
      requestId: 'more',
      targetDigest: preview.target.digest,
      methodDigest: preview.methodDigest,
    })
    f.state.unavailable = first.trialId
    await expect(cmd.tick()).rejects.toThrow('receipt-offline')
    expect((await f.open().detail(author, row.id)).trials[1]?.receipt.state).toBe('completed')
    f.state.unavailable = ''
    f.state.unverified = first.trialId
    await cmd.tick()
    await expect(f.open().preview(reviewer, row.id, input)).rejects.toMatchObject({
      code: 'review-trial-reconcile',
    })
    f.state.unverified = ''
    await cmd.tick()
    expect((await f.open().detail(author, row.id)).trials[0]?.receipt.state).toBe('completed')
    const req = await f.request(row.id, 'reclassify')
    const next = await cmd.start(reviewer, row.id, { ...req, declareRelated: true })
    expect(next.check.stats.regressions).toBe(1)
    expect(next.check.stats.independent).toBe(1)
  })
  test('a closed merge destination cannot create a cycle', async () => {
    const f = fixture(),
      cmd = f.open(),
      first = await f.ready()
    const next = await cmd.create(author, { ...opening, requestId: 'c2', commentId: 'c2' })
    const merge = {
      action: 'merge' as const,
      reason: 'same check',
      destination: next.id,
      requestId: 'join',
      expectedVersion: 3,
    }
    await expect(
      cmd.action(author, first.id, { ...merge, destination: first.id }),
    ).rejects.toThrow()
    const merged = await cmd.action(author, first.id, merge)
    expect(merged.activeRevision).toBeNull()
    await expect(
      cmd.action(author, next.id, { ...merge, destination: first.id, expectedVersion: 1 }),
    ).rejects.toThrow()
  })
})
test('RFC-702 an existing generation is reconciled before launch, absence after an unknown receipt never replays', async () => {
  const plan = prepared('trial-execution', 's', taskTarget('next'))
  const intent: ReviewRunIntent = {
    plan,
    receipt: pendingReviewReceipt(plan.taskId),
    requestedAt: 0,
    requestedBy: 'author',
    cancelRequested: false,
  }
  let count = 0,
    cancel = 0,
    exists = false,
    status = 'running'
  const rows = () =>
    createReviewRuns({
      facts: {
        production: async () => false,
        choices: async () => [],
        source: async () => null,
        reviewCase: async () => null,
        existing: async () =>
          exists
            ? {
                purpose: 'check-trial',
                owner: 'author',
                generation: 4,
                status,
                startedAt: 12,
                finishedAt: status === 'done' ? 14 : null,
                raw: JSON.stringify(settled(plan).output),
                error: null,
              }
            : null,
      },
      caseRepository: async () => null,
      visible: async () => true,
      available: async () => [],
      method: async () => method(),
      read: async () => {
        throw new Error()
      },
      diff: async () => '',
      launch: async () => {
        count++
        exists = true
        throw new Error('lost response')
      },
      cancel: async () => {
        cancel++
      },
      usage: async () => ({
        models: ['r'],
        inputTokens: 10,
        outputTokens: 20,
        modelCost: null,
        toolCost: 0,
        priceRevision: null,
      }),
    })
  expect((await rows().reconcile(intent)).state).toBe('running')
  expect((await rows().reconcile({ ...intent, cancelRequested: true })).state).toBe('canceling')
  expect(cancel).toBe(1)
  status = 'done'
  const received: ReviewRunReceipt = await rows().reconcile(intent)
  expect(received.generation).toBe(4)
  expect(received.output?.actual).toBe('1 delivery')
  exists = false
  expect(
    (await rows().reconcile({ ...intent, receipt: { ...received, state: 'unverified' } })).state,
  ).toBe('unverified')
  expect((await rows().reconcile({ ...intent, receipt: received })).digest).toBe(received.digest)
  expect(count).toBe(1)
})
