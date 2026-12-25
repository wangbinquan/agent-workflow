# RFC-739 计划

一个 RFC，一次集中验证；可以分成几笔提交，全部实现与用例写完之后一起发布。

## 1. 任务

| 编号 | 内容                                                                                                                                                                                      | 依赖                                 | 做完的样子                                                                                                      |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| T1   | 三件套、登记、设计门                                                                                                                                                                      | —                                    | 设计门 22 条、复看 14 条都已折入（design §13）                                                                  |
| T2   | platform 的机制（§6）：关库、`settleBoth`、`logsFailure`、本机错误的文字、stderr 的一行；线程入口的路径；任务镜像助手；维护线程挑零件的检查；schema 头的缓存；`managedProcessOutputProbe` | T1                                   | `bootstrap/` 里不再有算一次的缓存与命令循环；后面几项都用它                                                     |
| T3   | §2.1、§2.2 与 §2.7 的身份一项：评审交接、评审运行、记忆提炼、协作、洞察、本机身份；端口改必填                                                                                             | T2                                   | 每样有单元测试；两个函数各有走生产装配的用例，两个引擎各一次                                                    |
| T4   | §2.3～§2.6、§2.8 与 §3：后台一拍、画像与主机检查、启动步骤、演示内容、会话的句柄；`unstarted` 的启动块进测试助手                                                                          | T2；与 T3 有共同改的文件，接在它之后 | `daemonApplication`、`daemonSession`、`daemonHttpComposition`、两份画像、`crewstationMaintenance` 装配规则 0 处 |
| T5   | §4：换数据库格式的程序整套归位，两种部署共用的五样各一份；§2.7 其余的命令                                                                                                                 | T2                                   | `bootstrap/` 只剩 `conversionRules.ts` 与 `epochSwitchProgram.ts` 与它有关；§4.3 逐格有用例；三条休眠守卫绿     |
| T6   | §5：`main.ts`、`migrate`、`deployment`                                                                                                                                                    | T5                                   | 入口只解析与分派                                                                                                |
| T7   | §8 的守卫与登记，§9 的守卫文字                                                                                                                                                            | T3～T6                               | 守卫绿，每条新规则有反例；登记与目录相互核对                                                                    |
| T8   | §9 的余项归处与账面：积压、总纲、两个文件改名、三处注释；CI 提示                                                                                                                          | T7                                   | 对账新发现 2、6、7 逐条能指到地方                                                                               |
| T9   | §12.2 两条后端接线的用例：两个仓库的任务里跑代理；任务取消时关掉评审与反问                                                                                                                | T4                                   | 走生产装配；把接线掏空会红（AC-11）                                                                             |
| T10  | 集中验证（§12.4），自己种一轮违反                                                                                                                                                         | T2～T9                               | 结果写进 design §12                                                                                             |
| T11  | 实现门（独立只读检视），修完复验                                                                                                                                                          | T10                                  | 结论写进 design §14                                                                                             |
| T12  | 发布、跟踪 CI、完成记录                                                                                                                                                                   | T11                                  | `STATE.md`、RFC 索引、总纲 §1.2 / §4.6 / §5、`docs/audit-backlog.md`、`docs/dev-gotchas.md`                     |

## 2. 依赖与次序

- T2 最先：后面每一项都要用它的几个小函数。
- T5 与 T3、T4 只在 `commandBootstraps.ts`、`standalone.ts`（子进程从哪里取）上相遇，可以同时做，由一个人合。
- 几项都会改的文件：`daemonApplication.ts`（T3、T4）、`daemonSession.ts`（T2、T3、T4）、`daemonHttpComposition.ts`（T2、T3）、`commandBootstraps.ts`（T2、T3、T5）、`crewstationMaintenance.ts`（T2、T4）、`standalone.ts`（T4、T5）、`crewstation.ts`（T2、T4）、`deployment.ts`（T5、T6）、`persistenceHead.ts`（T2、T5）、`main.ts`（T2、T6）。
- 没有 PR 拆分：本仓直接在 main 上提交；分几笔提交时每一笔都自己站得住。

## 3. 要一起改的登记与用例

