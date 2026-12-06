// The Markdown a roadmap entity is exported as under `records/`. Pure: rows in, text out.

const HEADER = '<!-- Written by Relay from its store. Changes made here are not read. -->';

export interface SliceRow {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
  readonly state: string;
  readonly spec: string;
}

export interface ChecklistRow {
  readonly sliceId: string;
  readonly text: string;
  readonly done: number;
}

export interface CheckRow {
  readonly sliceId: string;
  readonly key: string;
  readonly text: string;
  readonly proof: string;
  readonly met: number;
}

export interface DependencyRow {
  readonly sliceId: string;
  readonly dependsOnId: string;
}

export interface MilestoneRow {
  readonly id: string;
  readonly code: string | null;
  readonly title: string;
  readonly goal: string;
}

export interface IndexLine {
  readonly milestoneId: string;
  readonly id: string;
  readonly title: string;
  readonly state: string;
}

/** Where under `records/` an entity's file lives: by its stable id, so a rename or a move never leaves a stale file. */
export const slicePath = (id: string): string => `slices/${id}.md`;
export const milestonePath = (id: string): string => `milestones/${id}.md`;

const box = (ticked: number | boolean): string => (ticked ? '[x]' : '[ ]');
const DONE_STATES = new Set(['completed', 'released']);

/** A titled list section, or nothing when it has no lines. */
function section(heading: string, lines: readonly string[]): string[] {
  return lines.length === 0 ? [] : [`## ${heading}`, '', ...lines, ''];
}

/** One slice's file: its plan, what it must prove and its task list. */
export function renderSlice(
  slice: SliceRow,
  parts: { dependsOn: readonly DependencyRow[]; checks: readonly CheckRow[]; checklist: readonly ChecklistRow[] },
): string {
  const depends = parts.dependsOn.map((row) => row.dependsOnId).join(', ');
  return [
    HEADER,
    `# ${slice.title}`,
    '',
    `Kind: ${slice.kind} · State: ${slice.state}${depends ? ` · Depends on: ${depends}` : ''}`,
    '',
    ...(slice.spec.trim() ? [slice.spec.trim(), ''] : []),
    ...section('Acceptance', parts.checks.map((c) => `- ${box(c.met)} ${c.text} (proof: ${c.proof} | id: ${c.key})`)),
    ...section('Tasks', parts.checklist.map((item) => `- ${box(item.done)} ${item.text}`)),
  ].join('\n');
}

/** A milestone's index: its title and goal, and its slices in order with where each stands. */
export function renderMilestone(milestone: MilestoneRow, slices: readonly IndexLine[]): string {
  const title = milestone.code ? `${milestone.code}: ${milestone.title}` : milestone.title;
  return [
    HEADER,
    `# ${title}`,
    '',
    ...(milestone.goal.trim() ? [milestone.goal.trim(), ''] : []),
    ...section('Slices', slices.map((s) => `- ${box(DONE_STATES.has(s.state))} [${s.title}](../${slicePath(s.id)}) · ${s.state}`)),
  ].join('\n');
}
