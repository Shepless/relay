// How Relay talks to its owner: the one writing rule every agent's prompt carries, and the plain words shown for
// Architecture's stored keys. Resolve labels by key, so saved snapshots read the same as new ones.
import type { ArchitectureFindingKind, ArchitectureFindingSeverity, ArchitecturePatternStatus } from './rpc/architecture';

export const OWNER_VOICE_RULE = 'Write for the person using the product. Start with what changes, why it matters or what they need to decide. '
  + 'Use everyday words and explain unfamiliar terms. Keep paths, code names and commands out of headings and summaries. '
  + 'Put exact technical evidence in the details. Preserve required formats, code, quotes, commands, IDs and verdicts exactly.';

/** Where code differs from a pattern's rule. */
export const ARCHITECTURE_EXCEPTIONS_LABEL = 'Exceptions';

export const ARCHITECTURE_STATUS_LABELS: Readonly<Record<ArchitecturePatternStatus, string>> = {
  good: 'Consistent',
  mixed: 'Inconsistent',
  rethink: 'Needs redesign',
};

export const ARCHITECTURE_SEVERITY_LABELS: Readonly<Record<ArchitectureFindingSeverity, string>> = {
  trouble: 'High priority',
  watch: 'Minor',
  info: 'Information',
};

const ARCHITECTURE_KIND_LABELS: Readonly<Record<ArchitectureFindingKind, string>> = {
  fragile: 'Bug risk',
  built_twice: 'Duplicate code',
  duplicated_logic: 'Duplicate code',
  wrong_place: 'Misplaced code',
  over_complicated: 'Too complex',
  poor_approach: 'Inefficient',
  competing_approaches: 'Conflicting ways',
  too_much_in_one_file: 'Too many jobs in one file',
  hard_to_change_safely: 'Risky to change',
  split_across_files: 'Scattered code',
  mixed_responsibilities: 'Unrelated jobs together',
  circular_imports: 'Files depend on each other',
  outdated_doc: 'Outdated guide',
  pattern_drift: ARCHITECTURE_EXCEPTIONS_LABEL,
  boundary_leak: 'Uses another part’s private code',
};

export const architectureKindLabel = (kind: ArchitectureFindingKind): string => ARCHITECTURE_KIND_LABELS[kind];
