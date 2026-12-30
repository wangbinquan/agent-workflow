# RFC-398 release upgrade tools

Use Bun 1.4.3 (`~/.bun/bin/bun`). These tools own no product startup or migration
policy. They obtain old executables, build isolated recording homes through their
public HTTP APIs, stop them, and retain evidence for the later L1 builder, seed
ledger, and candidate verifier. No command modifies GitHub releases, tags or runs.

## Registry

```sh
~/.bun/bin/bun scripts/release-upgrade/registry.ts --write
~/.bun/bin/bun scripts/release-upgrade/registry.ts --check
```

Both commands require complete local `v*` tags and authenticated `gh` read access.
They read Git objects without a checkout, worktree or index mutation. `--check`
regenerates in memory and compares the checked-in bytes, including referenced SQL
and historical PostgreSQL journals. It does not run tests. The offline registry
test reads the committed fixture and frozen chain and requires neither Git nor `gh`.

- SQLite receipts contain each journal entry's original `when` as `created_at` and
  SHA-256 of the complete UTF-8 SQL, before splitting statement breakpoints. They
  are not hashes of statements, normalized SQL, or current replacement bytes.
- `releasedSql` stores original bytes by digest. In the initial inventory this
  includes SQLite 0095 and 0111, and the two original PostgreSQL baselines.
- `epoch1.postgresql` describes baseline-plus-upgrade history. A fresh database
  installs the release's head plan directly and writes one baseline receipt;
  `postgresqlFresh` records that distinct valid shape. T9's sequential L1 builder
  uses the former; the L2 recorder captures whichever shape the binary writes.
- v0.18.18/v0.18.19 point to independent T3b production bundles. The original tag
  journals are retained here so this slice can be checked without T3b being done.
- Epoch-2 releases have `epoch1: null` and their native history identity in
  `epoch2`. The frozen epoch-1 files shipped inside v0.19.3 are not receipts of a
  new v0.19.3 installation.
- `buildKey` hashes schema/receipt identities and released SQL digests, excluding
  provenance fields such as tag, download source or runtime protocol. `l1Builds`
  lists every distinct build, including those that no longer run.

Every published release stays registered. Which of them run follows from the upgrade
floor (`UPGRADE_FLOOR` in `upgradeFloor.ts`, RFC-749) and is worked out in `lib/model.ts`;
`--write` stores the result, so nobody edits the lists by hand:

- `releasesToRun`: every release from the floor on, and of the older ones the newest with
  the previous database format and the newest with the present one. `buildsToRun` gives
  their builds, and the L1 test files (`release-upgrade-matrix-*`) cover exactly those.
- `nightlyShards` and `l2.nightly`: those of them that have a Linux x86_64 binary.
- `l2.gate`: the oldest and the newest release from the floor on, and the newest one with
  the previous database format.

A home from the floor on has to come up in the candidate. An older one has to be refused and
to stay as it was, and has to come up after `UPGRADE_FLOOR.through`, the release that the
refusal names. `plannedVariants` in `verify.ts` says with which variants each is tried.

## Acquisition and daemon API

`lib/binaries.ts` exports `resolveBinary(release, options)`. Published assets have
evidence level 1 and a tag build level 4. Every asset and every cache hit is verified
against the registry SHA-256. A checksum mismatch is terminal. Missing/unavailable
assets can fall back to `git archive <tag>` plus `bun install --frozen-lockfile` and
`bun run build:binary`, using the tag's exact `packageManager` Bun version. No
repository clone, Git worktree, or branch is created. The release gate and the nightly
set `allowTagBuild: false` (`--no-tag-build`): every release they run has assets.
v0.19.3 has none, because its release was withdrawn, so it runs only in the L1 tests.

The fallback measures and records its own binary digest; it does not claim that
the rebuilt bytes match the published executable. Supply `bunExecutable` to use
an already installed exact version; otherwise `gh` downloads that version of Bun
into the OS-temp cache. The cache defaults to
`<os.tmpdir()>/agent-workflow-release-upgrade`.

`lib/daemon.ts` exports `startOldDaemon`, `oldCli`, and `daemonEnvironment`. Each
home is isolated with `AGENT_WORKFLOW_HOME`. Its preseeded config points at a small
compiled transport adapter which delegates to
`dist/stub-opencode-<platform>[.exe]`. The adapter reports the version required by
that tag's source, adds/removes an envelope nonce for pre-RFC-200 releases, and
selects the existing clarify stub for the question scenario. Business output is
produced by the repository's compiled `business-workflows` stub. Cancellation has
an explicit held invocation; the failure task deliberately omits a required
business prompt condition. No real model provider is called.

