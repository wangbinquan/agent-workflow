// RFC-341 — bootstrap-only assembly surface for the task lifecycle event family.

export {
  createTaskLifecycleDurableConsumerDefinitions,
  taskLifecycleCommittedEventCodec,
} from '../application/taskLifecycleConsumers'
// RFC-359 W4-B1：WS 投影只有一份实现；provider 具名导出只做绑定（bootstrap 收敛后一并删）。
export { createDatabaseTaskLifecycleWsProjector } from '../infrastructure/taskLifecycleWsProjection'
