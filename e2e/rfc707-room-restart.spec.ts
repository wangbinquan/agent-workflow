// RFC-707 AC-02. A committed room confirmation belongs to the request until
// restart. Observe the real stub's invocations independently of run history.
import { test, expect, type Page } from '@playwright/test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seedShowcase, SHOWCASE_TASKS } from '../examples/workgroups/showcase/seed'
import { roomContinuationSnapshotSql } from './fixtures/model'
import { querySqlite } from './command'
import { startDaemon, type DaemonHandle } from './harness'
import { liveSqlitePath } from './storage'
import {
  observeInterruptedRequest,
  waitForDecisionCommitBarrier,
  waitForTaskStatus,
  taskStatus,
} from './helpers/humanGateRestart'

const modes = ['freeCollab', 'leaderWorker', 'dynamicWorkflow'] as const
type Mode = (typeof modes)[number]
type Run = { id: string; nodeId: string; status: string; rerunCause: string | null }
type History = { runs: Run[]; outputs: { nodeRunId: string; port: string; value: string }[] }
type Room = {
  taskId: string
  taskStatus: string
  gate: { awaitingConfirmation: boolean }
  assignments: { id: string; status: string }[]
  dw: null | { phase: string; rejectRounds: number; generatedDef: { nodes: { id: string }[] } }
}

test.describe.configure({ mode: 'parallel' })
test.setTimeout(150_000)

