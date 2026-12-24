// RFC-030 — MCP interface probe service.
//
// RFC-448: moved from services/mcpProbe.ts unchanged — it spawns / connects to
// the MCP server in-process, so it is resource-catalog infrastructure.
//
// Public API:
//   probeMcp(mcp, opts?) → ProbeResult
//
// Behaviour:
//   - Throws ValidationError('mcp-disabled') *before* opening anything if
//     mcp.enabled === false. The route layer maps this to HTTP 422.
//   - Otherwise opens a transport (stdio for type='local', streamable-http
//     with SSE fallback for type='remote'), runs the SDK handshake, then
//     fans out listTools / listResources / listResourceTemplates / listPrompts
//     in parallel. Each list call uses mcp.config.timeoutMs ?? 30_000.
//     Overall ceiling is 60s (HARD_TOTAL_TIMEOUT_MS); on hit we abort and
//     return errorCode='timeout'. The transport is always closed in finally.
//   - Per-list failures while initialize succeeded → status='ok',
//     errorCode='partial', errorDetail.partialFailures=[{method, message}]
//     and the affected list is null. The server is reachable; it just
//     doesn't implement that method, which is normal.
//   - Whole-probe failures → status='error', all list fields null, errorCode
//     mapped per design §6 (connect-failed / handshake-failed / auth-required
//     / timeout / internal-error).
//   - stderr (stdio) and HTTP body excerpts go through redactSensitiveString
//     before they land in errorDetail.
//
// Deliberately NO in-flight dedup here. RFC-201 lifts dedup to the complete
// stable-id + exact-hash operation (including persistence/finalization); a raw
// name-keyed Promise can cross a rename/config revision and publish stale I/O.
//
// Dependency injection: `opts.openClient` lets unit tests substitute a fake
// client without spawning real subprocesses or making HTTP calls. The real
// SDK-backed openClient lives in this file (`defaultOpenClient`) and is the
// only path that exercises the SDK; integration tests in
// `tests/mcp-probe-*-integration.test.ts` cover it end-to-end with a real
// in-process MCP server fixture.

import type {
  Mcp,
  McpProbeErrorCodeT,
  McpPromptInfo,
  McpResourceInfo,
  McpResourceTemplateInfo,
  McpToolInfo,
} from '@agent-workflow/shared'
import { ValidationError } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import { redactSensitiveString } from '@/platform/contracts/redact'

const log = createLogger('mcpProbe')

const HARD_TOTAL_TIMEOUT_MS = 60_000
const DEFAULT_LIST_TIMEOUT_MS = 30_000
const STDERR_CAPTURE_BYTES = 4096

/** What the probe captures from one MCP server. */
export interface ProbeResult {
  status: 'ok' | 'error'
  latencyMs: number
  handshakeMs: number | null
  serverInfo: { name: string; version?: string } | null
  protocolVersion: string | null
  capabilities: Record<string, unknown> | null
  tools: McpToolInfo[] | null
  resources: McpResourceInfo[] | null
  resourceTemplates: McpResourceTemplateInfo[] | null
  prompts: McpPromptInfo[] | null
  errorCode: McpProbeErrorCodeT | null
  errorMessage: string | null
  errorDetail: Record<string, unknown> | null
  startedAt: number
  finishedAt: number
}

/** A client abstraction the orchestrator can drive; real impl wraps the SDK. */
export interface ProbedMcpClient {
  serverInfo: { name: string; version?: string } | null
  protocolVersion: string | null
  capabilities: Record<string, unknown> | null
  listTools(signal: AbortSignal, timeoutMs: number): Promise<McpToolInfo[]>
  listResources(signal: AbortSignal, timeoutMs: number): Promise<McpResourceInfo[]>
  listResourceTemplates(signal: AbortSignal, timeoutMs: number): Promise<McpResourceTemplateInfo[]>
  listPrompts(signal: AbortSignal, timeoutMs: number): Promise<McpPromptInfo[]>
  /** Snapshot of stderr (stdio) or HTTP body excerpt (remote). Empty if N/A. */
  capturedStderr(): string
  close(): Promise<void>
}

export interface OpenClientResult {
  client: ProbedMcpClient
  handshakeMs: number
}

export type OpenClientFn = (
  mcp: Mcp,
  signal: AbortSignal,
  handshakeTimeoutMs: number,
) => Promise<OpenClientResult>

