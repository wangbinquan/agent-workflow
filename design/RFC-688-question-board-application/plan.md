# RFC-688 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。看板的列表与命令共用条目读取、阶段推导与处理者解析，列表的 GET 自己写；手动提问的打开与看板共用一组锁文件，
拆开要另立守卫、黄金与账本，因此本批内不再拆。设计门与实现排在 RFC-685 提交之后（RFC-683 / 684 / 685 依次改同一组锁文件、账本与问题派发）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                                                        | 依赖 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| T1   | domain：任务是否接受提问（关闭集合与断言，逐字）；写入协议移到 `infrastructure/questions/taskQuestionEntries.ts`，落定会话与自动派发读端口改取新位置                                                                                        | —    |
| T2   | 端口文件：看板的读端口、运行器与会话、存储、依赖与结构化行类型；打开写入的存储端口与打开事件的结构化入参                                                                                                                                    | T1   |
| T3   | application：列表、确认、改派、移入 / 移出、新建手动提问、`taskNodeHasRun`（回调内联、错误按 HEAD 的位置抛）；`ManualQuestionOpenCreation` 成为用例                                                                                         | T2   |
| T4   | infrastructure：看板读端口、会话与存储的实现（语句逐字）、依赖工厂；打开写入改为存储实现；删 `taskQuestions.ts`；路由适配与问题派发改取新位置                                                                                               | T3   |
| T5   | design §2 的锁与用例随改；`tests/helpers/questionUseCases.ts` 与 `tests/helpers/questionParkOracles.ts`；新守卫与双引擎黄金（在 HEAD 上录），登记 guard-manifest；RFC-624 迁移规则；`scripts/ci/backend-shared-pool.ts` 重生成（设计门 S1） | T4   |
| T6   | 集中验证：tsgo、eslint `--max-warnings 0`、prettier、depcheck、lint:promises、`architecture:report --gates`（提交后的副本）；后端全量（`--randomize`，提交后的副本）；PostgreSQL 跑行为套件、守卫与黄金                                     | T5   |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings；提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 一行、S15 进度、RFC-653 下限按实测收紧；`design/plan.md` 与 `STATE.md` 转 Done                                                      | T6   |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
