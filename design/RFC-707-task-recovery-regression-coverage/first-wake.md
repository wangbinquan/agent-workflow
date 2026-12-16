# 工作组确认已提交，在线首次驱动失败后未见接手

**后续处置**　2026-12-15 独立批准 [RFC-708](../RFC-708-room-continuation-wake/proposal.md)。由当前应用的任务执行模块按原请求接手，最多补偿 3 次。健康条件与中断处置见[技术设计](../RFC-708-room-continuation-wake/design.md)。下文保留修复前的观察，原命令在新版本上会执行恢复断言。

**RFC-707-T10 · 复查基线。** [实施后复查](./follow-up.md)在共享主树 `c6fd7c651` 重新构建后端与本地替身，再次运行下列三种模式。每种确认请求均返回 200，四个已完成周期内各有 0 次入选、0 次驱动、0 次新增代理调用，任务与原请求均为 `pending`。下表保留首轮任务身份。当时的诊断用例只要求完成观察。

## 现象与复现

在 RFC-707 实现 `f88417f69` 的 E2E 二进制上，用本地 SQLite、同一个服务实例和工作组替身分别执行三种模式。在房间决定已提交、首次驱动即将进入时，测试构建让该次调用抛错。保留真实异常处理、后台调度和持久化读取。确认接口返回 200 后不重启、不再确认、不发房间消息，测试不代发第二次唤醒。

```sh
bun run scripts/build-binary.ts --e2e-only
bun run e2e -- --project=chromium --workers=3 --retries=0 --reporter=list \
  e2e/rfc707-room-restart.spec.ts -g 'RFC-707 observe first wake failure'
```

在 [E2E 屏障](../../e2e/fixtures/recoveryBarrier.ts) 中，下一次串行扫描开始时记录上一个周期的候选和实际驱动。下表来自 [三项在线观察](../../e2e/rfc707-room-restart.spec.ts) 的 `first-wake.json`。每行均记录到四个已完成周期。对应任务在这些周期内入选 0 次、派发 0 次，新增代理调用 0 次。任务及原请求的最后状态均为 `pending`。

| 模式 | 原任务 ID | 已提交请求 ID | 决定 |
|---|---|---|---|
| 自由协作 | `01M9YDFY2EN2099JKFBT0X3996` | `01M9YDG4D27G37JGP4MFYZG35J` | 已批准 |
| 负责人分工 | `01M9YDGAW8ST916PYC3ZP852MD` | `01M9YDGMWNHCJM65F5NGPXXA4R` | 已批准 |
| 动态工作流 | `01M9YDGV3HZ7ZVYNM6Z1V44BNM` | `01M9YDGYGSYY39D3BJGBKP0HNC` | 拒绝一次后第二版已进入 executing |

## 复查时的影响与待裁定事项

用户已获得提交成功的回执，观察窗口内未看到继续执行或可操作的失败。原有 [房间驱动](../../packages/backend/src/modules/task-execution/application/drive/roomContinuation.ts) 记录首次唤醒的异常。[人工门扫描](../../packages/backend/src/modules/task-execution/infrastructure/taskExecutionIntentPersistence.ts) 排除这类工作组请求。不能直接把房间请求交给人工门处理。

接下来需要为已提交请求决定在线接手方、重试边界、失败展示以及迟到的首次驱动如何避免重复执行。届时应以原请求身份、已批准版本、已完成成员不重跑及可观察的终态验收。当前证据限定为四个已完成周期，不推断永久卡住，不设恢复时限。重启六格的成功结果另见[验收记录](./acceptance.md)。

## T10 原定验收要求

- 设计评审先明确在线接手者、恢复时限、重试上限、用户能看到和执行的失败处置。评估首次调用迟到或结果不明时，如何核对原请求并避免重复驱动。此登记没有选定重试机制。
- 获批的修复应保留上述三种模式的异常注入。在服务存活、原请求已提交且用户无新操作的条件下，逐项核对约定时限内的实际进展或可操作失败。增加迟到驱动对照，记录任务、原请求、批准版本、已完成成员和外部效果。维护现有重启六格。
- 记录实施版本、运行命令、每个模式的实际结果及 CI 证据。未收集到目标、只有扫描轮数或只观察到 HTTP 200 均不能作为恢复成功。

## 修复与复验

[`f3b2fc4e3`](https://github.com/wangbinquan/agent-workflow/commit/f3b2fc4e31fa463f65d31e62e0e3a201f66226fb) 由任务执行后台按原 ID 接手。持续未认领时只中断原任务并结算对应请求。回合制用户在原房间发送一条不指定成员的普通消息即可继续，动态图使用“继续任务”。三种模式的首次异常、迟到、耗尽均经独立连接观察和结果核对，耗尽后在浏览器完成操作。时限、身份、版本和实际调用见 [RFC-708 验收记录](../RFC-708-room-continuation-wake/acceptance.md)。
