// RFC-665 (RFC-294 S17 batch 9): the maintenance state KV system operations offers — bootstrap joins it into the node-event
// archive's store and hands it to development automation.
export { createMaintenanceStateStore } from '../infrastructure/maintenanceState'