搬家之后，这些地方有的会红，有的会安静地变成“永远绿”。逐条过一遍，改完之后各种一次违反看它红。

**点名文件的单子**

- `scripts/ci/classify-ci-changes.ts` 的全量触发单（`:83-125`）：加 `bootstrap/epochSwitchProgram.ts`、`cli/databaseMigrationDispatch.ts`、`cli/restoreLegacy.ts` 与换库各文件的新位置；对应用例 `rfc627-ci-change-classification`、`rfc704-ci-wave4-consolidation`。
- `.github/workflows/windows-platform.yml` 的两份相同的单子：只有 `legacyAgentMaterialBinding.ts` 改名（`ci-workflow-path-filters` 要求两份相等且文件都在）；`maintenance-soak-nightly.yml` 点名的都留在原处。
- `tests/architecture/census.ts` 的 `BOOTSTRAP_FILES`；`scripts/build-binary.ts` 的线程入口。
- 休眠守卫：`rfc395-v1-frozen-source`、`rfc395-v2-dormancy`、`rfc395-v3-dormancy` 与 `tests/helpers/epochMigrationReachability.ts`（design §4.4）。
- 部署与入口：`rfc394-deployment-profile`、`rfc427-entry-root`、`rfc143-runtime-driver-capability`、`rfc393-cli-bootstrap-separation`、`docs/env-flags.md`、`docs/crewstation-deployment.md`、`docs/code-map.md`。
- `architecture/guard-manifest.json`：改了规则、语料与反例的行；新登记的 `scheduler-audit-s14`；三条不变量的文字。
- `backend-shared-pool.ts`（改名与新用例之后重排）；`rfc395-direct-write-ledger.json`（直写受控表的新用例）；`rfc662` 的错误码预言（搬动构造错误的文件之后重算）。

**按旧路径读源码的用例**

- 换库：`rfc349-provider-completeness`、`rfc359-w5-t19-provider-branch`、`rfc284-spawn-site-ratchet`、`rfc637-receipt-export-guards`、`rfc223-pr5-boot-restore-wiring`、`rfc626-direct-single-pass`、`rfc395-t19-migration-prep`、`auto-upgrade-quiet-notice`、`rfc398-wal-sidecar-open`、`cli`、`cli-embedded-migrations`、`rfc715-restore-operation-guards`、`rfc716-backup-publication-guards`、`rfc532-deployment-database-installation-selection-boundary`、`rfc395-r2-history`、`rfc714-provider-switch-after-freeze-guard`。
- 启动步骤：`rfc359-w3-t15-boot-step-parity`、`rfc395-epoch2-boot-step-contract`、`rfc474-entry-adapter-bootstrap-assembly`、`rfc359-w3-t4-boot-recovery`、`rfc359-t7c-task-delete-recovery`、`rfc359-t7d-postgresql-skill-catalog-boot`、`skill-boot-verify`、`rfc385-execution-generation-guard`、`rfc370-task-deletion-root-bindings`、`rfc671-tasks-list-topic-websocket-exit-boundary`、`rfc359-w3-t14-serve-daemon`。
- 线程、会话与其余：`rfc370-v9-maintenance-worker-entry`、`rfc633-statistics-read-worker-entry`、`rfc629-ci-optimization-invariants`、`backendBatchPurityAnalyzer`、`rfc383-daemon-employee-automation-bundles`、`rfc317-work-start-bind`、`rfc436-module-inbound-http-bindings`、`rfc713-provider-switch-detached-work`、`rfc713-application-work-guard`、`rfc712-application-work-guard`、`rfc202-source-locks`、`source-text-rfc066-pr-b-guards`、`rfc724-workspace-prune-boundary`、`rfc370-v4-durable-image-upgrade`（“能不能换镜像”的原句）、`rfc346-system-operations-cli`、`rfc271-cli`、`rfc347-identity-access-runtime`；改名的两个：`rfc468-node-run-mint-split`、`rfc326-tx-primitives-equivalence`。

**要求的正是设计要拿掉的写法**（不是写错了：规则随设计改，用例改成锁住新的写法，或改成看行为）：