export interface ProbeOptions {
  /** Override the client factory for testing. */
  openClient?: OpenClientFn
  /** Override the clock for testing. */
  now?: () => number
  /** Override the total hard timeout (ms). Defaults to 60_000. */
  totalTimeoutMs?: number
  /**
   * RFC-169 (backend small-piece ②): the probe's start timestamp, captured by
   * the CALLER *before* it reads the MCP config snapshot. `probe.startedAt`
   * later gates freshness (`startedAt > mcp.updatedAt` ⇒ the result reflects the
   * current config). If startedAt were captured here — after the route already
   * read the snapshot and awaited the ACL check — a config save landing in that
   * window would leave `startedAt > updatedAt` while the probe used the OLD
   * config (a multi-ms TOCTOU, R3-P2-5). Capturing it before the snapshot read
   * makes `startedAt > updatedAt` imply the snapshot was read after the save.
   */
  startedAt?: number
}

/**
 * Probe one MCP server.
 *
 * Throws:
 *   - ValidationError('mcp-disabled') if mcp.enabled === false (before any I/O)
 *   - Never throws for transport / handshake / list errors — those are
 *     captured into the returned ProbeResult.
 */
export async function probeMcp(mcp: Mcp, opts: ProbeOptions = {}): Promise<ProbeResult> {
  if (!mcp.enabled) {
    // Pre-flight guard. Routes layer maps this to 422 and does not persist.
    throw new ValidationError(
      'mcp-disabled',
      `mcp '${mcp.name}' is disabled; enable it before probing`,
    )
  }

  return runProbe(mcp, opts)
}

async function runProbe(mcp: Mcp, opts: ProbeOptions): Promise<ProbeResult> {
  const now = opts.now ?? Date.now
  const openClient = opts.openClient ?? defaultOpenClient
  const totalTimeoutMs = opts.totalTimeoutMs ?? HARD_TOTAL_TIMEOUT_MS
  const listTimeoutMs = mcp.config.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS

  // RFC-169: prefer the caller-captured startedAt (taken before the config
  // snapshot read) so freshness (`startedAt > updatedAt`) is trustworthy.
  const startedAt = opts.startedAt ?? now()
  const ac = new AbortController()
  const hardTimer = setTimeout(() => ac.abort(new Error('probe-total-timeout')), totalTimeoutMs)
  // Don't keep the process alive just for the abort timer.
  ;(hardTimer as unknown as { unref?: () => void }).unref?.()

  let client: ProbedMcpClient | null = null
  let handshakeMs: number | null = null

  try {
    const opened = await openClient(mcp, ac.signal, listTimeoutMs)
    client = opened.client
    handshakeMs = opened.handshakeMs

    const partialFailures: Array<{ method: string; message: string }> = []
    // Race allSettled against an abort promise so the orchestrator returns
    // promptly when the hard ceiling fires (otherwise a stuck list call could
    // pend forever, holding allSettled open even after abort).
    const allSettled = Promise.allSettled([
      client.listTools(ac.signal, listTimeoutMs),
      client.listResources(ac.signal, listTimeoutMs),
      client.listResourceTemplates(ac.signal, listTimeoutMs),
      client.listPrompts(ac.signal, listTimeoutMs),
    ])
    const abortP = new Promise<never>((_resolve, reject) => {
      const onAbort = (): void => reject(new Error('probe-total-timeout'))
      if (ac.signal.aborted) onAbort()
      else ac.signal.addEventListener('abort', onAbort, { once: true })
    })
    const [toolsR, resourcesR, templatesR, promptsR] = (await Promise.race([
      allSettled,
      abortP,
    ])) as [
      PromiseSettledResult<McpToolInfo[]>,
      PromiseSettledResult<McpResourceInfo[]>,
      PromiseSettledResult<McpResourceTemplateInfo[]>,
      PromiseSettledResult<McpPromptInfo[]>,
    ]

    const tools = unwrapList(toolsR, 'tools/list', partialFailures)
    const resources = unwrapList(resourcesR, 'resources/list', partialFailures)
    const resourceTemplates = unwrapList(templatesR, 'resources/templates/list', partialFailures)
    const prompts = unwrapList(promptsR, 'prompts/list', partialFailures)

    const finishedAt = Math.max(now(), startedAt)
    const latencyMs = Math.max(0, finishedAt - startedAt)

    if (partialFailures.length > 0) {
      return {
        status: 'ok',
        latencyMs,
        handshakeMs,
        serverInfo: client.serverInfo,
        protocolVersion: client.protocolVersion,
        capabilities: client.capabilities,
        tools,
        resources,
        resourceTemplates,
        prompts,
        errorCode: 'partial',
        errorMessage: `partial inventory: ${partialFailures.map((f) => f.method).join(', ')}`,
        errorDetail: { partialFailures },
        startedAt,
        finishedAt,
      }
    }

    return {
      status: 'ok',
      latencyMs,
      handshakeMs,
      serverInfo: client.serverInfo,
      protocolVersion: client.protocolVersion,
      capabilities: client.capabilities,
      tools,
      resources,
      resourceTemplates,
      prompts,
      errorCode: null,
      errorMessage: null,
      errorDetail: null,
      startedAt,
      finishedAt,
    }
  } catch (err) {
    const finishedAt = Math.max(now(), startedAt)
    const latencyMs = Math.max(0, finishedAt - startedAt)
    const code = classifyProbeError(err, ac.signal.aborted)
    const message = err instanceof Error ? err.message : String(err)
    const stderr = client?.capturedStderr() ?? ''
    const detail: Record<string, unknown> = {}
    if (stderr.trim().length > 0) {
      detail.stderr = redactSensitiveString(tail(stderr, STDERR_CAPTURE_BYTES))
    }
    const httpStatus = extractHttpStatus(err)
    if (httpStatus !== null) detail.httpStatus = httpStatus
    log.warn('probe failed', {
      mcp: mcp.name,
      code,
      message: redactSensitiveString(message),
    })
    return {
      status: 'error',
      latencyMs,
      handshakeMs,
      serverInfo: client?.serverInfo ?? null,
      protocolVersion: client?.protocolVersion ?? null,
      capabilities: client?.capabilities ?? null,
      tools: null,
      resources: null,
      resourceTemplates: null,
      prompts: null,
      errorCode: code,
      errorMessage: redactSensitiveString(message),
      errorDetail: Object.keys(detail).length > 0 ? detail : null,
      startedAt,
      finishedAt,
    }
  } finally {
    clearTimeout(hardTimer)
    if (client !== null) {
      try {
        await client.close()
      } catch (closeErr) {
        log.debug('probe transport close error (ignored)', {
          mcp: mcp.name,
          message: closeErr instanceof Error ? closeErr.message : String(closeErr),
        })
      }
    }
  }
}

