// RFC-746 D — the columns whose text PostgreSQL parses as JSON: who reads them so, and who writes them.
//
// In a text column the escape `\u0000` and the escape of a lone half of a character are harmless. As soon as PostgreSQL parses
// the text as JSON it refuses both: the CHECK of the column turns a write into an error, and a member taken out in SQL turns a
// list into an error or loses a row of it. Models, programs and our own cuts at a length write such characters, so whoever
// writes one of these columns makes the text fit to store first: `cleanTextValues` over the values, before a digest is made
// over the text, or `cleanJsonText` over a text that has no digest.
//
// `rfc629-shared-program-guards` compares the ledgers below with the schema and with all of `src/`, in both directions, with the
// program it has loaded anyway. `rfc746-parsed-json-columns` keeps the controls of the scans.
import ts from 'typescript'
import type { TableDefinition } from '@/platform/persistence/schema/contribution'
import type { SchemaExpression } from '@/platform/persistence/schema/expressions'

/**
 * The columns that the schema itself has PostgreSQL parse, as `table.column`: a CHECK or an index does it, or the column is
 * a JSON document. A reference to content is parsed too and does not count: only the platform's own words stand in it.
 */
export function columnsParsedByTheSchema(
  tables: readonly Pick<TableDefinition, 'id' | 'columns' | 'checks' | 'indexes'>[],
): string[] {
  const parsedBy = (expression: SchemaExpression): string[] =>
    [
      ...JSON.stringify(expression)
        .replaceAll('\\"', '')
        .matchAll(/json_valid\((?:[a-z_0-9]+\.)?([a-z_0-9]+)\)|\b([a-z_0-9]+)::jsonb?\b/g),
    ].map(([, checked, cast]) => (checked ?? cast)!)
  return tables
    .flatMap((table) =>
      [
        ...table.checks.flatMap(({ expression }) => parsedBy(expression)),
        ...table.indexes.flatMap(({ columns, where }) =>
          [...columns, ...(where === null ? [] : [where])].flatMap(parsedBy),
        ),
        ...Object.values(table.columns).flatMap(({ name, codec, document }) =>
          codec === 'jsonDoc' || document?.kind === 'requested-source' ? [name] : [],
        ),
      ].map((column) => `${table.id}.${column}`),
    )
    .filter((column, index, all) => all.indexOf(column) === index)
    .sort()
}

const TAKES_A_MEMBER = new Set(['jsonMemberText', 'jsonPathText', 'jsonPathArray'])

/** What the three functions that take a member out of a JSON text in SQL are given in a file, as it is written. */
export function textsReadInSql(source: ts.SourceFile): string[] {
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      TAKES_A_MEMBER.has(node.expression.name.text)
    )
      found.push(node.arguments[0]?.getText(source).replace(/\s+/g, ' ') ?? '')
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

const CLEANS = new Set(['cleanText', 'cleanTextValues', 'cleanJsonText'])

/** Whether a file makes a text fit for these columns; the import alone does not count. */
export function cleansStoredJson(source: ts.SourceFile): boolean {
  let cleans = false
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      CLEANS.has(node.expression.text)
    )
      cleans = true
    ts.forEachChild(node, visit)
  }
  visit(source)
  return cleans
}

// ---------------------------------------------------------------------------------------------------------------------
// The ledgers.

/** Who takes a member out of a stored text in SQL: what the call is given, and which column that is. */
export const READ_IN_SQL: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  'modules/task-execution/infrastructure/local/worktreeArchive.ts': [
    ['source', 'task_workspaces.requested_source'],
    ['source', 'task_workspaces.requested_source'],
  ],
  'modules/task-execution/infrastructure/taskListPage/query.ts': [
    ['columns.workgroupLaunchConfigJson', 'task_definitions.workgroup_config_json'],
  ],
  'modules/task-execution/infrastructure/taskRepositorySql.ts': [
    ['source', 'task_workspaces.requested_source'],
    ['source', 'task_workspaces.requested_source'],
    ['source', 'task_workspaces.requested_source'],
    ['source', 'task_workspaces.requested_source'],
  ],
  'modules/task-execution/infrastructure/workflowEvaluationStore.ts': [
    ['t.snapshotJson', 'workflow_evaluations.snapshot_json'],
    ['t.snapshotJson', 'workflow_evaluations.snapshot_json'],
  ],
}

