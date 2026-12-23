// RFC-294 AC-17 (plan §7.1, row "physical recovery and diagnosis"; F58 / R48) — the hosted database restore, killed.
//
// Why this file exists: `rfc370-m3-hosted-database-restore.integration.test.ts` ends the restore at two boundaries by
// throwing in the test process, which still runs every `finally` (locks released, copy connection closed, work directory
// removed). The platform's Job can only be killed. Here the Job is the real one: the release command `agent-workflow
// migrate` with the environment CrewStation gives it, in a process of its own, against a real PostgreSQL and an HTTP
// object endpoint. A wire proxy (`helpers/postgresqlWireProxy.ts`) holds the Job at one statement, SIGKILL ends it, and
// the platform runs the same command again. After every kill the platform's verify Job must not confirm the restore
// before it is final, and the repeated Job must end with exactly the rows of a restore nobody disturbed.
//
// Hosted deployments run on PostgreSQL only, so the file registers nothing for SQLite (the standalone SQLite and
// PostgreSQL restores are killed in `rfc715-restore-kill-matrix*.integration.test.ts`).
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { PostgresqlDatabaseConfigSchema } from '@agent-workflow/shared'
import { composeHostedWorkflowArchiveExport } from '@/bootstrap/backupArchiveMembers'
import { selectDeployment } from '@/bootstrap/deployment'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { composeCrewStationDatabaseBackups } from '@/modules/system-operations/composition/crewstationDatabaseBackups'
import {
  composeCrewStationWorkerFence,
  prepareCrewStationDatabase,
} from '@/modules/system-operations/composition/crewstationDeployment'
import { createHostedObjectPublications } from '@/platform/content/infrastructure/hostedObjectPublications'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { comparableRows, databaseRows } from './helpers/comparableWorlds'
import {
  resolvePostgresqlTestUrlEnv,
  resolveTestProviders,
  type ProviderDatabaseHarness,
} from './helpers/eachProvider'
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { holdPostgresqlStatement } from './helpers/postgresqlWireProxy'
import { resolveBackendCliCommand } from './helpers/releaseUpgrade/cliCommand'
import { objectFixture } from './helpers/rfc370Objects'

setDefaultTimeout(180_000)

const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
const GENERATION = '01a13e6d-3e00-7000-9e3c-000000000011'
const OPERATION = '01a13e6d-3e00-7000-9e3c-000000000012'
const OBJECT_SPACE = '01a13e6d-3e00-7000-9e3c-000000000001'
const environment = { project: 'rfc294-restore', service: 'aw' }
const LEASE = { epoch: 1, leaseId: 'lease', instanceId: 'owner' }

/**
 * Where the Job is killed: the statement that never reaches the server, and what is durable at that moment. `marks` are
 * met in order over all connections of the Job; everything before the last one has been answered.
 */
const KILL_POINTS = [
  {
    name: 'in the middle of the copy',
    marks: ['INSERT INTO "agent_workflow"."tasks" '],
    stage: 'prepared',
    confirmed: false,
  },
  {
    name: 'after the schema was finalized, before the generation was bound',
    marks: ['hosted-restore-binding'],
    stage: 'verified',
    confirmed: false,
  },
  {
    name: 'after the generation was activated, before any owner normalized',
    marks: ['update "agent_workflow"."hosted_execution_control"'],
    stage: 'activated',
    confirmed: false,
  },
  {
    name: 'between the normalizations of two owners',
    marks: ['update "agent_workflow"."tasks"'],
    stage: 'activated',
    confirmed: false,
  },
  {
    name: 'after the owners normalized, inside the transaction that writes the final receipt',
    marks: ['SET first_live_write_at=NULL'],
    stage: 'activated',
    confirmed: false,
  },
  {
    name: 'after the final receipt was committed, before the Job reported it',
    marks: ['SET first_live_write_at=NULL', '"stage": "finalized"'],
    stage: 'activated',
    confirmed: true,
  },
] as const