function unwrapList<T>(
  r: PromiseSettledResult<T[]>,
  method: string,
  partials: Array<{ method: string; message: string }>,
): T[] | null {
  if (r.status === 'fulfilled') return r.value
  const message = r.reason instanceof Error ? r.reason.message : String(r.reason)
  partials.push({ method, message: redactSensitiveString(message) })
  return null
}

function tail(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(s.length - max)
}

/**
 * Connect-side failures reported via an error `code`.
 *
 * Two families have to be covered, because the daemon ships on Bun but the
 * shapes below also travel through Node/undici in tests and tooling:
 *   - errno strings — `node:child_process` spawn (stdio transport) and undici.
 *   - Bun's own fetch codes, which are NOT errno. Bun collapses connection
 *     refusal, NXDOMAIN and TLS mismatch into one shape (verified on Bun
 *     1.3.13 / macOS arm64):
 *       { name: 'Error', code: 'ConnectionRefused',
 *         message: 'Unable to connect. Is the computer able to access the url?' }
 *     — no errno anywhere, and never undici's "fetch failed" wording. Matching
 *     only the errno family sent every unreachable remote MCP to
 *     `internal-error` ("this is an agent-workflow bug") instead of
 *     `connect-failed` (RFC-030 design.md §6).
 */
const CONNECT_FAILED_ERROR_CODES = new Set([
  // spawn + Node/undici
  'ENOENT',
  'EACCES',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  // Bun fetch
  'ConnectionRefused',
  'ConnectionClosed',
  'FailedToOpenSocket',
])

