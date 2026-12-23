# RFC-734 实施计划

单个 RFC，每步一个提交（各自过门；搬迁与改写分开，git 才按改名记录），文档与两道门落下的改动各自再成提交；全部写完后一次集中验证、一起推送。以调研的重放脚本为起点：在当时的 `main` 上逐步重放，遇到对不上的文本会停下，不会跳过。验证在与共享主树逐文件一致的 scratch 副本里进行。

## 1. 任务

| 任务            | 内容                                                                                                                                    | 大小（调研，重放在 `7b4a0518c` 上） |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| **RFC-734-T1**  | 打进二进制的文件归 `platform/embedded/`                                                                                                 | 37 个文件                           |
| **RFC-734-T2**  | `server.ts` 拆成 `bootstrap/httpRoutes.ts` 与 `bootstrap/httpApplication.ts`；看请求的四处各归其主                                      | 129 个文件                          |
| **RFC-734-T2b** | `bootstrap/` 另外两处看请求的地方归 system-operations；按类型判的守卫                                                                   | 15 个文件                           |
| **RFC-734-T3**  | `db compact` 与 `migration-report` 不再自己开数据库                                                                                     | 18 个文件                           |
| **RFC-734-T4a** | 删四个别名与别名机制                                                                                                                    | 16 个文件，+53 −431                 |
| **RFC-734-T4b** | `compatibility` → `route`，`legacy-http.` → `http.`                                                                                     | 12 个文件                           |
| **RFC-734-T5**  | 四个平台文件里的任务规则归 task-execution                                                                                               | 49 个文件                           |
| **RFC-734-T6**  | 17 个整份转出的文件解散，引用者写声明所在的文件                                                                                         | 195 个文件，多数只改 import         |
| **RFC-734-T7a** | `infrastructure/taskLifecycle.ts` 删除，仓库准备用生产的节点写者                                                                        | 41 个文件                           |
| **RFC-734-T7b** | 任务状态写者里没有调用者的复活分支                                                                                                      | 169 个文件，+662 −1344              |
| **RFC-734-T7c** | workspace-insight 的第二份终态判断                                                                                                      | 6 个文件                            |
| **RFC-734-T7d** | 第五个平台文件                                                                                                                          | 15 个文件                           |
| **RFC-734-T8**  | 整份转出与 `*Entry.ts` 的形状守卫                                                                                                       | 3 个文件                            |
| **RFC-734-T9**  | runtime-management 的路由归 `inbound/http/`，守卫管到全部模块                                                                           | 9 个文件                            |
| **RFC-734-T10** | 文档：`docs/code-map.md`、`docs/architecture.md`、`docs/dev-gotchas.md` 与 `docs/audit-backlog.md` 里的旧路径，RFC-294 的 design / plan | 随各步                              |

依赖：T1 → T2 → T2b → T3；T4a → T4b；T5 → T6 → T7a → T7b → T7d；T8 在 T6 之后（名单要等转出解散），T9 独立，T10 收尾。

## 2. 验证（全部写完之后集中进行）

1. 静态：`tsgo`（全部包）、eslint、prettier、`lint:promises`、depcheck、`sync:backend-pool --check`、`schema-history.ts --check`；架构报告的数字与 design §3 逐个对照。
2. 对外一致：两个引擎上的完整对照（路由、操作、工具、请求、日志、令牌调用记录），在最终代码上重做一次。
3. 核心层：CI 同形的 SQLite 四分片；读源码文本的用例与 `test-suite-policy` 全跑一遍。
4. 十四份黄金，两个引擎；T7b 的四份另做一次不摘要的对照。
5. PostgreSQL：执行到改动代码的用例与 CI 的 PostgreSQL 通道。
6. 构建单二进制，用独立的数据目录启动：页面、离线命令、统计 Worker 与维护 Worker；同一个数据目录旧 → 新 → 旧各启动一次。

## 3. 验收清单

- [ ] AC-1：顶层恰好五个名字，守卫钉死。
- [ ] AC-2：`bootstrap/` 不看请求、不造响应，`cli/` 不开数据库；每种写法各有负对照。
- [ ] AC-3：两个引擎上的完整对照逐字节一致。
- [ ] AC-4：没有 `compatibility`、别名与 `legacy-http.`；MCP 绑定的普通操作有一份只减不增的名单。
- [ ] AC-5：平台里的任务规则 5 → 0，每条规则声明一次。
- [ ] AC-6：位置之外整份转出 21 → 0。
- [ ] AC-7：`taskLifecycle.ts` 不存在；改测生产写者的用例各有变异证明。
- [ ] AC-8：路由都在 `inbound/http/` 或装配的位置；`*Entry.ts` 的形状有守卫。
- [ ] AC-9：行为用例的期望不变；四份黄金重录前逐调用比对；单二进制与两种 Worker。
- [ ] AC-10：`docs/code-map.md`、`docs/architecture.md`、RFC-294 写的是搬完之后的位置。
