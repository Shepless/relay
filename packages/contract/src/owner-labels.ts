// The owner's words for Relay's stored keys. Every map is a full record over its key list, so a new key without a
// label fails the type check; a value stored by a newer or older Relay falls back through `plainLabel`.
import { CHECK_TRIAL_OUTCOMES } from './checks';
import { EFFORTS, FAILURE_KINDS, MERGE_PHASES, RESERVED_STEP_NAMES, STEP_TYPES, type MergeActivity } from './pipeline';
import { CHECK_PHASES } from './rpc/efficiency';
import { WORKER_AI_TOOLS } from './worker';

/** An unknown stored value as readable text: `plan-review` and `tests_failed` become "Plan review" and "Tests failed". */
export function plainLabel(value: string): string {
  const words = value.replace(/[_\-.]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim().toLowerCase();
  return words === '' ? 'Unknown' : words.charAt(0).toUpperCase() + words.slice(1);
}

type Labels<K extends string> = Readonly<Record<K, string>>;

/** Looks `key` up in a label map; a key the map lacks reads as sentence-cased text instead of its raw form. */
function labelFrom(labels: Labels<string>, key: string): string {
  return Object.hasOwn(labels, key) ? labels[key] ?? plainLabel(key) : plainLabel(key);
}

export const RESERVED_STEP_LABELS: Labels<(typeof RESERVED_STEP_NAMES)[number]> = {
  resolve_conflict: 'Conflict resolution',
  check_repair: 'Check repair',
  post_rebase_repair: 'Post-rebase repair',
  rebase_repair: 'Merge repair',
  replan: 'Replan',
};

export const MERGE_PHASE_LABELS: Labels<(typeof MERGE_PHASES)[number]> = {
  queued: 'Preparing to merge',
  checking: 'Checking before merge',
  batch_checking: 'Batch-checking',
  rebasing: 'Rebasing',
  rechecking: 'Rebasing & re-checking',
  landing: 'Landing',
  pushing: 'Pushing',
  opening_pr: 'Opening pull request',
};

/** A live merge phase in the owner's words, with its count where one applies ("Queued behind 2 slices", "Batch-checking 3 slices"). */
export function mergeActivityLabel({ phase, count }: MergeActivity): string {
  const slices = count === undefined ? '' : `${count} ${count === 1 ? 'slice' : 'slices'}`;
  if (phase === 'queued' && count !== undefined && count > 0) return `Queued behind ${slices}`;
  if (phase === 'batch_checking' && count !== undefined) return `Batch-checking ${slices}`;
  return MERGE_PHASE_LABELS[phase];
}

export const STEP_TYPE_LABELS: Labels<(typeof STEP_TYPES)[number]> = {
  agent: 'AI step',
  command: 'Command',
  review: 'Review',
  repair: 'Repair',
  gate: 'Your approval',
  merge: 'Merge',
};

/** Every kind the pipeline writes to a slice's event feed; a kind from an older Relay falls back through `plainLabel`. */
export const TIMELINE_EVENTS = [
  'queued', 'unqueued', 'start', 'step', 'dispatch', 'complete', 'released', 'hold', 'stopped', 'carry_on', 'retry', 'retry_scheduled',
  'gate', 'gate_refused', 'gate_changes_requested', 'owner_feedback', 'repair', 'check_repair', 'post_rebase_repair', 'rebase_repair', 'resolve_conflict', 'repair_scope_warning',
  'review_switch', 'replan', 'replanned', 'put_back', 'promoted',
] as const;
export const TIMELINE_EVENT_LABELS: Labels<(typeof TIMELINE_EVENTS)[number]> = {
  queued: 'Added to the build queue',
  unqueued: 'Taken off the build queue',
  start: 'Build started',
  step: 'Moved on to the next step',
  dispatch: 'Step started',
  complete: 'Finished',
  released: 'Released',
  hold: 'Paused',
  stopped: 'Stopped',
  carry_on: 'Carried on',
  retry: 'Tried again',
  retry_scheduled: 'Will try again automatically',
  gate: 'Waiting for your approval',
  gate_refused: 'You declined approval',
  gate_changes_requested: 'You asked for changes',
  owner_feedback: 'Sent back with your notes',
  repair: 'Fixing what was found',
  check_repair: 'Fixing a failed check',
  post_rebase_repair: 'Fixing checks after catching up with newer work',
  rebase_repair: 'Fixing a failed check before merging',
  resolve_conflict: 'Combining with newer work',
  repair_scope_warning: 'A fix changed files outside its task',
  review_switch: 'Switched to another reviewer',
  replan: 'Rethinking the plan',
  replanned: 'Started again on a new plan',
  put_back: 'Put back into planning',
  promoted: 'Turned into a milestone',
};

export const CHECK_OUTCOMES = [...CHECK_TRIAL_OUTCOMES, 'tests_failed', 'skipped'] as const;
export const CHECK_OUTCOME_LABELS: Labels<(typeof CHECK_OUTCOMES)[number]> = {
  passed: 'Passed',
  failed: 'Failed',
  did_not_run: 'Did not run',
  timed_out: 'Ran out of time',
  tests_failed: 'Some tests failed',
  skipped: 'Skipped',
};

export const FAILURE_KIND_LABELS: Labels<(typeof FAILURE_KINDS)[number]> = {
  tests_failed: 'Some tests failed',
  did_not_run: 'Did not run',
  timed_out: 'Ran out of time',
  merge_conflict: 'Clashed with newer work',
  empty_build: 'Nothing was changed',
  scope_violation: 'Changed more than asked',
  no_verdict: 'Gave no decision',
  runner_error: 'The AI tool stopped with an error',
};

export const CHECK_PHASE_LABELS: Labels<(typeof CHECK_PHASES)[number]> = {
  initial: 'First run',
  merge_retest: 'Re-run before merging',
  baseline: 'Before any changes',
};

export const EFFORT_LABELS: Labels<(typeof EFFORTS)[number]> = {
  default: 'Standard effort',
  low: 'Low effort',
  medium: 'Medium effort',
  high: 'High effort',
  xhigh: 'Extra high effort',
  max: 'Maximum effort',
};

/** Provider names as the owner knows them; `agy` is Gemini. */
export const AI_TOOL_LABELS: Labels<(typeof WORKER_AI_TOOLS)[number]> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Gemini',
  copilot: 'GitHub Copilot',
};

