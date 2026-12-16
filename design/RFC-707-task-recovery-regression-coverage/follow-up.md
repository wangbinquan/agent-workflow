# RFC-707 实施后复查与补测

[提案](./proposal.md) · [分工与验收](./plan.md) · [首轮验收](./acceptance.md) · [首次唤醒记录](./first-wake.md)

**2026-12-15，复查基线。** 原版上的运行风险是工作组首次唤醒失败后未见接手。另有三种人为引入的错误逃过选测，两条候选测试在双库均可拦截。原 AC-01 至 AC-07 的完成记录保留。第 1 至 4 节描述复查时的证据，后续交付见[第 5 节](#5-补测与独立查漏)及 [RFC-708](../RFC-708-room-continuation-wake/proposal.md)。

| 计划项 | 维护者从哪里开始 | 成功的判据 |
|---|---|---|
| T8 指定恢复范围 | [范围测试](../../packages/backend/tests/rfc108-auto-resume.test.ts) | 只恢复 A 时，符合恢复条件的已答澄清 B、仓库准备 C 均无副作用。选中 B、C 时各走正确路径。 |
| T9 多笔人工门接手 | [启动交接测试](../../packages/backend/tests/rfc333-human-gate-continuation-recovery.test.ts) | 两个任务的原请求均能越过启动清理，在同一轮各派发一次，普通恢复零派发。 |
| T10 在线首次唤醒 | [现场与待决事项](./first-wake.md) | 明确接手方、时限、失败展示和迟到驱动去重。经产品变更批准后才能实施。 |
| T11 新一轮独立查漏 | 本页末节 | 变换条件后保留可复查的行为差异，标清已确认契约与待裁定事项。 |

## 1. 为什么现有测试会放行

**T8 · 名单外的任务换了类型。** AC-03 检查普通中断、仍在等回答的任务。真正等人的任务就算没做范围过滤也不会恢复。AC-05 检查了已答澄清和仓库准备，但允许全量扫描。把两组放在一起，才能验证特殊任务尊重指定范围。

[托管启动](../../packages/backend/src/bootstrap/daemonApplication.ts) 的 `hosted-targeted-resume` 只在接管集合非空时调用[恢复命令](../../packages/backend/src/modules/task-execution/composition/taskAutoResume.ts)。[筛选位置](../../packages/backend/src/modules/task-execution/application/recovery/autoResume.ts) 位于普通恢复和准备重试的分流之前。只选 A 是入口可传的情况。空列表在服务边界验证。本轮未运行真实托管平台。

- 同库准备普通中断 A、已答澄清但继续节点中断的 B、工作树尚未建立且有准备记录的 C。先保存 B、C 的状态、次数、窗口起点、暂停标志和恢复历史。
- 依次传 `[A]` 和 `[]`。第一次仅恢复 A，第二次两条路径均不执行。两次都要求 B、C 不计次、不写事件、不进入已恢复或跳过名单。
- 再传 `[B, C]`。B 经普通恢复，C 重试准备，各记一次尝试和一次成功事件。这个正向对照能排除 B、C 本来就不符合条件的假通过。

**T9 · 同一个接手方同时有两笔请求。** 已有工作程序测试直接驱动两笔请求，未先重启。AC-02 的同库交接覆盖多种接手方，只有一笔待保留的人工评审。若[启动回收](../../packages/backend/src/modules/task-execution/infrastructure/taskRecoveryOperations.ts) 仅保留第一笔，两个测试仍能通过。

- 独立实验通过 `acceptHumanGateDecisionTx` 分别提交两个任务的评审。确认清理前有两对不同的 `(taskId, continuationRef)`，然后运行 `reapOrphanRuns`、普通自动恢复和[人工门工作程序](../../packages/backend/src/modules/collaboration/application/humanGateContinuationWorker.ts) 的一次扫描。
- 候选用例复用 `seedIntent` 构造两笔同一时刻已持久化的待继续请求。普通恢复收到零笔，人工门接到原来的两对身份各一次。只比较身份和次数，不依赖返回顺序。测试止于驱动边界，不能证明两个任务最终完成。保留原 AC-02 的真实提交和重启测试。

## 2. 可复现的故障与判定

按[原故障对照流程](./design.md)在独立测试进程内一次只改变一个判断。使用上述两个测试文件和原有双库夹具，分别跑未改动、等价改写和每一个故障版本。验证目标确已加载且命中了指定业务断言。加载失败、夹具异常、超时、跳过或用例数量意外改变均为无效实验。常规 CI 只运行健康业务用例。

| 编号 | 故意改变的行为 | 15 文件中失败条数 | 预期发现位置 |
|---|---|---:|---|
| N1 | 只接受指定名单的首项 | 4 | 已有多任务分发断言 |
| N2 | 仅在 `t.status === 'interrupted'` 时应用原名单过滤 | **0** | T8，名单外 B 被派发 |
| N3 | 每次尝试都把窗口起点改为当前时间 | 2 | 已有窗口边界及额度断言 |
| N4 | 计算 `preservedTaskIds` 时，过滤旧式请求后只保留第一项 | **0** | T9，少一笔人工门驱动，多一笔普通恢复 |
| N5 | 人工解除暂停时只重置次数和暂停标志，保留旧窗口起点 | 1 | 已有解除暂停断言 |
| N6 | 仅在 `t.worktreePath` 非空时应用原名单过滤 | **0** | T8，名单外 C 被重试准备 |

**复查基线**　共享主树 `c6fd7c651f0096cd25a03fdcbaf7e4729f57c486`，macOS arm64、Bun 1.4.3、SQLite、PostgreSQL 17.12。主树另有并行开发。两处故障注入目标、三份恢复主测试及 RFC-707 进程用例相对 `b9c2de8bb` 未变。数字描述这次本机观察，不是固定用例数量门槛。

- [原 14 文件](./design.md) 186 条，加 [协调器测试](../../packages/backend/tests/rfc386-task-drive-coordinator-factory.test.ts) 共 215 条。F1 至 F5 各触发 1、5、1、1、2 条失败。等价改写筛选映射、范围判断各 215 条通过。六个独立探针逐项证实 N1 至 N6 的业务差异。
- 扩展到 28 文件，311 条执行、3 条跳过。N2、N4、N6 各自仍无失败。实际加载范围判断的有 10 文件，加载启动回收目标的有 26 文件。另有一份进程治理测试在受限环境连基线也失败，未计入。单独复测原版和 N4 各 5 条通过。未对整个托管 CI 注入故障。
- 三份仓内恢复测试双库共 93 条通过。独立探针共 29 条通过，含 SQLite HTTP。两库普通任务与已答澄清的恢复前值分别为 `interrupted` 和 `awaiting_human`，HTTP 读取的已答澄清前值也正确。各组有交集。

**只取 T8、T9 对应的两个文件进行双库对照。** 复查时两个候选用例仅在测试进程中加载，每个用例在两个数据库各运行一次，当时 CI 尚未包含它们。

| 同一组测试 | 原实现 | 两个等价改写各自 | N2 | N4 | N6 |
|---|---:|---:|---:|---:|---:|
| 仓内现状 | 35 过 | 35 过 | 35 过 | 35 过 | 35 过 |
| 加两条候选测试 | 39 过 | 39 过 | 37 过、2 失败 | 37 过、2 失败 | 37 过、2 失败 |

每一列的两次预期失败分别来自 SQLite 和 PostgreSQL，N2、N6 均命中 T8，N4 命中 T9。按含数据库名的完整失败标题去除 Bun 汇总重复行后核对失败数。原实现未观测到这三种错误。

## 3. 两条已试跑的候选用例

以下片段保留为复查时的候选样本。正式用例补充了历史内容、任务状态与请求载荷的约束。实际提交、双库标题、故障对照和日常 CI 见[第 5 节](#5-补测与独立查漏)。

### T8 · rfc108-auto-resume.test.ts

插在 `RFC-707 recovery selection, cost and history` 内，紧接原 AC-03 范围矩阵。

```ts
  test('AC-03 targeted recovery leaves answered and preparing tasks alone until selected', async () => {
    const { db } = harness
    const plain = await seed(db)
    const answered = await seed(db, 'answered')
    const prep = await seed(db, 'prep')
    const excluded = await Promise.all([state(db, answered), state(db, prep)])
    const resumed: string[] = []
    const retried: string[] = []
    const command = composeTaskAutoResumeCommand({
      recovery: recovery(db),
      resume: {
        async resume(id) {
          resumed.push(id)
          await dispatch(db, id)
        },
      },
      repositoryPreparation: {
        async retry(id) {
          retried.push(id)
          await dispatch(db, id)
        },
      },
    })

    for (const taskIds of [[plain], []]) {
      const result = await command.run({ taskIds, breaker })
      expect({ resumed, retried }).toEqual({ resumed: [plain], retried: [] })
      expect(result).toEqual({ resumed: taskIds, skipped: [] })
      expect(await Promise.all([state(db, answered), state(db, prep)])).toEqual(excluded)
    }

    // Positive control. Both excluded tasks really are eligible for recovery.
    const result = await command.run({ taskIds: [answered, prep], breaker })
    expect(result.resumed.slice().sort()).toEqual([answered, prep].sort())
    expect(result.skipped).toEqual([])
    expect({ resumed, retried }).toEqual({ resumed: [plain, answered], retried: [prep] })
    for (const id of [answered, prep]) {
      const after = await state(db, id)
      expect(after).toMatchObject({ status: 'pending', attempts: 1 })
      expect(after.events.filter((event) => event.kind === 'auto-resume')).toHaveLength(1)
    }
  })
```

### T9 · rfc333-human-gate-continuation-recovery.test.ts

插在 `RFC-707 AC-02 continuation owners` 内，与现有混合接手用例并列。

```ts
  test('AC-02 two pending human gates keep their original owners across one boot', async () => {
    const { db } = harness
    const expected = ['a', 'b'].map((id) => ({
      taskId: 'pending-task-' + id,
      continuationRef: 'original-intent-' + id,
    }))
    for (const { taskId, continuationRef } of expected) {
      await seedIntent(db, {
        id: continuationRef,
        taskId,
        kind: 'gate-continuation',
        state: 'pending',
        createdAt: NOW,
      })
    }
    const operations = recovery(db)
    const store = new DrizzleTaskExecutionIntentPersistence(db)
    const ordered = (items: readonly PendingHumanGateContinuation[]) =>
      [...items].sort((a, b) => a.taskId.localeCompare(b.taskId))
    expect(ordered(await store.listPendingGateContinuations())).toEqual(expected)
    await reapOrphanRuns(operations)
    const ordinary: string[] = []
    await autoResumeInterruptedTasks({
      operations,
      breaker: { maxPerWindow: 2, windowMs: 1000 },
      async resume(id) {
        ordinary.push(id)
      },
    })
    const driven: PendingHumanGateContinuation[] = []
    const worker = createHumanGateContinuationWorkerDefinition({
      listPending: () => store.listPendingGateContinuations(),
      async drive(item) {
        driven.push(item)
      },
    })
    await worker.runCycle()
    expect({ ordinary, driven: ordered(driven) }).toEqual({ ordinary: [], driven: expected })
  })
```

## 4. 原版运行观察与下一轮边界

使用当前主树重新构建后端及两个本地替身，复用现有前端构建。Chromium 零重试执行 24 项，其中 21 个必跑键首次通过，3 个属于 T10 诊断。逐一删去或将 21 条结果改为跳过，用 Linux 四片计划离线核对，42 个反例均被执行证据检查拒绝。

- **T10 · 在线唤醒。** 复现步骤、结果和需作出的产品决定见[独立记录](./first-wake.md)。在服务存活时观察到的等待不能用重启成功抵消，四轮观察也不等于恢复时限。
- **分片澄清。** [能力账本](../../architecture/e2e-capability-ledger.json) 共 843 项，842 项标记 covered，`HUMAN-02` 仍为 gap。原[旧分片标题](../../e2e/clarify.spec.ts) 实跑 1 条跳过、0 通过。保留原归属与销项条件。
- **G4 · 投递。** [本地接收方对照](../../e2e/rfc707-execution.spec.ts) 在发送前和发送后中断，两种切点均执行两次，工作区均留一行。普通追加分别收到 1、2 份，按业务键去重均收到 1 份。未接触真实外部收件方。是否要求端到端单次交付仍待集成负责人确认。
- **T11 · 下一轮。** 建议先固定 T8、T9，再独立变化一项条件。例如两笔接手中一笔失败再重启，或迟到的首次驱动与补偿并发。记录原请求归属、实际驱动次数、用户可见结果与外部效果。遇到没有约定的结果，交产品裁定后再决定断言。三种漏检细化了适用条件，不能由此推断全模块业务行为已经穷尽。

## 5. 补测与独立查漏

[`f3b2fc4e3`](https://github.com/wangbinquan/agent-workflow/commit/f3b2fc4e31fa463f65d31e62e0e3a201f66226fb) 包含下列三条防护，均在原有 `describeEachProvider` 组中执行。原版的在线唤醒问题归 [RFC-708](../RFC-708-room-continuation-wake/acceptance.md)，经单独批准后修复。复查中 N2、N4、N6 的错误来自受控改动，原实现通过健康对照。

| 任务 | 文件与双库共用标题 | 断言 |
|---|---|---|
| T8 | [rfc108-auto-resume](../../packages/backend/tests/rfc108-auto-resume.test.ts) · `AC-03 targeted recovery leaves answered and preparing tasks alone until selected` | 选 A 和空集时逐项比较 B、C 的状态、额度、窗口、暂停和全部事件。选 B、C 后分别走普通恢复和准备重试，前值为 awaiting_human 和 interrupted。 |
| T9 | [rfc333-human-gate-continuation-recovery](../../packages/backend/tests/rfc333-human-gate-continuation-recovery.test.ts) · `AC-02 two pending human gates keep their original owners across one boot` | 同时刻两笔评审请求在同库回收后仍各有 pending 任务。普通恢复没有接手，工作程序一次扫描收到原来的两对身份，次序不限。 |
| T11 | [同一文件](../../packages/backend/tests/rfc333-human-gate-continuation-recovery.test.ts) · `T11 only the unclaimed gate survives a partial failure and the next boot` | 将故障移到第一笔认领之前。第二笔实际认领，任务从 pending 经 running 到 done 并释放归属。同库执行启动回收和普通扫描后，新工作程序只驱动首笔。 |

**T11 现象与边界**　首轮尝试两次，一次失败，一次完成。下一轮只尝试未认领的原请求一次。最终两任务均 done，两笔原请求均 completed，成功驱动标记各一次。记录来自真实持久化、受控驱动回调和同库重建工作程序。这里没有重启操作系统进程，也没有请求外部收件方。原请求在认领之前失败的行为已有依据，认领后发生结果不明的外部投递仍按 G4 单独判定。

**验证方法**　macOS arm64、Bun 1.4.3、SQLite 与独立 PostgreSQL 17.12。在仓根设置独立测试库的 `AW_TEST_POSTGRESQL_URL` 后执行下面命令。

```sh
AW_TEST_PROVIDERS=sqlite,postgresql bun test --isolate --preload ./packages/backend/tests/setup.ts \
  ./packages/backend/tests/{rfc108-auto-resume,rfc333-human-gate-continuation-recovery}.test.ts
```

按首轮验收的方式在独立 Bun 进程加载临时 preload，每次只改一处。对照源码唯一匹配、模块加载和表达式实际执行标记，逐项比较用例标题和引擎。N7 在 [人工门工作程序](../../packages/backend/src/modules/collaboration/application/humanGateContinuationWorker.ts) 的失败回调后退出本轮循环，以检验第一笔失败会不会遗漏另一笔。Q1 合并筛选和映射，Q2 用可选 includes 严格等于 false 判断范围。故障不会写回生产文件或进入常规 CI。

独立实现检视后补充 T9 的任务状态校验。首轮 T11 夹具直接拼接执行上下文，释放时沿用认领版本，实际生命周期拒绝了两种写法。改用已有上下文工厂和本次结算时的归属版本，区分预期的首次异常和所有其他错误。夹具失败不计入检出。

**双库结果**　补上 T8、T9 和 T11 后，两个文件共 41 项。加入 RFC-708 的四条双库用例后为 49 项。对 `f3b2fc4e3` 的实现重新对照全部 49 项，逐个标题及数据库一致，未跳过。表中的两条失败均为同一条用例在两个数据库各一次。

| 版本 | 通过 / 失败 | 实际差异 |
|---|---|---|
| 健康实现 | 49 / 0 | T8、T9、T11 在 SQLite 和 PostgreSQL 均实际通过 |
| N2 | 47 / 2 | T8 只选 A 却额外派发已答澄清 B |
| N4 | 47 / 2 | T9 有一笔原请求落到普通恢复 |
| N6 | 47 / 2 | T8 只选 A 却额外重试仓库准备 C |
| N7 | 47 / 2 | T11 第一笔失败后未完成同批另一笔，实际完成 0，预期 1 |
| Q1 和 Q2 分别执行 | 49 / 0 | 两个等价改写均通过 |

以上对照未发现新的漏检，未覆盖的问题归属仍见第 4 节。工作流分片澄清 `HUMAN-02` 继续由任务执行模块跟进。外部投递策略由集成负责人裁定。

**后续修正**　[首轮 CI](https://github.com/wangbinquan/agent-workflow/actions/runs/49726749567) 两个后端分片失败，原因与处理见 [RFC-708 验收第 5 节](../RFC-708-room-continuation-wake/acceptance.md#5-托管验证)。修正 `82e3b5f13` 仅涉及房间中断时事务内的竞争处理和一处注释对应的测试指纹。三个故障注入位置及其测试未变，健康实现复验的 49 个标题与引擎和上表逐一相同。

**日常 CI**　[`82e3b5f13` 标准档](https://github.com/wangbinquan/agent-workflow/actions/runs/49728072865) 通过。根据作业日志中的实际通过行核对，T8 见 [SQLite 核心 1/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49728072865/job/153187401673)，T9、T11 见 [SQLite 核心 3/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49728072865/job/153187401583)。[真实 PostgreSQL](https://github.com/wangbinquan/agent-workflow/actions/runs/49728072865/job/153187401596) 同时通过三项。另含[核心 2/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49728072865/job/153187401560) 的原准入对照，两个数据库各有 14 项 RFC-707 业务用例和 4 项 RFC-708 业务用例。去掉引擎标记与耗时后，18 个标题逐一相同。单独的 SQLite HTTP 用例不计入这个数字。