The driver captures stdout and stderr together, waits for readiness, and
requires a graceful stop before recording/removing sidecars. Ready means that the
port answers `/health` **and** that this very process wrote its `listening` line for
that port: with two cases side by side an answer alone can come from the other case.
Its token would not tell either: once an admin exists, a daemon can answer its own token
with 401 as well (measured on v0.20.1 and on the candidate of 2026-12-27 only). A port
that another process has is not a failure of the release; the daemon is started again on
another port, three starts in all. Every start writes its release, pid and port into the
daemon log. When a case fails while it has a daemon, its reason names that daemon's port,
pid and log file. If the daemon had ended without being told to, the reason also gives
its exit code or signal and the end of the log; if it was still running, or had been told
to stop, the reason says that and leaves out the log text. If stopping a daemon
fails as well — while the old home is seeded, or after any start that did not come up,
the candidate's included — only that second failure is reported; for the older release
started again for the downgrade check the reason is kept and `Cleanup: …` is added. CI uploads the daemon logs
of failed cases as `release-upgrade-failed-logs-*`
(`.github/scripts/release-upgrade-failed-logs.ts`). Source-based runtime
capabilities are saved per release, so consumers need no Git access at runtime.

## Seed a home

```sh
~/.bun/bin/bun scripts/release-upgrade/scenario.ts --tag v0.19.2 --variant sqlite
~/.bun/bin/bun scripts/release-upgrade/scenario.ts --tag v0.20.0 --variant sqlite-no-sidecar
~/.bun/bin/bun scripts/release-upgrade/scenario.ts --tag v0.19.2 --variant postgresql --postgresql-url-env AW_UPGRADE_SOURCE_URL
~/.bun/bin/bun scripts/release-upgrade/scenario.ts --tag v0.20.0 --variant postgresql-restricted-role --postgresql-url-env AW_UPGRADE_RESTRICTED_URL
~/.bun/bin/bun scripts/release-upgrade/scenario.ts --tag v0.19.2 --variant chain --chain v0.20.1
~/.bun/bin/bun scripts/release-upgrade/scenario.ts --tag v0.19.2 --variant postgresql-chain --chain v0.20.1 --postgresql-url-env AW_UPGRADE_SOURCE_URL
~/.bun/bin/bun scripts/release-upgrade/scenario.ts --tag v0.19.2 --variant old-backup --chain v0.20.1
```

`chain` and `postgresql-chain` let the releases named by `--chain` serve the home before
the candidate does. `old-backup` unpacks the first release's own backup into an empty folder,
adds the key and the files of the runs, and goes on there. A home that the candidate refuses
also gets a backup made by its own release, whose restore has to be refused too.

The PostgreSQL URL must point to an empty dedicated database. The restricted
variant requires a role with neither `CREATEDB` nor superuser privileges. The
optional `provisionPostgresqlFixture(adminUrl, restricted)` helper creates a
fresh database/role and returns explicit cleanup; no database is dropped on a
scenario failure. The old binary runs its own one-click migration and then makes
another round of live HTTP writes on PostgreSQL. The RFC-349 operation remains
`accepting-writes`; the tooling does not call status/finalize and accidentally
refresh its first-write marker. The refusal, the comparison of a refused home and
the restart assertions belong to `verify.ts`.

The client handles daemon-token auth, session auth, first-admin bootstrap, password
login, and the newer mandatory email/Git-name profile. It creates users, agents,
skills, MCPs, workflows, schedules, workgroups and memories where that version has
the feature. Modern releases also import both business YAML samples. The five
task states use a small graph based on the samples' repair agent so early releases
can exercise their existing semantics without pretending they implement later
fanout contracts. A feature absent in an old release is recorded in `unavailable`;
an unexpected API error fails seeding rather than being treated as an exemption.

The task repository is a disposable local repository served over smart HTTP by
the existing `packages/system-mocks/src/git/http.ts` implementation. Very early
releases only accept a local repository path; their capability entry selects that
path. No development checkout is used as a task repository.

`verify.ts` uses the same function:

