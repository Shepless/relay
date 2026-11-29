/** A merged slice, as a release's notes need it. */
export interface NoteSlice {
  title: string;
  /** What it does now, in its builder's own sentence (kept on its record when its build was approved). */
  doesNow: string | null;
  /** It takes another slice back out (Revert), or changes one that was done (Request changes). */
  reverts?: boolean;
  follows?: boolean;
}

export type NoteGroup = 'New' | 'Changed' | 'Fixed';
export const NOTE_GROUPS: NoteGroup[] = ['New', 'Changed', 'Fixed'];

const FIXED = /\b(fix|fixes|fixed|bug|bugs|broken|crash|crashes|regression|repair|repairs|wrong|typo)\b/i;
const NEW = /^(add|adds|added|new|create|creates|introduce|introduces|build|builds|first|set up|support|supports)\b/i;
const CHANGED = /\b(change|changes|changed|update|updates|rename|renames|move|moves|improve|improves|replace|replaces|remove|removes|revert|faster|tidy|redesign|rework|simplify|simplifies)\b/i;

/**
 * Which part of the notes a slice belongs in, by a simple rule from its plan's words (its title): something fixed,
 * something new, something changed. Unsure: undefined, and the notes are then one flat list.
 */
export function noteGroup(slice: NoteSlice): NoteGroup | undefined {
  const title = slice.title.trim();
  if (slice.reverts || slice.follows) {
    return 'Changed';
  }
  return FIXED.test(title) ? 'Fixed' : NEW.test(title) ? 'New' : CHANGED.test(title) ? 'Changed' : undefined;
}

const sentence = (text: string) => {
  const one = text.replace(/\s+/g, ' ').trim();
  return one ? `${one.charAt(0).toUpperCase()}${one.slice(1)}${/[.!?]$/.test(one) ? '' : '.'}` : '';
};

/**
 * A release's notes: a title, then one line for each slice, from its "what it does now" sentence (its title where
 * it has none). Grouped New, Changed, Fixed when every slice's group is clear; one flat list when any is not.
 */
export function releaseNotes(title: string, slices: NoteSlice[]): string {
  const lines = slices.map((slice) => ({ group: noteGroup(slice), line: `- ${sentence(slice.doesNow ?? slice.title)}` }));
  if (lines.some((line) => !line.group)) {
    return [`# ${title}`, '', ...lines.map((line) => line.line)].join('\n');
  }
  return [`# ${title}`, ...NOTE_GROUPS.filter((group) => lines.some((line) => line.group === group)).flatMap((group) => ['', `## ${group}`, ...lines.filter((line) => line.group === group).map((line) => line.line)])].join('\n');
}
