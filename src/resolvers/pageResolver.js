/**
 * The single backend function behind the AveoOps global page.
 *
 * A Custom UI module has one resolver function (manifest: jira:globalPage →
 * resolver.function). All the names the frontend can `invoke` are registered
 * on it here: the Phase 0 readiness checks and the Phase 1 turnaround features.
 */
import Resolver from '@forge/resolver';
import { registerReadinessResolvers } from './readinessResolvers';
import { registerTurnaroundResolvers } from './turnaroundResolvers';

const resolver = new Resolver();
registerReadinessResolvers(resolver);
registerTurnaroundResolvers(resolver);

export const handler = resolver.getDefinitions();
