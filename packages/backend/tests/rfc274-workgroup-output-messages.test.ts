import { rawRows } from '@/platform/persistence/queryHelpers'
import { describe, expect, test } from 'bun:test'

import { sql } from 'drizzle-orm'
import {
  WORKGROUP_SYSTEM_TEMPLATE_KEYS,
  WorkgroupMessageSchema,
  resolveWorkgroupOutputContract,
  type WorkgroupSystemTemplate,
} from '@agent-workflow/shared'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import { buildSystemMessage } from '../src/modules/task-execution/domain/workgroup/systemMessages'
import { parseStoredTemplateMetadata } from '../src/modules/task-execution/domain/workgroup/roomProjection'
import { messageDraft as draftSystemMessage } from '@/modules/task-execution/engine/task/workgroup/workgroupTurns'

const EXAMPLES: WorkgroupSystemTemplate[] = [
  { key: 'assignmentAgentUnresolvable', params: { title: 't', member: 'm' } },
  { key: 'assignmentFailed', params: { title: 't', detail: 'd' } },
  { key: 'assignmentProtocolViolation', params: { title: 't', detail: 'd' } },
  { key: 'assignmentReportedFailed', params: { title: 't', member: 'm', detail: 'd' } },
  { key: 'assignmentCanceledByMember', params: { title: 't' } },
  { key: 'messageTurnFailed', params: { member: 'm', detail: 'd' } },
  { key: 'freeCollabConverged', params: { count: 2, details: 'd' } },
  { key: 'freeCollabConvergedEmpty', params: {} },
  { key: 'leaderNudge', params: {} },
  { key: 'maxRoundsFailed', params: { maxRounds: 5 } },
  { key: 'freeCollabDeadlock', params: {} },
  { key: 'internalDriveError', params: { item: 'i', detail: 'd' } },
  { key: 'completionGateWaiting', params: { summary: 's' } },
  { key: 'zeroDeltaDone', params: { count: 1 } },
  { key: 'leaderAgentUnresolvable', params: { member: 'm' } },
  { key: 'roundCapDispatchIgnored', params: {} },
  { key: 'tasksAddRejected', params: { member: 'm', detail: 'd' } },
  { key: 'duplicateTasksDropped', params: { count: 1, member: 'm' } },
  { key: 'visibilityMessagesDropped', params: { count: 1, member: 'm' } },
  { key: 'batchAgentUnresolvable', params: { member: 'm' } },
  { key: 'batchFailed', params: { count: 1, member: 'm', detail: 'd' } },
  { key: 'batchProtocolViolation', params: { member: 'm', detail: 'd' } },
]

describe('RFC-274 workgroup output contract', () => {
  test('one resolver keeps legacy values file-oriented', () => {
    expect(resolveWorkgroupOutputContract(undefined)).toBe('files')
    expect(resolveWorkgroupOutputContract('files')).toBe('files')
    expect(resolveWorkgroupOutputContract('discussion')).toBe('discussion')
    expect(resolveWorkgroupOutputContract('invented')).toBe('files')
  })

  // RFC-359：这一条**按定义单引擎**——它读的是 `pragma_table_info`，SQLite 独有的 schema 自省面
  // （PostgreSQL 上对应的是 `information_schema`，形状与列名都不同）。判据本身问的就是
  // 「SQLite 迁移链有没有把这两列建成期望的样子」，换成双引擎等于换了一个问题。
  test('migration adds the resource contract and nullable message metadata', () => {
    const db = createInMemoryDb()
    const workgroupColumns = rawRows<{ name: string; dflt_value: string | null; notnull: number }>(
      db,
      sql`SELECT name, dflt_value, "notnull" FROM pragma_table_info('workgroups')`,
      { notnull: 'int' },
    )
    const output = workgroupColumns.find((column) => column.name === 'output_contract')
    expect(output).toMatchObject({ dflt_value: "'files'", notnull: 1 })

    const messageColumns = rawRows<{ name: string; notnull: number }>(
      db,
      sql`SELECT name, "notnull" FROM pragma_table_info('workgroup_messages')`,
      { notnull: 'int' },
    )
    expect(messageColumns.find((column) => column.name === 'template_key')?.notnull).toBe(0)
    expect(messageColumns.find((column) => column.name === 'template_params_json')?.notnull).toBe(0)
  })
})

