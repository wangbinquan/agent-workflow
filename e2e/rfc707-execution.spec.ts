// RFC-707 AC-06. Each script writes a receipt outside the repository before
// returning its result. Reading two ports alone cannot establish two executions.
import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initGitRepo, repoRemoteUrl } from './command'
import { startDaemon, type DaemonHandle } from './harness'

type Workflow = { id: string; name: string; version: number }
type Run = { id: string; nodeId: string; status: string; childTaskId?: string | null }
type History = { runs: Run[]; outputs: { nodeRunId: string; port: string; value: string }[] }
type Task = { id: string; status: string; workflowVersion: number; errorMessage?: string }
type Receipt = { task: string; run: string; value: string }

test.describe.configure({ mode: 'parallel' })
test.setTimeout(180000)

function edge(from: string, to: string) {
  return {
    id: from + '-' + to,
    source: { nodeId: from, portName: 'stdout' },
    target: { nodeId: to, portName: 'value' },
  }
}
function definition(nodes: object[], edges: object[] = []) {
  return { $schema_version: 5, inputs: [], nodes, edges }
}
function done(h: History, node: string) {
  return h.runs.filter((r) => r.nodeId === node && r.status === 'done')
}
function output(h: History, run: string) {
  return h.outputs.find((o) => o.nodeRunId === run && o.port === 'stdout')?.value
}
function lines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean) : []
}

