# Repository agent instructions

- Before starting work, read `CLAUDE.md` and `STATE.md`, then follow the current repository guidance in those files.

## RFC 开发与多 session 协作硬规则（用户 2026-10-12 明令）

以下规则适用于本仓所有模型与 session，必须执行，不得自行豁免；与仓内旧流程、历史 RFC、`STATE.md` 或经验文档冲突时，以本节为准。

1. **先完成全部开发和测试用例编写，再集中进行功能验证。** 按已批准 RFC 的完整需求清单完成全部生产实现、接线和测试用例，再进入测试执行、功能验收、端到端验证和实现门。设计阶段的需求研究与设计门照常进行。不得自行把完整需求缩成若干小批次，写一部分代码就反复跑测试、门禁、浏览器验收或实现门，以验证循环代替剩余开发。开发期间只做必要的读码、语法与格式静态自查；不得借“自查”提前进行功能验证。集中验证发现本人缺陷后，修复并复验相关范围；候选内容未变时复用已有有效结果，不因 HEAD 前进或他人的无关提交反复重跑全量验证。
2. **禁止发送跨 session 信息。** 不得向其他独立 session / chat / thread 发消息、派活、催办、请求确认或协调发布；不得借助 `send_message_to_thread`、`SendMessage`、代理转发或其他渠道绕过。需要用户决定的阻塞只在当前会话说明，不能以“协调”为理由联系另一个 session。
3. **允许合并提交他人的修改，禁止回退他人的代码。** 提交上库允许完整保留并一起提交其他 session 的现有修改，包括共享文件中的修改及必要的关联文件；不得为剥离归属、制造干净树或让 CI 变绿，删除、覆盖、回滚、暂存移走或先撤掉再补回他人的代码。仍须明确本次提交的路径清单、检查共享 index，按路径提交；不能把未知暂存项或无关在制品不经核对一并扫入。提交说明与实际共同贡献者归属必须覆盖所提交的全部实质内容，交接时说明含有并发产出。
4. **CI 红了先归因，再修复。** 依据失败 job / step / 日志、确切提交差异与相关依赖判断根因；本 session 引入的问题由本 session 修复，其他 session 引入的问题保留失败证据并等待其自行修复，禁止代改、催办或回退对方代码（偶发失败与两条 macOS 夜跑例外，见下面第二、四条）。不能仅凭“由我 push”、失败文件名或 RFC 前缀判断责任；归属不明时在当前会话说明依据不足，不擅自认领。等待期间继续不受影响的工作，优先事件驱动等待，避免高频查询与重复验证；共享 CI 未绿时如实报告，不冒充整体通过。值守规则（用户 2026-12-25 批准，RFC-742；2026-12-30 改了几处措辞）：
   - **推送者归因并登记。** 谁推送，谁看这次推送的主 CI 与 `e2e-macos`；排队时被后来的推送顶掉的，看顶掉它的那一次。红了先归因，再对照 `docs/audit-backlog.md`。不是本次提交引入的，或查不清归属的，在那里登记：提交、run 号、作业、失败的用例、报错原文、判断依据（查不清就写明依据不足）；已有同一条就在原条目下补一行。推送者只负责归因和登记，不因为是自己推的就要修（下面说的第二次出现除外）。
   - **偶发失败不挂在某个 session 名下，第二次出现由撞上它的 session 修。** 偶发失败指同一份代码时过时不过，机器慢引起的超时也在内。第一次出现可以只登记；同一条失败（同一个用例，或同一种报错）7 天内第二次出现，由撞上这一次的 session 修，不再等原作者。它可以修改其他 session 留下的用例；查明原因在产品代码里的，也由它修，改变产品行为的仍先走 RFC。不得回退他人的代码。
   - **macOS 端到端没分到机器，记为“缺证据”。** 判据是作业的步骤数为 0，不看结论。它既不是通过，也不是用例失败。只对红的运行这样判断，绿的运行里按设计跳过的作业不算。平时只登记，同一天的可以合成一行，随下一次本来就要推的提交一起上去，不为登记单独推送；由下一次推送自动补跑，不为变绿而重跑；只有 RFC 收口或发版缺这份证据时才补跑，用 `gh workflow run e2e-macos.yml --ref main`。作业跑起来之后失败的是真红，照常归因、修复，主 CI 绿也不例外。
   - **两条 macOS 夜跑的红同样处理。** 即 `backend-macos-nightly` 与 `e2e-cross-os-nightly`。先分清是没分到机器还是用例失败，再登记；用例失败的，按上面偶发失败那一条办。这两条夜跑没有推送者：每个 session 开工读 `STATE.md` 时，顺带看它们最近一次的结果，红且没有登记的由它登记；登记时发现是用例失败、7 天内第二次出现的，由它修。
   - **RFC 收口前与发版前，要有一次 macOS 端到端通过。** RFC 核对它最后一个改了非文档文件的提交（哪些算文档，以分类脚本 `scripts/ci/classify-ci-changes.ts` 的判定为准；只改文档的 RFC 用收口提交），发版核对 tag 指向的提交。通过的须是这个提交，或包含它的后继；它之前有过一次通过、其后只改了不影响端到端的文件时，沿用那次通过。只改前端的推送不会自动跑 macOS，缺证据时手动触发。用 `bun scripts/ci/macos-e2e.ts evidence <提交>` 核对，退出码 0 才算有。主 CI 全绿不代替它，被跳过的运行也不算。

## Commit attribution

- When an AI coding agent materially contributes to a commit, append a standard Git co-author trailer using the actual agent or model name and its provider's noreply email:
  `Co-Authored-By: <agent-or-model-name> <provider-noreply-email>`
- For Claude Fable 5, use exactly:
  `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`
- Replace every placeholder with the contributing session's real values. Do not hard-code one vendor, product, model, or email for all agents, and do not attribute a commit to an agent that did not materially contribute.
- If multiple agents materially contributed to one commit, add one non-duplicated `Co-Authored-By` trailer per contributing agent.
- Do not add an agent co-author trailer to a human-only commit.
- After committing and before pushing, verify the trailer with `git show -s --format=%B HEAD`. If a required trailer is missing, fix it before push; do not rewrite already-pushed shared history solely to add or change attribution.