describe('RFC-274 typed room-system-message registry', () => {
  test('every closed key has valid params, a durable fallback and a round-trip decoder', () => {
    expect(EXAMPLES.map((example) => example.key)).toEqual([...WORKGROUP_SYSTEM_TEMPLATE_KEYS])
    for (const example of EXAMPLES) {
      const built = buildSystemMessage(example)
      expect(built.templateKey).toBe(example.key)
      expect(built.bodyMd.length).toBeGreaterThan(0)
      expect(parseStoredTemplateMetadata(built.templateKey, built.templateParamsJson)).toEqual(
        example,
      )
    }
    // A key of a later version is handed on: the page falls back to the stored body text.
    expect(parseStoredTemplateMetadata('futureKey', '{}')).toEqual({ key: 'futureKey', params: {} })
    expect(parseStoredTemplateMetadata('leaderNudge', '{')).toBeNull()
    expect(parseStoredTemplateMetadata('leaderNudge', null)).toBeNull()
  })

  // RFC-359 W4-D19c-tail：判据改指生产那份（中立驱动的 `messageDraft`）。合一时这条分类判据
  // 连同 `localization` 字段一起被丢掉了——**两个 provider 都少了这道关**，本次一并补回。
  test('the unique row constructor writes key+params+fallback atomically', () => {
    const row = draftSystemMessage({
      round: 0,
      authorKind: 'system',
      kind: 'system',
      bodyMd: '',
      templateKey: 'maxRoundsFailed',
      templateParams: { maxRounds: 5 },
    })
    expect(row.templateKey).toBe('maxRoundsFailed')
    expect(JSON.stringify(row.templateParams)).toBe('{"maxRounds":5}')
    expect(row.bodyMd).toContain('5')

    // 系统署名 + 无模板 + 未声明原文 ⇒ 拒绝（平台文案必须可本地化）。
    expect(() =>
      draftSystemMessage({
        round: 0,
        authorKind: 'system',
        kind: 'system',
        bodyMd: 'unclassified platform copy',
      }),
    ).toThrow('workgroup-system-message-localization-unclassified')

    // 显式声明是原文（例如用户写的目标）则放行，正文原样保留。
    expect(
      draftSystemMessage({
        round: 0,
        authorKind: 'system',
        kind: 'chat',
        bodyMd: "the goal, in the user's own words",
        localization: 'original',
      }).bodyMd,
    ).toBe("the goal, in the user's own words")
  })

  test('wire pairing is enforced while future bounded keys remain bodyMd-compatible', () => {
    const base = {
      id: 'm1',
      taskId: 't1',
      round: 0,
      authorKind: 'system' as const,
      authorMemberId: null,
      authorUserId: null,
      kind: 'system' as const,
      bodyMd: 'fallback',
      mentionMemberIds: [],
      assignmentId: null,
      triggerMessageId: null,
      createdAt: 1,
    }
    expect(
      WorkgroupMessageSchema.safeParse({
        ...base,
        templateKey: 'futureKey',
        templateParams: { value: 1 },
      }).success,
    ).toBe(true)
    expect(WorkgroupMessageSchema.safeParse({ ...base, templateKey: 'leaderNudge' }).success).toBe(
      false,
    )
    expect(
      WorkgroupMessageSchema.safeParse({
        ...base,
        authorKind: 'member',
        templateKey: 'leaderNudge',
        templateParams: {},
      }).success,
    ).toBe(false)
  })
})
