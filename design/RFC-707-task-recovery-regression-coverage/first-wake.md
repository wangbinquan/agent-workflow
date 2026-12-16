# 工作组确认已提交，在线首次驱动失败后未见接手

**状态**　开放，2026-12-15。由任务执行模块的工作组恢复维护者跟进，协作模块核对请求归属。调度策略另行评审。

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

## 影响与待裁定事项

用户已获得提交成功的回执，观察窗口内未看到继续执行或可操作的失败。原有 [房间驱动](../../packages/backend/src/modules/task-execution/application/drive/roomContinuation.ts) 记录首次唤醒的异常。[人工门扫描](../../packages/backend/src/modules/task-execution/infrastructure/taskExecutionIntentPersistence.ts) 排除这类工作组请求。不能直接把房间请求交给人工门处理。

接下来需要为已提交请求决定在线接手方、重试边界、失败展示以及迟到的首次驱动如何避免重复执行。届时应以原请求身份、已批准版本、已完成成员不重跑及可观察的终态验收。当前证据限定为四个已完成周期，不推断永久卡住，不设恢复时限。重启六格的成功结果另见[验收记录](./acceptance.md)。
