import {
  seedCodeHistoryRows,
  preparedHistoryFixtureReader,
  seedEmptyCodeHistory,
  type HistoryFixtureInsert,
} from './helpers/legacyCapabilitySeed'
import { createAgentExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
// RFC-304 T31b — the read side of `/code`, and the command that flips a cell.
//
// What these pin is the part a page cannot work around:
//
//   - a `misconfigured` cell arrives with the SPECIFIC missing piece and a
//     route that fixes it. A red label with no next step is the shape the
//     design names as the most common reason a platform like this is abandoned;
//   - the work-item list pages by CURSOR, because items are created while
//     somebody is scrolling and an offset silently skips or repeats rows;
//   - enabling a capability whose prerequisites are missing SAVES and reports
//     the resulting readiness, rather than pretending it is now running.

import { agentFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, describe, expect, test } from 'bun:test'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  ROUNDS_PER_ITEM,
  createCodeMatrixQuery as createCodeMatrixQueryFromPort,
  createCodeRoundAttemptsQuery as createCodeRoundAttemptsQueryFromPort,
  createCodeWorkItemProjectionQuery as createCodeWorkItemProjectionQueryFromPort,
  deriveRoundStatus,
} from '../src/modules/development-automation/application/code-history/codeMatrixQuery'
import { repairActionsFor } from '../src/modules/development-automation/domain/code-history/repairActions'
import { ROUND_WINDOW } from '../src/modules/development-automation/domain/code-history/stateViewScale'
import { createCapabilityMatrixRead } from '../src/modules/development-automation/infrastructure/code-history/capabilityMatrixRead'
import { composeCodeHistoryCodeHostPorts } from '@/bootstrap/codeHistoryCodeHost'
import { seedCapabilityCell } from './helpers/legacyCapabilitySeed'

const NOW = 1_700_000_000_000
const REPO = 'group/project'
const ENDPOINT = 'ep-1'

const createCodeMatrixQuery = (db: PersistenceDb) =>
  createCodeMatrixQueryFromPort(
    createCapabilityMatrixRead(
      db,
      createAgentExecutionQueries(db),
      composeCodeHistoryCodeHostPorts(db),
    ),
  )
const createCodeWorkItemProjectionQuery = async (db: PersistenceDb) =>
  createCodeWorkItemProjectionQueryFromPort((await preparedHistoryFixtureReader(db)).workItems)
const createCodeRoundAttemptsQuery = async (db: PersistenceDb) =>
  createCodeRoundAttemptsQueryFromPort((await preparedHistoryFixtureReader(db)).attempts)