/**
 * Same signals when they arrive without a usable `code`. The SDK's `SseError`
 * (sdk `client/sse.js`) re-wraps the transport message as `SSE error: <msg>`
 * and puts the HTTP status — not an errno — on `.code`, so the underlying
 * wording can only be matched as a substring. Kept in sync in spirit with the
 * network signatures RFC-116 already learned for runtime smoke
 * (task-execution `application/runtimeSmoke.ts`), but deliberately narrower: no 403/region
 * phrases here, those belong to `auth-required` for a probe.
 */
const CONNECT_FAILED_MESSAGE_RE =
  /ENOENT|EACCES|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|fetch failed|unable to connect|failed to connect|could not connect|connection (?:refused|reset|closed)|socket hang up|socket connection was closed/i

function isHttpStatus(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 100 && v < 600
}

/**
 * HTTP status from structured fields only. `.status` is the undici/fetch-ish
 * shape; `.code` is where the MCP SDK's `SseError` / `StreamableHTTPError` put
 * it (as a number — the errno `code` family above is string-typed, so the two
 * never collide). Message text is deliberately NOT consulted here: it is safe
 * for the `errorDetail.httpStatus` column but not for classification, where a
 * stray 3-digit run (e.g. `initialize timed out after 401ms`) would hijack the
 * auth branch.
 */
function httpStatusFromFields(err: unknown): number | null {
  if (err === null || typeof err !== 'object') return null
  const e = err as { status?: unknown; code?: unknown }
  if (isHttpStatus(e.status)) return e.status
  if (isHttpStatus(e.code)) return e.code
  return null
}

/**
 * Map a thrown error from openClient / list calls to a normalized error code.
 * Order matters — auth checks run before timeout / connect because
 * UnauthorizedError can also surface during transport.connect.
 */
export function classifyProbeError(err: unknown, abortedByTimeout: boolean): McpProbeErrorCodeT {
  if (abortedByTimeout) return 'timeout'

  if (err !== null && typeof err === 'object') {
    const e = err as { name?: string; code?: unknown; message?: string; status?: number }
    const name = String(e.name ?? '')
    const message = String(e.message ?? '')
    const code = typeof e.code === 'string' ? e.code : ''
    const httpStatus = httpStatusFromFields(err)

    // SDK's UnauthorizedError — matched by constructor name to avoid hard
    // dependency on a specific export path at this layer.
    if (name === 'UnauthorizedError' || name.includes('Unauthorized')) return 'auth-required'

    // HTTP 401/403 (design §6). Without an authProvider the SDK does not raise
    // UnauthorizedError — a 401 arrives as `SseError`/`StreamableHTTPError`
    // with the status on `.code` and a message that carries no auth word at all
    // ("SSE error: Non-200 status code (401)"), so the structured field has to
    // be checked first. The message heuristic stays as a fallback for shapes
    // that only spell it out in prose.
    if (httpStatus === 401 || httpStatus === 403) return 'auth-required'
    if (/\b40[13]\b/.test(message) && /unauth|forbidden|auth/i.test(message)) {
      return 'auth-required'
    }

    // Initialize errors surface as Error with "protocol", "initialize", "server's"
    // ("Server's protocol version is not supported") wording from the SDK.
    if (/initialize|protocol version|sent invalid initialize/i.test(message)) {
      return 'handshake-failed'
    }

    // Connect-side failures: spawn ENOENT / EACCES, fetch network errors, and
    // 5xx (design §6 groups "http 5xx / 网络 reset" under connect-failed).
    if (httpStatus !== null && httpStatus >= 500) return 'connect-failed'
    if (CONNECT_FAILED_ERROR_CODES.has(code) || CONNECT_FAILED_MESSAGE_RE.test(message)) {
      return 'connect-failed'
    }

    // Generic AbortError that wasn't our hard-timeout (e.g. transport-internal abort).
    if (name === 'AbortError') return 'timeout'
  }

  return 'internal-error'
}

/**
 * Which of the two failures of a remote server to report. A server that only speaks Streamable HTTP (most of them)
 * refuses the SSE attempt with a 4xx of its own, which says nothing about the first failure. A 401 / 403 does: that
 * endpoint is there and wants credentials.
 */
export function remoteConnectFailure(streamableHttp: unknown, sse: unknown): unknown {
  const status = httpStatusFromFields(sse)
  const noSseHere =
    status !== null && status >= 400 && status < 500 && status !== 401 && status !== 403
  return noSseHere ? streamableHttp : sse
}

