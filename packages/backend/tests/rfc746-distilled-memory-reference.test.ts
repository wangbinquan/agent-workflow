// RFC-746 B — the distiller says which existing memory a candidate updates, repeats or contradicts. That id used to be thrown
// away: the review page could only say "updates ?" and never offered the comparison.
//
// The first part runs a whole distillation with a model that is played: an id is kept when the prompt of that run listed it, and
// a candidate with any other id is stored without one. The second part goes through the HTTP application: who gets the reference
// to see, that no request can write it, and that nothing which happens to the candidate or to the other memory changes it.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import type {
  Agent,
  Memory,
  MemoryDistillCandidateSnapshot,
  MemorySummary,
} from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { injectMemoryForRun } from '@/modules/memory/application/injection/injectMemory'
import { rowToDistillJob } from '@/modules/memory/application/distill/memoryDistiller'
import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import type { SystemAgentRunResult } from '@/modules/task-execution/infrastructure/local/nativeSystemAgentRun'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { createSession } from './helpers/auth/sessionStore'
import { describeEachProvider } from './helpers/eachProvider'
import { memoryCatalogOf } from './helpers/memoryCatalog'
import { createSqliteMemoryDistillTestContext, runDistill } from './helpers/memoryDistill'
import { DEFAULT_INJECTION_LIMITS, sqliteMemoryInjectionStore } from './helpers/memoryInjection'
import { agentFixture, taskFixture, workflowFixture } from './helpers/model'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { useScopedEnv } from './helpers/scopedEnv'
import { useScopedLogger } from './helpers/scopedLogger'
import { createUser } from './helpers/userFixture'

const scopedEnv = useScopedEnv()
const scopedLogger = useScopedLogger()
const NOW = 1_700_000_000_000

type MemoryValues = Partial<PersistenceTables['memories']['$inferInsert']>

/** Stores a memory in use for everybody; `values` make it another kind. */
async function remember(db: PersistenceDb, values: MemoryValues = {}): Promise<string> {
  const id = ulid()
  await insertOne(db, tablesOf(db).memories, {
    id,
    scopeType: 'global',
    scopeId: null,
    title: `memory ${id}`,
    bodyMd: 'body',
    tags: '[]',
    status: 'approved',
    sourceKind: 'manual',
    createdAt: NOW,
    ...values,
  })
  return id
}

