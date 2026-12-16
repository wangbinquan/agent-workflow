// RFC-707 AC-02. A committed room confirmation belongs to the request until
// restart. Observe the real stub's invocations independently of run history.
import { test, expect } from '@playwright/test'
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
  const rows = querySqlite<{ status: string; state: string; gate: string; dw: string | null }>(
    liveSqlitePath(d.home),
    roomContinuationSnapshotSql(),
    [id, ref],
  )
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

async function scenario(mode: Mode, policy: 'manual' | 'automatic' | 'online') {
  const dir = mkdtempSync(join(tmpdir(), 'aw-707-'))
  const home = join(dir, 'home')
  const graph = mode === 'dynamicWorkflow'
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
              AW_E2E_ROOM_FIRST_WAKE: policy === 'online' ? 'throw' : 'freeze',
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
    if (policy === 'online') {
      expect((await response).status).toBe(200)
      const file = join(dir, 'cycles.jsonl')
      const cycles = () =>
        existsSync(file)
          ? readFileSync(file, 'utf8')
              .trim()
              .split('\n')
              .filter(Boolean)
              .map((line) => JSON.parse(line) as unknown)
          : []
      try {
        await expect.poll(() => cycles().length, { timeout: 30000 }).toBeGreaterThanOrEqual(4)
      } finally {
        const observation = {
          mode,
          id,
          ref,
          cycles: cycles(),
          last: committed(daemon, id, ref),
          status: await taskStatus(daemon, id),
          newCalls: invocations(dir).slice(calls.length),
        }
        console.log('RFC707 first wake observation', JSON.stringify(observation))
        await test.info().attach('first-wake.json', {
          body: JSON.stringify(observation),
          contentType: 'application/json',
        })
      }
      // Diagnostic only. A completed observation is not a successful recovery.
      return
    }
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
  test('RFC-707 observe first wake failure ' + mode, () => scenario(mode, 'online'))
}