function extractHttpStatus(err: unknown): number | null {
  const fromFields = httpStatusFromFields(err)
  if (fromFields !== null) return fromFields
  if (err === null || typeof err !== 'object') return null
  const msg = (err as { message?: unknown }).message
  if (typeof msg === 'string') {
    // Drop the SDK's literal "Non-200" prefix first: `SSE error: Non-200 status
    // code (401)` would otherwise report httpStatus=200 for a 401.
    const m = msg.replace(/non-?\s?200/gi, '').match(/\b(\d{3})\b/)
    if (m !== null) {
      const v = Number(m[1])
      if (v >= 100 && v < 600) return v
    }
  }
  return null
}

// -----------------------------------------------------------------------------
// Default real-SDK client factory. Production path. Unit tests inject a fake;
// integration tests (T7) exercise this with a real fixture server.
// -----------------------------------------------------------------------------

/** Minimal environment passed to stdio MCP children — never inherit daemon creds. */
const MINIMAL_INHERITED_ENV_KEYS = ['PATH', 'HOME', 'LANG']

/** Build the env map for a stdio child: minimal inherited + mcp.config.env. */
export function buildStdioEnv(
  configEnv: Record<string, string> | undefined,
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of MINIMAL_INHERITED_ENV_KEYS) {
    const v = source[k]
    if (typeof v === 'string') out[k] = v
  }
  if (configEnv !== undefined) {
    for (const [k, v] of Object.entries(configEnv)) {
      out[k] = v
    }
  }
  return out
}

