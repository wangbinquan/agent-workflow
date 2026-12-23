// RFC-517 — 数字员工、系统运维与任务执行从模块根迁出的运行期逻辑（RFC-294 S10）。
//
// 行为：平台清单参与者、员工定义视图、文件库启动准备、schema 计划核对、暂存还原后的工件释放、任务执行模块的认领 / 暂停 / 销毁与关停控制器。
// 位置与模块根的形状由一般规则管（rfc515-composition-assembly-only、RFC-376 的分层门）。
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { composeDigitalEmployeePlatformInventoryParticipant } from '@/modules/digital-employee/application/platformInventoryParticipant'
import { createEmployeeDefinitionViewProjection } from '@/modules/digital-employee/application/employeeDefinitionView'
import { requireSchemaPlanForContract } from '@/modules/system-operations/application/schemaPlanAdmission'
import { releaseArtifactAfterStageRestore } from '@/modules/system-operations/application/stageRestoreArtifactRelease'
import { prepareFileDatabaseProviderForBoot } from '@/modules/system-operations/infrastructure/local/fileDatabaseProviderBoot'
import {
  ProviderTaskExecutionModule,
  TaskExecutionModule,
  createTaskExecutionShutdownController,
} from '@/modules/task-execution/infrastructure/taskExecutionModule'
import { acquireLock } from '@/platform/execution/local/daemonLock'
import { removeTempDirSync } from './fixtures/tempDir'

