/**
 * What Relay changed for the agent in charge (Lead) through one of its tools, said as ONE line in the chat where it
 * was asked (docs/how-relay-works.md, "One rule for each fact"). Every such tool says what it did from here and from
 * nowhere else; the line is kept as a `relay_changed` notice of the reply under way (`Runtime.saidChanged`).
 */
export const CHANGED_NOTICE = 'relay_changed';

export type RelayChange =
  /** How the product runs (`run.json`), saved; `proved` when it was then started with the new commands. */
  | { kind: 'run_recipe'; fields: string[]; proved?: 'started' | 'put_back' }
  /** How it is built and tested, saved after its baseline passed with it; or put back when it did not. */
  | { kind: 'build_recipe'; fields: string[]; passed: boolean; tookMs?: number }
  | { kind: 'slice_stopped'; title: string; queued: boolean }
  | { kind: 'slice_revert'; title: string }
  | { kind: 'setting'; label: string; value: string; agent?: string }
  /** A card put to the owner, and what came of their answer. */
  | { kind: 'restore_asked'; project: string; at: string }
  | { kind: 'restored'; project: string; at: string; problem: string | null }
  | { kind: 'restore_kept'; project: string }
  | { kind: 'release_asked'; what: string }
  | { kind: 'released'; what: string; problem: string | null }
  | { kind: 'release_not_yet'; what: string }
  /** An agent made, changed or renamed: where it is kept, and what changed. */
  | { kind: 'agent_saved'; name: string; where: AgentWhere; added: boolean; fields: string[]; renamedFrom?: string }
  /** A knowledge topic made or changed, a file of one written, two merged, one split. */
  | { kind: 'topic_saved'; title: string; added: boolean; fields: string[] }
  | { kind: 'topic_file'; topic: string; file: string; added: boolean }
  | { kind: 'topic_merged'; from: string; into: string; files: number }
  | { kind: 'topic_split'; from: string; into: string; files: number }
  /** A slice not yet built moved to another milestone. */
  | { kind: 'slice_moved'; title: string; to: string }
  /** The house rules changed, with Lead's one-line note of what. */
  | { kind: 'rules'; scope: 'project' | 'app'; note: string }
  /** How the project is released, settled. */
  | { kind: 'release_recipe'; how: string }
  /** Something done to another chat (stopped, steered, started fresh, moved, renamed, marked done…). */
  | { kind: 'chat'; title: string; did: string; to?: string }
  /** Something done to an AI tool, or to the chats a usage limit stopped. */
  | { kind: 'ai_tool'; did: string }
  /** One of Relay's own set-up steps or notes for the project, done. */
  | { kind: 'setup'; did: string }
  /** A card put to the owner for what only their click does, and what came of their answer (`what`: "remove the agents A and B from tiktok"). */
  | { kind: 'asked'; what: string }
  | { kind: 'card_done'; did: string; problem: string | null }
  | { kind: 'card_kept'; what: string };

/** Where an agent is kept: this project only, every project, or this project's changes to a shared agent. */
export type AgentWhere = 'project' | 'app' | 'project_change';

const listed = (fields: string[]) => (fields.length > 2 ? `${fields.slice(0, -1).join(', ')} and ${fields.at(-1)}` : fields.join(' and '));
const seconds = (ms: number | undefined) => (ms === undefined ? '' : ` in ${Math.max(1, Math.round(ms / 1000))} s`);

/** The one line. */
export function changeSaid(change: RelayChange): string {
  switch (change.kind) {
    case 'run_recipe':
      return change.proved === 'put_back'
        ? `Lead changed how the product runs (${listed(change.fields)}), but it did not start with that, so Relay put the previous way back.`
        : `Lead changed how the product runs: ${listed(change.fields)}.${change.proved === 'started' ? ' It started with the new commands.' : ''}`;
    case 'build_recipe':
      return change.passed
        ? `Lead changed how the project is built and tested (${listed(change.fields)}); it installs and its tests pass with that${seconds(change.tookMs)}.`
        : `Lead tried a new way to build and test the project (${listed(change.fields)}); it did not pass, so Relay kept the previous one.`;
    case 'slice_stopped':
      return change.queued ? `Lead took "${change.title}" out of the queue.` : `Lead stopped "${change.title}". Its work so far is kept.`;
    case 'slice_revert':
      return `Lead started "Revert ${change.title}": it takes what that slice added back out, through the usual build, tests and check.`;
    case 'setting':
      return `Lead set ${change.agent ? `${change.agent}'s ${change.label} for this project` : change.label} to ${change.value}.`;
    case 'restore_asked':
      return `Lead asked you whether to restore ${change.project}'s data to the backup of ${change.at}.`;
    case 'restored':
      return change.problem ? `Restoring ${change.project}'s data to the backup of ${change.at} did not finish: ${change.problem}` : `${change.project}'s data is restored to the backup of ${change.at}. Your data as it was just before is backed up too.`;
    case 'restore_kept':
      return `${change.project}'s data is kept as it is.`;
    case 'release_asked':
      return `Lead asked you whether to release ${change.what}.`;
    case 'released':
      return change.problem ? `Releasing ${change.what} did not go through: ${change.problem}` : `${change.what} is released.`;
    case 'release_not_yet':
      return `${change.what} is not released yet, as you said.`;
    case 'agent_saved': {
      const where = change.where === 'project' ? 'for this project' : change.where === 'app' ? 'for every project' : 'for this project, over the shared one';
      if (change.renamedFrom) {
        return `Lead renamed the agent ${change.renamedFrom} to ${change.name}${change.fields.length ? ` and changed ${listed(change.fields)}` : ''}.`;
      }
      return change.added ? `Lead made the agent ${change.name}, ${where}.` : `Lead changed ${change.name}'s ${listed(change.fields)} ${where}.`;
    }
    case 'topic_saved':
      return change.added ? `Lead made the knowledge topic "${change.title}".` : `Lead changed the knowledge topic "${change.title}": ${listed(change.fields)}.`;
    case 'topic_file':
      return `Lead ${change.added ? 'added' : 'rewrote'} "${change.file}" in the knowledge topic "${change.topic}".`;
    case 'topic_merged':
      return `Lead merged the knowledge topic "${change.from}" into "${change.into}" (${change.files} file${change.files === 1 ? '' : 's'} moved); "${change.from}" went to the bin.`;
    case 'topic_split':
      return `Lead moved ${change.files} file${change.files === 1 ? '' : 's'} of the knowledge topic "${change.from}" into a new topic, "${change.into}".`;
    case 'slice_moved':
      return `Lead moved "${change.title}" to ${change.to}.`;
    case 'rules':
      return `Lead changed the house rules ${change.scope === 'project' ? 'for this project' : 'for every project'}: ${change.note.replace(/[.\s]+$/, '')}.`;
    case 'release_recipe':
      return `Lead set how this project is released: ${change.how}.`;
    case 'chat':
      return `Lead ${change.did} the chat "${change.title}"${change.to ? ` to ${change.to}` : ''}.`;
    case 'ai_tool':
      return `Lead ${change.did}.`;
    case 'setup':
      return `Lead ${change.did}.`;
    case 'asked':
      return `Lead asked you whether to ${change.what}.`;
    case 'card_done':
      return change.problem ? `${change.did} did not finish: ${change.problem}` : `${change.did}, as you said.`;
    case 'card_kept':
      return `Nothing was done: you chose not to ${change.what}.`;
  }
}
