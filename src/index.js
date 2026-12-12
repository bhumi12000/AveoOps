/**
 * Entry point for every backend function declared in manifest.yml.
 *
 * Each `function` module in the manifest points at `index.<exportName>`, so this
 * file simply re-exports the handlers that live in their own modules. Keeping the
 * logic out of this file makes each handler easy to find and test.
 */
export { handler as controlPageResolver } from './resolvers/pageResolver';
export { handler as queueConsumer } from './handlers/queueConsumer';
export { handler as workItemUpdated } from './handlers/workItemUpdated';
export { handler as scheduledHeartbeat } from './handlers/scheduledHeartbeat';
export { handler as rovoReadiness } from './handlers/rovoReadiness';
export { handler as evaluateConsumer } from './handlers/evaluateConsumer';
// Phase 4: Rovo Ramp Controller actions (docs/PHASE4_ARCHITECTURE.md).
export { handler as rovoTurnaroundStatus } from './handlers/rovoTurnaroundStatus';
export { handler as rovoExplainDelay } from './handlers/rovoExplainDelay';
export { handler as rovoWhatIf } from './handlers/rovoWhatIf';
export { handler as rovoAtRisk } from './handlers/rovoAtRisk';
export { handler as rovoCreateEscalation } from './handlers/rovoCreateEscalation';
// Bonus feature: "Who can help?" (docs/BONUS_TEAMWORK_GRAPH.md).
export { handler as rovoWhoCanHelp } from './handlers/rovoWhoCanHelp';