export interface ParsedColumnWriter {
  /** How many statements of the file write the column. */
  readonly writes: number
  /** Where its text is made fit to store: the file itself, or the ones that make the text. */
  readonly cleanedIn?: readonly string[]
  /** Or why there is nothing to clean. */
  readonly plain?: string
}

const COLLABORATION = 'modules/collaboration'
const EXECUTION = 'modules/task-execution'
const GATE_JOURNAL = `${COLLABORATION}/infrastructure/humanGateOperationJournal.ts`
/** What an operation of a gate quotes: questions, the documents of a review, a question of a person, a reason. */
const GATE_DOCUMENTS = [
  `${COLLABORATION}/application/clarify/openRound.ts`,
  `${COLLABORATION}/application/prepareReviewGateOpen.ts`,
  `${COLLABORATION}/application/createManualQuestionOpen.ts`,
  `${COLLABORATION}/domain/reviewDecisionRules.ts`,
]
const EFFECTS = `${EXECUTION}/infrastructure/taskExecutionEffectPersistence.ts`
const QUIESCENCE = `${EXECUTION}/infrastructure/effectQuiescence.ts`
const HOSTED_RECOVERY = `${EXECUTION}/infrastructure/crewstation/bootRecovery.ts`
const ADMISSION = `${EXECUTION}/infrastructure/taskContinuationAdmission.ts`
const CHILD_LAUNCHES = `${EXECUTION}/infrastructure/taskLaunchStore.ts`
const ROOT_LAUNCHES = `${EXECUTION}/infrastructure/rootTaskAdmission.ts`
const CREATED_TASKS = `${EXECUTION}/infrastructure/taskCreationParticipant.ts`
/** The path of a run is encoded in the first; the one of a new task is made in the second. */
const SLOT_PATHS = [`${EXECUTION}/domain/executionIntent.ts`, `${EXECUTION}/domain/taskCreation.ts`]
const REQUESTED_SOURCES = [`${EXECUTION}/domain/requestedSourceCodec.ts`]
const EVALUATIONS = `${EXECUTION}/infrastructure/workflowEvaluationStore.ts`
const MAINTENANCE_CLAIMS = `${EXECUTION}/infrastructure/terminalMaintenancePersistence.ts`
const MAINTENANCE_RUNS = 'modules/system-operations/infrastructure/maintenanceRunStore.ts'
const CONNECTIONS = ['modules/integration/infrastructure/codeHost/connections.ts']
const CONNECTION_ROWS = 'modules/integration/infrastructure/configuredCodeHostConnectionRows.ts'
/** Its rows are made from the ones above, for the repositories. */
const PROJECTED_CONNECTIONS =
  'modules/source-control/infrastructure/repositoryTransportCredentialRepository.ts'
const EVENTS = 'platform/events/committed/appendProgram.ts'

const WORKFLOW_ID = 'it names a workflow by its id, nothing else'
const HOSTED_IDS = 'ids of the platform that ran it, nothing else'

/** Every column that PostgreSQL parses, and who writes it. */
export const PARSED_JSON_COLUMNS: Readonly<
  Record<string, Readonly<Record<string, ParsedColumnWriter>>>