```ts
const scenario = await prepareScenario({ release, variant: 'chain', chain: [intermediate] })
try {
  // Old daemon has stopped. Git server stays alive for resumed/new candidate work.
  // Start candidate with scenario.manifest.home and scenario.env.
  // Compare against scenario.shown, what each release showed, and go on with the waiting
  // tasks of scenario.resumable (a backup has no worktrees, so not all of them can go on).
} finally {
  await scenario.dispose() // stops the Git server; retains the home and evidence
}
```

`release-upgrade-scenario.json` records exact binary evidence, seeded identities,
Git location, PostgreSQL variable name and candidate work still required.
`release-upgrade-api-before.json` captures identities and business state for all
seeded resources, task bodies, node runs/output values, and pending review/question
details. `captureProjections` and `projectRows` are exported for `verify.ts`.
The standalone CLI stops its Git server on exit; use the programmatic API for
candidate execution in the same orchestration lifetime.

## Verify a candidate

```sh
~/.bun/bin/bun scripts/release-upgrade/verify.ts --candidate dist/agent-workflow-macos-arm64 --stub dist/stub-opencode-macos-arm64 --selection gate
~/.bun/bin/bun scripts/release-upgrade/verify.ts --candidate dist/agent-workflow-macos-arm64 --stub dist/stub-opencode-macos-arm64 --tags v0.19.2 --variants sqlite --negative-control
```

The second command is the negative control: it expects the refused release to come up, and
counts as passed only if the case fails with the refusal. The nightly runs it when it is
started with `negative_control`.

## Steps of a `sqlite` case

What `verify.ts` does with one registered release from the floor (v0.20.0) on and the
candidate, in this order. An older release ends in step 2: the candidate has to refuse its home and
leave it unchanged (RFC-749).

1. The old binary seeds a home, its API projections are captured, and it stops.
2. The candidate starts on that home, which upgrades it. It must be healthy and show
   the same projections, apart from the documented conversions.
3. The candidate finishes the seeded reviews and questions and runs a new task to
   `done`. It is started again, still has that task, and `doctor` passes.
4. **Direct open (RFC-745)**:
   1. The candidate creates one more agent; its projections are captured and it stops.
   2. The older binary starts on the same home, with **no copy restored**. It must be the
      published one: the registered file, calling itself by its tag, with the schema
      version of that release. (Where a tag build is allowed, a build of the registered
      commit passes too; the name it calls itself is then not checked.) It must show the
      candidate's new task and agent, must show nothing the candidate does not show with
      the same value (the candidate may have more fields), and runs another task to `done`.
   3. The candidate starts once more, still has the older binary's task, and stops.
5. **Restore (RFC-716)**, when the candidate wrote a pre-migration copy: with the
   candidate stopped, the older binary restores that copy, starts, and its projections
   must equal the ones of step 1.

Step 4 comes first because step 5 replaces the whole database. It records
`direct-open:<source>-><upgraded>` with the two schema versions, or
`direct-open:same-schema` when the candidate brought no newer one. Its failures start
with `direct open:` and end the case, so step 5 then has no result. Its extra starts
log to `release-upgrade-direct-open-*.log`, and a failure names the program it happened
with as described for PostgreSQL below. Backups by the older binary are not tried:
they are known to fail once the upgrade has added a table. `sqlite-no-sidecar` and
`chain` run the same binaries over the same structure and skip step 4, and so do the older
releases, the negative control among them.

`buildVerificationCases` writes into each case whether it takes step 4
(`directOpenApplies`). Every check of the step records its name (`direct-open*`) once it
has held, and before the case passes `verifyCase` compares them with
`requiredDirectOpenAssertions`; a step that was skipped fails the case.

## Older binary on an upgraded PostgreSQL database (RFC-744)

For a `postgresql` case whose source release is v0.20.0 or newer, `verify.ts` also
runs the source release's own binary against the candidate's database. The other
variants skip these steps, and so do the older sources, the negative control among them.

1. Before the candidate first starts, a trigger on the schema history refuses every
   version above the middle one of those still to apply. The candidate must exit
   nonzero with the trigger's sentence, and the last recorded version must be that
   middle one. The trigger is removed again before anything else opens the database.
2. The older binary opens the half-upgraded database. It must be the published one:
   the registered file, calling itself by its tag, with the schema version of that
   release (or a build of the registered commit, as above). Its API projections must
   equal the ones captured before the upgrade, and it runs one task to `done`.
3. The candidate finishes the upgrade and goes through the ordinary assertions; the
   task of step 2 must still be `done`.
