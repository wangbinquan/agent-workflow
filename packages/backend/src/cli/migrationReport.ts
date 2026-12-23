// RFC-310 PR-9 T96（报告半）—— `agent-workflow migration-report`。
//
// 对 legacy `capability_templates` / `repo_capability_config` 跑一次 T94 分析
// 并打印可审计报告（默认人读表格，`--json` 原样 JSON）。只读：分析每次现算
// （可推导、成本低），不落库也不建 candidate——T95 落库由 cutover runbook 的
// materialize 步骤显式触发。daemon 无需在跑（直接开 db，与 migrate 同姿势）。
//
// RFC-474：分析与人读渲染是 development-automation 的。RFC-734：开库、分析、关库是 bootstrap 交入的一个函数
// （`commandBootstraps.ts` 的 `readLegacyAssetMigrationReport`）；本处理器只选输出格式。

/** One finished analysis; the database it read is closed again. */
export interface MigrationReportReading {
  readonly report: unknown
  /** The report as a table for people. */
  readonly render: () => string
}

export async function migrationReportCommand(
  args: readonly string[],
  read: () => Promise<MigrationReportReading>,
): Promise<{ output: string }> {
  const asJson = args.includes('--json')
  const { report, render } = await read()
  return { output: asJson ? `${JSON.stringify(report, null, 2)}\n` : `${render()}\n` }
}
