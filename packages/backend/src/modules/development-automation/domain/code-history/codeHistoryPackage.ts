// RFC-395 U-5: the code-history@1 archive's tables, records and typed rows. The package codec is
// `infrastructure/code-history/codeHistoryPackageCodec.ts`.
import { z } from 'zod'

export const CODE_HISTORY_TABLES = [
  'code_ai_attempts',
  'code_artifacts',
  'code_findings',
  'code_fix_attempts',
  'code_mr_leases',
  'code_produced_mrs',
  'code_publish_intents',
  'code_round_stages',
  'code_trigger_deliveries',
  'code_work_items',
  'code_work_observations',
  'code_work_rounds',
  'legacy_code_work_item_links',
] as const
export type CodeHistoryTable = (typeof CODE_HISTORY_TABLES)[number]

/** A supplies the admitted installation's frozen contract data, never a live table schema. */
export interface CodeHistorySource {
  readonly sourceGeneration: string
  readonly contract: {
    readonly digest: string
    readonly tables: readonly {
      readonly id: string
      readonly columns: readonly { readonly name: string }[]
      readonly migrationKey: readonly string[]
    }[]
  }
}
/** What code history an installation has: none (a fresh install) or the archive of its converted database. */
export type CodeHistoryInstallation =
  | { readonly kind: 'fresh-install' }
  | { readonly kind: 'converted'; readonly source: CodeHistorySource }

export interface CodeHistoryArchiveIdentity {
  readonly formatVersion: number
  readonly sourceGeneration: string
  readonly sourceContract: string
  readonly sourceTable: string
  readonly rowCount: number
  readonly rootDigest: string
}

export class CodeHistoryReadError extends Error {
  constructor(
    readonly code: string,
    detail: string,
  ) {
    super(`${code}: ${detail}`)
    this.name = 'CodeHistoryReadError'
  }
}

/** One canonical cell as the archive package writes it (the codec's schema is in infrastructure). */
export type CodeHistoryCell =
  | { readonly type: 'null' }
  | { readonly type: 'boolean'; readonly value: boolean }
  | { readonly type: 'integer' | 'real' | 'text' | 'bytes'; readonly value: string }
export type CodeHistoryValue = string | number | bigint | boolean | Uint8Array | null
export type CodeHistoryRow = Readonly<Record<string, CodeHistoryValue>>
export interface CodeHistoryRecord {
  readonly key: readonly CodeHistoryCell[]
  readonly row: CodeHistoryRow
  readonly raw: z.infer<ReturnType<typeof z.json>>
}

const text = z.string()
const integer = z.number().int()
/** Required fields stay required; absent optional values are never invented on read. */
export const codeHistoryRowSchemas = {
  code_work_items: z.object({
    id: text,
    code_host_endpoint_id: text,
    stable_project_id: text,
    capability: text,
    anchor_kind: text,
    anchor_id: text,
    status: text,
    epoch: integer,
    created_at: integer,
  }),
  code_work_rounds: z.object({
    id: text,
    work_item_id: text,
    round_seq: integer,
    outcome: text.nullable(),
    stage_contract_ver: integer,
    baseline_sha: text.nullable(),
    started_at: integer,
    ended_at: integer.nullable(),
  }),
  code_round_stages: z.object({
    id: text,
    round_id: text,
    stage_name: text,
    stage_seq: integer,
    stage_kind: text,
    status: text,
    error: text.nullable(),
    started_at: integer.nullable(),
    ended_at: integer.nullable(),
  }),
  code_ai_attempts: z.object({
    id: text,
    round_id: text,
    stage_name: text,
    shard_key: text,
    rerun_seq: integer,
    attempt_seq: integer,
    status: text,
    validation_outcome: text.nullable(),
    session_ref: text.nullable(),
    node_run_id: text.nullable(),
    started_at: integer,
    ended_at: integer.nullable(),
  }),
  code_findings: z.object({
    id: text,
    capability: text,
    external_id: text.nullable(),
    created_at: integer,
    resolved_at: integer.nullable(),
    code_changed_at: integer.nullable(),
  }),
  code_trigger_deliveries: z.object({
    id: text,
    correlation_id: text,
    stable_project_id: text.nullable(),
    capability: text.nullable(),
    step: text,
    outcome: text,
    reason: text.nullable(),
    queued_at: integer.nullable(),
    queue_position: integer.nullable(),
    waiting_on: text.nullable(),
    round_id: text.nullable(),
    is_probe: z.boolean(),
    created_at: integer,
    updated_at: integer,
  }),
} as const
export type CodeHistoryQueryTable = keyof typeof codeHistoryRowSchemas
export type CodeHistoryQueryRow<K extends CodeHistoryQueryTable> = z.infer<
  (typeof codeHistoryRowSchemas)[K]
>

export function projectCodeHistoryRow<K extends CodeHistoryQueryTable>(
  table: K,
  row: CodeHistoryRow,
): CodeHistoryQueryRow<K> {
  const result = codeHistoryRowSchemas[table].safeParse(row)
  if (!result.success)
    throw new CodeHistoryReadError('code-history-row-invalid', `${table}: ${result.error.message}`)
  return result.data as CodeHistoryQueryRow<K>
}
