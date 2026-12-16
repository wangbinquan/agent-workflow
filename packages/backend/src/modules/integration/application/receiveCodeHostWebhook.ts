// RFC-437 — 代码平台 Webhook 入站接收的同步段（自 routes/webhooks.ts 抽出，顺序与分支逐条不变）。
//
// 三段式（RFC-257 D23）：同步段做 限流→端点查找→body 上限→验签→解析→去重→原始
// audit 与 immutable Event/Delivery 落库；随后即返回。subscriber 消费由 Event Center 异步跑。
//
// 结果语义（RFC-257 design §3.3，proposal D20）：凡「平台侧决定不处理」一律成功应答
// （`ignored`）——对 GitLab 回 4xx/5xx 会累积 auto-disable，把几百仓共用的唯一 group hook
// 整个禁掉（proposal §6.5）。`signature-rejected` 只给验签失败，`internal-error` 只给真内部错误。
// 绑定负责把结果映射为 HTTP 状态与响应体。
import type { HeaderBag } from '../domain/codeHostNormalization'
import { CODE_HOST_ADAPTERS, type CodeHostAdapter } from '../domain/codeHostAdapters'
import { streamKeyOf } from '../domain/webhookTriggerMatching'
import type {
  VerifiedWebhookIngressCommands,
  VerifiedWebhookIngressReceipt,
} from './ports/verifiedWebhookIngress'
import type { WebhookIngressPersistence } from './ports/webhookIngressPersistence'
import type { SpooledWebhookDelivery, WebhookDeliverySpool } from './ports/webhookDeliverySpool'
import { insertDelivery, type InsertDeliveryInput } from './webhookDeliveryStore'
import type { WebhookRateLimiters } from './webhookRateLimiter'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import { createLogger } from '@/platform/logging/logger'

const log = createLogger('webhook-ingress')

/** 正文上限（流式截断；入库另有 256KiB 截断）。 */
export const WEBHOOK_BODY_MAX_BYTES = 1024 * 1024

/** 字节与文本双持有（RFC-259 D2）：GitHub HMAC 对原始字节验签，JSON 解析与入库用 utf8 文本。 */
export interface CodeHostWebhookBody {
  readonly bytes: Uint8Array
  readonly text: string
}

export interface CodeHostWebhookRequest {
  readonly provider: string
  readonly urlToken: string
  /** One request header by lower-case name; only the adapter's allowlist is read. */
  header(name: string): string | undefined
  /** Reads the body up to `limitBytes`; null when it is larger. Called only after admission. */
  readBody(limitBytes: number): Promise<CodeHostWebhookBody | null>
}

export type CodeHostWebhookOutcome =
  | Readonly<{ kind: 'not-found' }>
  | Readonly<{ kind: 'rate-limited' }>
  | Readonly<{ kind: 'payload-too-large' }>
  | Readonly<{ kind: 'internal-error' }>
  | Readonly<{ kind: 'signature-rejected' }>
  | Readonly<{ kind: 'invalid-json' }>
  | Readonly<{ kind: 'ignored'; deliveryId: string }>
  | Readonly<{ kind: 'accepted'; receipt: VerifiedWebhookIngressReceipt }>
  /** RFC-712: verified while the application's work admission was closed; spooled for replay. */
  | Readonly<{ kind: 'deferred' }>

export interface CodeHostWebhookReceiver {
  receive(request: CodeHostWebhookRequest): Promise<CodeHostWebhookOutcome>
  /**
   * RFC-712: replay one spooled delivery through the same preparation (endpoint lookup, body, headers, verification)
   * and recording as `receive`, without the rate limiter (the delivery passed it on arrival) and without the work
   * admission — the replay runs inside its caller's admitted work.
   */
  replaySpooled(delivery: SpooledWebhookDelivery): Promise<CodeHostWebhookOutcome>
}

export interface CodeHostWebhookReceiverDependencies {
  readonly persistence: WebhookIngressPersistence
  readonly unseal: (secretEnc: string) => string
  readonly verifiedIngress: VerifiedWebhookIngressCommands
  readonly limiters: WebhookRateLimiters
  /** RFC-712: the application's work admission; the recording runs through it. */
  readonly work: ApplicationWork
  /** RFC-712: where a verified delivery goes while the admission is closed. */
  readonly spool: WebhookDeliverySpool
  readonly now?: () => number
}

const NOT_FOUND = Object.freeze({ kind: 'not-found' as const })
const RATE_LIMITED = Object.freeze({ kind: 'rate-limited' as const })
const SIGNATURE_REJECTED = Object.freeze({ kind: 'signature-rejected' as const })
const DEFERRED = Object.freeze({ kind: 'deferred' as const })

/**
 * RFC-712: the read-only first half of a delivery — the endpoint lookup, the rate limiter, the body, the allowlisted
 * headers, the secret and the signature verdict. It writes nothing, so it runs while a provider switch has frozen the
 * source; only the recording below runs through the work admission.
 */
