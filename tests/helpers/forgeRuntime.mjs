/**
 * Loads the REAL Forge-side AveoOps modules on top of the in-memory Forge
 * runtime (tests/helpers/forge/*). Import this before anything that imports
 * src/handlers, src/lib or src/turnaround/service.js.
 */
import { register } from 'node:module';

register('./forge/loader.mjs', import.meta.url);

export const app = {
  workItemUpdated: await import('../../src/handlers/workItemUpdated.js'),
  evaluateConsumer: await import('../../src/handlers/evaluateConsumer.js'),
  heartbeat: await import('../../src/handlers/scheduledHeartbeat.js'),
  taskActions: await import('../../src/turnaround/taskActions.js'),
  service: await import('../../src/turnaround/service.js'),
  ports: await import('../../src/lib/escalationPorts.js'),
};