> = {
  'code_host_connections.repository_url_prefixes_json': {
    [CONNECTION_ROWS]: { writes: 2, cleanedIn: CONNECTIONS },
  },
  'code_host_connections.transport_mappings_json': {
    [CONNECTION_ROWS]: { writes: 2, cleanedIn: CONNECTIONS },
  },
  'collaboration_gate_artifacts.receipt_json': {
    [GATE_JOURNAL]: { writes: 2, cleanedIn: [GATE_JOURNAL] },
  },
  'collaboration_gate_operations.failure_json': {
    [GATE_JOURNAL]: { writes: 2, cleanedIn: [GATE_JOURNAL] },
  },
  'collaboration_gate_operations.manifest_json': {
    [GATE_JOURNAL]: { writes: 2, cleanedIn: GATE_DOCUMENTS },
  },
  'collaboration_gate_operations.receipt_json': {
    [GATE_JOURNAL]: { writes: 2, cleanedIn: [GATE_JOURNAL] },
  },
  'committed_events.payload_json': { [EVENTS]: { writes: 1, cleanedIn: [EVENTS] } },
  'maintenance_runs.counters_json': {
    [MAINTENANCE_RUNS]: { writes: 3, cleanedIn: [MAINTENANCE_RUNS] },
  },
  'maintenance_runs.cursor_json': {
    [MAINTENANCE_RUNS]: { writes: 2, cleanedIn: [MAINTENANCE_RUNS] },
  },
  'maintenance_runs.payload_json': {
    [MAINTENANCE_RUNS]: { writes: 1, cleanedIn: [MAINTENANCE_RUNS] },
  },
  'repository_transport_connections.allowed_http_base_urls_json': {
    [PROJECTED_CONNECTIONS]: { writes: 2, cleanedIn: CONNECTIONS },
  },
  'repository_transport_connections.transport_mappings_json': {
    [PROJECTED_CONNECTIONS]: { writes: 2, cleanedIn: CONNECTIONS },
  },
  'task_definitions.workgroup_config_json': {
    [CREATED_TASKS]: {
      writes: 1,
      cleanedIn: [`${EXECUTION}/domain/workgroupLaunchConfigCodec.ts`],
    },
  },
  'task_execution_effect_attempts.receipt_json': {
    [EFFECTS]: { writes: 2, cleanedIn: [EFFECTS] },
    [QUIESCENCE]: { writes: 1, cleanedIn: [QUIESCENCE] },
    [HOSTED_RECOVERY]: { writes: 1, plain: HOSTED_IDS },
    [`${EXECUTION}/infrastructure/crewstation/processEffectProjection.ts`]: {
      writes: 1,
      plain: HOSTED_IDS,
    },
  },
  'task_execution_effect_attempts.recovery_descriptor_json': {
    [EFFECTS]: { writes: 1, cleanedIn: [EFFECTS] },
  },
  'task_execution_effects.receipt_json': {
    [EFFECTS]: { writes: 1, cleanedIn: [EFFECTS] },
    // Digests and ids, beside the receipts of the attempts, which came in clean.
    [QUIESCENCE]: { writes: 3, cleanedIn: [QUIESCENCE, EFFECTS] },
    [HOSTED_RECOVERY]: { writes: 1, plain: HOSTED_IDS },
  },
  'task_execution_effects.slot_path_json': {
    [EFFECTS]: { writes: 1, cleanedIn: SLOT_PATHS },
    [`${EXECUTION}/infrastructure/workspaceRollbackEffect.ts`]: {
      writes: 1,
      cleanedIn: SLOT_PATHS,
    },
  },
  'task_execution_intents.authorization_scope_json': {
    [ADMISSION]: { writes: 1, cleanedIn: [ADMISSION] },
  },
  'task_execution_intents.payload_json': {
    [ADMISSION]: { writes: 1, cleanedIn: [ADMISSION] },
    [CHILD_LAUNCHES]: { writes: 1, plain: WORKFLOW_ID },
    [ROOT_LAUNCHES]: { writes: 1, plain: WORKFLOW_ID },
  },
  'task_execution_intents.slot_path_json': {
    [ADMISSION]: { writes: 1, cleanedIn: SLOT_PATHS },
    [CHILD_LAUNCHES]: { writes: 1, cleanedIn: SLOT_PATHS },
    [ROOT_LAUNCHES]: { writes: 1, cleanedIn: SLOT_PATHS },
  },
  'task_execution_lineage_operation_records.authorization_scope_json': {
    [ADMISSION]: { writes: 1, cleanedIn: [ADMISSION] },
    [`${EXECUTION}/infrastructure/taskExecutionIntentTerminalSequence.ts`]: {
      writes: 1,
      plain: 'it empties the column',
    },
  },
  // Nothing writes it.
  'task_execution_lineage_operation_records.provider_coordinate_json': {},
  // Copies of the path of the effect.
  'task_execution_lineage_operation_records.slot_path_json': {
    [EFFECTS]: { writes: 2, cleanedIn: SLOT_PATHS },
    [QUIESCENCE]: { writes: 3, cleanedIn: SLOT_PATHS },
  },
  'task_execution_maintenance_claims.cleanup_plan_json': {
    [MAINTENANCE_CLAIMS]: { writes: 1, cleanedIn: [MAINTENANCE_CLAIMS] },
  },
  'task_workspaces.requested_source': {
    [CREATED_TASKS]: { writes: 1, cleanedIn: REQUESTED_SOURCES },
    [`${EXECUTION}/infrastructure/taskRepositoryUsage.ts`]: {
      writes: 1,
      cleanedIn: REQUESTED_SOURCES,
    },
  },
  'workflow_evaluations.snapshot_json': {
    [EVALUATIONS]: { writes: 2, cleanedIn: [EVALUATIONS] },
  },
}