describeEachProvider('RFC-304 — the capability matrix a page renders', (harness) => {
  beforeEach(async () => {
    await seedEmptyCodeHistory(harness.db)
  })
  let db: PersistenceDb
  beforeEach(() => {
    db = harness.db
  })

  test('a ready cell carries no issues and needs no repairs', async () => {
    const { webhookEndpoints, capabilityTemplates, webhookTriggers } = tablesOf(db)
    // Seeded as ROWS rather than as stored facts. It used to hand
    // `upsertCapabilityCell` a `READY_FACTS` object and read the answer back,
    // which asserted only that the query returns what it was given — the cell
    // could claim `ready` with no binding, no framework and no agent anywhere
    // in the database. Now that readiness is derived on read, `ready` means the
    // pieces are actually there, and the fixture has to make them so.
    await insertOne(db, webhookEndpoints, {
      id: ENDPOINT,
      name: 'gl',
      provider: 'gitlab',
      urlToken: 'aw_whk_matrix',
      secretEnc: 'sealed',
      enabled: true,
    })
    await agentFixture(db, {
      id: 'agent-1',
      name: 'reviewer-agent',
      bodyMd: 'x',
      createdAt: NOW,
      updatedAt: NOW,
    })
    await insertOne(db, capabilityTemplates, {
      id: 'fw-1',
      name: 'f',
      capability: 'mr-review',
      createdAt: NOW,
      updatedAt: NOW,
    })
    await insertOne(db, capabilityTemplates, {
      id: 'binding-1',
      name: 'b',
      agentBySlotJson: JSON.stringify({ reviewer: 'agent-1' }),
      createdAt: NOW,
      updatedAt: NOW,
      capability: 'mr-review',
    })
    // T104/T105 后 writer 已删：读面测试自持种子——平台 trigger 行
    // （launchKind='code-round'，historical）+ cell 行；readiness 由查询读时
    // 现算，逐项核对这些真实行。
    await insertOne(db, webhookTriggers, {
      id: 'tr-cell',
      name: 'mr-review · group/project',
      endpointId: ENDPOINT,
      ownerUserId: 'user-1',
      repoScope: JSON.stringify({ kind: 'paths', paths: [REPO] }),
      eventTypes: JSON.stringify(['mr_opened', 'mr_updated']),
      ignoreUsernames: JSON.stringify([]),
      launchKind: 'code-round',
      launchRefId: 'mr-review',
      launchPayload: JSON.stringify({ capability: 'mr-review' }),
      autoRegisterRepos: false,
    })
    await seedCapabilityCell(db, {
      repoId: REPO,
      capability: 'mr-review',
      templateId: 'binding-1',
      enabled: true,
      now: NOW,
    })

    const [row] = await createCodeMatrixQuery(db).forRepo(REPO)
    expect(row?.readiness).toBe('ready')
    expect(row?.issues).toEqual([])
    expect(row?.repairActions).toEqual([])
  })

  test('a misconfigured cell pairs each issue with where to fix it', async () => {
    await seedCapabilityCell(db, {
      repoId: REPO,
      capability: 'mr-review',
      templateId: null,
      enabled: true,
      dependencyRevision: 1,
      now: NOW,
    })
    const [row] = await createCodeMatrixQuery(db).forRepo(REPO)

    expect(row?.readiness).toBe('misconfigured')
    expect(row?.issues.length).toBeGreaterThan(0)
    // Positional pairing: the page renders issue[i] beside action[i].
    expect(row?.repairActions).toHaveLength(row?.issues.length ?? -1)
    expect(row?.repairActions.map((a) => a.code)).toEqual(row?.issues.map((i) => i.code))
    for (const action of row?.repairActions ?? []) {
      expect(action.route.startsWith('/')).toBe(true)
      expect(action.label.length).toBeGreaterThan(0)
    }
  })

  // Both engines read the cells through the unique index on (repository, capability), so they came in this order before
  // the query asked for it; the ORDER BY makes that the contract instead of the planner's choice.
  test('the cells are in capability order and an edit does not move one', async () => {
    const seed = async (capability: string, enabled: boolean) =>
      seedCapabilityCell(db, { repoId: REPO, capability, templateId: null, enabled, now: NOW })
    for (const capability of ['mr-review', 'ci-fix', 'mr-comment-fix']) await seed(capability, true)
    const capabilities = async () =>
      (await createCodeMatrixQuery(db).forRepo(REPO)).map((cell) => cell.capability)
    expect(await capabilities()).toEqual(['ci-fix', 'mr-comment-fix', 'mr-review'])
    await seed('ci-fix', false)
    expect(await capabilities()).toEqual(['ci-fix', 'mr-comment-fix', 'mr-review'])
  })

  test('another repository’s cells are not returned', async () => {
    await seedCapabilityCell(db, {
      repoId: REPO,
      capability: 'mr-review',
      templateId: null,
      enabled: true,
      dependencyRevision: 1,
      now: NOW,
    })
    expect(await createCodeMatrixQuery(db).forRepo('someone/else')).toEqual([])
  })
})

test('every readiness code has a repair route', async () => {
  // A code with no route would render an issue nobody can act on. The mapping
  // is a `Record` of the union so this is enforced at build time too; this
  // asserts it at runtime for the codes that actually exist.
  const codes = [
    'no-binding',
    'no-trigger',
    'code-host-unconfigured',
    'agent-not-visible',
    'framework-missing',
    'no-wake-source',
  ] as const
  const actions = repairActionsFor(codes.map((code) => ({ code, detail: 'x' })))
  expect(actions).toHaveLength(codes.length)
  expect(actions.every((a) => a.route !== '' && a.label !== '')).toBe(true)
})

