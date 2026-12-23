// RFC-712 (design §2.3; design gate M03, nit 3) — an MCP tool execution runs inside the application's work admission
// with its audit row: the tool answers only after the audit has landed (so a provider switch's drain, which counts
// the execution, waits for the audit too), an audit that fails to write is logged and never turns a completed call into
// a failed answer, and a call refused by a closed admission runs nothing and audits nothing. Before RFC-712 the audit
// was a detached `void` that could land after the freeze; only a source guard caught a regression back to it.
import { describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { buildMcpServer, type McpToolCallAuditRecord } from '@/platform/mcp/server'
import type { McpToolContext, McpToolSurface } from '@/platform/mcp/tools'
import { watchUntilSettled } from '@/platform/mcp/watch'
import { workInFlight } from './helpers/applicationWorkFixture'

type Tool = McpToolSurface['tools'][number]
type Execution = Parameters<typeof buildMcpServer>[3]

/**
 * A writing tool's stand-in. `buildMcpServer` reads the name, title, description, input schema, handler, audit
 * identity, `longPoll`, binding and operations; a handler that calls no operation needs no real binding, so the
 * remaining required members are deliberately absent.
 */
function probeTool(handler: () => Promise<unknown>): Tool {
  return {
    name: 'probe_write',
    title: 'Probe write',
    description: 'Stands in for a tool that writes.',
    permissions: [],
    inputSchema: {},
    handler,
    operations: {},
    binding: { kind: 'composite', toolName: 'probe_write', operations: [] },
  } as unknown as Tool
}

async function connected(tool: Tool, execution: Execution) {
  const surface = {
    tools: [tool],
    kinds: [],
    toolsFor: () => [tool],
  } as unknown as McpToolSurface
  const server = buildMcpServer(
    surface,
    {} as Parameters<typeof buildMcpServer>[1],
    (async () => {
      throw new Error('rfc712: the probe tool calls no operation')
    }) as unknown as Parameters<typeof buildMcpServer>[2],
    execution,
  )
  const client = new Client({ name: 'rfc712-mcp-test', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  return {
    call: () => client.callTool({ name: tool.name, arguments: {} }),
    async close() {
      await client.close()
      await server.close()
    },
  }
}

/** `'pending'` when the promise is still unsettled after the event loop drained several times. */
async function stateOf(promise: Promise<unknown>): Promise<'pending' | 'settled'> {
  let settled = false
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  )
  for (let turn = 0; turn < 25; turn += 1) await Bun.sleep(2)
  return settled ? 'settled' : 'pending'
}

const textOf = (result: Awaited<ReturnType<Client['callTool']>>): string =>
  (result.content as ReadonlyArray<{ readonly text: string }>)[0]!.text

describe('RFC-712 an MCP tool execution and its audit run inside the work admission', () => {
  test('the tool answers only after its audit row has landed, and the admission counts it until then', async () => {
    const admission = createApplicationWork()
    const held = Promise.withResolvers<void>()
    const audits: McpToolCallAuditRecord[] = []
    const mcp = await connected(
      probeTool(async () => ({ written: true })),
      {
        work: admission.work,
        async audit(record) {
          audits.push(record)
          await held.promise
        },
      },
    )
    try {
      const calling = mcp.call()
      for (let turn = 0; turn < 500 && audits.length === 0; turn += 1) await Bun.sleep(1)
      expect(audits).toEqual([
        expect.objectContaining({ toolName: 'probe_write', statusCode: 200 }),
      ])
      // The audit is still writing: the answer waits for it, and a drain would wait for this execution.
      expect(await stateOf(calling)).toBe('pending')
      expect(await workInFlight(admission.control)).toEqual({ 'mcp-tool': 1 })
      held.resolve()
      const result = await calling
      expect(result.isError).toBeFalsy()
      expect(JSON.parse(textOf(result))).toEqual({ written: true })
      expect(await workInFlight(admission.control)).toEqual({})
    } finally {
      held.resolve()
      await mcp.close()
    }
  })

  test('an audit that fails to write is logged; the completed call still answers its result, audited once', async () => {
    const audits: McpToolCallAuditRecord[] = []
    const mcp = await connected(
      probeTool(async () => ({ written: true })),
      {
        work: createApplicationWork().work,
        async audit(record) {
          audits.push(record)
          throw new Error('token_audit insert failed')
        },
      },
    )
    try {
      const result = await mcp.call()
      expect(result.isError).toBeFalsy()
      expect(JSON.parse(textOf(result))).toEqual({ written: true })
      expect(audits).toHaveLength(1)
    } finally {
      await mcp.close()
    }
  })

  test('while the admission is closed: the maintenance error, the handler never runs, nothing is audited', async () => {
    const admission = createApplicationWork()
    admission.control.close()
    const audits: McpToolCallAuditRecord[] = []
    let ran = false
    const mcp = await connected(
      probeTool(async () => {
        ran = true
        return { written: true }
      }),
      {
        work: admission.work,
        async audit(record) {
          audits.push(record)
        },
      },
    )
    try {
      const result = await mcp.call()
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('database-maintenance')
      expect(ran).toBe(false)
      expect(audits).toEqual([])
    } finally {
      await mcp.close()
    }
  })

  // RFC-712 implementation gate: the admission can close while a long poll's read (or heartbeat) is in flight. The
  // abort event has fired by the time the poll would sleep, and an `abort` listener added to an already-aborted signal
  // never fires — the poll used to sleep its full 2 s and keep polling up to its 240 s cap, so the switch's drain timed
  // out on `mcp-long-poll` instead of the watch returning early.
  test('a long poll whose read is in flight when the admission closes still returns early', async () => {
    const admission = createApplicationWork()
    let reads = 0
    let stopped = false
    const readEntered = Promise.withResolvers<void>()
    const releaseRead = Promise.withResolvers<void>()
    const watchTool = {
      ...probeTool(async () => null),
      name: 'probe_watch',
      longPoll: true,
      handler: async (_args: Record<string, unknown>, ctx: McpToolContext) =>
        await watchUntilSettled({
          read: async () => {
            if (stopped) throw new Error('probe stopped')
            reads += 1
            if (reads === 1) {
              readEntered.resolve()
              await releaseRead.promise
            }
            return { status: 'running' }
          },
          settled: () => false,
          heartbeat: () => 'running',
          progress: ctx.progress,
          signal: ctx.signal,
        }),
    } as unknown as Tool
    const mcp = await connected(watchTool, { work: admission.work, async audit() {} })
    try {
      const calling = mcp.call()
      await readEntered.promise
      admission.control.close()
      releaseRead.resolve()
      expect(await admission.control.drain(Date.now() + 1_000)).toEqual({ drained: true })
      const result = await calling
      expect(result.isError).toBeFalsy()
      expect(JSON.parse(textOf(result))).toMatchObject({ stillRunning: true })
      expect(reads).toBe(1)
    } finally {
      stopped = true
      releaseRead.resolve()
      await mcp.close()
    }
  })
})
