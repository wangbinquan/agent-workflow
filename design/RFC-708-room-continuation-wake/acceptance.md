# RFC-708 工作组在线接手验收

[提案](./proposal.md) · [设计](./design.md) · [实施计划](./plan.md) · [RFC-707 原始复现](../RFC-707-task-recovery-regression-coverage/first-wake.md)

## 1. 版本与前提

实现 [`f3b2fc4e3`](https://github.com/wangbinquan/agent-workflow/commit/f3b2fc4e31fa463f65d31e62e0e3a201f66226fb) 基于共享主干 `94ed8f8cf`，随后由 [`82e3b5f13`](https://github.com/wangbinquan/agent-workflow/commit/82e3b5f13b2fe5584d6932ae1525dac10727a077) 修正事务竞争处理及测试指纹。原版在三种模式中都能受理决定，但首次唤醒失败后，四个完整人工门扫描周期没有接手。本次由原应用的任务执行后台核对当前房间提交的请求，人工门扫描仍排除这类载荷。应用只追踪本实例收到的提交，进程退出后的处理仍由启动恢复负责。

本地环境为 macOS arm64、Bun 1.4.3、SQLite、独立 PostgreSQL 17.12、Chromium 和本地工作组替身。操作真实任务、数据库与工作区，未调用真实外部收件系统。共享主树另有并行工作，托管结果按提交号单列。

## 2. 服务存活，三种故障

[E2E 屏障](../../e2e/fixtures/recoveryBarrier.ts) 只在测试二进制中替换驱动入口。房间决定已经提交，首次尝试进入驱动时记录原任务、原意图和时间。下表为[在线用例](../../e2e/rfc707-room-restart.spec.ts) 的一次本地零重试结果，单位毫秒。计时从首次唤醒前开始，到独立 SQLite 连接实际读到原意图离开 pending 为止，包含认领或失败事务提交的耗时。每一格都另行核对数据库时间戳，且两项时长分别不得超过 10 秒。

| 模式 | 首次抛错后认领 | 首次迟到时认领 | 持续失败后中断 |
|---|---:|---:|---:|
| 自由协作 | 1496 | 1507 | 4101 |
| 负责人分工 | 1643 | 1581 | 4364 |
| 动态工作流 | 1486 | 1152 | 4462 |

- 抛错与迟到各为首次加一次补偿，都使用同一对身份。迟到用例等另一个调用完成认领后放行首次调用，确认旧回调实际返回。首次抛错还检查人工门工作程序的四轮记录。原意图均完成，用户没有再次发消息、确认或重启。
- 持续失败时首次加三次补偿均未认领，原意图失败，失败码 `room-wake-exhausted`，原任务中断。浏览器打开任务页核对提示。回合制从原聊天室发送一条不指定成员的非空消息，动态图点击原任务的继续按钮。提示消失，三种任务都在原 ID 上完成。
- 最终核对确认记录、分工、原运行 ID 和替身调用。回合制完成成员没有重跑。动态图拒绝第一版、批准第二版，第一版零执行，第二版两个节点各一次，报告和工作区文件匹配。未消耗启动恢复次数。
- 独立的重启六格保持原行为。手动档回合制通用恢复仍返回 403，合法消息可继续。动态图通用恢复返回 200。自动档均无需新消息。

10 秒约束仅针对服务持续可用、每轮整批读取和准入在 1 秒内完成的情形。单次观测不推断生产延迟分布。未验证数据库长时间不可用、永久阻塞或进程外单次交付保证。

## 3. 双库、后台及界面

[双库文件](../../packages/backend/tests/rfc333-human-gate-continuation-recovery.test.ts) 的 `RFC-708 online room handoff` 在两个引擎的四个标题均实际通过。

| 标题 | 观察 |
|---|---|
| an unclaimed wake has a grace period, three retries and one recoverable interruption | 真实确认。首次宽限、重复登记、抛错与空返回、一次读取异常和一次结算异常。用尽额度只重试结算。同任务后继未被原请求中断。 |
| a claimed original with a lost acknowledgement never gets a second drive | 在原任务尚未结束时认领并丢失回执，六次后续检查无新增驱动。 |
| a session never inherits another room queue, or converts a human decision into a room wake | 两个应用实例的同名请求独立。同为 rest 的人工门富载荷及不匹配的任务均不能接手或中断。 |
| provider pause and resume retain the remaining room budget | 实际后台循环和房间驱动，首次补偿后暂停再恢复，累计四次调用，随后中断。 |

[后台排空检查](../../packages/backend/tests/rfc418-port-bindings.test.ts) 在回调阻塞时先等事件循环推进，确认模块仍未暂停。释放后暂停期间没有新回调，恢复后再运行。[前端用例](../../packages/frontend/tests/task-retry-gating.test.ts) 46 项通过，含中英文恢复提示、权限和原有中断。前后端类型检查、改动文件格式、ESLint 及后端异步调用检查通过。

## 4. 复现与检视

在仓根设置可创建测试库的独立 `AW_TEST_POSTGRESQL_URL`。浏览器需要能正常启动 Chromium。

```sh
AW_TEST_PROVIDERS=sqlite,postgresql bun test --isolate --preload ./packages/backend/tests/setup.ts \
  ./packages/backend/tests/rfc333-human-gate-continuation-recovery.test.ts \
  ./packages/backend/tests/rfc418-port-bindings.test.ts
(cd packages/frontend && bun run test tests/task-retry-gating.test.ts)
bun run scripts/build-binary.ts --e2e-only
bun run e2e -- --project=chromium --workers=3 --retries=0 --reporter=list \
  e2e/rfc707-room-restart.spec.ts -g 'RFC-708|observe first wake failure'
```

首次并行构建与验证时，PostgreSQL 大夹具超出默认 5 秒，后续插入与清理冲突。仅真实房间事务用例沿用相邻同夹具用例的 30 秒限制，驱动对照改为只建所需记录。复验上述两个后端文件 25 项通过。初次 Chromium 启动受 macOS 沙箱限制，三项界面未执行。获得启动权限后重跑全部九个在线用例，首次通过。其余 21 个原必跑场景均通过。

独立功能设计检视通过。实现检视的三项问题已修正并复核通过，分别为独立连接观察时限、同来源人工门反例、真实后台额度及暂停排空。

## 5. 托管验证

**首轮 `f3b2fc4e3`**　[标准 CI](https://github.com/wangbinquan/agent-workflow/actions/runs/49726749567) 失败。SQLite 和真实 PostgreSQL 各 18 个 RFC-707 与 RFC-708 业务标题逐一匹配，Linux Chromium 的 30 个必跑场景均首次通过。[视觉回归](https://github.com/wangbinquan/agent-workflow/actions/runs/49726749644)、[Windows 平台](https://github.com/wangbinquan/agent-workflow/actions/runs/49726749649)和[维护压力检查](https://github.com/wangbinquan/agent-workflow/actions/runs/49726749646)通过。两个失败同属本次改动。

- [核心 1/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49726749567/job/153183072117) 的 RFC-359 W26 逐字检查失败。对照基线只改了房间驱动归属的三行注释。用相同还原规则计算，新旧指纹分别为 `4b694b76…` 和 `8c885108…`。更新指纹，保留整文件检查和 SQL、参数、结果比较。相关 14 项通过。
- [核心 3/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49726749567/job/153183072120) 的 RFC-662 错误码检查及其反例失败。原意图已过期时抛出对外冲突异常，新增了一个错误码调用点。本地复验表明改用已有并发冲突类仍增加调用点。最终用事务私有异常中止写入，事务外只将这一种情况转为 `false`，存储异常继续上抛。冻结的错误码清单与检查未变。

`82e3b5f13` 本地复验含恢复与工作组 49 项、RFC-662 17 项，共 66 项通过。类型、ESLint 和格式检查通过。独立实现门复核了本次修正，未发现新的功能问题。

**修正后 `82e3b5f13`**　[标准 CI](https://github.com/wangbinquan/agent-workflow/actions/runs/49728072865) 通过，20 个作业成功，含 [CI required](https://github.com/wangbinquan/agent-workflow/actions/runs/49728072865/job/153190232799)。按档跳过文档快速检查、前后端定向作业和全量迁移矩阵，共 4 个作业。[SQLite 核心 3/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49728072865/job/153187401583) 与[真实 PostgreSQL](https://github.com/wangbinquan/agent-workflow/actions/runs/49728072865/job/153187401596) 各有第 3 节四条业务用例的成功记录。前者另有后台排空与恢复用例。两个引擎的完整核对范围见 [RFC-707 复查结果](../RFC-707-task-recovery-regression-coverage/follow-up.md#5-补测与独立查漏)。

从 Linux Chromium 四片的 `Required E2E passed` 行提取场景编号，与[必跑清单](../../scripts/ci/e2e-capability-evidence.ts)逐一比对，30 个编号均仅出现一次，首轮状态均为通过。[1/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49728072865/job/153187823629) 未分配必跑场景。[2/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49728072865/job/153187823631) 通过 17 项，其中 9 项在线唤醒、6 项重启、2 项人工门。[3/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49728072865/job/153187823534) 通过 12 项 G1 至 G4 对照。[4/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49728072865/job/153187823667) 通过 1 项等待中的澄清和评审。

下表为修正后第 2 片独立连接首次读到认领、完成或失败的耗时，单位毫秒。抛错与迟到各观察到 2 次尝试，耗尽均为 4 次。时间不包含中断后用户按提示继续的操作。

| 模式 | 首次抛错 | 首次迟到 | 持续失败 |
|---|---:|---:|---:|
| 自由协作 | 1115 | 1243 | 4164 |
| 负责人分工 | 1123 | 1645 | 4382 |
| 动态工作流 | 1748 | 1867 | 4678 |