describe('RFC-517 ④ 行为', () => {
  test('平台清单参与者：按授权面过滤、按语言取文本、按名字与 id 排序，工具按 id 去重', async () => {
    const typeRef = { typeId: 'dev', revision: 2 }
    const filtered: unknown[] = []
    const row = (id: string, extra: Record<string, unknown>) => ({
      id,
      typeRef,
      ownerUserId: 'u',
      visibility: 'public',
      ...extra,
    })
    const participant = composeDigitalEmployeePlatformInventoryParticipant({
      queries: {
        listEmployees: async () => [
          row('e2', { name: 'beta' }),
          row('e1', { name: 'alpha' }),
          row('e0', { name: 'hidden', ownerUserId: 'x', visibility: 'private' }),
        ],
        listTypes: async () => [
          {
            typeRef,
            authoringManifest: { workItems: [{ workItemRef: 'w1' }, { workItemRef: 'w2' }] },
          },
        ],
        listJobTemplates: async () => [
          row('j2', { name: 'job', draft: { description: '' } }),
          row('j1', { name: 'job', draft: { description: { 'zh-CN': '中文', en: 'English' } } }),
        ],
        listTools: async (_typeRef: unknown, workItemRef: string) => [
          row('shared', {
            workItemRef: 'w1',
            origin: 'platform',
            content: { displayName: { en: 'Shared' }, description: null },
          }),
          row(`only-${workItemRef}`, {
            workItemRef,
            origin: 'custom',
            content: { displayName: '', description: 'custom text' },
          }),
        ],
      } as never,
      access: {
        async filterVisibleRows(
          authority: { readonly userId: string },
          type: string,
          rows: readonly {
            readonly id: string
            readonly ownerUserId: string | null
            readonly visibility: string
          }[],
        ) {
          filtered.push([type, rows.map((item) => item.id)])
          return rows.filter(
            (item) => item.visibility === 'public' || item.ownerUserId === authority.userId,
          )
        },
      } as never,
    })
    const authority = { source: 'session', userId: 'u' } as never
    expect(await participant.listVisibleRows('employee_definition', authority)).toEqual([
      { id: 'e1', name: 'alpha', description: 'type dev@2' },
      { id: 'e2', name: 'beta', description: 'type dev@2' },
    ])
    expect(await participant.listVisibleRows('employee_job_template', authority)).toEqual([
      { id: 'j1', name: 'job', description: 'English' },
      { id: 'j2', name: 'job', description: 'type dev@2' },
    ])
    expect(await participant.listVisibleRows('employee_tool', authority)).toEqual([
      { id: 'only-w1', name: 'only-w1', description: 'custom text (w1)' },
      { id: 'only-w2', name: 'only-w2', description: 'custom text (w2)' },
      { id: 'shared', name: 'Shared', description: 'platform tool (w1)' },
    ])
    expect(filtered).toEqual([
      ['employee_definition', ['e2', 'e1', 'e0']],
      ['employee_job_template', ['j2', 'j1']],
      ['employee_tool', ['shared', 'only-w1', 'only-w2']],
    ])
  })

  test('员工定义视图：版本、工作范围与岗位版本缺一即抛原文错误；齐全时记下每个绑定的来源', async () => {
    const binding = (laneId: string, slotRef: string) => ({
      laneId,
      slotRef,
      adapterRef: `${laneId}/${slotRef}`,
    })
    const record = {
      id: 'emp-1',
      name: 'Employee',
      typeRef: { typeId: 'dev', revision: 1 },
      configuration: {
        jobTemplateRef: { id: 'job', revision: 3 },
        adapterOverrides: [binding('l1', 's1')],
      },
      currentRevision: 2,
      ownerUserId: 'u',
      visibility: 'private',
      createdAt: 1,
      updatedAt: 2,
    }
    const revision = {
      content: {
        workScopeRef: { id: 'scope', revision: 1 },
        exactAdapterBindings: [binding('l1', 's1'), binding('l2', 's2')],
      },
    }
    const reads: unknown[] = []
    const store = (overrides: Record<string, unknown> = {}) =>
      ({
        async getEmployeeDefinitionRevision(ref: unknown) {
          reads.push(['definition', ref])
          return revision
        },
        async getWorkScopeRevision(ref: unknown) {
          reads.push(['scope', ref])
          return { encodedScope: 'scope-document' }
        },
        async getJobTemplateRevision(ref: unknown) {
          reads.push(['job', ref])
          return { content: { defaultAdapterBindings: [binding('l2', 's2')] } }
        },
        ...overrides,
      }) as never
    const view: unknown = await createEmployeeDefinitionViewProjection(store())(record as never)
    expect(view).toEqual({
      id: 'emp-1',
      name: 'Employee',
      typeRef: record.typeRef,
      configuration: record.configuration,
      revision: 2,
      definition: revision.content,
      inheritedAdapterBindings: [binding('l2', 's2')],
      adapterBindingSources: [
        { ...binding('l1', 's1'), source: 'employee-override' },
        { ...binding('l2', 's2'), source: 'job-default' },
      ],
      workScope: 'scope-document',
      ownerUserId: 'u',
      visibility: 'private',
      createdAt: 1,
      updatedAt: 2,
    })
    expect(reads).toEqual([
      ['definition', { id: 'emp-1', revision: 2 }],
      ['scope', revision.content.workScopeRef],
      ['job', record.configuration.jobTemplateRef],
    ])
    const missing = async () => null
    for (const [overrides, input, message] of [
      [{}, { ...record, currentRevision: null }, 'employee has no current revision: emp-1'],
      [{ getEmployeeDefinitionRevision: missing }, record, 'employee revision is missing: emp-1'],
      [{ getWorkScopeRevision: missing }, record, 'employee work scope is missing: emp-1'],
      [{ getJobTemplateRevision: missing }, record, 'employee job revision is missing: emp-1'],
    ] as const)
      await expect(
        createEmployeeDefinitionViewProjection(store(overrides))(input as never),
      ).rejects.toThrow(message)
  })

  test('schema 计划核对：计划属于契约时放行，不属于时抛原文错误', () => {
    expect(() =>
      requireSchemaPlanForContract({ contractDigest: 'd1' } as never, { digest: 'd1' } as never),
    ).not.toThrow()
    expect(() =>
      requireSchemaPlanForContract({ contractDigest: 'd1' } as never, { digest: 'd2' } as never),
    ).toThrow('postgresql-system-operations-schema-plan-mismatch')
  })

  test('暂存还原：无论成败都释放这次上传的工件，结果与错误照传', async () => {
    const released: unknown[] = []
    const artifacts = { release: (ref: never) => void released.push(ref) }
    const staged = releaseArtifactAfterStageRestore(
      {
        execute: async (_context: unknown, input: { artifactRef: string }) => ({
          staged: input.artifactRef,
        }),
      } as never,
      artifacts,
    )
    expect(Object.isFrozen(staged)).toBe(true)
    const result: unknown = await staged.execute(
      {} as never,
      { artifactRef: 'artifact-1' } as never,
    )
    expect(result).toEqual({
      staged: 'artifact-1',
    })
    const failing = releaseArtifactAfterStageRestore(
      {
        execute: async () => {
          throw new Error('rfc517-stage-failed')
        },
      } as never,
      artifacts,
    )
    await expect(
      failing.execute({} as never, { artifactRef: 'artifact-2' } as never),
    ).rejects.toThrow('rfc517-stage-failed')
    expect(released).toEqual(['artifact-1', 'artifact-2'])
  })

  test('文件库启动准备：新装成功与失败之后升级锁都不再被占', async () => {
    const home = mkdtempSync(join(tmpdir(), 'rfc517-boot-'))
    try {
      const lockPath = join(home, '.daemon.lock')
      const input = (dir: string) => ({
        config: { provider: 'sqlite' as const },
        contract: getLogicalSchemaContract(),
        liveSchema: persistenceSchemaBinding,
        sqlitePath: join(dir, 'db.sqlite'),
        generationPointerPath: join(dir, 'database-generation.json'),
        operationsRoot: join(dir, 'database-migrations'),
        lockPath,
        sqliteOptions: {},
        backupOnMigration: false,
      })
      const prepared = await prepareFileDatabaseProviderForBoot(input(home))
      try {
        expect(prepared.runtime.provider).toBe('sqlite')
      } finally {
        await prepared.runtime.close()
      }
      acquireLock(lockPath).release()
      const broken = join(home, 'broken')
      mkdirSync(broken)
      writeFileSync(join(broken, 'database-generation.json'), 'not a generation pointer')
      await expect(prepareFileDatabaseProviderForBoot(input(broken))).rejects.toThrow()
      acquireLock(lockPath).release()
    } finally {
      removeTempDirSync(home)
    }
  })

  test('任务执行模块：认领失败时退还许可并重抛；暂停与销毁缺理由时拒绝；销毁后不再认领', async () => {
    const failing = new ProviderTaskExecutionModule('rfc517-provider', {
      ownership: {
        claimPendingIntent: async () => {
          throw new Error('rfc517-claim-failed')
        },
      },
    } as never)
    await expect(failing.claimPersisted({ intentId: 'intent-1' })).rejects.toThrow(
      'rfc517-claim-failed',
    )
    const idle = failing.awaitIdle().then(() => true)
    expect(await Promise.race([idle, Bun.sleep(100).then(() => false)])).toBe(true)
    const module = new TaskExecutionModule('rfc517-module')
    await expect(module.pause('')).rejects.toThrow('task execution module pause requires a reason')
    await expect(module.dispose('')).rejects.toThrow(
      'task execution module disposal requires a reason',
    )
    expect(await module.pause('freeze')).toEqual([])
    expect(() => module.claimGate.enter()).toThrow('paused for provider-session freeze')
    module.resume()
    module.claimGate.leave(module.claimGate.enter())
    expect(await module.dispose('stop')).toEqual([])
    await expect(module.claim({ db: {} as never, intentId: 'intent-2' })).rejects.toThrow(
      'task execution admission is sealed for daemon shutdown',
    )
  })

  test('关停控制器：无预算时直接中止，有预算时等销毁完成；都封闭模块并交回仍活着的任务', async () => {
    for (const budgetMs of [0, 50]) {
      const module = new TaskExecutionModule(`rfc517-shutdown-${budgetMs}`)
      const controller = createTaskExecutionShutdownController(module)
      expect(await controller.shutdownActive('rfc517-stop', budgetMs)).toEqual([])
      expect(() => module.claimGate.enter(), String(budgetMs)).toThrow('sealed for daemon shutdown')
    }
  })
})