if (resolveTestProviders(process.env).includes('postgresql'))
  describe('RFC-294 AC-17: the hosted restore Job killed at every phase, then run again', () => {
    const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
    if (!urlEnv || !process.env[urlEnv]) throw new Error('real PostgreSQL URL required')
    const url = new URL(process.env[urlEnv])
    const secretKey = Buffer.alloc(32, 1)
    const stored = objectFixture()
    const platform = {
      AW_DEPLOYMENT_MODE: 'crewstation',
      CS_PROJECT: environment.project,
      CS_SERVICE: environment.service,
      CS_DATABASE_URL: url.toString(),
    }
    const databaseConfig = PostgresqlDatabaseConfigSchema.parse({
      provider: 'postgresql',
      urlEnv,
      poolMax: 2,
    })
    const runtime = createPostgresqlDatabaseRuntime({
      config: databaseConfig,
      generationId: GENERATION,
    })
    const pool = runtime.providerPool()
    const objects = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const id = /^\/objects\/([^/]+)\/content$/.exec(new URL(request.url).pathname)?.[1]
        const object = id === undefined ? undefined : stored.stored.get(id)
        if (object === undefined) return Response.json({ error: 'not_found' }, { status: 404 })
        return new Response(object.bytes, {
          headers: {
            'content-length': String(object.size),
            'x-cs-object-sha256': object.sha256,
          },
        })
      },
    })
    let job: Record<string, string>
    let undisturbed: Record<string, string[]>

    const emptyTarget = async () => {
      await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
      await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
    }
    const rows = async () =>
      comparableRows(
        await databaseRows({
          applicationBinding: {
            provider: 'postgresql',
            db: createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding }),
            runtime,
            databaseConfig,
          },
        } as unknown as ProviderDatabaseHarness),
      )
    const start = (env: Record<string, string>) => {
      const child = Bun.spawn(
        [...resolveBackendCliCommand({ env, forceSource: true }), 'migrate'],
        { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      )
      const output = Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      return { child, output }
    }

    beforeAll(async () => {
      // An installation with work in flight, and its backup.
      await emptyTarget()
      await selectDeployment(platform).migrate()
      const serving = await prepareCrewStationDatabase({
        liveSchema: persistenceSchemaBinding,
        contract: getLogicalSchemaContract(),
        environment,
        schema: 'verify',
        env: platform,
      })
      let reference: string
      try {
        const db = serving.openBootstrapClient()
        const { hostedExecutionControl, hostedExecutionBindings } = tablesOf(db)
        const lease = {
          epoch: LEASE.epoch,
          owner: LEASE.instanceId,
          phase: 'active' as const,
          leaseId: LEASE.leaseId,
          expiresAt: Date.now() + 600_000,
          updatedAt: Date.now(),
        }
        await db
          .insert(hostedExecutionControl)
          .values({ id: 'global', ...lease })
          .onConflictDoUpdate({ target: hostedExecutionControl.id, set: lease })
        await workflowFixture(db, {
          id: 'retained-workflow',
          name: 'From snapshot',
          definition: JSON.stringify({ $schema_version: 7, inputs: [], nodes: [], edges: [] }),
        })
        await taskFixture(db, {
          id: TASK,
          name: 'Restored task',
          workflowId: 'retained-workflow',
          workflowSnapshot: '{}',
          repoPath: 'cs-workspace:parent/repos/main',
          worktreePath: 'cs-workspace:parent/workspace',
          baseBranch: 'main',
          branch: 'work',
          status: 'running',
          inputs: '{}',
          startedAt: 1,
        })
        await nodeRunFixture(db, {
          id: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
          taskId: TASK,
          nodeId: 'worker',
          status: 'running',
          retryIndex: 0,
          iteration: 0,
          startedAt: 1,
        })
        await insertOne(db, hostedExecutionBindings, {
          executionId: 'old-execution',
          taskId: TASK,
          kind: 'command',
          businessTaskId: 'old-parent',
          requestKey: 'old-request',
          requestJson: '{}',
          state: 'submitting',
          epoch: 1,
          createdAt: 1,
          updatedAt: 1,
        })
        const fence = composeCrewStationWorkerFence(db, LEASE)
        const backups = composeCrewStationDatabaseBackups({
          workflows: composeHostedWorkflowArchiveExport(),
          schemaHistory: persistenceSchemaBinding.history,
          contract: getLogicalSchemaContract(),
          db,
          runtime: serving.runtime.runtime,
          fence,
          objects: stored.objects,
          publications: createHostedObjectPublications({ db, fence, objects: stored.objects })
            .publications,
          installation: `${environment.project}/${environment.service}`,
          objectSpaceId: OBJECT_SPACE,
          secretKey,
        })
        reference = (await backups.backup.request({ includeWorktrees: false })).path
      } finally {
        await serving.runtime.close()
      }
      job = {
        ...(process.env as Record<string, string>),
        ...platform,
        CS_DATABASE_GENERATION_ID: GENERATION,
        CS_DATABASE_GENERATION_OPERATION: OPERATION,
        CS_DATABASE_RESTORE_OPERATION: OPERATION,
        CS_DATABASE_RESTORE_REFERENCE: reference,
        CS_OBJECTS_URL: `http://127.0.0.1:${objects.port}/objects`,
        CS_OBJECTS_TOKEN: 'restore-token',
        CS_OBJECT_SPACE_ID: OBJECT_SPACE,
        AW_SECRET_KEY: secretKey.toString('base64'),
      }
      await emptyTarget()
      const { child, output } = start(job)
      const [printed] = await output
      expect(await child.exited).toBe(0)
      expect(printed).toStartWith('hosted restore: restored ')
      undisturbed = await rows()
    })
    afterAll(async () => {
      await objects.stop(true)
      await runtime.close()
    })

    /** What the killed Job left: the stage of its copy and the tables whose rows are committed. */
    const copied = async () => {
      const [record] = await pool.unsafe(
        `SELECT record_json FROM agent_workflow_meta.migration_records WHERE unit_id = 'epoch2-copy' AND ordinal = 0`,
      )
      const units = await pool.unsafe(
        `SELECT unit_id FROM agent_workflow_meta.migration_units WHERE rule_id = 'epoch2/logical-copy' AND rows_written > 0`,
      )
      return {
        stage: (JSON.parse(String(record!['record_json'])) as { stage: string }).stage,
        tables: units.map((unit) => String(unit['unit_id']).split(':')[0]),
      }
    }

    for (const point of KILL_POINTS)
      test(point.name, async () => {
        await emptyTarget()
        const held = await holdPostgresqlStatement(
          { host: url.hostname, port: Number(url.port) },
          point.marks,
        )
        try {
          const { child, output } = start({ ...job, CS_DATABASE_URL: held.through(url) })
          const reached = await Promise.race([
            held.reached.then(() => true),
            child.exited.then(() => false),
          ])
          // While the first Job is alive, a second one does not work on the same target.
          await expect(selectDeployment(job).migrate()).rejects.toThrow(
            'hosted-restore-schema-lock-held',
          )
          child.kill('SIGKILL')
          await child.exited
          const [printed, errors] = await output
          expect(reached, errors).toBeTrue()
          expect(printed).toBe('')
        } finally {
          await held.close()
        }
        // The server notices the dead connections and gives their locks back.
        for (;;) {
          const [locks] = await pool.unsafe(
            `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
          )
          if (Number(locks!['n']) === 0) break
          await Bun.sleep(20)
        }
        const left = await copied()
        expect(left.stage).toBe(point.stage)
        expect(left.tables).toContain('hosted_execution_control')
        expect(left.tables.includes('tasks')).toBe(point.stage !== 'prepared')
        // The platform's verify Job confirms nothing that is not final.
        if (point.confirmed)
          expect(await selectDeployment(job).verifyDatabaseRestore()).toContain('"complete":true')
        else await expect(selectDeployment(job).verifyDatabaseRestore()).rejects.toThrow()

        const { child, output } = start(job)
        const [printed, errors] = await output
        expect(await child.exited, errors).toBe(0)
        const [line] = printed.split('\n')
        expect(line).toStartWith(
          `hosted restore: ${point.confirmed ? 'already finalized' : 'restored'} `,
        )
        expect(line).toContain(
          point.confirmed ? ' restored=false ' : ` restored=true resumedFrom=${point.stage} `,
        )
        expect(await selectDeployment(job).verifyDatabaseRestore()).toBe(
          `CS_DATABASE_RESTORE_RECEIPT=${JSON.stringify({
            version: 1,
            backupReferenceDigest: createHash('sha256')
              .update(job['CS_DATABASE_RESTORE_REFERENCE']!)
              .digest('hex'),
            schemaDigest: getLogicalSchemaContract().digest,
            complete: true,
            autoResumeSuspended: true,
          })}\n`,
        )
        expect(await rows()).toEqual(undisturbed)
      })
  })
