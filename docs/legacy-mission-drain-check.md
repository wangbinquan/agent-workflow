# 旧 Mission 链：定排干截止日之前要看的数

开发自动化里的旧任务链（Mission）已经被数字员工取代：从页面新建恒被拒，但 `adopt-mr` 接口与“已关闭的合并请求被重开”仍会新建旧任务，没结束的旧任务也还能继续操作。
要退役它，得先定一个排干截止日；定日子之前先看库里还剩多少。来由见
[RFC-294 plan §9.3](../design/RFC-294-backend-layered-target-architecture/plan.md#9-收口之后的演进) 第一行（用户 2026-12-24 同意先看数再定）。

本文只给查询与读法。退役本身是收缩既有能力，要另立 RFC、逐项确认能力影响清单。

## 怎么跑

连守护进程**当前正在用**的那个 PostgreSQL 库。大版本升级会换到新库，旧库可能还在、里面有同名的表，旧库的数字不代表现状；查询 (0) 用来确认。

把下面整段存成文件，用 `psql "<连接串>" -v ON_ERROR_STOP=1 -f <文件>` 执行。整段在只读事务里，只返回计数、状态名与时间，不返回任何业务内容。
单机部署用的是 SQLite，写法不同，本文没有给。

```sql
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '60s';

-- (0) 是不是当前的库、表在不在：两列都应为 true
SELECT to_regclass('agent_workflow.development_missions') IS NOT NULL AS has_missions,
       to_regclass('agent_workflow_meta.schema_history') IS NOT NULL AS is_current_epoch;

-- (a) 未结束，按状态
SELECT status, automation_mode, transition_fence, count(*) AS n,
       to_timestamp(min(created_at) / 1000.0) AS oldest_created,
       to_timestamp(max(updated_at) / 1000.0) AS latest_touched
FROM agent_workflow.development_missions
WHERE status NOT IN ('merged','closed-unmerged','completed-no-change','canceled')
GROUP BY status, automation_mode, transition_fence
ORDER BY n DESC;

-- (a2) 总数与两种口径的差异；mismatch 应为 0
SELECT count(*) AS total,
       count(*) FILTER (WHERE terminal_at IS NULL) AS open_by_terminal_at,
       count(*) FILTER (WHERE (terminal_at IS NULL) <>
         (status NOT IN ('merged','closed-unmerged','completed-no-change','canceled'))) AS mismatch
FROM agent_workflow.development_missions;

-- (b) 最近 7 / 30 / 90 天新建，按入口
WITH m AS (
  SELECT d.created_at, d.terminal_at,
         CASE
           WHEN d.reopened_from_mission_id IS NOT NULL THEN 'reopen'
           WHEN d.launch_idempotency_key LIKE 'cutover:%'
                AND d.delivery_kind = 'adopt-merge-request' THEN 'adopt-mr'
           WHEN EXISTS (SELECT 1 FROM agent_workflow.development_mission_links l
                        WHERE l.child_mission_id = d.id) THEN 'child'
           ELSE 'other'
         END AS entry
  FROM agent_workflow.development_missions d
), t AS (SELECT (extract(epoch FROM now()) * 1000)::bigint AS now_ms)
SELECT m.entry,
       count(*) FILTER (WHERE m.created_at >= t.now_ms - 7::bigint * 86400000) AS d7,
       count(*) FILTER (WHERE m.created_at >= t.now_ms - 30::bigint * 86400000) AS d30,
       count(*) FILTER (WHERE m.created_at >= t.now_ms - 90::bigint * 86400000) AS d90,
       count(*) AS all_time,
       count(*) FILTER (WHERE m.terminal_at IS NULL) AS still_open,
       to_timestamp(max(m.created_at) / 1000.0) AS latest
FROM m CROSS JOIN t
GROUP BY m.entry ORDER BY m.entry;

-- (c) 最近一次新建、结束、改动、决策
SELECT to_timestamp(max(created_at) / 1000.0) AS latest_created,
       to_timestamp(max(terminal_at) / 1000.0) AS latest_terminal,
       to_timestamp(max(updated_at) / 1000.0) AS latest_touched,
       (SELECT to_timestamp(max(decided_at) / 1000.0)
          FROM agent_workflow.development_decisions) AS latest_decision
FROM agent_workflow.development_missions;

-- (d) 仍在等唤醒：定时唤醒 + 未处理的提示
SELECT 'wake' AS kind,
       CASE WHEN w.resume_at IS NULL THEN 'external-only'
            WHEN w.resume_at <= extract(epoch FROM now()) * 1000 THEN 'due'
            ELSE 'future' END AS detail,
       m.status, count(*) AS n, count(DISTINCT w.mission_id) AS missions
FROM agent_workflow.development_deferred_wakes w
JOIN agent_workflow.development_missions m ON m.id = w.mission_id
WHERE w.state = 'armed'
GROUP BY 1, 2, 3
UNION ALL
SELECT 'hint', h.source, m.status, count(*), count(DISTINCT h.mission_id)
FROM agent_workflow.development_wake_hints h
JOIN agent_workflow.development_missions m ON m.id = h.mission_id
WHERE h.consumed_at IS NULL
GROUP BY 1, 2, 3
ORDER BY 1, 2, 3;

-- (e) 还可能被重开的旧任务；with_pending_hint 是下次唤醒就会去探测的
SELECT count(*) AS reopenable,
       count(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM agent_workflow.development_wake_hints h
         WHERE h.mission_id = m.id AND h.consumed_at IS NULL)) AS with_pending_hint,
       to_timestamp(max(m.terminal_at) / 1000.0) AS latest_closed
FROM agent_workflow.development_missions m
WHERE m.terminal_kind = 'closed-unmerged'
  AND m.mr_claim_id IS NOT NULL AND m.employee_id IS NOT NULL AND m.policy_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM agent_workflow.development_missions s
                  WHERE s.reopened_from_mission_id = m.id);

-- (f) 当前动作的最新一次尝试仍挂着、且有执行编号：后台唤醒也会去收取
WITH ranked AS (
  SELECT m.id AS mission_id, a.status, a.execution_ref,
         row_number() OVER (PARTITION BY m.id
                            ORDER BY a.rerun_seq DESC, a.attempt_seq DESC) AS rn
  FROM agent_workflow.development_missions m
  JOIN agent_workflow.development_agent_attempts a ON a.action_run_id = m.current_action_run_id
  WHERE m.status NOT IN ('merged','closed-unmerged','completed-no-change','canceled')
)
SELECT status, count(*) AS missions
FROM ranked
WHERE rn = 1 AND status IN ('claimed','running') AND execution_ref IS NOT NULL
GROUP BY status ORDER BY status;

-- (g) 未结束任务里已发出、结果未知的外部操作：取消可能卡住的那些
SELECT m.transition_fence, count(*) AS effects, count(DISTINCT m.id) AS missions
FROM agent_workflow.development_effects e
JOIN agent_workflow.development_missions m ON m.id = e.mission_id
WHERE e.state = 'dispatched'
  AND m.status NOT IN ('merged','closed-unmerged','completed-no-change','canceled')
GROUP BY m.transition_fence ORDER BY m.transition_fence;

ROLLBACK;

-- 可选，单独跑：升级时封存了几条
BEGIN TRANSACTION READ ONLY;
SELECT count(*) AS set_aside_on_upgrade
FROM agent_workflow_meta.migration_row_dispositions
WHERE source_table = 'development_missions'
  AND decision_json LIKE '%v2-legacy-mission-unfinished%';
ROLLBACK;
```

## 怎么读

- **(0)** 两列都应为 true。`is_current_epoch` 为 false 说明连的是升级前的旧库。
- **(a)、(a2)** 未结束的旧任务。`blocked` 不是终态，算未结束；`failed` 正常应为 0；`mismatch` 应为 0。
- **(b)** 按入口看新建：`adopt-mr`、`reopen`（合并请求被重开）、`child`（旧任务派生的子任务）、`other`。`still_open` 是该入口建的任务里现在还没结束的。
- **(c)** `latest_terminal` 是准确的“最近一次结束”。`latest_touched` 只说明最近还有动静：改这一行就会刷新，状态没变也刷。
- **(d)** 挂在终态任务下的 `wake` 是残留，不代表还有工作；挂在 `closed-unmerged` 下的 `hint` 才可能触发重开。
- **(e)** `reopenable` 是今后仍可能被重开接管的旧任务数。
- **(f)、(g)** 升级到带后台唤醒的版本之后会被处理的积压。(g) 里 `transition_fence = 'cancel-pending'` 的行，若发出它们的进程已经重启过，就是已经卡住的取消。
- 表或列不存在：这个库早于旧任务链，或者连错了库。事务里一句报错后，后面各句都会报 `current transaction is aborted`，先 `ROLLBACK` 再去掉出错那句重跑。

## 看完怎么定

建议的顺序是：先关掉两个新建入口，再限期把没结束的做完或取消，最后删执行代码、历史留作只读。只等“没有未结束的”不够：已关闭、未合并的旧任务没有时效，它的合并请求哪天被重开都可能再生出一条。

| 查到的 | 怎么定 |
| --- | --- |
| 未结束为 0，近 90 天没有新建 | 不用等，关入口与退役可以放在同一次发布。前提是看过 `reopenable`，并确认放弃“合并请求重开后自动接着管” |
| 未结束为 0，近 30 天没有新建，31～90 天里有过 | 关入口的版本上线后 30 天。先看 (b) 是哪个入口：`adopt-mr` 说明有人在直接调接口，先通知到人 |
| 未结束有一二十条以内，近 30 天没有新建 | 关入口的版本上线后 30 天，期内逐条完成或取消 |
| 未结束更多 | 同样 30 天，但要先弄清为什么剩这么多，并给一个批量取消的办法 |
| 近 30 天有 `adopt-mr`、`reopen` 或 `other` | 先别定日子：找出是谁在用、为什么没有用数字员工 |
| (g) 大于 0 | 先别取消这些任务：取消可能卡在“取消中”。要先有一个强制收口的办法 |

30 天与“一二十条”是判断，不是从源码推出来的数。交接不能让旧任务结束，只有完成与取消可以。取消只改平台自己的记录，不会关闭代码平台上的合并请求。

## 验证过什么

2026-12-24，在 PostgreSQL 17.12 上用提交 `81742f7fc` 的完整 schema 跑过：空库上每句都成功；造 13 条旧任务与从属行之后，每句的数都与手算一致，反例没有被误计。
没有在生产数据量、其他 PostgreSQL 大版本或由旧版本升级得来的库上跑过。