function request(daemon: DaemonHandle, path: string, body?: unknown) {
  return fetch(daemon.baseUrl + '/api/' + path, {
    headers: { Authorization: 'Bearer ' + daemon.token, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  })
}
async function json<T>(
  daemon: DaemonHandle,
  path: string,
  body?: unknown,
  status = 200,
): Promise<T> {
  const response = await request(daemon, path, body)
  if (response.status !== status)
    throw new Error(path + ' ' + response.status + ' ' + (await response.text()))
  return (await response.json()) as T
}

async function prepare(d: DaemonHandle, mode: Mode) {
  const seed = await seedShowcase({ baseUrl: d.baseUrl, token: d.token, runtime: 'opencode' })
  const group = seed.workgroups[mode]
  const { name, goal } = SHOWCASE_TASKS[mode]
  const { id } = await json<{ id: string }>(
    d,
    'workgroups/' + group.id + '/tasks',
    {
      name,
      goal,
      scratch: true,
      expectedWorkgroupId: group.id,
      expectedWorkgroupVersion: group.version,
    },
    201,
  )
  const base = 'workgroup-tasks/' + id
  const room = () => json<Room>(d, base + '/room')
  if (mode === 'leaderWorker') {
    await waitForTaskStatus(d, id, 'awaiting_human')
    const [clarify] = await json<{ intermediaryNodeRunId: string; iteration: number }[]>(
      d,
      'clarify?status=awaiting_human&taskId=' + id,
    )
    await json(d, 'clarify/' + clarify!.intermediaryNodeRunId + '/answers', {
      answers: [
        {
          questionId: 'q-release-strategy',
          selectedOptionIndices: [0],
          selectedOptionLabels: ['blue-green'],
          customText: '',
        },
      ],
      directive: 'stop',
      ifMatchIteration: clarify!.iteration,
    })
  }
  await waitForTaskStatus(d, id, 'awaiting_review')
  const graph = mode === 'dynamicWorkflow'
  const path = base + (graph ? '/dw-confirm' : '/confirm')
  if (graph) {
    expect((await room()).dw?.generatedDef.nodes.map((n) => n.id)).toEqual(['dw_initial'])
    await json(d, path, { decision: 'reject', comment: 'REGENERATE_WITH_REVIEWER' })
    await expect
      .poll(async () => (await room()).dw?.phase, { timeout: 60000 })
      .toBe('awaiting_confirm')
    // The product stores the phase first and parks the task a little later; the
    // phase alone does not mean the task has stopped for the confirmation.
    await waitForTaskStatus(d, id, 'awaiting_review')
  }
  const ready = await room()
  expect(ready.taskId).toBe(id)
  expect(ready.taskStatus).toBe('awaiting_review')
  if (graph) {
    expect(ready.dw?.rejectRounds).toBe(1)
    expect(ready.dw?.generatedDef.nodes.map((n) => n.id)).toEqual(['dw_source', 'dw_review'])
  } else {
    expect(ready.gate.awaitingConfirmation).toBe(true)
    expect(ready.assignments).toHaveLength(3)
    expect(ready.assignments.every((a) => a.status === 'done')).toBe(true)
  }
  return { id, base, path, ready }
}

function committed(d: DaemonHandle, id: string, ref: string) {
  const rows = querySqlite<{
    status: string
    state: string
    claimedAt: number | null
    completedAt: number | null
    failure: string | null
    gate: string
    dw: string | null
  }>(liveSqlitePath(d.home), roomContinuationSnapshotSql(), [id, ref])
  expect(rows).toHaveLength(1)
  return rows[0]!
}

function invocations(dir: string) {
  return readFileSync(join(dir, 'prompts.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => (JSON.parse(line) as { agent: string }).agent)
}
const completed = (history: History) =>
  history.runs
    .filter((r) => r.status === 'done' && !['wg-gate', 'dw-gate'].includes(r.rerunCause ?? ''))
    .map((r) => r.id)
    .sort()

type Policy = 'manual' | 'automatic' | 'throw' | 'late' | 'exhaust'

async function recoverInBrowser(page: Page, daemon: DaemonHandle, id: string, graph: boolean) {
  await page.addInitScript(
    ([baseUrl, token]) => {
      window.localStorage.setItem('agent-workflow.baseUrl', baseUrl)
      window.localStorage.setItem('agent-workflow.token', token)
      window.localStorage.setItem('aw-language', 'en-US')
    },
    [daemon.baseUrl, daemon.token] as const,
  )
  const tab = graph ? 'dw-orchestration' : 'chatroom'
  await page.goto(daemon.baseUrl + '/tasks/' + id + '?tab=' + tab)
  const hint = page.getByTestId('room-wake-interrupted')
  await expect(hint).toContainText('No further confirmation is needed.', { timeout: 15000 })
  const resume = page.getByRole('button', { name: 'Resume task', exact: true })
  if (graph) {
    await expect(hint).toContainText('Resume task')
    await resume.click()
  } else {
    await expect(hint).toContainText('without @mentions')
    await expect(resume).toHaveCount(0)
    await page.getByTestId('workgroup-room-input').fill('Please publish the approved results.')
    await page.getByTestId('workgroup-room-send').click()
  }
  await expect(hint).toHaveCount(0, { timeout: 30000 })
}

async function scenario(mode: Mode, policy: Policy, page?: Page) {
  const dir = mkdtempSync(join(tmpdir(), 'aw-707-'))
  const home = join(dir, 'home')
  const graph = mode === 'dynamicWorkflow'
  const reboot = policy === 'manual' || policy === 'automatic'
  const boot = (first: boolean) =>
    startDaemon({
      home,
      stubMode: 'workgroup-matrix',
      configOverrides: {
        // The distiller invokes the same stub after a task finishes. Keep the
        // invocation log exclusive to the workgroup on both daemon starts.
        memoryDistillerEnabled: false,
        autoResumeOnBoot: policy === 'automatic',
        defaultNodeRetries: 1,
        sessionRestartBudget: 0,
        maxConcurrentNodes: 10,
        multiProcessSubprocessConcurrency: 10,
      },
      extraEnv: {
        WORKGROUP_MATRIX_STATE_DIR: dir,
        ...(first
          ? {
              AW_E2E_ROOM_BARRIER_DIR: dir,
              AW_E2E_ROOM_FIRST_WAKE: reboot ? 'freeze' : policy,
            }
          : {}),
      },
    })
  let daemon: DaemonHandle | undefined
  try {
    daemon = await boot(true)
    const { id, base, path, ready } = await prepare(daemon, mode)
    const historyPath = 'tasks/' + id + '/node-runs'
    const before = await json<History>(daemon, historyPath)
    const calls = invocations(dir)
    expect(calls.length).toBeGreaterThan(0)
    expect(completed(before).length).toBeGreaterThan(0)
    writeFileSync(join(dir, 'arm'), id)
    const response = request(daemon, path, { decision: 'approve' })
    const interrupted = observeInterruptedRequest(response)
    const marker = await waitForDecisionCommitBarrier(dir, 'room', 60000)
    expect(marker.taskId).toBe(id)
    const ref = marker.operationId
    if (!reboot) {
      const live = daemon
      const snapshot = () => committed(live, id, ref)
      // Time from the pre-wake barrier, including any delay in the HTTP reply.
      // No further user operation is allowed before the claim or interruption.
      let visibleAt: number
      try {
        await expect
          .poll(() => snapshot().state, { intervals: [100], timeout: 15000 })
          .not.toBe('pending')
        visibleAt = Date.now()
        // The timestamps in the intent are assigned before commit. Also bound
        // when a separate connection can actually see the result.
        expect(visibleAt - marker.committedAt).toBeLessThanOrEqual(10_000)
      } finally {
        if (policy === 'late') writeFileSync(join(dir, 'release'), ref)
      }
      expect((await response).status).toBe(200)
      if (policy === 'late') expect(readFileSync(join(dir, 'late-returned'), 'utf8')).toBe(ref)
      const observed = snapshot()
      const at = policy === 'exhaust' ? observed.completedAt : observed.claimedAt
      expect(at).not.toBeNull()
      const elapsed = at! - marker.committedAt
      expect(elapsed).toBeGreaterThanOrEqual(0)
      expect(elapsed).toBeLessThanOrEqual(10_000)
      const attempts = readFileSync(join(dir, 'wakes.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { taskId: string; continuationRef: string })
      expect(attempts).toEqual(
        Array.from({ length: policy === 'exhaust' ? 4 : 2 }, () => ({
          taskId: id,
          continuationRef: ref,
        })),
      )
      const observation = {
        mode,
        policy,
        id,
        ref,
        elapsed,
        visibleMs: visibleAt - marker.committedAt,
        attempts,
        state: observed.state,
      }
      console.log('RFC708 room wake', JSON.stringify(observation))
      await test.info().attach('first-wake.json', {
        body: JSON.stringify(observation),
        contentType: 'application/json',
      })
      if (policy === 'exhaust') {
        expect(observed).toMatchObject({
          state: 'failed',
          status: 'interrupted',
          claimedAt: null,
          failure: 'room-wake-exhausted',
        })
        expect(invocations(dir)).toEqual(calls)
        if (!page) throw new Error('browser required for manual recovery')
        await recoverInBrowser(page, live, id, graph)
      } else {
        expect(['claimed', 'completed']).toContain(observed.state)
        expect(observed.failure).toBeNull()
        await expect.poll(() => snapshot().state, { timeout: 60000 }).toBe('completed')
      }
      if (policy === 'throw') {
        // Retain RFC-707's independent observation of the human-gate worker.
        const file = join(dir, 'cycles.jsonl')
        const cycles = () =>
          existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []
        await expect.poll(() => cycles().length, { timeout: 30000 }).toBeGreaterThanOrEqual(4)
        for (const line of cycles()) expect(line).not.toContain(ref)
      }
    } else {
      // Only the crash fixture freezes execution. A live daemon may already have
      // resumed by the time the observer opens its connection.
      try {
        const row = committed(daemon, id, ref)
        expect(row).toMatchObject({ state: 'pending', status: 'pending' })
        if (graph)
          expect(JSON.parse(row.dw!)).toMatchObject({
            phase: 'executing',
            rejectRounds: 1,
            generatedDef: ready.dw!.generatedDef,
          })
        else expect(row.gate).toBe('approved')
      } finally {
        await daemon.killChild('SIGKILL')
        daemon = undefined
      }
      expect(await interrupted).toBe('error')
      daemon = await boot(false)
      expect(committed(daemon, id, ref).state).toBe('failed')
      if (policy === 'manual') {
        await waitForTaskStatus(daemon, id, 'interrupted')
        const resume = await request(daemon, 'tasks/' + id + '/resume', {})
        if (graph) expect(resume.status).toBe(200)
        else {
          expect(resume.status).toBe(403)
          expect(await resume.json()).toMatchObject({ code: 'builtin-readonly' })
          expect(await taskStatus(daemon, id)).toBe('interrupted')
          await json(
            daemon,
            base + '/messages',
            { body: 'Please publish the approved results for this release.' },
            201,
          )
        }
      }
    }
    await waitForTaskStatus(daemon, id, 'done')
    const final = await json<Room>(daemon, base + '/room')
    expect(final).toMatchObject({ taskId: id, taskStatus: 'done' })
    const after = await json<History>(daemon, historyPath)
    const audit = await json<{ events: { kind: string; taskId: string }[] }>(
      daemon,
      'tasks/' + id + '/recovery-events',
    )
    expect(audit.events.filter((e) => e.kind === 'auto-resume').map((e) => e.taskId)).toEqual(
      policy === 'automatic' ? [id] : [],
    )
    const holders = before.runs.filter((r) => r.status === 'awaiting_review').map((r) => r.id)
    expect(holders).toHaveLength(1)
    expect(after.runs.find((r) => r.id === holders[0])?.status).toBe('done')
    const allCalls = invocations(dir)
    if (!graph) {
      expect(committed(daemon, id, ref).gate).toBe('approved')
      expect(final.assignments.map((a) => [a.id, a.status]).sort()).toEqual(
        ready.assignments.map((a) => [a.id, a.status]).sort(),
      )
      expect(completed(after)).toEqual(completed(before))
      expect(allCalls).toEqual(calls)
    } else {
      expect(allCalls).toEqual([...calls, 'showcase-dw-source', 'showcase-dw-reviewer'])
      expect(after.runs.filter((r) => r.nodeId === 'dw_initial')).toHaveLength(0)
      const targets = after.runs.filter((r) => ['dw_source', 'dw_review'].includes(r.nodeId))
      expect(targets.map((r) => r.nodeId).sort()).toEqual(['dw_review', 'dw_source'])
      expect(targets.every((r) => r.status === 'done')).toBe(true)
      expect(completed(after)).toEqual([...completed(before), ...targets.map((r) => r.id)].sort())
      expect(
        after.outputs
          .filter(
            (o) =>
              o.nodeRunId === targets.find((r) => r.nodeId === 'dw_review')!.id &&
              o.port === 'report',
          )
          .map((o) => o.value),
      ).toEqual(['dynamic reviewer complete'])
      for (const [name, content] of [
        ['source', 'dynamic source produced\n'],
        ['review', 'dynamic review passed\n'],
      ]) {
        expect(
          await json(
            daemon,
            'tasks/' + id + '/worktree-file?path=showcase/dynamic-' + name + '.txt',
          ),
        ).toMatchObject({ content })
      }
    }
  } finally {
    if (daemon) await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}

for (const mode of modes) {
  for (const policy of ['manual', 'automatic'] as const)
    test('RFC-707 restart ' + mode + ' ' + policy, () => scenario(mode, policy))
  test('RFC-707 observe first wake failure ' + mode, () => scenario(mode, 'throw'))
  test('RFC-708 late first wake ' + mode, () => scenario(mode, 'late'))
  test('RFC-708 exhausted wakes ' + mode, ({ page }) => scenario(mode, 'exhaust', page))
}
