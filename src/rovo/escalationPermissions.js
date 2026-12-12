/**
 * Permission rule for the Rovo action "Create escalation".
 *
 * That action writes to Jira as the APP (decision R3, docs/PHASE4_ARCHITECTURE.md),
 * so Jira checks the app's permissions, not those of the person asking. Without
 * this rule, someone who can only view TURN could make the app create and link
 * work items on their behalf. The handler therefore asks Jira what the PERSON
 * may do (GET /mypermissions, as the user) and refuses if anything is missing.
 *
 * The automatic engine (trigger and sweep) has no user, so it is not affected.
 *
 * Pure module (no Forge imports) so it can be unit tested.
 */

/**
 * The Jira permissions a person needs, with the names Jira shows. They match
 * what the engine does for an escalation: create the work item, link it to the
 * turnaround, comment on the turnaround and flag it.
 */
const ESCALATION_PERMISSIONS = Object.freeze({
  CREATE_ISSUES: 'Create work items',
  LINK_ISSUES: 'Link work items',
  ADD_COMMENTS: 'Add comments',
  EDIT_ISSUES: 'Edit work items',
});

/** Comma-separated permission keys, for the `permissions` query parameter. */
export const ESCALATION_PERMISSION_KEYS = Object.keys(ESCALATION_PERMISSIONS).join(',');

/**
 * Lists the permissions the person lacks, by their Jira names. A permission
 * missing from the answer counts as not granted, so an unexpected answer
 * refuses rather than allows.
 *
 * @param {{ permissions?: Record<string, { havePermission?: boolean }> }|null} myPermissions
 *   The GET /mypermissions response.
 * @returns {string[]} Empty when the person may create an escalation.
 */
export function missingEscalationPermissions(myPermissions) {
  return Object.entries(ESCALATION_PERMISSIONS)
    .filter(([key]) => myPermissions?.permissions?.[key]?.havePermission !== true)
    .map(([, name]) => name);
}
