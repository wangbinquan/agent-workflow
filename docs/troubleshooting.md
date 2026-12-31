# Troubleshooting

## `another daemon is already running`

The PID file at `~/.agent-workflow/.daemon.lock` is held. Either run
`agent-workflow stop` first, or — if the file is stale (process is gone) —
delete it manually:

```bash
rm ~/.agent-workflow/.daemon.lock
```

`agent-workflow status` will tell you whether the lock's PID is alive.

## OpenCode shows `not found`, `unlaunchable`, or `protocol incompatible`

OpenCode is optional and never prevents the daemon from starting. There is no
minimum, maximum, or exact supported OpenCode version. `--version` output is
telemetry only, including non-semver output.

- `not found`: the configured path/PATH token does not resolve.
- `unlaunchable`: the selected file exists but cannot be executed.
- `protocol incompatible`: a Runtime Test observed output that the current
  driver cannot parse safely.

Select a specific binary when PATH is not the intended one:

```bash
agent-workflow config set opencodePath /absolute/path/to/opencode
```

Then use Settings → Runtime → Test. The runtime inherits the daemon account's
ordinary HOME, XDG, provider and authentication configuration, so also verify
that the same executable works from that account and worktree. Upgrading or
downgrading OpenCode can fix a real CLI/protocol mismatch, but version ordering
itself is never the admission decision.

## `task-cannot-start` / worktree errors

The launcher creates a `git worktree` at
`~/.agent-workflow/worktrees/<repo-slug>/<task-id>` before running anything.
If the repo has uncommitted state on the requested base branch, the worktree
add can fail. Resolutions:

- Commit or stash in the source repo first.
- Pick a different base branch in the launcher (the dropdown shows local
  branches; you can also paste a commit SHA).

Old worktrees from cancelled tasks accumulate under
`~/.agent-workflow/worktrees/`. Settings → **GC → Auto-GC merged worktrees**
sweeps them hourly; you can also delete the directory manually after a task
reaches a terminal state.

## Browser cannot reach the daemon

The default `bindHost` is `127.0.0.1` (loopback only). To bind to all
interfaces (e.g. for SSH tunneling from another host):

```bash
agent-workflow config set bindHost 0.0.0.0
agent-workflow config set bindPort 7700
agent-workflow stop && agent-workflow start
```

The Settings page now shows a **restart required** banner when you change
either field.

The token is **not** firewall-grade auth. Don't expose the daemon on the
public internet; tunnel via SSH or run it inside a private network.

## A node hangs / never finishes

The daemon enforces three limits. Only the first one has a default:

- How long one node may run: `defaultPerNodeTimeoutMs` in
  `~/.agent-workflow/config.json` (30 min; Settings → Limits) — exceeded → node
  SIGTERM'd, run row marked `failed` with `node-timeout: exceeded Nms`.
- How long a task may run: given when the task is started; empty means no limit —
  exceeded → task cancelled, summary `task-time-limit-exceeded`.
- How many tokens a task may use: given when the task is started; empty means no
  limit — exceeded → task cancelled, summary `task-token-limit-exceeded`.

Cancel a stuck task explicitly from the UI's task detail page (status flips
to `canceled`, worktree is preserved) or via
`POST /api/tasks/:id/cancel`.

## A background job keeps failing

While one of the daemon's own jobs (scheduled tasks, repository refresh,
backup, event delivery, clean-up, …) keeps failing, **Settings** shows a card
**Background jobs that keep failing** above its sections, for administrators.
A job is listed once it has failed at least three times in a row over a minute
or more. The line says which job it is and, where only one piece of its work
fails, which repository, task or file; since when and how often; the last
reason; and what stands still because of it. The job tries again at its own
pace and leaves the card with its first success.

- `GET /api/maintenance/status` has the same list as `failingJobs`, jobs that
  failed only once included. Every job that fails as a whole is in it, and up to
  200 failing pieces of work; how many more keep failing is in
  `failingJobsNotListed`, and the card says so.
- The daemon log has the reason of each of them. A task that could not be
  stopped, over its limit or idle, is written there once per reason, not at
  every try.
- While the daemon does not answer, the card keeps what it showed last and says
  from when that is. Without anything to show, it says that the state cannot be
  read.
- A webhook that could not be received five times in a row is set aside and
  stays listed: move its file from `~/.agent-workflow/webhook-spool/failed/`
  one level up to have it received again, or delete it.
- After a daemon start the maintenance jobs and the scheduled backup go on from
  their recorded failures. The other jobs are counted anew, so one that runs
  rarely takes a while to show up again; the repository refresh about a day.
- When the database cannot be read or written, the Settings page itself does
  not open. Look in the daemon log.

## Resume after daemon crash

On daemon start, any task still in `running` is flipped to `interrupted`
with `errorSummary=daemon-restart`, and every in-flight `node_run` is
flipped to `interrupted` too. Use the task detail page's **Resume** button
to re-run from where it stopped — each retried node is rolled back to its
`pre_snapshot` (a `git stash create` SHA recorded before the node started).

## A failed task left changes that were not committed

With **auto commit & push** on, a task commits what its folder holds each time
that a node outside of all wrappers, or such a wrapper, has finished. There is
one exception: such a git or loop wrapper that is still open _steps aside_ when
a node before it has to run again, and merges what it has changed so far into
the task folder. That may be half of its work, so nothing is committed until the
wrapper has finished. If the task fails or is canceled before that, the changes
stay in the folder without a commit.

- After a failure, **Resume** the task or retry the node that failed. A canceled
  task cannot be resumed: retry the node or the wrapper that was canceled. The
  wrapper continues where it stopped, and the commit follows once it has
  finished.
- To take the changes over by hand, read `git status` and `git diff` in the
  task's worktree first: the wrapper's part may not be complete.

## Where did my events go?

The events table is capped at `eventsArchiveThresholds.globalRows`
(default 1M) and per-node-run rows at `perNodeRunRows` (default 50k). An
hourly background ticker archives the oldest rows to JSONL files under
`~/.agent-workflow/logs/<task-id>/<node-run-id>.jsonl`. The events API
stitches archive + DB transparently — you should not notice except as a
slight pause when scrolling very long event lists.

## Backups

`agent-workflow backup` (or the Settings page button) writes a single
`tar.gz` to `~/.agent-workflow/backups/agent-workflow-<ISO-timestamp>.tar.gz`
containing:

- `db.sqlite` (via SQLite `VACUUM INTO`, point-in-time consistent)
- `config.json`
- `skills/` (managed skills' full trees)
- `workflows/*.yaml` (re-exported from the DB)

Explicitly **not** included: `worktrees/`, `runs/`, `logs/`, `token`.
Restore by extracting into a fresh `~/.agent-workflow/` and starting the
daemon.

## Verbose logs

```bash
agent-workflow config set logLevel debug
agent-workflow stop && agent-workflow start
# or
LOG_LEVEL=debug agent-workflow start    # one-off override
```

Daemon logs land in `~/.agent-workflow/logs/daemon.log` (10 MiB × 5 rotated).
