// What a running task asks the resource catalog, for tests that build a task-execution of their own.
// RFC-735: they take it from here, so moving the file inside its module changes this one import and not theirs.
export {
  createAgentExecutionQueries,
  createWorkflowExecutionQueries,
  workflowNameExpression,
} from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
