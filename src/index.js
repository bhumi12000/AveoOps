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
