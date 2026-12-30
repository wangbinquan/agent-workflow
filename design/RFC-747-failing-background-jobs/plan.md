# RFC-747 实施计划

产品内容见 [proposal](./proposal.md)，做法见 [design](./design.md)。

## 1. 前置

- 设计门已过，意见折入三份文档（design §10）。
- proposal §4.1 的四件，用户 2026-12-27 已确认（「都按建议」）。
- 不依赖别的 RFC。与 RFC-746 都改设置页，后落地的一方在对方的版本上改。

## 2. 任务

| 编号            | 内容                                                                                                                                                                                           | 依赖   | 做完的样子                                      |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------------------- |
| **RFC-747-T1**  | 三件套；登记 `design/plan.md` 与 `STATE.md`；设计门；用户确认                                                                                                                                  | —      | §1 满足                                         |
| **RFC-747-T2**  | 共享包：计数的作业名清单、门槛函数、`FailingJobSchema`、状态多一个字段、“积压”的 `state` 去掉 `failed`（design §5.1）                                                                          | T1     | 不带新字段的回答仍能解析                        |
| **RFC-747-T3**  | 计数对象（按件）与 `bootstrap/daemonJobOutcomes.ts` 的判断表；`daemonStart` 建一个，两次会话装配共用，每次 `resume` 打开会话的门、从新的一轮记起，`pause` 时先关上（design §3.1、§3.2、§3.5）  | T2     | 漏写判断编译不过                                |
| **RFC-747-T4**  | 第 1～10 处各报结局：轮询适配器的三种返回、两个作业分出“没到时候”与“关着”、观测六个作业的日志带上作业名、`observation-hint-merger` 交出失败（design §3.3）                                     | T3     | 31 个作业逐个有“先坏后好”的用例                 |
| **RFC-747-T5**  | 13 个作业按件报（design §3.4）；`reconcileRunningFusions` 返回没做成的清单，两个读者不受影响；命令对账与融合收尾写日志                                                                         | T4     | design §8“13 个作业”与 `submodule-refresh` 两行 |
| **RFC-747-T6**  | 维护作业：Worker 的事件进计数对象、起步读一次记录、存数据库报的错、九个处理函数把没做成的一件交出来（先改删目录的五个调用者与归档的续做）、“积压”的条件（design §3.6）；定时备份的起步（§3.7） | T3     | 两种引擎的用例；一年行数 1 秒以内               |
| **RFC-747-T7**  | 路由拼上字段（design §4）；`scripts/rfc338-maintenance-soak.ts` 与 PostgreSQL 验收装置改读它                                                                                                   | T4～T6 | 接口用例                                        |
| **RFC-747-T8**  | 页面与两种语言的文字（design §5.2）                                                                                                                                                            | T2     | 页面用例；两种语言、浅色与深色都看过            |
| **RFC-747-T9**  | 改旧用例（design §8 末尾的清单）；文档与积压（design §9）                                                                                                                                      | T4～T8 | —                                               |
| **RFC-747-T10** | 集中验证；编译好的程序上走一遍 proposal AC-9；PostgreSQL 与托管部署的那几条真的跑；实现门；修复并复验                                                                                          | T2～T9 | 结论写进 design                                 |
| **RFC-747-T11** | 发布，按提交号看 CI；索引与 `STATE.md` 标 Done                                                                                                                                                 | T10    | —                                               |

全部实现与用例写完之后集中验证一次，不拆推送。

## 3. 规模

后端约 45 个文件（设计门的估计是 24 个以上；加上按件报的 13 个作业与九个维护处理函数），共享包 2 个，前端 4 个。代码约 900 行，文字约 220 行，新用例约 1,100 行；另有约 40 份旧用例跟着改。

## 4. 验收清单