describeEachProvider('what a distillation stores of the id its model wrote', (harness) => {
  let db: PersistenceDb
  let home: string
  let logged: Record<string, unknown>[]

  beforeEach(() => {
    db = harness.db
    home = mkdtempSync(join(tmpdir(), 'aw-rfc746-distill-'))
    scopedEnv.set('AGENT_WORKFLOW_HOME', home)
    logged = []
    scopedLogger.configure({ level: 'info', jsonMode: true })
    scopedLogger.setStdoutWriter((line) => {
      logged.push(JSON.parse(line) as Record<string, unknown>)
    })
  })
  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
  })

  interface Answer {
    readonly title: string
    readonly action: string
    readonly referenceMemoryId?: unknown
  }

  /** One distillation for an agent, a workflow, a repository and everybody. `answer` is what the model writes. */
  async function distill(
    answer: (prompt: string) => readonly Answer[] | Promise<readonly Answer[]>,
  ) {
    const context = createSqliteMemoryDistillTestContext(db)
    const { memories, memoryDistillJobs } = tablesOf(db)
    const jobId = ulid()
    await insertOne(db, memoryDistillJobs, {
      id: jobId,
      debounceKey: jobId,
      sourceKind: 'feedback',
      sourceEventId: 'a-feedback',
      taskId: null,
      scopeResolvedJson: JSON.stringify({
        agentIds: ['agent-a'],
        workflowId: 'workflow-a',
        repoId: 'repo-a',
        includeGlobal: true,
      }),
      status: 'running',
      attempts: 0,
      nextRunAt: NOW,
      createdAt: NOW,
    })
    const rows = await db.select().from(memoryDistillJobs).where(eq(memoryDistillJobs.id, jobId))
    const job = rowToDistillJob(rows[0]!)
    let prompt = ''
    const { candidatesCreated } = await runDistill({
      store: context.store,
      nodeRunPrompts: context.nodeRunPrompts,
      reviewedArtifacts: context.reviewedArtifacts,
      job,
      siblings: [job],
      envelopeNonce: 'rfc746',
      runFn: async (options) => {
        prompt = options.prompt
        const candidates = (await answer(prompt)).map((candidate) => ({
          scopeType: 'global',
          scopeId: null,
          bodyMd: 'body',
          knownTags: [],
          newTags: [],
          sourceRefs: [],
          ...candidate,
        }))
        const scratchDir = join(options.scratchParent, options.scratchName ?? 'unnamed')
        mkdirSync(scratchDir, { recursive: true })
        return {
          status: 'ok',
          exitCode: 0,
          eventText: `<workflow-output nonce="rfc746"><port name="candidates">${JSON.stringify({ candidates })}</port></workflow-output>`,
          stderrTail: '',
          durationMs: 1,
          scratchDir,
          scratchRetained: true,
          outputEvidence: emptySystemAgentOutputEvidence(),
          capturedSessionId: 'a-session',
        } as SystemAgentRunResult
      },
    })
    const stored = await db.select().from(memories).where(eq(memories.distillJobId, jobId))
    expect(stored).toHaveLength(candidatesCreated)
    return {
      jobId,
      prompt,
      stored: Object.fromEntries(
        stored.map((row) => [row.title, [row.distillAction, row.referenceMemoryId]]),
      ),
      ids: Object.fromEntries(stored.map((row) => [row.title, row.id])),
      warnings: logged.filter(
        ({ level, service, jobId: of }) =>
          level === 'warn' && service === 'memory-distiller' && of === jobId,
      ),
    }
  }

  test('a candidate that updates, repeats or contradicts a listed memory keeps its id; a new one keeps none', async () => {
    const listed = {
      everybody: await remember(db),
      agent: await remember(db, { scopeType: 'agent', scopeId: 'agent-a' }),
      workflow: await remember(db, { scopeType: 'workflow', scopeId: 'workflow-a' }),
      repository: await remember(db, { scopeType: 'repo', scopeId: 'repo-a' }),
    }
    const { prompt, stored, warnings } = await distill(() => [
      { title: 'updates', action: 'update_of', referenceMemoryId: listed.everybody },
      { title: 'repeats', action: 'duplicate_of', referenceMemoryId: listed.agent },
      { title: 'contradicts', action: 'conflict_with', referenceMemoryId: listed.workflow },
      { title: 'updates another', action: 'update_of', referenceMemoryId: listed.repository },
      { title: 'is new', action: 'new', referenceMemoryId: listed.everybody },
      { title: 'is new, without an id', action: 'new', referenceMemoryId: null },
    ])
    for (const id of Object.values(listed)) expect(prompt).toContain(`- [${id}] `)
    expect(stored).toEqual({
      updates: ['update_of', listed.everybody],
      repeats: ['duplicate_of', listed.agent],
      contradicts: ['conflict_with', listed.workflow],
      'updates another': ['update_of', listed.repository],
      'is new': ['new', null],
      'is new, without an id': ['new', null],
    })
    expect(warnings).toEqual([])
  })

  test('the id counts as the same with the brackets the prompt prints around it, with backticks or with blanks', async () => {
    const id = await remember(db)
    const { stored, warnings } = await distill(() => [
      { title: 'brackets', action: 'update_of', referenceMemoryId: `[${id}]` },
      { title: 'backticks', action: 'update_of', referenceMemoryId: `\`${id}\`` },
      { title: 'blanks', action: 'update_of', referenceMemoryId: `  ${id}\n` },
      { title: 'all of it', action: 'update_of', referenceMemoryId: ` \`[${id}]\` ` },
    ])
    expect(stored).toEqual({
      brackets: ['update_of', id],
      backticks: ['update_of', id],
      blanks: ['update_of', id],
      'all of it': ['update_of', id],
    })
    expect(warnings).toEqual([])
  })

  test('any other id is not stored, and costs neither the candidate nor its action; the log says so once per candidate', async () => {
    const listed = await remember(db)
    const written: Record<string, unknown> = {
      'an id nobody has': ulid(),
      'the beginning of a listed id': listed.slice(0, 20),
      'a memory of another agent': await remember(db, { scopeType: 'agent', scopeId: 'agent-b' }),
      'a memory of a repository group': await remember(db, {
        scopeType: 'repo_group',
        scopeId: 'group-a',
      }),
      'an archived memory': await remember(db, { status: 'archived' }),
      'a waiting candidate': await remember(db, { status: 'candidate' }),
      'an empty text': ' ',
      'a number': 7,
      'a list with a listed id': [listed],
      'an object with a listed id': { id: listed },
      null: null,
      'nothing at all': undefined,
    }
    const { prompt, stored, warnings, jobId } = await distill(() =>
      Object.entries(written).map(([title, referenceMemoryId]) => ({
        title,
        action: 'conflict_with',
        referenceMemoryId,
      })),
    )
    expect(stored).toEqual(
      Object.fromEntries(Object.keys(written).map((title) => [title, ['conflict_with', null]])),
    )
    for (const id of Object.values(written))
      if (typeof id === 'string' && id.length === 26) expect(prompt).not.toContain(id)
    expect(warnings).toHaveLength(Object.keys(written).length)
    expect(warnings.every((line) => line.jobId === jobId)).toBeTrue()
  })

  test('what counts is the list the model saw, not the table as it is when the answer comes', async () => {
    const deletedMeanwhile = await remember(db)
    let approvedMeanwhile = ''
    const { stored } = await distill(async () => {
      const { memories } = tablesOf(db)
      await db.delete(memories).where(eq(memories.id, deletedMeanwhile))
      approvedMeanwhile = await remember(db)
      return [
        { title: 'of a deleted one', action: 'update_of', referenceMemoryId: deletedMeanwhile },
        { title: 'of a later one', action: 'update_of', referenceMemoryId: approvedMeanwhile },
      ]
    })
    // The table has no foreign key here: with one, the deleted memory would take the whole distillation down.
    expect(stored).toEqual({
      'of a deleted one': ['update_of', deletedMeanwhile],
      'of a later one': ['update_of', null],
    })
  })

  test('approving the candidate in place of the memory it names takes the old one out of the prompts', async () => {
    const old = await remember(db, { title: 'Deploy on Fridays' })
    const { ids, stored } = await distill(() => [
      { title: 'Never deploy on Fridays', action: 'conflict_with', referenceMemoryId: old },
    ])
    const candidate = ids['Never deploy on Fridays']!
    const reference = stored['Never deploy on Fridays']![1]!
    const workflowId = ulid()
    await workflowFixture(db, { id: workflowId, name: workflowId, definition: '{}' })
    const taskId = ulid()
    await taskFixture(db, {
      id: taskId,
      name: taskId,
      workflowId,
      workflowSnapshot: '{}',
      repoPath: '/tmp/rfc746',
      worktreePath: '/tmp/rfc746',
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'running',
      inputs: '{}',
      startedAt: NOW,
    })
    const injected = async () =>
      (
        await injectMemoryForRun({
          ...DEFAULT_INJECTION_LIMITS,
          store: sqliteMemoryInjectionStore(db),
          taskId,
          primaryAgent: { id: 'agent-a', name: 'agent-a', dependsOn: [] } as unknown as Agent,
          dependents: [],
          envelopeNonce: 'rfc746',
        })
      ).snapshot?.map(({ title }) => title)
    expect(await injected()).toEqual(['Deploy on Fridays'])

    await memoryCatalogOf(db).commands.promote(
      candidate,
      { action: 'approve_and_supersede', supersedeIds: [reference] },
      'a-manager',
    )
    expect(await injected()).toEqual(['Never deploy on Fridays'])
  })
})