| 用例                                                                             | 它要求什么                                                      | 设计哪里拿掉了                    |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------- | --------------------------------- |
| `architecture/rfc389-maintenance-worker-root`、`rfc338-maintenance-architecture` | `maintenanceWorkerEntries.ts` 里那个三元式逐字相同、没有 import | §6 线程入口的路径                 |
| `rfc311-backup-worker-fallback`、`rfc457-services-platform-mechanisms`           | `systemProviderBackup.ts` 里同样的三元式                        | 同上                              |
| `rfc541-maintenance-worker-effect-modules-boundary`                              | 入口按名字挑模块的原句                                          | §2.8                              |
| `architecture/rfc391-neutral-daemon-graph`                                       | `daemonApplication.ts` 里有查步骤表的原句                       | §2.5：`providerBootStep`          |
| `rfc370-v9-sqlite-root-selections`                                               | `daemonApplication.ts` 里核对数据库的原句，且在某一句之前       | §2.5：`requireDeploymentProvider` |
| `rfc370-startup-lease-root-wiring`                                               | 启动凭据在 `daemonApplication.ts` 里取                          | §2.5：由会话交                    |
| `rfc213-dev-startup-root-inverse` 与它的助手                                     | `runtime-declarations` 一步的原文与文件字节数之差               | §2.5                              |

**红不红看最后怎么写**，集中验证时留意：`rfc349-postgresql-daemon-system-identity`、`rfc370-archive-content-root-bindings`、`rfc341-collaboration-source-locks`、`rfc535-session-terminal-watch-and-instance-side-tables-boundary`、`rfc552-public-operations-exemption-lock`、`rfc639-identity-access-authentication-family-boundary`、`rfc651-legacy-test-database-explicit-seam-boundary`、`rfc654-te-collab-table-access-boundary`、`rfc659-account-directory-reads-boundary`、`rfc660-reference-checks-boundary`、`rfc667-acl-roster-owner-contributions-boundary`、`rfc668-realtime-topics-owner-instances-boundary`、`architecture/rfc431-standalone-selections`、`architecture/rfc717-archive-member-guards`。

**按旧形状给替身的用例**：平台事件入口（`crewStationEvents`，约十五处）、步数警告（`rfc310-digital-employee-os-worker`、`rfc712-provider-switch-after-reply-work`）、主机检查（`rfc394-deployment-profile`、`rfc130-git-version-gate`、`rfc394-start-sequence`、`rfc709-start-command-host-state`）、外接部署的核对（`rfc370-purpose-root-selection` 等）、句柄的错误码（`rfc370-root-background-bindings`、`rfc633-statistics-bootstrap-bindings`）。

**升级矩阵**：`tests/helpers/releaseUpgrade/startPreload.ts` 整个替换“组装本机依赖”的那个模块来换上固定的输入，所以它单独成一个文件（`composition/localEpochSwitch.ts`），装配命令的文件从那里取它。

**“这里没有 X”的断言**：读这些文件、断言里面没有某段文字的有 121 处，在 50 个文件里。文件搬走或改短之后它们永远是绿的：改成读新位置，或者由新的规则代替，不能原样留着。

## 4. 验收清单

- [x] AC-1 `bootstrap/` 逐个文件要么 0 处，要么登记为程序
- [x] AC-2 业务判断归位，端口必填，两条走生产装配的用例
- [x] AC-3 整个目录没有 SQL、编解码、领域错误与权限点；程序文件的开关逐个登记
- [x] AC-4 换库程序归 system-operations，共用的只有一份，两边的差别都在，休眠守卫绿
- [x] AC-5 `main.ts` 只解析与分派
- [x] AC-6 会话的作业句柄一份，停失败能再停
- [x] AC-7 缺省的登记与循环清单覆盖整个 `bootstrap/`
- [x] AC-8 执行链方向、按类型的直写清单、先后与定时器的登记、文字
- [x] AC-9 余项都有归处，上限落后有提示
- [x] AC-10 对照、升级、预言用例
- [x] AC-11 多仓库代理与任务结束关门两条接线，走生产装配
