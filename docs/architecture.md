# Architecture

How a launch becomes a tree of agent processes and a reviewable result. This is
the operator's version; the technical design is in
[`design/design.md`](../design/design.md), and contributors looking for the code
behind a sentence start at the [code map](./code-map.md).

## Processes

```
browser / CLI / MCP client / webhook
              │ HTTP · WebSocket
              ▼
┌──────────────────────────────────────────────────────────────┐
│ agent-workflow daemon (one Bun process, one binary)          │
│                                                              │
│   web UI (embedded) · HTTP API · MCP · WebSocket             │
│   task engine ── one run per task                            │
│   in-process Workers for slow background work                │
└───────┬───────────────────────────────┬──────────────────────┘
        │                               │ child processes
        ▼                               ▼
  database: SQLite file        one agent runtime per node run
  (default) or PostgreSQL      (OpenCode or Claude Code),
                               scripts, git
```

- **One daemon per data folder.** A PID file, `~/.agent-workflow/.daemon.lock`,
  keeps a second daemon out; `agent-workflow stop` asks the running one to shut
  down.
- **One runtime process per node run.** A process is never shared between nodes,
  so every agent works in its own small context. Messages between agents travel
  through the framework, as port values stored in the database.
- **In-process Workers** keep the main thread free for requests: one runs
  background maintenance (archiving events, retention, cleanup, health checks);
  on SQLite two more answer the statistics queries.

## From launch to result

1. **Launch.** The daemon checks the inputs, stores a copy of the workflow with
   the task, including the workflows and workgroups it calls, and gives the task
   its own Git worktree under `~/.agent-workflow/worktrees/`. Later edits to the
   workflow don't change the task. An agent, with its skills, MCP servers and
   plugins, is read when the task first uses it, and again when the task
   continues after a pause. A task can use several repositories, or none.
2. **Schedule.** Nodes whose inputs are ready run in parallel, up to the limits
   below.
3. **Run a node.** An agent node gets a separate worktree branched from the
   task's current state, starts its runtime there, and streams output into the
   database. The last `<workflow-output>` block the agent prints becomes its port
   values.
4. **Merge back.** A successful node's changes are three-way merged into the
   task's worktree under a short lock, so parallel nodes can write without
   sharing a folder. A failed attempt is never merged. If the merge conflicts, a
   dedicated agent resolves it; what it can't resolve waits for a person.
5. **Retry.** When an agent forgets its output block or returns something
   invalid, the daemon first asks again in the same conversation, then starts
   over with a fresh conversation and a fresh worktree. The retry budget is a
   setting (`defaultNodeRetries`, `sessionRestartBudget`). Every attempt keeps its
   own row and its own output.

## Limits on parallel work

All of these are settings and apply as soon as they are saved, also to tasks that
are already running. Lowering one never stops a process that has started.

| Setting                             | What it limits                                             | Default |
| ----------------------------------- | ---------------------------------------------------------- | ------: |
| `maxConcurrentNodes`                | agent processes in the whole daemon                        |       4 |
| `maxConcurrentScriptNodes`          | script processes, counted separately                       |       4 |
| `maxConcurrentCodeHostCalls`        | calls to GitHub / GitLab, counted separately               |       8 |
| `multiProcessSubprocessConcurrency` | parallel fan-out runs in one task, within the daemon limit |       4 |

A task can also have a time limit and a token limit. Time spent waiting for a
person doesn't count towards the time limit.

## Nodes that contain or start other nodes

- **Git wrapper** records the repository each time its nodes start to work and
  when they are done. Its output `git_diff` is the list of the paths they have
  changed since the first time, including uncommitted and new files, and without
  what only other nodes changed meanwhile.
- **Loop wrapper** repeats its inner nodes until its exit condition holds or
  `maxIterations` is reached; reaching the maximum fails the task. Rounds share
  state through files in the worktree.
- **Fan-out wrapper** takes a list and runs its inner nodes once per item in
  parallel; an aggregator agent can combine the results. If one item fails, the
  whole wrapper fails after the others have finished. An empty list ends the
  wrapper successfully with empty outputs.
- **Calls** start another workflow or a workgroup as an independent child task
  and wait for its result.

The nodes in a git or loop wrapper work on a copy of the worktree, and the
wrapper merges the result back when it is done. If a node inside is to run again
after that (a question, a retry, a rejected review), the wrapper goes on from
where it had stopped and merges once more. If a node before a wrapper that is
not done has to run again, the wrapper steps aside: it merges what it has so
far, lets that node work on the complete code, and then continues.
[The workflow reference](./workflow-yaml.md#when-a-wrapper-runs-again) has the
details.

Wrappers can be nested in any combination. The complete list of node kinds and
their fields is in [the workflow reference](./workflow-yaml.md).

## Waiting for people

Review and clarify nodes put the task into `awaiting_review` or
`awaiting_human` and release every process and limit slot they held, so a task
can wait for days. The decision is stored together with the run that asked for
it, and the task continues from there. A rejected review runs the producing node
again with the reviewer's comments.

## Stopping, crashes and restarts

Task and node states are in the database, not in memory.

- **Cancel** ends the child processes and keeps the worktree.
- After a **restart**, tasks that were running are marked `interrupted`; resuming
  one continues at the nodes that hadn't finished. The setting `autoResumeOnBoot`
  (off by default) resumes them automatically.
- Retrying a single node also runs the nodes behind it again, unless you turn that
  off.
- Backups, restore and version upgrades are described in
  [disaster recovery](./disaster-recovery.md) and
  [upgrade and rollback](./release-upgrade-rollback.md).

## Data

The database is a SQLite file under `~/.agent-workflow/` by default. An external
PostgreSQL database can be used instead; `agent-workflow db migrate` moves an
installation. Skills are folders on disk, agents and workflows are rows. Raw
runtime events take the most space as runs get longer: beyond a threshold
(`eventsArchiveThresholds`) they move from the database into files under
`~/.agent-workflow/logs/`, and the UI reads both places as one.

## Isolation

Separate worktrees protect task state and make merging possible. They are not a
security boundary: runtime processes are ordinary child processes with the file
and network access of the account that runs the daemon. Run only agents, skills,
plugins and MCP servers you trust.

## Signing in

On the first start the daemon prints a URL that contains a setup token.
Creating the first administrator retires that token; from then on people sign in
with their account (password or OIDC), and scripts and MCP clients use personal
access tokens. Resources are private to their owner until shared.