describeEachProvider('RFC-304 — the work-item projection', (harness) => {
  beforeEach(async () => {
    await seedEmptyCodeHistory(harness.db)
  })
  let db: PersistenceDb
  beforeEach(() => {
    db = harness.db
  })

  // A distinct anchor per item: the table's unique key is
  // (endpoint, project, capability, anchorKind, anchorId) — one work item per MR
  // per capability — so seeding two for the same MR is a fixture that could not
  // exist in production.
  const seedItem = async (id: string, createdAt: number, capability = 'mr-review') => {
    await seedCodeHistoryRows(db, 'code_work_items', {
      id,
      codeHostEndpointId: ENDPOINT,
      stableProjectId: '41823',
      capability,
      anchorKind: 'mr',
      anchorId: `mr-${id}`,
      status: 'idle',
      epoch: 1,
      createdAt,
      updatedAt: createdAt,
    })
  }

  test('items come back newest first', async () => {
    await seedItem('item-old', NOW)
    await seedItem('item-new', NOW + 1000)
    const page = await (await createCodeWorkItemProjectionQuery(db)).page({})
    expect(page.items.map((i) => i.workItemId)).toEqual(['item-new', 'item-old'])
  })

  test('a full page reports a cursor; the last page does not', async () => {
    // The distinction matters: claiming a next page that is empty makes an
    // infinite scroll spin forever on a list that has ended.
    await seedItem('a', NOW)
    await seedItem('b', NOW + 1)
    await seedItem('c', NOW + 2)

    const first = await (await createCodeWorkItemProjectionQuery(db)).page({ limit: 2 })
    expect(first.items).toHaveLength(2)
    expect(first.nextCursor).not.toBeNull()

    const second = await (
      await createCodeWorkItemProjectionQuery(db)
    ).page({
      limit: 2,
      cursor: first.nextCursor,
    })
    expect(second.items.map((i) => i.workItemId)).toEqual(['a'])
    expect(second.nextCursor).toBeNull()
  })

  test('an exactly-full last page does not claim a next one', async () => {
    await seedItem('a', NOW)
    await seedItem('b', NOW + 1)
    const page = await (await createCodeWorkItemProjectionQuery(db)).page({ limit: 2 })
    expect(page.items).toHaveLength(2)
    expect(page.nextCursor).toBeNull()
  })

  test('a stale cursor starts from the top rather than erroring', async () => {
    // A bookmarked link outliving its rows should render a list, not a failure.
    await seedItem('a', NOW)
    const page = await (await createCodeWorkItemProjectionQuery(db)).page({ cursor: 'nonsense' })
    expect(page.items).toHaveLength(1)
  })

  test('the capability filter narrows the list', async () => {
    await seedItem('review', NOW, 'mr-review')
    await seedItem('monitor', NOW + 1, 'mr-monitor')
    const page = await (
      await createCodeWorkItemProjectionQuery(db)
    ).page({ capability: 'mr-review' })
    expect(page.items.map((i) => i.workItemId)).toEqual(['review'])
  })

  test('a truncated round list SAYS how many it is hiding', async () => {
    // T66's own module header names this failure: "a view that renders 20 while
    // the query returns 3 shows a truncated list with no indication it was
    // truncated". That was the state of things — the page rendered whatever
    // arrived and a reader on an 80-round merge request saw three and had no
    // way to know there were seventy-seven more.
    //
    // Naming the number rather than saying "recent rounds": a count cannot be
    // misread as completeness, and a phrase can.
    await seedItem('busy', NOW)
    await seedCodeHistoryRows(
      db,
      'code_work_rounds',
      Array.from({ length: 12 }, (_, i) => ({
        id: `h${String(i)}`,
        workItemId: 'busy',
        roundSeq: i + 1,
        epoch: 1,
        outcome: 'published' as const,
        startedAt: NOW + i,
        endedAt: NOW + i + 1,
      })),
    )

    const page = await (await createCodeWorkItemProjectionQuery(db)).page({})
    expect(page.items[0]?.roundsHidden).toBe(12 - ROUNDS_PER_ITEM)
  })

  test('an item whose rounds all fit hides nothing, and says so with a zero', async () => {
    // Zero rather than absent, so a caller that renders the field
    // unconditionally cannot accidentally suppress the truncation notice by
    // treating "no key" as "nothing hidden".
    await seedItem('quiet', NOW)
    await seedCodeHistoryRows(db, 'code_work_rounds', {
      id: 'only',
      workItemId: 'quiet',
      roundSeq: 1,
      epoch: 1,
      outcome: 'published',
      startedAt: NOW,
      endedAt: NOW + 1,
    })

    const page = await (await createCodeWorkItemProjectionQuery(db)).page({})
    expect(page.items[0]?.roundsHidden).toBe(0)
  })

  test('one item may be expanded to the full round WINDOW, still bounded', async () => {
    // The list stays at three per item — twenty rounds each across twenty items
    // is the response size T66 exists to bound. Asking about ONE item is the
    // different question, and the design answers it with "current + last 20".
    await seedItem('busy', NOW)
    await seedCodeHistoryRows(
      db,
      'code_work_rounds',
      Array.from({ length: 30 }, (_, i) => ({
        id: `w${String(i)}`,
        workItemId: 'busy',
        roundSeq: i + 1,
        epoch: 1,
        outcome: 'published' as const,
        startedAt: NOW + i,
        endedAt: NOW + i + 1,
      })),
    )

    const page = await (
      await createCodeWorkItemProjectionQuery(db)
    ).page({ roundLimit: ROUND_WINDOW })
    expect(page.items[0]?.rounds).toHaveLength(ROUND_WINDOW)
    expect(page.items[0]?.rounds[0]?.roundSeq).toBe(30)
    expect(page.items[0]?.roundsHidden).toBe(10)
  })

  test('a caller cannot ask for more than the window — the cap is the query’s, not the caller’s', async () => {
    // Otherwise the bound is advisory: one `?rounds=5000` and the response
    // carries a merge request's entire history, which is the shape §11.4's
    // arithmetic says will exist by the third month.
    await seedItem('busy', NOW)
    await seedCodeHistoryRows(
      db,
      'code_work_rounds',
      Array.from({ length: 30 }, (_, i) => ({
        id: `c${String(i)}`,
        workItemId: 'busy',
        roundSeq: i + 1,
        epoch: 1,
        outcome: 'published' as const,
        startedAt: NOW + i,
        endedAt: NOW + i + 1,
      })),
    )

    const page = await (await createCodeWorkItemProjectionQuery(db)).page({ roundLimit: 5_000 })
    expect(page.items[0]?.rounds).toHaveLength(ROUND_WINDOW)
  })

  test('a long-lived merge request returns its LATEST rounds, not all of them', async () => {
    // The 80-round merge request (design §11 运维四条). A work item lives for as
    // long as its merge request does, and one that has been pushed to for weeks
    // accumulates rounds without bound. The page is a list somebody reads, so it
    // carries the most recent few per item and nothing else — otherwise one busy
    // merge request pushes every other item off the screen and the response
    // grows with the repository's history.
    //
    // Untested until now: `ROUNDS_PER_ITEM` was a constant nothing asserted, so
    // raising it — or losing the limit in a refactor — would have been silent
    // until somebody opened `/code` on a long-lived merge request.
    await seedItem('busy', NOW)
    await seedCodeHistoryRows(
      db,
      'code_work_rounds',
      Array.from({ length: 12 }, (_, i) => ({
        id: `r${String(i)}`,
        workItemId: 'busy',
        roundSeq: i + 1,
        epoch: 1,
        outcome: 'published' as const,
        startedAt: NOW + i,
        endedAt: NOW + i + 1,
      })),
    )

    const page = await (await createCodeWorkItemProjectionQuery(db)).page({})
    const rounds = page.items[0]?.rounds ?? []

    expect(rounds).toHaveLength(ROUNDS_PER_ITEM)
    // The LATEST ones, newest first: an operator looking at a merge request now
    // cares about what just happened, not about round 1 of 12.
    expect(rounds.map((r) => r.roundSeq)).toEqual([12, 11, 10])
  })

  test('rounds and their stages are projected in reading order', async () => {
    await seedItem('item-1', NOW)
    await seedCodeHistoryRows(db, 'code_work_rounds', {
      id: 'round-1',
      workItemId: 'item-1',
      roundSeq: 1,
      epoch: 1,
      outcome: 'published',
      startedAt: NOW,
      endedAt: NOW + 10,
    })
    await seedCodeHistoryRows(db, 'code_round_stages', [
      {
        id: 's2',
        roundId: 'round-1',
        stageSeq: 1,
        stageName: 'prepare-worktree',
        stageKind: 'program',
        status: 'done',
      },
      {
        id: 's1',
        roundId: 'round-1',
        stageSeq: 0,
        stageName: 'resolve-target',
        stageKind: 'program',
        status: 'done',
      },
    ])

    const page = await (await createCodeWorkItemProjectionQuery(db)).page({})
    const stages = page.items[0]?.rounds[0]?.stages ?? []
    // Ascending by sequence — the order the engine ran them, which is the
    // opposite of how rounds themselves are listed.
    expect(stages.map((s) => s.stageName)).toEqual(['resolve-target', 'prepare-worktree'])
  })
})

