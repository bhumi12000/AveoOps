/**
 * Plain sentences for a "Who can help?" answer that has no names in it. The
 * flight page and the Rovo action both use them, so they always say the same.
 *
 * Pure module: no Forge imports.
 */

/**
 * @param {object} answer From whoCanHelp().
 * @returns {string|null} Null when there are names to show.
 */
export function explainNoHelpers({ outcome, task, team }) {
  switch (outcome) {
    case 'notLate':
      return 'This turnaround is not running late, so no help is needed.';
    case 'noTask':
      return 'No single task is causing this delay, so there is nobody specific to ask.';
    case 'noTeam':
      return 'No ramp team has been chosen yet. A TURN project administrator can choose one on the flight page in AveoOps, under "Who can help?".';
    case 'noMembers':
      return `AveoOps could not see anyone in ${team.name}. The team may be empty, or an organization admin may not have approved the Teamwork Graph permissions.`;
    case 'noCandidates':
      return `AveoOps found nobody else in ${team.name} who can be assigned ${task.code} (${task.key}) in Jira.`;
    case 'workUnknown':
      return `AveoOps could not read the open Jira work of the people in ${team.name}, so it cannot tell who has the least. An organization admin may need to approve a Teamwork Graph permission.`;
    default:
      return null;
  }
}