class Experiment {
  readonly root = mkdtempSync(join(tmpdir(), 'aw-707-exec-'))
  readonly repo = join(this.root, 'repo')
  private daemon?: DaemonHandle
  async start() {
    if (!existsSync(this.repo)) {
      mkdirSync(this.repo)
      writeFileSync(join(this.repo, 'README.md'), 'RFC-707\n')
      initGitRepo(this.repo)
    }
    this.daemon = await startDaemon({
      home: join(this.root, 'home'),
      configOverrides: { defaultNodeRetries: 0, sessionRestartBudget: 0, autoResumeOnBoot: false },
    })
  }
  async restart() {
    await this.daemon!.requestGracefulShutdown()
    this.daemon = undefined
    await this.start()
  }
  async close() {
    try {
      await this.daemon?.stop()
    } finally {
      rmSync(this.root, { recursive: true, force: true })
    }
  }
  async api<T>(
    path: string,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST',
    conflict?: string,
  ): Promise<T> {
    const d = this.daemon!
    const res = await fetch(d.baseUrl + '/api/' + path, {
      method,
      headers: { Authorization: 'Bearer ' + d.token, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (conflict) {
      expect(res.status, path).toBe(409)
      const error = (await res.json()) as T
      expect(error).toMatchObject({ code: conflict })
      return error
    }
    if (!res.ok) throw new Error(path + ' ' + res.status + ' ' + (await res.text()))
    return (await res.json()) as T
  }
  create(def: object) {
    return this.api<Workflow>('workflows', {
      name: 'wf-' + randomUUID().slice(0, 8),
      description: 'RFC-707',
      definition: def,
    })
  }
  async edit(w: Workflow, def: object) {
    await this.api(
      'workflows/' + w.id,
      {
        expectedVersion: w.version,
        clientMutationId: '0' + randomUUID().replaceAll('-', '').slice(0, 25).toUpperCase(),
        snapshot: { name: w.name, description: 'RFC-707', definition: def },
      },
      'PUT',
    )
    const updated = await this.api<Workflow>('workflows/' + w.id)
    expect(updated.version).toBe(w.version + 1)
    return updated
  }
  async launch(w: Workflow, inputs: Record<string, string> = {}) {
    const task = await this.api<Task>('tasks', {
      workflowId: w.id,
      name: w.name + '-run',
      repoUrl: repoRemoteUrl(this.repo),
      ref: 'main',
      inputs,
    })
    return task.id
  }
  history(id: string) {
    return this.api<History>('tasks/' + id + '/node-runs')
  }
  async settled(id: string, status = 'done') {
    let row: Task
    await expect
      .poll(
        async () => {
          row = await this.api<Task>('tasks/' + id)
          return ['done', 'failed', 'canceled'].includes(row.status)
        },
        { timeout: 60000 },
      )
      .toBe(true)
    expect(row!).toMatchObject({ id, status })
    return this.history(id)
  }
  retry(id: string, run: string, cascade?: boolean, conflict?: string) {
    return this.api(
      'tasks/' +
        id +
        '/nodes/' +
        run +
        '/retry' +
        (cascade === undefined ? '' : '?cascade=' + cascade),
      {},
      'POST',
      conflict,
    )
  }
  sync(id: string, version: number, conflict?: string) {
    return this.api(
      'tasks/' + id + '/sync-workflow',
      { expectedVersion: version },
      'POST',
      conflict,
    )
  }
  receipts(node: string, task: string): Receipt[] {
    return lines(join(this.root, 'runs-' + node + '.jsonl'))
      .map((s) => JSON.parse(s) as Receipt)
      .filter((r) => r.task === task)
  }
  script(id: string, expression: string, extra = '', readonly = true) {
    const script = [
      "import fs from 'node:fs'",
      'const task=process.env.AW_TASK_ID,run=process.env.AW_NODE_RUN_ID',
      'const value=' + expression,
      'fs.appendFileSync(' +
        JSON.stringify(join(this.root, 'runs-')) +
        "+process.env.AW_NODE_ID+'.jsonl',JSON.stringify({task,run,value})+'\\n')",
      extra,
      'process.stdout.write(value)',
    ].join('\n')
    return { kind: 'script', language: 'node', id, script, readonly }
  }
  executions(task: string, h: History, node: string) {
    const receipts = this.receipts(node, task)
    expect(new Set(receipts.map((r) => r.run)).size).toBe(receipts.length)
    for (const r of receipts) {
      expect(h.runs.find((run) => run.id === r.run)).toMatchObject({ nodeId: node })
    }
    return receipts
  }
}
async function experiment(body: (e: Experiment) => Promise<void>) {
  const e = new Experiment()
  try {
    await e.start()
    await body(e)
  } finally {
    await e.close()
  }
}
const port = 'process.env.AW_PORT_VALUE'
async function observe(label: string, record: object) {
  console.log('RFC707', label, JSON.stringify(record))
  await test.info().attach(label, { body: JSON.stringify(record), contentType: 'application/json' })
}

for (const connected of [false, true]) {
  for (const target of ['A', 'B']) {
    test('RFC-707 G1 retry ' + target + (connected ? ' connected' : ' independent'), () =>
      experiment(async (e) => {
        const input = { id: 'independent', kind: 'input', inputKey: 'solo' }
        const wf = await e.create({
          ...definition(
            [
              ...(connected ? [] : [input]),
              e.script('A', "'fixed'"),
              e.script('B', port + "+'-B'"),
              e.script('C', connected ? port + "+'-C'" : port),
              e.script('D', port + "+'-D'"),
            ],
            [
              edge('A', 'B'),
              edge('B', 'D'),
              connected
                ? edge('A', 'C')
                : {
                    ...edge('independent', 'C'),
                    source: { nodeId: 'independent', portName: 'solo' },
                  },
            ],
          ),
          inputs: connected
            ? []
            : [{ kind: 'text', key: 'solo', label: 'Independent C', required: true }],
        })
        for (const cascade of [undefined, true, false]) {
          const id = await e.launch(wf, connected ? {} : { solo: 'solo' })
          const initial = await e.settled(id)
          const nodes = ['A', 'B', 'C', 'D']
          for (const node of nodes) expect(e.executions(id, initial, node)).toHaveLength(1)
          await e.retry(id, done(initial, target)[0]!.id, cascade)
          const after = await e.settled(id)
          const counts = nodes.map((node) => e.executions(id, after, node).length)
          const expected = target === 'B' ? [1, 2, 1, 2] : [2, 2, connected ? 2 : 1, 2]
          await observe('cascade-' + String(cascade), { id, counts, outputs: after.outputs })
          if (cascade !== false) expect(counts).toEqual(expected)
          // false does not promise how the scheduler will treat stale consumers.
          expect(e.receipts(target, id)).toHaveLength(2)
          for (const [i, node] of nodes.entries()) {
            if (expected[i] === 1) expect(counts[i]).toBe(1)
            const receipts = e.receipts(node, id)
            for (const receipt of receipts) expect(output(after, receipt.run)).toBe(receipt.value)
          }
          expect(e.receipts('C', id).at(-1)!.value).toBe(connected ? 'fixed-C' : 'solo')
          expect(e.receipts('D', id).at(-1)!.value).toBe('fixed-B-D')
        }
      }),
    )
  }
}

for (const status of ['done', 'failed']) {
  test('RFC-707 G2 sync ' + status, () =>
    experiment(async (e) => {
      for (const change of ['body', 'identity', 'append', 'report']) {
        // Fail only once per task, without editing the script to make a retry pass.
        const failOnce =
          status === 'failed'
            ? 'const marker=' +
              JSON.stringify(join(e.root, 'failed-')) +
              '+task; if(!fs.existsSync(marker)){fs.writeFileSync(marker,run);process.exit(7)}'
            : ''
        const graph = (edited: boolean) => {
          const producer = edited && change === 'identity' ? 'replacement' : 'producer'
          const report = edited && change === 'report' ? 'newReport' : 'report'
          const next = edited && change === 'append'
          const value = edited && change === 'body' ? "'B'" : "'A'"
          return definition(
            [
              e.script(producer, value, failOnce),
              e.script(report, port),
              ...(next ? [e.script('extra', port + "+'-next'")] : []),
            ],
            [edge(producer, report), ...(next ? [edge(report, 'extra')] : [])],
          )
        }
        const wf = await e.create(graph(false))
        const id = await e.launch(wf)
        const initial = await e.settled(id, status)
        const original = e.executions(id, initial, 'producer')
        expect(original).toHaveLength(1)
        const originalReport = e.executions(id, initial, 'report')
        expect(originalReport).toHaveLength(status === 'done' ? 1 : 0)
        const updated = await e.edit(wf, graph(true))
        await e.sync(id, wf.version, 'workflow-sync-preview-stale')
        expect(await e.api('tasks/' + id)).toMatchObject({ status, workflowVersion: wf.version })
        expect(e.receipts('producer', id)).toEqual(original)
        expect(e.receipts('report', id)).toEqual(originalReport)
        expect((await e.history(id)).runs.map((r) => [r.id, r.status])).toEqual(
          initial.runs.map((r) => [r.id, r.status]),
        )
        await e.sync(id, updated.version)
        const synced = await e.settled(id)
        expect(await e.api('tasks/' + id)).toMatchObject({ workflowVersion: updated.version })
        await e.sync(id, updated.version, 'workflow-sync-noop')
        const current = change === 'identity' ? 'replacement' : 'producer'
        const report = change === 'report' ? 'newReport' : 'report'
        expect(done(synced, current).length).toBeGreaterThan(0)
        expect(done(synced, report).length).toBeGreaterThan(0)
        if (change === 'append')
          expect(e.executions(id, synced, 'extra').map((r) => r.value)).toEqual(['A-next'])
        if (change === 'identity')
          expect(e.executions(id, synced, current).map((r) => r.value)).toEqual(['A'])
        if (status === 'failed' && change === 'body')
          expect(e.receipts(current, id).at(-1)!.value).toBe('B')
        const count = e.executions(id, synced, current).length
        const beforeReports = e.executions(id, synced, report)
        // RFC-109 AC-2. Completed nodes that remain fresh keep their original runs.
        if (status === 'done' && change !== 'identity') {
          expect(e.receipts(current, id)).toEqual(original)
          expect(output(synced, original[0]!.run)).toBe('A')
          if (change !== 'report') {
            expect(beforeReports).toEqual(originalReport)
            expect(output(synced, originalReport[0]!.run)).toBe('A')
          }
        }
        if (status === 'failed') {
          expect(count).toBe(change === 'identity' ? 1 : 2)
          expect(beforeReports).toHaveLength(1)
        }
        if (change === 'report') expect(beforeReports.map((r) => r.value)).toEqual(['A'])
        expect(output(synced, beforeReports.at(-1)!.run)).toBe(beforeReports.at(-1)!.value)
        expect(synced.runs.some((r) => r.id === original[0]!.run)).toBe(true)
        await observe(change + '-sync', {
          id,
          original,
          producer: e.receipts(current, id),
          report: e.receipts(report, id),
          outputs: synced.outputs,
        })
        await e.retry(id, done(synced, current).at(-1)!.id, true)
        const retried = await e.settled(id)
        const value = change === 'body' ? 'B' : 'A'
        const receipts = e.executions(id, retried, current)
        expect(receipts).toHaveLength(count + 1)
        expect(output(retried, receipts.at(-1)!.run)).toBe(value)
        const reports = e.executions(id, retried, report)
        expect(reports).toHaveLength(beforeReports.length + 1)
        expect(output(retried, reports.at(-1)!.run)).toBe(value)
      }
    }),
  )
}

test('RFC-707 G2 change producer then report', () =>
  experiment(async (e) => {
    const graph = (id: string, value: string, report: string) =>
      definition([e.script(id, JSON.stringify(value)), e.script(report, port)], [edge(id, report)])
    let w = await e.create(graph('first', 'A', 'oldReport'))
    const id = await e.launch(w)
    await e.settled(id)
    for (const report of ['oldReport', 'freshReport']) {
      w = await e.edit(w, graph('second', 'B', report))
      await e.sync(id, w.version)
      const h = await e.settled(id)
      expect(e.executions(id, h, 'first').map((r) => r.value)).toEqual(['A'])
      expect(e.executions(id, h, 'second').map((r) => r.value)).toEqual(['B'])
      const receipts = e.executions(id, h, report)
      await observe(report, { id, receipts, outputs: h.outputs })
      expect(output(h, receipts.at(-1)!.run)).toBe(receipts.at(-1)!.value)
      if (report === 'freshReport') expect(receipts.map((r) => r.value)).toEqual(['B'])
    }
  }))

test('RFC-707 G3 retry a frozen call after restart', () =>
  experiment(async (e) => {
    const leaf = (v: string) => definition([e.script('leaf', JSON.stringify(v))])
    const child = await e.create(leaf('ONE'))
    const parent = await e.create(
      definition([
        { id: 'call', kind: 'call-workflow', workflowName: child.name, workflowId: child.id },
      ]),
    )
    const direct = await e.launch(child)
    const initial = await e.settled(direct)
    const oldParent = await e.launch(parent)
    const prior = await e.settled(oldParent)
    const oldCall = done(prior, 'call')[0]!
    const oldChild = oldCall.childTaskId!
    const first = await e.settled(oldChild)
    const oldRun = done(first, 'leaf')[0]!.id
    expect(output(first, oldRun)).toBe('ONE')
    const updated = await e.edit(child, leaf('TWO'))
    await e.restart()
    await e.retry(direct, done(initial, 'leaf')[0]!.id)
    const retriedDirect = await e.settled(direct)
    const directReceipts = e.executions(direct, retriedDirect, 'leaf')
    expect(directReceipts).toHaveLength(2)
    const directVersion = (await e.api<Task>('tasks/' + direct)).workflowVersion
    const values = new Map([
      [child.version, 'ONE'],
      [updated.version, 'TWO'],
    ])
    expect(directReceipts[0]).toMatchObject({ run: done(initial, 'leaf')[0]!.id, value: 'ONE' })
    for (const receipt of directReceipts)
      expect(output(retriedDirect, receipt.run)).toBe(receipt.value)
    expect(directReceipts[1]!.value).toBe(values.get(directVersion))
    await e.retry(oldChild, oldRun, undefined, 'call-row-finalized')
    expect(e.receipts('leaf', oldChild)).toHaveLength(1)
    await e.retry(oldParent, oldCall.id)
    const retried = await e.settled(oldParent)
    expect(retried.runs.find((r) => r.id === oldCall.id)).toMatchObject({ childTaskId: oldChild })
    const nextCall = done(retried, 'call').filter((r) => r.id !== oldCall.id)
    expect(nextCall).toHaveLength(1)
    const fresh = await e.settled(await e.launch(parent))
    const children = [oldChild, nextCall[0]!.childTaskId!, done(fresh, 'call')[0]!.childTaskId!]
    expect(new Set(children).size).toBe(3)
    const versions = []
    for (const task of children) {
      expect(task).toBeTruthy()
      const h = await e.settled(task)
      const receipts = e.executions(task, h, 'leaf')
      expect(receipts).toHaveLength(1)
      expect(output(h, receipts[0]!.run)).toBe(receipts[0]!.value)
      const version = (await e.api<Task>('tasks/' + task)).workflowVersion
      expect(receipts[0]!.value).toBe(values.get(version))
      versions.push({ task, version, value: receipts[0]!.value })
    }
    await observe('versions', {
      direct: directReceipts,
      directVersion,
      versions,
      oldParent,
      oldCall: oldCall.id,
    })
    expect(versions[0]).toMatchObject({ version: child.version, value: 'ONE' })
    expect(output(await e.history(oldChild), oldRun)).toBe('ONE')
    expect(versions[2]).toMatchObject({ version: updated.version, value: 'TWO' })
  }))

for (const cut of ['before', 'after']) {
  for (const dedup of [false, true]) {
    test('RFC-707 G4 ' + cut + (dedup ? ' keyed' : ' append'), () =>
      experiment(async (e) => {
        const key = 'order-' + randomUUID()
        const inbox = join(e.root, key)
        const reached = join(e.root, 'reached')
        // Stop the first invocation exactly at the receiver boundary. The marker is
        // external to rollback. Only this local receiver knows the business key.
        const pause =
          'if(!fs.existsSync(' +
          JSON.stringify(reached) +
          ')){fs.writeFileSync(' +
          JSON.stringify(reached + '.tmp') +
          ',run);fs.renameSync(' +
          JSON.stringify(reached + '.tmp') +
          ',' +
          JSON.stringify(reached) +
          ');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,120000);process.exit(8)}'
        const send = 'fs.appendFileSync(' + JSON.stringify(inbox) + ",value+'\\n')"
        const script = e.script(
          'deliver',
          JSON.stringify(key),
          [
            "fs.appendFileSync('delivery.txt',value+'\\n')",
            cut === 'before' ? pause : '',
            dedup ? 'if(!fs.existsSync(' + JSON.stringify(inbox) + '))' + send : send,
            cut === 'after' ? pause : '',
          ].join('\n'),
          false,
        )
        const id = await e.launch(await e.create(definition([script])))
        await expect.poll(() => existsSync(reached), { timeout: 60000 }).toBe(true)
        expect(e.receipts('deliver', id).map((r) => r.run)).toEqual([readFileSync(reached, 'utf8')])
        expect(lines(inbox)).toEqual(cut === 'before' ? [] : [key])
        await e.restart()
        expect(await e.api('tasks/' + id)).toMatchObject({ id, status: 'interrupted' })
        await e.api('tasks/' + id + '/resume', {})
        const history = await e.settled(id)
        const receipts = e.executions(id, history, 'deliver')
        expect(receipts).toHaveLength(2)
        expect(output(history, receipts[1]!.run)).toBe(key)
        const local = await e.api<{ content: string }>(
          'tasks/' + id + '/worktree-file?path=delivery.txt',
        )
        const deliveries = lines(inbox)
        await observe('receiver', { id, receipts, local, deliveries })
        expect(local.content).toBe(key + '\n')
        if (dedup || cut === 'before') expect(deliveries).toEqual([key])
        else {
          expect(deliveries.length).toBeGreaterThanOrEqual(1)
          expect(deliveries.length).toBeLessThanOrEqual(receipts.length)
          expect(deliveries.every((value) => value === key)).toBe(true)
        }
      }),
    )
  }
}
