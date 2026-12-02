// RFC-633 §4 step 2 — one unit's facts, assembled for the projection by the same engine the
// in-memory statistics use (`kinds/*.ts`), without the context of a page: no viewer (the
// projection reads every unit and applies visibility when it is read), each case judged by its
// own type revision (design §2.2 #1), calls read as they had ended at the snapshot (design §8.1).

import {
  PROCESS_UNATTRIBUTED_STAGE,
  processSystemWorkOfCall,
  type ProcessCause,
} from '@agent-workflow/shared'
import type { ProcessEmployeeCaseRow, ProcessTaskUnitRow } from '@/platform/contracts/processFacts'
import type { CallPlaceInput, FlattenInput, KindFactInput } from '../../domain/projection/flatten'
import type { ProjectedDefinitionRow, ProjectedFactRow } from '../../domain/projection/rows'
import type { ProcessUnitFacts } from '../../domain/process/model'
import type { CallIndexRow } from '../ports/callStore'
import { CLARIFY_FOLLOWUP_KIND, type ProcessSources } from '../process/sources'

/** Where the calls of a case's internal host task belong: its round's work item (`kinds/employee.ts`). */
export interface HostPlace {
  readonly stageKey: string
  readonly cause: ProcessCause
  readonly runId: string
}

/** What a subject kind hands the projector for one unit. */
export interface UnitAssembly {
  readonly unitId: string
  readonly unitKind: 'task' | 'case'
  readonly facts: ProcessUnitFacts
  /** task-execution's terminal moment (interrupted included); the case's end. */
  readonly terminalAt: number | null
  readonly workgroupMode: string | null
  readonly typeJson: unknown
  /** A case's host and tool tasks (design §7.3). */
  readonly hostTaskIds: readonly string[]
  /** A case: where each internal host task's calls belong. */
  readonly hostPlaces: ReadonlyMap<string, HostPlace>
  readonly followups: readonly {
    readonly callId: string
    readonly durationMs: number | null
    readonly tokens: number
  }[]
  readonly kindFacts: readonly KindFactInput[]
  readonly definitions: readonly ProjectedDefinitionRow[]
  /**
   * A case: which of its host or tool tasks a flattened row came from (`k_source_task`), so the
   * rows of a host task archived later are kept as they are (design §4 step 4, §7.3).
   */
  readonly sourceTaskOfRow?: (row: ProjectedFactRow) => string | null
  /**
   * A workgroup: its facts as an account without `tasks:read:all` reads them, human members
   * folded into one (design §2.2 #7). The projector writes the rows that differ once per view.
   */
  readonly folded?: {
    readonly facts: ProcessUnitFacts
    readonly kindFacts: readonly KindFactInput[]
  }
  /** Mind-map coverage by the unit's own definition (`FlattenInput.mindmapCoverage`). */
  readonly mindmapCoverage?: FlattenInput['mindmapCoverage']
}

export interface TaskKindAssembler {
  assemble(
    sources: ProcessSources,
    rows: readonly ProcessTaskUnitRow[],
    snapshotAt: number,
  ): Promise<readonly UnitAssembly[]>
}

export interface CaseKindAssembler {
  assemble(
    sources: ProcessSources,
    rows: readonly ProcessEmployeeCaseRow[],
    snapshotAt: number,
  ): Promise<readonly UnitAssembly[]>
}

const SYSTEM_OTHER_STAGE = 'system:other'

/**
 * Where each call of a unit belongs, call by call — the rule `taskUnitFacts` places slices with
 * (`kinds/taskUnits.ts` `placeOf`), read off the unit's runs: a call made for a node run is that
 * run's stage and cause; a platform call without one is system work, a clarify follow-up placed on
 * the stage its round was open at; any other call without a run is unattributed. A case's calls
 * belong to their host's round.
 */
export function callPlacesOf(
  assembly: Pick<UnitAssembly, 'facts' | 'hostPlaces'>,
  calls: readonly CallIndexRow[],
): CallPlaceInput[] {
  const { facts } = assembly
  const runs = new Map(facts.runs.map((run) => [run.id, run]))
  const attributed = new Map(facts.attributedCalls.map((call) => [call.callId, call.stageKey]))
  return calls.map((call): CallPlaceInput => {
    const host = assembly.hostPlaces.get(call.taskId)
    if (host !== undefined) {
      return call.purpose === 'system'
        ? {
            callId: call.id,
            taskId: call.taskId,
            stageKey: host.stageKey,
            cause: 'system',
            systemKind: processSystemWorkOfCall(call.systemKind),
            runId: host.runId,
            nodeRunId: call.nodeRunId,
            nodeId: null,
          }
        : {
            callId: call.id,
            taskId: call.taskId,
            stageKey: host.stageKey,
            cause: host.cause,
            systemKind: null,
            runId: host.runId,
            nodeRunId: call.nodeRunId,
            nodeId: null,
          }
    }
    const run = call.nodeRunId === null ? undefined : runs.get(call.nodeRunId)
    if (call.purpose === 'system') {
      const followup =
        run === undefined && call.systemKind === CLARIFY_FOLLOWUP_KIND
          ? (attributed.get(call.id) ??
            facts.gates.find(
              (gate) =>
                gate.kind === 'clarify' &&
                gate.inherited !== true &&
                gate.openedAt <= call.startedAt &&
                (gate.closedAt === null || call.startedAt <= gate.closedAt),
            )?.stageKey)
          : undefined
      return {
        callId: call.id,
        taskId: call.taskId,
        stageKey: followup ?? (run === undefined ? SYSTEM_OTHER_STAGE : run.stageKey),
        cause: 'system',
        systemKind: processSystemWorkOfCall(call.systemKind),
        runId: run?.id ?? null,
        nodeRunId: call.nodeRunId,
        nodeId: null,
      }
    }
    return {
      callId: call.id,
      taskId: call.taskId,
      stageKey: run === undefined ? PROCESS_UNATTRIBUTED_STAGE : run.stageKey,
      cause: run?.cause ?? 'first',
      systemKind: run?.cause === 'system' ? run.systemKind : null,
      runId: run?.id ?? null,
      nodeRunId: call.nodeRunId,
      nodeId: null,
    }
  })
}
