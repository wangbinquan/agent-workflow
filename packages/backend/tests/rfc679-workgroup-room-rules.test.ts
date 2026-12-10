// RFC-679 (RFC-294 S15 batch 3) — the workgroup task room's pure rules, now `domain/workgroup/roomRules.ts`, tested
// directly. Why this file exists: the RFC-678 HEAD goldens drive the room through its use cases but their world has no
// batch-shard park, so the dismissal's batch expansion (`batch:<member>:<id>+<id>` → every card of the batch) and its
// first-seen order were pinned by nothing once the rule became a pure function (design gate mutation M17: dropping the
// expansion passed every room suite). The other rules moved with it are covered here too.
import { describe, expect, test } from 'bun:test'
import { buildBatchShardKey, buildMsgShardKey } from '@agent-workflow/shared'
import {
  ConfirmSchema,
  dismissedAssignmentIds,
  firstLine,
  isResumable,
  mentionIds,
  mentions,
  requeuedAssignment,
} from '@/modules/task-execution/domain/workgroup/roomRules'

describe('RFC-679 room rules — the dismissal requeue', () => {
  test('assignment and batch shards name their cards in first-seen order, without repeats; message shards none', () => {
    expect(
      dismissedAssignmentIds([
        'asg-a',
        buildMsgShardKey('m-b', 'msg-1'),
        buildBatchShardKey('m-b', ['asg-c', 'asg-a', 'asg-d']),
        'asg-c',
        buildBatchShardKey('m-c', ['asg-e']),
      ]),
    ).toEqual(['asg-a', 'asg-c', 'asg-d', 'asg-e'])
    expect(dismissedAssignmentIds([buildMsgShardKey('m-b', '')])).toEqual([])
    expect(dismissedAssignmentIds([])).toEqual([])
  })

  test('free collaboration puts a requeued card back on the list without its assignee; the other modes back to its assignee', () => {
    expect(requeuedAssignment('free_collab')).toEqual({ status: 'open', clearAssignee: true })
    expect(requeuedAssignment('leader_worker')).toEqual({
      status: 'dispatched',
      clearAssignee: false,
    })
    expect(requeuedAssignment('dynamic_workflow')).toEqual({
      status: 'dispatched',
      clearAssignee: false,
    })
  })
})

describe('RFC-679 room rules — messages and decisions', () => {
  const config = {
    members: [
      { id: 'm-1', displayName: 'coder' },
      { id: 'm-2', displayName: 'alice' },
    ],
  } as never

  test('mentions resolve display names once each, in first-mention order; unknown names drop', () => {
    expect(
      mentions('@alice then @coder, @alice again @ghost @@coder', config).map(
        (member: { id: string }) => member.id,
      ),
    ).toEqual(['m-2', 'm-1'])
  })

  test('the stored mention list keeps strings only; unreadable JSON is empty', () => {
    expect(mentionIds('["m-1",2,null,"m-2"]')).toEqual(['m-1', 'm-2'])
    expect(mentionIds('{"a":1}')).toEqual([])
    expect(mentionIds('{x')).toEqual([])
  })

  test('a card title is the first line, cut at 120 characters; an empty one is untitled', () => {
    expect(firstLine('  do it  \nmore')).toBe('do it')
    expect(firstLine(`${'x'.repeat(130)}\n`)).toBe(`${'x'.repeat(117)}…`)
    expect(firstLine('\nsecond')).toBe('(untitled)')
  })

  test('only awaiting_human and interrupted tasks are resumed', () => {
    expect(
      ['awaiting_human', 'interrupted', 'running', 'awaiting_review', 'done'].filter(isResumable),
    ).toEqual(['awaiting_human', 'interrupted'])
  })

  test('a rejection needs a non-empty comment; an approval does not', () => {
    expect(ConfirmSchema.safeParse({ decision: 'approve' }).success).toBe(true)
    expect(ConfirmSchema.safeParse({ decision: 'reject', comment: '   ' }).success).toBe(false)
    expect(ConfirmSchema.safeParse({ decision: 'reject', comment: 'redo' }).success).toBe(true)
  })
})
