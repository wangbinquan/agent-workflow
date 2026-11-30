// RFC-616 §3.2: task and workgroup facts offered to process metrics through the platform contract.
export { createProcessTaskFacts } from '../infrastructure/processTaskFacts'
export { createProcessWorkgroupFacts } from '../infrastructure/processWorkgroupFacts'
// RFC-633 §2.3 / D7: the session's "facts changed" sink, attached to its own database for the
// task-execution write sites that emit no committed event (node runs, owner, room, alerts).
export { attachTaskFactChanges } from '../infrastructure/taskFactChanges'
