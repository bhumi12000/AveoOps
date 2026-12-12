/**
 * Resolvers for the Phase 0 "Platform Readiness" tab.
 *
 * A resolver is a backend function that the Custom UI frontend calls with
 * `invoke('name', payload)` from @forge/bridge. It runs on Atlassian's servers
 * and has access to the Forge SDK (product APIs, storage, queues), which the
 * browser does not.
 *
 * Every resolver here only *checks* the platform; none creates business data.
 * They are registered on the page's single resolver in pageResolver.js.
 */
import { Queue } from '@forge/events';
import { runJiraCheck } from '../checks/jiraCheck';
import { runAssetsCheck } from '../checks/assetsCheck';
import { runStorageCheck } from '../checks/storageCheck';
import { runTeamworkGraphCheck } from '../checks/teamworkGraphCheck';
import { readAllMarkers } from '../lib/markers';
import { READINESS_QUEUE_KEY } from '../config';

/**
 * Adds the readiness resolvers to the page's resolver.
 *
 * @param {import('@forge/resolver').default} resolver
 */
export function registerReadinessResolvers(resolver) {
  /**
   * Basic facts about where the app is running, shown at the top of the page.
   * `context` is filled in by Forge for every resolver call.
   */
  resolver.define('getEnvironment', ({ context }) => ({
    cloudId: context.cloudId,
    siteUrl: context.siteUrl ?? null,
    environmentType: context.environmentType ?? null,
    accountId: context.accountId,
    moduleKey: context.moduleKey,
  }));

  /** Jira project, work item types, link type and permissions. */
  resolver.define('checkJira', () => runJiraCheck());

  /** Assets as the current user and as the app (a user is present here). */
  resolver.define('checkAssets', () => runAssetsCheck(['user', 'app']));

  /** Forge Key-Value Storage round trip. */
  resolver.define('checkStorage', () => runStorageCheck());

  /** Teamwork Graph: the current user's teams, teammates and their open work. */
  resolver.define('checkTeamworkGraph', ({ context }) => runTeamworkGraphCheck(context.accountId));

  /**
   * Pushes one event onto the readiness queue.
   *
   * The queue consumer (src/handlers/queueConsumer.js) picks it up a few seconds
   * later, runs the Assets check with no user present, and records a marker. The
   * page then polls `getMarkers` to see the result.
   */
  resolver.define('enqueueReadinessEvent', async ({ context }) => {
    const queue = new Queue({ key: READINESS_QUEUE_KEY });
    const { jobId } = await queue.push({
      body: { requestedAt: new Date().toISOString(), requestedBy: context.accountId },
    });
    return { jobId };
  });

  /** Markers left by the queue consumer, triggers and the Rovo action. */
  resolver.define('getMarkers', () => readAllMarkers());
}