后端用例只写文件名，省去 `.test.ts`，都在 `BT` 下；页面的在 `packages/frontend/tests`，省去 `.test.tsx`；共享包的在 `packages/shared/tests`。带数据库的用例两种引擎都跑。
验证与 RFC-746 一起做：跑过什么、没有跑什么，写在[它的 plan §6](../RFC-746-five-behaviours-that-do-what-they-say/plan.md#6-验收清单)。

- [x] AC-1：计数的作业一直失败，到了门槛就在卡片上；别的失败再多也挤不掉它；成功一轮就没有。
  用例：`rfc747-every-job`，31 个作业逐个“说它失败了、又好了”，那张表按作业名定类型，新的计数作业没有用例就编译不过；门槛与次数：`rfc747-job-outcomes`“the count of one job”五条、共享包 `rfc747-failing-jobs`；挤不掉：`rfc747-failing-jobs-answer` 五条、`rfc747-failing-jobs-api`“a code host that was away for a moment does not hide the job that has been failing ever since”“hundreds of webhooks that were set aside neither hide what fails besides, nor are counted wrong”。
- [x] AC-2：没到时候的一轮、被打断的一轮，不算成功也不算失败。
  用例：`rfc747-job-outcomes`“a tick on which nothing was due is no success: what failed before still counts”“a round that a stop cuts short is neither a failure nor a success”（三种结局）；干活稀的几段：`rfc633-projection-jobs`、`rfc633-projection-statistic-jobs`；备份：`rfc747-scheduled-backup`“a backup that the end of the daemon cut short was interrupted, it did not fail”，托管 `rfc370-hosted-backups`。
- [x] AC-3：维护作业与定时备份，重启前后次数一致；一件没做成，别的照做，并写明是哪一件。
  用例：`rfc359-w8-maintenance-run-store-conformance` 的七条、`rfc359-ac10-maintenance-service-seam` 的六条；`rfc747-scheduled-backup`“two failures, a restart and a third one are three, until a backup is made again”；九个逐件做的：`rfc747-maintenance-pieces`（五个，真的 Worker，真的删不掉的目录）、`rfc359-w8-task-archive-conformance`、`rfc370-object-publications`、`rfc395-a6-maintenance-runner`、`rfc310-retention-sweep`；托管的容器：`rfc370-v3-workspace-gc`、`rfc370-workspace-maintenance-effects`。
- [x] AC-4：“积压”只有在等的。
  用例：`rfc359-w8-maintenance-run-store-conformance`“六十次旧失败不会把真正在等的运行挤出 backlog”；共享包“counts among the waiting runs only those that wait”；页面 `rfc338-maintenance-settings`。
- [x] AC-5：逐件做的 13 个作业：同一件一直失败就列出、写明是哪一件，别的照做；做成了、不在了、关掉了就不列。
  用例：`rfc747-jobs-by-piece`、`rfc747-repository-refresh`（两个仓库错开到期，一坏一好）、`rfc747-webhooks-not-received`、`rfc303-terminal-worker`、`rfc350-idle-timeout-reaper`、`rfc370-m1-hosted-execution`、`rfc370-m1-workspace-commands`；平台事件 `rfc370-m3-event-inbox`。
- [x] AC-6：每个后台作业都写明计数还是不计数；两种语言都有名字与停着什么。
  编译期核对；`rfc747-job-outcomes`“every declared job is counted or says why not, …”；页面 `rfc747-failing-jobs-table`，49 个作业、两种语言，与手写的一张表逐个比。
- [x] AC-7：两种数据库一样；原因是数据库的话；换库中、配置坏了时照样在。
  用例：`rfc747-maintenance-pieces`“a run whose statement failed is recorded with the words of the database, not with the statement”；`rfc747-failing-jobs-api`“it comes although the configuration file cannot be read”“it comes while the database is being changed, with what was counted until then”。
- [x] AC-8：一条、几十条、很长的原因都能读；读屏软件不会每 5 秒念一遍；两种语言、浅色与深色都看过。
  用例：`rfc747-failing-jobs-card`“read out is how many keep failing, when that changes, and not every new count”等。每一种行（原因相同并成一行的、搁到一边的 webhook 单个与一组、任务、没有记下原因的、很长的原因、没有列全的）折起与展开都看过，两种语言、浅色与深色、1280 与 390 宽；守护进程不答话时的两种样子也看过。窄屏上长地址伸出边框，改成了折行。
- [x] AC-9：在编译好的程序上弄坏一个作业，几分钟内出现；修好，做成一次之后消失。
  走过（2026-12-29，本机 macOS，SQLite）：拿走定时任务的表，从第一次失败起 61 秒列出；放回去，26 秒后从接口上消失，开着的页面自己收掉卡片，没有刷新。另走了三十八个搁到一边的 webhook（删掉一个，1 秒后就不列）、配置文件读不出来、重启之后维护作业接着数。
- [x] AC-10：攒了一年的记录，起步多读的一次不超过 1 秒。
  用例：`rfc359-w8-maintenance-run-store-conformance`“一年的记录（34 万行），其中一个五分钟一次的作业最近一周一直失败：起步不会卡住”。平时的上限是 10 秒；按一秒的要求（`AW_PERF_STRICT=1`）两种引擎各跑过一次，都过。

## 5. 发版说明

下一次发版时抄进去。

- 设置页最上面多一张卡片“一直失败的后台作业”，只在有作业一直失败（连着 3 次、首尾相隔至少 1 分钟）时出现：是哪个作业、哪一件、从什么时候起、连着几次、最近一次的原因、什么因此停着。做成一次就消失。
- 连着 5 次收不进来的 webhook 会一直列着，写明文件在哪里：挪回上一层会重新收，删掉就不再列。
- 清理类的后台作业，某一件没做成时，这一次记为失败并写明是哪一件；从前写“成功”。
- “后台维护”里的“积压”只列在等的。`GET /api/maintenance/status` 多两个字段 `failingJobs` 与 `failingJobsNotListed`；“积压”各条的 `state` 不再有 `failed`。
- 托管部署：从前停在自己结果后面、一直没有收尾的工作卷命令，升级后自己收尾。