describe('RFC-304 — a round’s status is derived, not stored', () => {
  test('no outcome and no end time is running', async () => {
    expect(deriveRoundStatus(null, null)).toBe('running')
  })

  test('an outcome with an end time IS the outcome', async () => {
    expect(deriveRoundStatus('published', 1)).toBe('published')
  })

  test('an outcome with no end time is reported as settling, not smoothed away', async () => {
    // The window between recording the verdict and closing the row. A round
    // stuck there is a real symptom; calling it "running" would hide it.
    expect(deriveRoundStatus('published', null)).toBe('settling')
  })

  test('an end time with no outcome is named too', async () => {
    expect(deriveRoundStatus(null, 1)).toBe('ended-without-outcome')
  })
})
describeEachProvider('RFC-304 T55 — a round’s AI attempts', (harness) => {
  beforeEach(async () => {
    await seedEmptyCodeHistory(harness.db)
  })
  let db: PersistenceDb

  beforeEach(() => {
    db = harness.db
  })

  const attempt = async (over: HistoryFixtureInsert<'code_ai_attempts'> = {}) => {
    await seedCodeHistoryRows(db, 'code_ai_attempts', {
      id: over.id ?? `att-${String(Math.random()).slice(2, 8)}`,
      roundId: 'round-1',
      stageName: 'review-shard',
      shardKey: '',
      rerunSeq: 0,
      attemptSeq: 0,
      status: 'validated',
      startedAt: NOW,
      ...over,
    })
  }

  test('attempts read in the order they happened, retries included', async () => {
    // The ids run OPPOSITE to the timeline on purpose. An earlier version of
    // this test used ids that happened to sort the same way as the timestamps,
    // so ordering by id passed it — a green that proved nothing. ULIDs are only
    // monotonic across milliseconds and a same-session retry can land inside
    // one, which is exactly when id order and real order diverge.
    await attempt({ id: 'zz-first', attemptSeq: 0, startedAt: NOW, status: 'failed' })
    await attempt({ id: 'mm-second', rerunSeq: 1, startedAt: NOW + 10, status: 'failed' })
    await attempt({ id: 'aa-third', attemptSeq: 1, startedAt: NOW + 20, status: 'validated' })

    const rows = await (await createCodeRoundAttemptsQuery(db)).forRound('round-1')
    expect(rows.map((r) => r.attemptId)).toEqual(['zz-first', 'mm-second', 'aa-third'])
  })

  test('the guard’s verdict survives verbatim', async () => {
    // Reduced to "invalid", the reader has to open a transcript to learn which
    // rule rejected it — and "named an undeclared port" and "the JSON did not
    // parse" lead to completely different fixes.
    await attempt({
      id: 'a1',
      status: 'failed',
      validationOutcome: 'the envelope named a port the stage does not declare',
    })

    const rows = await (await createCodeRoundAttemptsQuery(db)).forRound('round-1')
    expect(rows[0]?.validationOutcome).toBe('the envelope named a port the stage does not declare')
  })

  test('the two retry counters stay distinct', async () => {
    // They mean different things: `attemptSeq` is a same-session retry (the
    // model was told what was wrong), `rerunSeq` is a fresh session (it was
    // not). Collapsing them into one number loses the distinction the whole
    // two-level retry design rests on.
    await attempt({ id: 'zz', rerunSeq: 0, attemptSeq: 2 })
    await attempt({ id: 'aa', rerunSeq: 1, attemptSeq: 0, startedAt: NOW + 5 })

    const rows = await (await createCodeRoundAttemptsQuery(db)).forRound('round-1')
    expect(rows.map((r) => [r.rerunSeq, r.attemptSeq])).toEqual([
      [0, 2],
      [1, 0],
    ])
  })

  test('a shard key distinguishes parallel calls of one stage', async () => {
    // A fanned-out review makes several calls from ONE stage. Without the shard
    // key they are indistinguishable rows, and "three attempts" reads as three
    // retries of one call rather than one call each on three shards.
    await attempt({ id: 'zz', shardKey: 'src/a.ts' })
    await attempt({ id: 'aa', shardKey: 'src/b.ts', startedAt: NOW + 1 })

    const rows = await (await createCodeRoundAttemptsQuery(db)).forRound('round-1')
    expect(rows.map((r) => r.shardKey)).toEqual(['src/a.ts', 'src/b.ts'])
  })

  test('another round’s attempts are not included', async () => {
    await attempt({ id: 'a1' })
    await attempt({ id: 'b1', roundId: 'round-2' })

    const rows = await (await createCodeRoundAttemptsQuery(db)).forRound('round-1')
    expect(rows.map((r) => r.attemptId)).toEqual(['a1'])
  })

  test('a round with no AI stages returns empty rather than failing', async () => {
    // Every capability has program-only rounds. An empty list is the answer;
    // an error here would make the third level look broken on the common case.
    expect(await (await createCodeRoundAttemptsQuery(db)).forRound('round-nothing')).toEqual([])
  })
})
