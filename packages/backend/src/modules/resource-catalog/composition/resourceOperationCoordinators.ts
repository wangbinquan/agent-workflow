// RFC-448 — the resource operation coordinators (moved from services/resourceOperationCoordinator.ts). Every MCP /
// plugin write, probe and diagnostic of one application linearizes through that application's instance.
// RFC-706 (RFC-294 S20): no module-level instances any more — the composition root builds an application's MCP and
// plugin coordinators with this factory (one each) and hands them to the consumers it composes.
import { ResourceOperationCoordinator } from '../infrastructure/resourceOperationCoordinator'

/** A fresh coordinator: per-stable-id locks, operation de-duplication and logical clocks. */
export function createResourceOperationCoordinator(): ResourceOperationCoordinator {
  return new ResourceOperationCoordinator()
}
