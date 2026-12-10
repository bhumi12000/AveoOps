/**
 * Shared constants for the AveoOps backend.
 *
 * Keeping these names in one place means the readiness checks (Phase 0) and the
 * real features (Phase 1 onwards) always look for the same Jira project, Assets
 * schema and storage keys. If you rename something on your Jira site, change it
 * here only.
 */

/** Key of the Jira project that holds turnarounds and their tasks. */
export const TURN_PROJECT_KEY = 'TURN';

/** Work item types the TURN project must offer (names as shown in Jira). */
export const REQUIRED_WORK_ITEM_TYPES = ['Turnaround', 'Turnaround Task', 'Delay Escalation'];

/** Issue link type used to model "task A must finish before task B starts". */
export const DEPENDENCY_LINK_TYPE = 'Blocks';

/**
 * The Assets object schema created by hand in Phase 0, identified two ways.
 * The schema list API returns a display name (`displayName`) and a key
 * (`objectSchemaKey`; on some sites the `name` field also holds the key), and
 * either may be what an admin typed. Matching is case-insensitive.
 */
export const ASSETS_SCHEMA_NAME = 'AveoOps Airport';
export const ASSETS_SCHEMA_KEY = 'aveoops_airport';

/** Assets object type that holds aircraft records (queried with AQL). */
export const AIRCRAFT_OBJECT_TYPE = 'Aircraft';

/** Key of the Forge async-events queue declared in manifest.yml (consumer module). */
export const READINESS_QUEUE_KEY = 'aveoops-readiness';

/**
 * Forge Key-Value Storage keys where background functions leave "I ran" markers.
 * Background functions (triggers, queue consumers, Rovo actions) cannot reply to
 * the browser directly, so they write a marker and the readiness page reads it.
 */
export const MARKER_KEYS = {
  queueConsumer: 'readiness:marker:queue-consumer',
  workItemTrigger: 'readiness:marker:work-item-trigger',
  scheduledTrigger: 'readiness:marker:scheduled-trigger',
  rovoAction: 'readiness:marker:rovo-action',
};
