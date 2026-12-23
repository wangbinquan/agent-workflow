# Performance notes

What the daemon costs on one machine, and how statistics behave at scale. For
the settings that limit parallel work, see
[Architecture](./architecture.md#limits-on-parallel-work).

## Small operations

Measured on 2026-12-23 with `perf:sweep` (macOS arm64, 10 CPUs, 64 GiB RAM, Bun
1.4.3, SQLite). Each number is the median of five runs. Linux CI machines are
slower; compare runs on the same machine only.

| scenario                        | wall time | what it does                                                |
| ------------------------------- | --------: | ----------------------------------------------------------- |
| `seed_1000_events_insert`       |     11 ms | writes 1,000 runtime events, 250 per statement              |
| `events_fetch_first_500`        |      3 ms | first page of a node's events                               |
| `events_fetch_next_500_cursor`  |      2 ms | next page                                                   |
| `events_full_1000_in_one_call`  |      1 ms | 1,000 events, the most one call returns                     |
| `tasks_list_500_limit`          |      8 ms | task list with 100 tasks                                    |
| `tasks_list_filter_done`        |      2 ms | the same list, one status                                   |
| `tasks_list_filter_workflow`    |      3 ms | the same list, one workflow                                 |
| `concurrent_10_tasks_wall_time` |  2,787 ms | ten one-node tasks started together, until the last is done |
| `agent_node_avg_ms_under_load`  |     67 ms | the agent process of one of those nodes (a stub)            |

**Where the 2.8 seconds go.** The stub agent finishes in 67 ms; most of the rest is git.
Every task gets its own worktree and every node run another one, with snapshots
before and after and a merge back. That is about 50 short git commands per
one-node task. With the default `maxConcurrentNodes` of 4, the ten nodes run in
three rounds. The test repository is tiny; in a large one, checking out each
worktree takes longer.

**Reading pages is not a bottleneck.** Lists and event pages use indexes and
answer in a few milliseconds. Maintenance (hourly by default) moves large event
histories out of the database, see [Architecture](./architecture.md#data).

## Run statistics at scale (RFC-633)

The observation page reads its numbers from run-observability's statistics projection: every
task and digital-employee case is projected once into six tables and the page aggregates all of
them in SQL (design/RFC-633-observability-complete-live-statistics). What that means for a
deployment:

- **Database**: at about 100,000 tasks a week, use PostgreSQL. SQLite carries about 10,000 tasks a
  week (proposal §6 budgets; T19 strict measurements below).
- **Volume**: measured at full scale in `packages/backend/tests/rfc633-scale-and-load.test.ts`
  (`AW_PERF_STRICT=1`, multi-kind facts covering `call-slice`, `model-slice`, `execution`,
  `gate-round`, `unit-wait`, `stage-wait`, `invoked`, and `observation_unit_viewers`), a full year
  of 5,200,000 projected units (~18.8M fact rows) on PostgreSQL 17 takes ~25.0–25.2 GiB
  (`~5.0 KiB/unit`, matching the design's 25–30 GB estimate); 520,000 projected units (~1.88M fact
  rows) on SQLite takes ~1.01–1.03 GiB (`~2.0 KiB/unit`). Backups grow by the same amount. Units
  are kept 366 days after they ended (`observation-retention`).
- **PostgreSQL sizing note**: at 5.2M projected units (~25 GiB), allocate realistic shared memory
  and buffers (`--shm-size=2g`, `shared_buffers=4GB`, `work_mem=64MB`,
  `effective_cache_size=12GB`, `max_wal_size=6GB`, `checkpoint_timeout=15min`); Docker's default
  64 MiB `/dev/shm` can exhaust POSIX DSM under concurrent parallel queries.
- **After an upgrade** the tables start empty; the history backfill fills them from the newest
  units back, while the page shows "历史统计建立中 x%" for windows it has not reached yet.
- **Health**: `GET /health` reports `statistics` — the live delay, the background backlog, units
  whose statistics failed and the two consumers' dead letters.

### T19 full-scale measurements (`AW_PERF_STRICT=1`, 2026-12-01, 10 CPUs · 32 GiB RAM)

Measured with the multi-kind projection fixture (`call-slice`, `model-slice`, `execution`,
`gate-round`, `unit-wait`, `stage-wait`, `invoked`), real T11 `page` & `jobs` SQLite read Workers,
and real 4-hop live pipeline (`observation-hint-merger` 100 ms → `observation-projection` →
`observation-version-poller` → view catch-up). PostgreSQL 17 ran in Docker with `--shm-size=2g`,
`shared_buffers=4GB`, `work_mem=64MB`, `effective_cache_size=12GB`, `max_wal_size=6GB`,
`checkpoint_timeout=15min`.

| metric                                                      | SQLite (520,000 units, WAL + T11 read Workers) |                     PostgreSQL 17 (5,200,000 units) | proposal §6 budget |
| ----------------------------------------------------------- | ---------------------------------------------: | --------------------------------------------------: | ------------------ |
| fixed-period open across 35 s SWR bucket slide (6 views)    |                                       `5–6 ms` |                                            `1–2 ms` | `< 2,000 ms`       |
| cold `all-7d` / `all-7d-compare`                            |                               `370` / `445 ms` |                                `2,779` / `3,079 ms` | SWR `< 2,000 ms`   |
| cold `type-wf-7d` / `cap-wf0-30d`                           |                               `404` / `338 ms` |                                `3,187` / `3,158 ms` | SWR `< 2,000 ms`   |
| cold `all-30d` / `all-90d`                                  |                           `1,316` / `3,877 ms` |                              `10,653` / `27,054 ms` | SWR on open        |
| `live` / `units` by cost (30 d) / `invoked`                 |                     `26.0` / `17.0` / `1.4 ms` |                       `247.6` / `378.1` / `10.9 ms` | `live < 1,000 ms`  |
| custom 365-day job via `observation.jobs` (all breakdowns)  |                          `34.1 s` (`0.57 min`) |                              `223.4 s` (`3.72 min`) | `< 5 min`          |
| 4-hop live pipeline p95 (commit → view)                     |     `1.55 s` (`92` / `13` / `10` / `1,515 ms`) |         `9.52 s` (`98` / `186` / `11` / `9,326 ms`) | `< 10,000 ms`      |
| write latency under 5-view live refresh (p95 / p99 vs base) |       `9.9→10.5 ms` (`1.06×`) / `10.4→15.1 ms` | `77.3→74.6 ms` (`0.96×`) / `88.0→84.4 ms` (`0.96×`) | `≤ 1.2×` (+5/10ms) |
| write latency under active backfill (p95 / p99 vs base)     |                 `9.9→15.7 ms` / `10.4→19.4 ms` | `77.3→68.3 ms` (`0.88×`) / `88.0→79.4 ms` (`0.90×`) | `≤ 1.2×` (+5/10ms) |
| event-loop max gap (active / backfill)                      |                          `24.0 ms` / `52.6 ms` |                                `7.2 ms` / `31.3 ms` | `≤ 100 ms`         |
| backfill sample throughput & full extrapolation             |               `10,000` @ `53.6 u/s` (`2.69 h`) |                   `50,000` @ `358.1 u/s` (`4.03 h`) | `< 12 h` / `< 6 h` |
| projection storage (WAL delta / dead tuples / autovacuum)   |                        `1,013.8 → 1,056.1 MiB` | `25.04 → 25.25 GiB` (`669.2 MiB` / `98,778` / `13`) | ~25–30 GB est.     |

## Measuring again

```
bun run --filter @agent-workflow/backend perf:sweep
```

The script (`packages/backend/scripts/perf-sweep.ts`) prints a Markdown table.
It uses an in-memory database and a stub agent, but real git repositories. Run it
several times on an idle machine before and after a change, and replace the table
above when the numbers move.
