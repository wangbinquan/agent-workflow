// RFC-665 (RFC-294 S17 batch 9): the maintenance run store (the platform's `MaintenanceRunStore` port), for the roots that
// build the scheduler's and the maintenance Worker's store.
export { createMaintenanceRunStore } from '../infrastructure/maintenanceRunStore'