export const defaultOpenClient: OpenClientFn = async (mcp, signal, handshakeTimeoutMs) => {
  const startedAt = Date.now()

  // Lazy import keeps SDK out of the cold-start path of routes that don't probe.
  const [{ Client }, stdioMod, httpMod, sseMod] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
    import('@modelcontextprotocol/sdk/client/sse.js'),
  ])

  const PKG_NAME = 'agent-workflow-probe'
  const PKG_VERSION = '0.0.0'
  const newClient = () => new Client({ name: PKG_NAME, version: PKG_VERSION })
  let client = newClient()

  // Build the transport(s) — for remote, try Streamable HTTP first then fall
  // back to SSE (mirrors opencode mcp/index.ts:332/795 ordering).
  type AnyTransport =
    | InstanceType<(typeof stdioMod)['StdioClientTransport']>
    | InstanceType<(typeof httpMod)['StreamableHTTPClientTransport']>
    | InstanceType<(typeof sseMod)['SSEClientTransport']>

  let stderrBuf = ''
  function pushStderr(s: string): void {
    stderrBuf = stderrBuf + s
    if (stderrBuf.length > STDERR_CAPTURE_BYTES * 4) {
      stderrBuf = stderrBuf.slice(stderrBuf.length - STDERR_CAPTURE_BYTES * 2)
    }
  }

  let activeTransport: AnyTransport | null = null
  const wireAbort = (): void => {
    if (activeTransport !== null) {
      // Best-effort: ignore close errors here, finally in runProbe re-tries.
      activeTransport.close().catch(() => {})
    }
  }
  signal.addEventListener('abort', wireAbort, { once: true })

  async function connectWithTimeout(transport: AnyTransport): Promise<void> {
    activeTransport = transport
    let timer: ReturnType<typeof setTimeout> | null = null
    let onAbort: (() => void) | null = null
    const timeoutP = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`initialize timed out after ${handshakeTimeoutMs}ms`)),
        handshakeTimeoutMs,
      )
      ;(timer as unknown as { unref?: () => void }).unref?.()
    })
    const abortP = new Promise<never>((_resolve, reject) => {
      const rejectAbort = (): void => reject(new Error('probe-total-timeout'))
      if (signal.aborted) {
        rejectAbort()
        return
      }
      onAbort = rejectAbort
      signal.addEventListener('abort', rejectAbort, { once: true })
    })
    try {
      // The SDK's handshake timer can intentionally be longer than the probe's
      // hard ceiling. Closing a stdio transport is only best-effort and does not
      // guarantee that a pending Client.connect settles, so the AbortSignal must
      // be a first-class participant in this race (including already-aborted
      // signals after the lazy SDK imports above).
      await Promise.race([client.connect(transport), timeoutP, abortP])
    } finally {
      if (timer !== null) clearTimeout(timer)
      if (onAbort !== null) signal.removeEventListener('abort', onAbort)
    }
  }

  try {
    if (mcp.type === 'local') {
      const [cmd, ...args] = mcp.config.command
      if (cmd === undefined) throw new Error('mcp.config.command is empty')
      const env = buildStdioEnv(mcp.config.env)
      const transport = new stdioMod.StdioClientTransport({
        command: cmd,
        args,
        cwd: process.cwd(),
        env,
        stderr: 'pipe',
      })
      // The SDK attaches a Readable on transport.stderr once spawned.
      transport.stderr?.on('data', (chunk: Buffer) => {
        pushStderr(chunk.toString())
      })
      await connectWithTimeout(transport)
    } else {
      // Remote: streamable-http first, SSE fallback on 4xx/5xx (transport-level).
      const url = new URL(mcp.config.url)
      const headers = mcp.config.headers
      let connected = false
      const failures: unknown[] = []
      for (const TransportCtor of [
        httpMod.StreamableHTTPClientTransport,
        sseMod.SSEClientTransport,
      ] as const) {
        try {
          const transport = new TransportCtor(url, {
            requestInit: headers !== undefined ? { headers } : undefined,
          })
          await connectWithTimeout(transport)
          connected = true
          break
        } catch (err) {
          failures.push(err)
          // If the failure is auth, don't fall back to SSE — same outcome.
          if (
            err instanceof Error &&
            (err.name === 'UnauthorizedError' || err.name.includes('Unauthorized'))
          ) {
            throw err
          }
          // A timed-out attempt is still under way, and its client refuses a second transport.
          await client.close().catch(() => {})
          client = newClient()
          // continue to fallback
        }
      }
      if (!connected) {
        throw remoteConnectFailure(failures[0], failures[1])
      }
    }

    const handshakeMs = Date.now() - startedAt
    const serverVersion = client.getServerVersion()
    const capabilities = client.getServerCapabilities()
    const protoCandidate =
      activeTransport !== null && 'protocolVersion' in activeTransport
        ? (activeTransport as { protocolVersion?: string }).protocolVersion
        : undefined

    const probed: ProbedMcpClient = {
      serverInfo:
        serverVersion !== undefined
          ? { name: serverVersion.name, version: serverVersion.version }
          : null,
      protocolVersion: protoCandidate ?? null,
      capabilities: capabilities !== undefined ? (capabilities as Record<string, unknown>) : null,
      async listTools(_sig, timeoutMs) {
        const r = await client.listTools(undefined, { timeout: timeoutMs })
        return r.tools.map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
        }))
      },
      async listResources(_sig, timeoutMs) {
        const r = await client.listResources(undefined, { timeout: timeoutMs })
        return r.resources.map((x) => ({
          uri: x.uri,
          name: x.name,
          description: x.description,
          mimeType: x.mimeType,
        }))
      },
      async listResourceTemplates(_sig, timeoutMs) {
        const r = await client.listResourceTemplates(undefined, { timeout: timeoutMs })
        return r.resourceTemplates.map((x) => ({
          uriTemplate: x.uriTemplate,
          name: x.name,
          description: x.description,
          mimeType: x.mimeType,
        }))
      },
      async listPrompts(_sig, timeoutMs) {
        const r = await client.listPrompts(undefined, { timeout: timeoutMs })
        return r.prompts.map((p) => ({
          name: p.name,
          description: p.description,
          arguments: p.arguments?.map((a) => ({
            name: a.name,
            description: a.description,
            required: a.required,
          })),
        }))
      },
      capturedStderr() {
        return stderrBuf
      },
      async close() {
        signal.removeEventListener('abort', wireAbort)
        try {
          await client.close()
        } catch {
          // ignore — best-effort
        }
        try {
          if (activeTransport !== null) {
            await (activeTransport as { close: () => Promise<void> }).close()
          }
        } catch {
          // ignore
        }
      },
    }
    return { client: probed, handshakeMs }
  } catch (err) {
    // Make sure we don't leak a partially-opened transport.
    signal.removeEventListener('abort', wireAbort)
    try {
      if (activeTransport !== null) {
        await (activeTransport as { close: () => Promise<void> }).close()
      }
    } catch {
      // ignore
    }
    throw err
  }
}