/** `claude-haiku-4-5` as "Haiku 4.5" and `gpt-6.3-astra` as "GPT-6.3 Astra"; a release date and `@effort` are dropped. */
export function modelLabel(modelId: string): string {
  const id = modelId.replace(/@.*$/, '').replace(/^[a-z]+\//, '').replace(/-\d{8}$/, '');
  const match = /^(?:claude-)?(haiku|sonnet|opus|fable)-(\d+)(?:-(\d+))?/.exec(id);
  if (match) {
    const [, family, major, minor] = match;
    return `${plainLabel(family ?? '')} ${minor === undefined ? major : `${major}.${minor}`}`;
  }
  // Version numbers keep their dots, which `plainLabel` would split.
  if (!/^(?:gpt|gemini)-/.test(id)) return plainLabel(id);
  const words = id.split(/[-_]+/).filter(Boolean).map((word) => (word === 'gpt' ? 'GPT' : word.charAt(0).toUpperCase() + word.slice(1)));
  return words.join(' ').replace(/^GPT (?=\d)/, 'GPT-');
}

interface LabelledRoute {
  readonly runner: string;
  readonly model: string | null;
  readonly effort?: string | null;
  readonly speed?: string | null;
}

/** A model choice as the owner reads it: "Opus 5.6 · High effort (Claude)"; with no model, just the AI tool. */
export function routeLabel({ runner, model, effort, speed }: LabelledRoute): string {
  const tool = ownerLabel('aiTool', runner);
  if (model === null) return tool;
  const parts = [modelLabel(model), effort ? ownerLabel('effort', effort) : null, speed ? plainLabel(speed) : null];
  const text = parts.filter((part) => part !== null).join(' · ');
  // A model named only for its tool ("gemini") would read "Gemini (Gemini)".
  return text === tool ? text : `${text} (${tool})`;
}

export const OPERATING_SYSTEMS = ['linux', 'darwin', 'win32'] as const;
export const OS_LABELS: Labels<(typeof OPERATING_SYSTEMS)[number]> = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' };

export const CPU_ARCHITECTURES = ['x64', 'arm64'] as const;
export const ARCH_LABELS: Labels<(typeof CPU_ARCHITECTURES)[number]> = { x64: 'Intel/AMD', arm64: 'ARM' };

export const CAPABILITY_CHIPS = ['browser', 'webgl', 'git', 'docker', 'python3', 'cargo', 'openscad'] as const;
export const CAPABILITY_CHIP_LABELS: Labels<(typeof CAPABILITY_CHIPS)[number]> = {
  browser: 'Browser',
  webgl: '3D graphics',
  git: 'Git',
  docker: 'Docker',
  python3: 'Python',
  cargo: 'Rust (Cargo)',
  openscad: 'OpenSCAD',
};

/** A machine's system and processor, such as "macOS · Apple silicon"; only a Mac's ARM chip is Apple's. */
export function platformLabel(os: string, arch: string): string {
  const processor = os === 'darwin' && arch === 'arm64' ? 'Apple silicon' : labelFrom(ARCH_LABELS, arch);
  return `${labelFrom(OS_LABELS, os)} · ${processor}`;
}

/** The owner's name for a tool or capability a machine was probed for. */
export const toolLabel = (name: string): string => labelFrom({ ...CAPABILITY_CHIP_LABELS, ...AI_TOOL_LABELS }, name);

/** What is wrong with a probed tool or capability, or null when it is ready; the probe says `not installed` for a missing program. */
export function readinessLabel({ ready, problem }: { readonly ready: boolean; readonly problem?: string | undefined }): string | null {
  if (ready) return null;
  return problem === 'not installed' ? 'not installed' : 'needs attention';
}

/** A project's name: its title, else its folder's name. Never its ID. */
export function projectDisplayName(title: string | null | undefined, path?: string | null): string {
  return title || path?.split(/[\\/]/).filter(Boolean).at(-1) || 'Untitled project';
}

const LABEL_MAPS = {
  step: RESERVED_STEP_LABELS,
  mergePhase: MERGE_PHASE_LABELS,
  stepType: STEP_TYPE_LABELS,
  timelineEvent: TIMELINE_EVENT_LABELS,
  checkOutcome: CHECK_OUTCOME_LABELS,
  failure: FAILURE_KIND_LABELS,
  checkPhase: CHECK_PHASE_LABELS,
  effort: EFFORT_LABELS,
  aiTool: AI_TOOL_LABELS,
  os: OS_LABELS,
  arch: ARCH_LABELS,
  capability: CAPABILITY_CHIP_LABELS,
} as const satisfies Record<string, Labels<string>>;

export type LabelCategory = keyof typeof LABEL_MAPS;

/** The owner's word for a stored value in any label category; a value Relay doesn't know reads as sentence-cased text. */
export const ownerLabel = (category: LabelCategory, key: string): string => labelFrom(LABEL_MAPS[category], key);