type PreparedDelivery =
  | Readonly<{ kind: 'outcome'; outcome: CodeHostWebhookOutcome }>
  | Readonly<{
      kind: 'rejected'
      baseRow: Omit<InsertDeliveryInput, 'status' | 'statusReason'>
      verdict: 'missing' | 'invalid'
    }>
  | Readonly<{
      kind: 'verified'
      adapter: CodeHostAdapter
      endpoint: Readonly<{ id: string; enabled: boolean }>
      headers: HeaderBag
      rawBody: CodeHostWebhookBody
      baseRow: Omit<InsertDeliveryInput, 'status' | 'statusReason'>
    }>

export function createCodeHostWebhookReceiver(
  deps: CodeHostWebhookReceiverDependencies,
): CodeHostWebhookReceiver {
  const persistence = deps.persistence
  const limiters = deps.limiters
  const now = deps.now ?? Date.now

  const prepare = async (
    request: CodeHostWebhookRequest,
    options: { readonly limit: boolean },
  ): Promise<PreparedDelivery> => {
    const adapter = CODE_HOST_ADAPTERS[request.provider]
    if (!adapter) {
      // provider 段不存在与 token 不存在同形（AC-2）
      if (options.limit) limiters.unmatched.allow('global')
      return { kind: 'outcome', outcome: NOT_FOUND }
    }

    // 端点查找。DB error 必须走 500 而不是塌缩 404（multica 教训：GitLab 对
    // 404 不重投，DB 抖动会静默丢真投递）——异常由外层 onError 变 500，
    // 此处只处理「查到了没有」。
    const endpoint = await persistence.endpoints.getByUrlToken(request.urlToken)
    if (!endpoint || endpoint.provider !== request.provider) {
      if (options.limit && !limiters.unmatched.allow('global'))
        return { kind: 'outcome', outcome: RATE_LIMITED }
      return { kind: 'outcome', outcome: NOT_FOUND }
    }

    if (options.limit && !limiters.perEndpoint.allow(endpoint.id))
      return { kind: 'outcome', outcome: RATE_LIMITED }

    const rawBody = await request.readBody(WEBHOOK_BODY_MAX_BYTES)
    if (rawBody === null) return { kind: 'outcome', outcome: { kind: 'payload-too-large' } }

    // provider 头知识全在 adapter（RFC-259 D9）：按 allowlist 构造 HeaderBag，
    // 去重 id / 原始事件头 / 摘要判别符走 adapter 方法，此处零 provider 分支。
    const headers: HeaderBag = Object.fromEntries(
      adapter.headerAllowlist.map((h) => [h, request.header(h)]),
    )
    const eventUuid = headers[adapter.deliveryIdHeader] ?? null

    const baseRow: Omit<InsertDeliveryInput, 'status' | 'statusReason'> = {
      endpointId: endpoint.id,
      eventUuid,
      gitlabEventHeader: headers[adapter.eventHeader] ?? null,
      bodyJson: rawBody.text,
    }

    let secret: string
    try {
      secret = deps.unseal(endpoint.secretEnc)
    } catch {
      // secret.key 轮换/丢失：端点级配置故障，真内部错误（让管理员在两侧都看见）。
      log.error('webhook endpoint secret unseal failed', { endpointId: endpoint.id })
      return { kind: 'outcome', outcome: { kind: 'internal-error' } }
    }

    const verdict = adapter.verify(headers, rawBody.bytes, secret)
    if (verdict !== 'valid') return { kind: 'rejected', baseRow, verdict }
    return { kind: 'verified', adapter, endpoint, headers, rawBody, baseRow }
  }

  const recordRejected = async (
    prepared: Extract<PreparedDelivery, { kind: 'rejected' }>,
  ): Promise<void> => {
    // rejected 行不占去重索引位（迁移 0138 partial index）：修正 secret 后
    // 同 UUID 的手工 Resend 能真正落地（AC-3）。
    await insertDelivery(persistence.deliveries, {
      ...prepared.baseRow,
      status: 'rejected',
      statusReason: prepared.verdict === 'missing' ? 'missing-token' : 'invalid-token',
    })
  }

  const recordVerified = async (
    prepared: Extract<PreparedDelivery, { kind: 'verified' }>,
  ): Promise<CodeHostWebhookOutcome> => {
    const { adapter, endpoint, headers, rawBody, baseRow } = prepared
    let parsed: unknown
    try {
      parsed = JSON.parse(rawBody.text === '' ? 'null' : rawBody.text)
    } catch {
      parsed = undefined
    }
    if (parsed === undefined || parsed === null) {
      // 非 JSON body：真实 code host 不这么发——常见来源是扫描器/误配置调用方
      // （GitHub 侧典型 = content type 忘改 application/json，body 是
      // `payload=<urlencoded>`；验签会过、解析在此终结，排障表写明）。
      await insertDelivery(persistence.deliveries, {
        ...baseRow,
        status: 'ignored',
        statusReason: 'parse-failed',
      })
      return { kind: 'invalid-json' }
    }

    const normalized = adapter.normalize(headers, parsed)
    const objectKind = adapter.summaryKindOf(headers, parsed)
    if (!normalized.ok) {
      // 合法 GitLab 投递但平台不处理（未支持的事件/中间态/缺字段）→ 一律
      // ignored：4xx 会累积 GitLab auto-disable（proposal §6.5）。
      const insert = await insertDelivery(persistence.deliveries, {
        ...baseRow,
        objectKind,
        status: 'ignored',
        statusReason:
          normalized.reason === 'unsupported-event' ? 'unsupported-event' : 'parse-failed',
      })
      return { kind: 'ignored', deliveryId: insert.deliveryId }
    }
    const event = normalized.event

    if (!endpoint.enabled) {
      const insert = await insertDelivery(persistence.deliveries, {
        ...baseRow,
        objectKind,
        eventType: event.eventType,
        repoPath: event.repoPath,
        streamHint: streamKeyOf(event),
        status: 'ignored',
        statusReason: 'endpoint-disabled',
      })
      return { kind: 'ignored', deliveryId: insert.deliveryId }
    }

    const receipt = await deps.verifiedIngress.receive({
      endpointId: endpoint.id,
      event,
      rawBodyBytes: rawBody.bytes,
      rawBodyText: rawBody.text,
      eventHeader: baseRow.gitlabEventHeader ?? null,
      objectKind: objectKind || null,
    })
    return { kind: 'accepted', receipt }
  }

  const spooled = (
    request: CodeHostWebhookRequest,
    prepared: Extract<PreparedDelivery, { kind: 'verified' }>,
    receivedAt: number,
  ): SpooledWebhookDelivery => ({
    version: 1,
    provider: request.provider,
    urlToken: request.urlToken,
    endpointId: prepared.endpoint.id,
    headers: Object.fromEntries(
      Object.entries(prepared.headers).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    ),
    bodyBase64: Buffer.from(prepared.rawBody.bytes).toString('base64'),
    receivedAt,
  })

  // Spool writes this receiver has started and not finished. While one is in flight (or the spool holds an entry) a live
  // delivery joins the spool behind it (design §0 item 4, design gate S1): MR streams are linearised in arrival order
  // (`verifiedWebhookDeliveryPersistence.ts`), so a live delivery recorded straight away after a reopen or a takeover
  // would overtake an earlier spooled one — e.g. a close spooled during the freeze would land after the live reopen
  // that followed it and leave the stream closed.
  let spoolWritesInFlight = 0
  const spool = async (
    request: CodeHostWebhookRequest,
    prepared: Extract<PreparedDelivery, { kind: 'verified' }>,
    receivedAt: number,
  ): Promise<CodeHostWebhookOutcome> => {
    spoolWritesInFlight += 1
    try {
      await deps.spool.write(spooled(request, prepared, receivedAt))
    } finally {
      spoolWritesInFlight -= 1
    }
    return DEFERRED
  }

  /** Whether earlier deliveries wait in the spool (or are being written to it), so a live one must queue behind them. */
  const spoolHoldsDeliveries = async (): Promise<boolean> => {
    if (spoolWritesInFlight > 0) return true
    try {
      return await deps.spool.hasEntries()
    } catch (error) {
      // An unreadable spool directory must not turn every live delivery into a 500 while the admission is open
      // (implementation gate N-5): whatever it holds cannot be listed for replay either, so nothing listed is overtaken.
      log.warn('webhook spool unreadable; recording the delivery live', {
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }

  return Object.freeze({
    async receive(request: CodeHostWebhookRequest): Promise<CodeHostWebhookOutcome> {
      const receivedAt = now()
      const prepared = await prepare(request, { limit: true })
      if (prepared.kind === 'outcome') return prepared.outcome
      if (prepared.kind === 'rejected') {
        // RFC-712 (design §5): while the admission is closed the 401 stands without its `rejected` row.
        await deps.work.run('webhook-ingress', async () => await recordRejected(prepared))
        return SIGNATURE_REJECTED
      }
      // RFC-712 (design gate S1): the replay stays the only, ordered writer while earlier deliveries wait in the spool.
      if (await spoolHoldsDeliveries()) {
        return await spool(request, prepared, receivedAt)
      }
      const recorded = await deps.work.run(
        'webhook-ingress',
        async () => await recordVerified(prepared),
      )
      if (recorded.admitted) return recorded.value
      // RFC-712: the admission is closed (a provider switch is freezing the source). A sender does not redeliver, so
      // the verified delivery is kept durably and recorded by whichever application serves after the switch.
      return await spool(request, prepared, receivedAt)
    },

    async replaySpooled(delivery: SpooledWebhookDelivery): Promise<CodeHostWebhookOutcome> {
      const bytes = Buffer.from(delivery.bodyBase64, 'base64')
      const prepared = await prepare(
        {
          provider: delivery.provider,
          urlToken: delivery.urlToken,
          header: (name) => delivery.headers[name],
          readBody: async (limitBytes) =>
            bytes.byteLength > limitBytes ? null : { bytes, text: bytes.toString('utf8') },
        },
        { limit: false },
      )
      if (prepared.kind === 'outcome') return prepared.outcome
      if (prepared.kind === 'rejected') {
        await recordRejected(prepared)
        return SIGNATURE_REJECTED
      }
      return await recordVerified(prepared)
    },
  })
}
