// The owner's words for Relay's stored keys. Every map is a full record over its key list, so a new key without a
// label fails the type check; a value stored by a newer or older Relay falls back through `plainLabel`.
import { CHECK_TRIAL_OUTCOMES } from './checks';
import { EFFORTS, RESERVED_STEP_NAMES, STEP_TYPES } from './pipeline';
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
  resolve_conflict: 'Resolve conflict',
  rebase_repair: 'Rebase repair',
  replan: 'Replan',
};

export const STEP_TYPE_LABELS: Labels<(typeof STEP_TYPES)[number]> = {
  agent: 'AI step',
  command: 'Command',
  review: 'Review',
  repair: 'Repair',
  gate: 'Your approval',
  merge: 'Merge',
};

export const TIMELINE_EVENTS = [
  'queued', 'started', 'retry_scheduled', 'gate_refused', 'gate_approved', 'completed', 'released', 'failed', 'stopped', 'held', 'resumed',
] as const;
export const TIMELINE_EVENT_LABELS: Labels<(typeof TIMELINE_EVENTS)[number]> = {
  queued: 'Added to the build queue',
  started: 'Started',
  retry_scheduled: 'Will try again automatically',
  gate_refused: 'You declined approval',
  gate_approved: 'You approved it',
  completed: 'Finished',
  released: 'Released',
  failed: 'Failed',
  stopped: 'Stopped',
  held: 'Waiting',
  resumed: 'Continued',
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

/** `claude-haiku-4-5` as "Haiku 4.5"; a model id with no recognisable family reads as sentence-cased text. */
export function modelLabel(modelId: string): string {
  const match = /^(?:[a-z]+\/)?(?:claude-)?(haiku|sonnet|opus|fable)-(\d+)(?:-(\d+))?/.exec(modelId);
  if (!match) return plainLabel(modelId.replace(/@.*$/, ''));
  const [, family, major, minor] = match;
  return `${plainLabel(family ?? '')} ${minor === undefined ? major : `${major}.${minor}`}`;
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
  stepType: STEP_TYPE_LABELS,
  timelineEvent: TIMELINE_EVENT_LABELS,
  checkOutcome: CHECK_OUTCOME_LABELS,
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
