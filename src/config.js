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

/** The two work item types Phase 1 creates (names as shown in Jira). */
export const TURNAROUND_WORK_ITEM_TYPE = 'Turnaround';
export const TASK_WORK_ITEM_TYPE = 'Turnaround Task';

/**
 * Link type used to tie a task to its turnaround when the TURN project's work
 * item hierarchy does not allow "Turnaround Task" to be a child of "Turnaround"
 * (for example when both are standard, level-0 types). See src/turnaround/jiraSetup.js.
 */
export const MEMBERSHIP_LINK_TYPE = 'Relates';

/**
 * Issue (entity) property keys. AveoOps keeps its structured data on the work
 * items themselves, so Jira stays the system of record and no custom fields or
 * admin configuration are needed.
 */
export const PROPERTY_KEYS = {
  turnaround: 'aveoops-turnaround',
  // The baseline plan of a task, written once at creation and never changed.
  task: 'aveoops-task',
  // Phase 2: what really happened (recorded start and finish, delay reports,
  // out-of-sequence overrides, an action log). Written only by task actions.
  taskOps: 'aveoops-task-ops',
};

/**
 * Comment (entity) property put on every delay comment AveoOps adds, holding
 * the request id, so a retried "Report delay" can find its comment and never
 * posts a second one.
 */
export const DELAY_COMMENT_PROPERTY_KEY = 'aveoops-delay';

/**
 * Forge KVS key prefix of each turnaround's change token. Every task action
 * writes a new token; open pages poll it (cheap, no Jira call) and reload the
 * turnaround from Jira only when it changes.
 */
export const REVISION_KEY_PREFIX = 'rev:';

/** Version of the data stored in the properties above, for future migrations. */
export const DATA_MODEL_VERSION = 1;

/**
 * Assets attribute names that hold aircraft facts. Each list is tried in order
 * (case-insensitively), so a site can name the attribute slightly differently.
 */
export const AIRCRAFT_ATTRIBUTES = {
  registration: ['Registration', 'Tail Number', 'Name'],
  aircraftType: ['Aircraft Type', 'Type', 'Model'],
  operator: ['Operator', 'Airline'],
};

/** Forge KVS key prefix for the latest computed forecast of each turnaround. */
export const FORECAST_KEY_PREFIX = 'forecast:';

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

// --- Phase 3: delay escalation (docs/PHASE3_ARCHITECTURE.md) ------------------------------

/** Queue that runs one escalation evaluation per event (consumer `evaluate-consumer`). */
export const EVALUATE_QUEUE_KEY = 'aveoops-evaluate';

/** The work item type of an escalation (names as shown in Jira). */
export const ESCALATION_WORK_ITEM_TYPE = 'Delay Escalation';

/** Link type from an escalation to its turnaround. Travels in the create request (design 5.3). */
export const ESCALATION_LINK_TYPE = 'Relates';

/** Label on every escalation AveoOps creates, and the label marking a closed duplicate. */
export const ESCALATION_LABEL = 'aveoops';
export const DUPLICATE_LABEL = 'aveoops-duplicate';

/** Jira's Flagged field is found by this name (its id differs per site), and set to this option. */
export const FLAGGED_FIELD_NAME = 'Flagged';
export const FLAGGED_OPTION = 'Impediment';

/** Phase 3 entity property keys: the proof stored with each write (design 5.2.1). */
export const ESCALATION_PROPERTY_KEYS = {
  escalation: 'aveoops-escalation',
  effect: 'aveoops-effect',
  flag: 'aveoops-flag',
};

/**
 * Forge KVS key prefixes used by Phase 3. KVS keys may only contain letters,
 * digits and `:._-#` and spaces, so effect ids (which use `/`) are encoded
 * by src/escalation/ledger.js before they become keys.
 */
export const ESCALATION_KEY_PREFIXES = {
  state: 'esc:',
  ledger: 'fx:',
  lease: 'lease:',
  dirty: 'dirty:',
  pending: 'pending:',
  config: 'cfg:escalation',
};

/** Forge KVS key of the team "Who can help?" looks in: { id, name }. Chosen by a TURN project admin. */
export const HELP_TEAM_KEY = 'cfg:help-team';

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