4. After `doctor`, the candidate's projections are captured and it stops. The older
   binary (identified as in step 2) opens the upgraded database, reads the candidate's
   new task, must show nothing the candidate does not show with the same value (the candidate may have
   more fields), and runs another task to `done`.
5. The candidate starts once more and still has the task of step 4.

Failures of steps 1, 2 and the check in step 3 start with `half-way:`, those of steps
4 and 5 with `reopen:`. Each extra start has its own log
(`release-upgrade-halfway-*.log`, `release-upgrade-reopen-*.log`), which also names its
port and pid. When a check fails while such a program is up, the reason names that
program: its port, pid and log, and that it was still running or how it had ended, in the
words used for the case's own daemon. When such a program does not come up, the reason
names its port and log. The candidate that ran before steps 4 and 5 is not
described in either case. One exception is left: a program that never comes up and does
not stop when told either leaves only the failed stop in the reason, without its port. With fewer than two
versions to apply there is no middle: `postgresql-halfway:not-applicable` is recorded
and steps 1 and 2 are skipped. The same happens, with the suffix
`:candidate-source-differs`, when `--candidate-ref` does not name the commit of this
checkout, because the candidate's newest version is then unknown. The ref may be a full
or short SHA, a tag, a branch or `HEAD`: it is resolved in this checkout first, and one
that does not resolve here counts as another source. Steps 4 and 5 always run; they
share their code (`reopenWithOlderBinary`) with the direct open of a `sqlite` case.

Every check records its name (`postgresql-halfway*`, `postgresql-reopen*`) in the
summary's `assertions` once it has held. Before the case passes, `verifyCase` compares
them with `requiredReopenAssertions`, the list such a case must have; a step that was
skipped fails the case with the names that are missing.

## Recording

```sh
~/.bun/bin/bun scripts/release-upgrade/record.ts dataset --home /path/to/stopped-home --output /path/to/new-dataset --tag v0.19.2
~/.bun/bin/bun scripts/release-upgrade/record.ts dataset --home /path/to/stopped-home --output /path/to/new-dataset --tag v0.19.2 --provider postgresql --url-env AW_UPGRADE_SOURCE_URL
~/.bun/bin/bun scripts/release-upgrade/record.ts import-finalize --source /path/to/fixtures-rfc349
```

`dataset.json` lists all physical tables, ordered column metadata, canonical JSONL
rows and content-addressed files. Empty tables are retained explicitly. Values
use JSON with `$bigint`, `$bytes` (base64), `$timestamp` (ISO) and `$number` tags for
otherwise lossy values. Rows are sorted independently of database row order.
The recording home's absolute path becomes `<AW_HOME>` in nested values, embedded
JSON strings and UTF-8 content. Content metadata preserves both the raw source
digest and normalized digest. T8 `derive` should consume this format and project
onto the columns that existed at each migration, without treating a recording as
the independent migration oracle.

SQLite recording reads a disposable byte copy of a cleanly stopped database;
nonempty WAL is refused. PostgreSQL recording uses a read-only repeatable-read
transaction. Neither recorder changes the source. Dataset output must be empty
and outside the home. Content defaults to skills, content, artifacts, runs,
snapshots, worktrees and archives, excluding Git internals and node_modules.

`import-finalize` imports the supplied v0.19.2/v0.18.19 equivalence captures. It
keeps raw home bytes and gzip-compresses the dumps, records omitted chunk/backup
files and SHA-256s in each README, and enforces 1,000,000 bytes per version. These
fixtures test finalize equivalence, not a full logical-copy restore. Raw capture
files must not be rewritten or normalized; T4 rebinds a working copy explicitly.

## Limits

- v0.17.0–v0.17.11 and v0.18.0–v0.18.1 cannot execute this stub through their
  published production runtime: RFC-224 admits only official OpenCode bytes and
  uses a direct-API launcher. This is recorded as `l2.unsupported` with source
  evidence and the user's approval, and `prepareScenario` fails clearly if one of
  them is selected. They are older than the floor and no longer run anyway.
- Releases predating users, MCPs, schedules, workgroups, memory, or clarify record
  the feature's absence. Early workflow graphs use the business repair node plus the
  then-supported review/clarify protocol.
- v0.18.18–v0.19.2 reject the `users:presence` grant they write for a regular user when
  they back up or move their own database. Where such a release does either, the regular
  user is created afterwards.
- Only the supplied before/after finalize states are imported.