describeEachProviderHttpApplication(
  'the reference over HTTP',
  {
    token: 'a'.repeat(64),
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-rfc746-memory-',
  },
  (scope) => {
    let db: PersistenceDb
    let call: <T>(
      method: string,
      path: string,
      body?: unknown,
    ) => Promise<{ status: number; json: T }>

    beforeEach(async () => {
      db = scope.harness.db
      const { app } = await scope.open()
      const manager = await createUser(db, {
        username: 'manager',
        displayName: 'Manager',
        role: 'admin',
        password: 'longEnoughPassword',
      })
      await agentFixture(db, { id: 'agent-a', name: 'agent-a', ownerUserId: manager.id })
      const { token } = await createSession({ db, userId: manager.id })
      call = async <T>(method: string, path: string, body?: unknown) => {
        const response = await app.fetch(
          new Request(`http://localhost${path}`, {
            method,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        )
        return { status: response.status, json: (await response.json()) as T }
      }
    })

    const candidateOf = (target: string, values: MemoryValues = {}) =>
      remember(db, {
        status: 'candidate',
        sourceKind: 'feedback',
        distillAction: 'update_of',
        referenceMemoryId: target,
        ...values,
      })
    const detail = async (id: string) =>
      (await call<{ memory: Memory; ancestors: MemorySummary[] }>('GET', `/api/memories/${id}`))
        .json

    test('one memory and the list with bodies name it; the short list stays as short as it was', async () => {
      const target = await remember(db)
      const candidate = await candidateOf(target)
      expect((await detail(candidate)).memory.referenceMemoryId).toBe(target)
      expect((await detail(target)).memory.referenceMemoryId).toBeNull()

      const list = async (query: string) =>
        (await call<{ items: Record<string, unknown>[] }>('GET', `/api/memories?${query}`)).json
          .items
      expect(await list('status=candidate&include=body')).toEqual([
        expect.objectContaining({ id: candidate, referenceMemoryId: target }),
      ])
      const [short] = await list('status=candidate')
      expect(short).toMatchObject({ id: candidate, distillAction: 'update_of' })
      expect(short).not.toHaveProperty('referenceMemoryId')
    })

    test('no request writes it', async () => {
      const target = await remember(db)
      const other = await remember(db)
      const written = { referenceMemoryId: other }

      const created = await call<{ memory: Memory }>('POST', '/api/memories', {
        scopeType: 'global',
        scopeId: null,
        title: 'by hand',
        bodyMd: 'body',
        ...written,
      })
      expect(created.status).toBe(201)
      expect((await detail(created.json.memory.id)).memory.referenceMemoryId).toBeNull()

      const candidate = await candidateOf(target)
      const edited = await call('PATCH', `/api/memories/${candidate}`, {
        title: 'edited',
        ...written,
      })
      expect(edited.status).toBe(200)
      expect((await detail(candidate)).memory).toMatchObject({
        title: 'edited',
        referenceMemoryId: target,
      })
      const approved = await call('POST', `/api/memories/${candidate}/promote`, {
        action: 'approve',
        ...written,
      })
      expect(approved.status).toBe(200)
      expect((await detail(candidate)).memory).toMatchObject({
        status: 'approved',
        referenceMemoryId: target,
      })
    })

    test('it stays whatever becomes of the candidate or of the memory it names, and is not taken for one that was replaced', async () => {
      const decide = (id: string, body: unknown) =>
        call('POST', `/api/memories/${id}/promote`, body)
      const changes: Record<
        string,
        (candidate: string, target: string) => Promise<{ status: number }>
      > = {
        'the candidate is rejected': (candidate) => decide(candidate, { action: 'reject' }),
        'the candidate is approved beside it': (candidate) =>
          decide(candidate, { action: 'approve' }),
        'the candidate is edited': (candidate) =>
          call('PATCH', `/api/memories/${candidate}`, { title: 'new words' }),
        'the candidate is moved': (candidate) =>
          call('POST', `/api/memories/${candidate}/move`, {
            expectedVersion: 1,
            scopeType: 'agent',
            scopeId: 'agent-a',
          }),
        'the other memory is archived': (_, target) =>
          call('POST', `/api/memories/${target}/archive`),
        'the other memory is replaced by a third': async (_, target) =>
          decide(await candidateOf(target), {
            action: 'approve_and_supersede',
            supersedeIds: [target],
          }),
        'the other memory is deleted': (_, target) =>
          call('DELETE', `/api/memories/${target}?confirm=true`),
      }
      for (const [change, make] of Object.entries(changes)) {
        const target = await remember(db)
        const candidate = await candidateOf(target)
        expect([change, (await make(candidate, target)).status]).toEqual([change, 200])
        const { memory, ancestors } = await detail(candidate)
        expect([change, memory.referenceMemoryId, memory.supersedesId, ancestors]).toEqual([
          change,
          target,
          null,
          [],
        ])
      }

      // Only a replacement makes the other memory an ancestor. When that one is deleted, the pointer goes and the reference stays.
      const target = await remember(db)
      const candidate = await candidateOf(target)
      await decide(candidate, { action: 'approve_and_supersede', supersedeIds: [target] })
      const replaced = await detail(candidate)
      expect(replaced.memory).toMatchObject({ referenceMemoryId: target, supersedesId: target })
      expect(replaced.ancestors.map(({ id }) => id)).toEqual([target])
      await call('DELETE', `/api/memories/${target}?confirm=true`)
      const left = await detail(candidate)
      expect(left.memory).toMatchObject({ referenceMemoryId: target, supersedesId: null })
      expect(left.ancestors).toEqual([])
    })

    test('the page of the distill job names it, and for a candidate from before says which memory it replaced', async () => {
      const { memoryDistillJobs } = tablesOf(db)
      const jobId = ulid()
      await insertOne(db, memoryDistillJobs, {
        id: jobId,
        debounceKey: jobId,
        sourceKind: 'feedback',
        sourceEventId: 'a-feedback',
        taskId: null,
        scopeResolvedJson: '{"agentIds":[],"workflowId":null,"repoId":null,"includeGlobal":true}',
        status: 'done',
        attempts: 0,
        nextRunAt: NOW,
        createdAt: NOW,
      })
      const target = await remember(db)
      const named = await candidateOf(target, { distillJobId: jobId })
      const before = { distillJobId: jobId, distillAction: 'update_of' as const }
      const replacing = await remember(db, { ...before, supersedesId: target })
      const unnamed = await remember(db, { ...before, status: 'candidate' })
      const { json } = await call<{ candidates: MemoryDistillCandidateSnapshot[] }>(
        'GET',
        `/api/memory-distill-jobs/${jobId}`,
      )
      expect(
        Object.fromEntries(json.candidates.map((row) => [row.memoryId, row.referenceMemoryId])),
      ).toEqual({ [named]: target, [replacing]: target, [unnamed]: null })
    })
  },
)
