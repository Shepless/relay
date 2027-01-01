// Single canonical plain-English vocabulary shared by Stage-1 static rules, Stage-2 AI synthesis, and the UI.

export const ACTIVE_FINDING_CATEGORIES = [
  'import_cycle',
  'cycle',
  'boundary',
  'stable_dependency',
  'duplicate',
  'hotspot',
  'uncovered',
  'mixed_responsibilities',
  'split_concern',
  'conflicting_rules',
] as const;

export const ARCHIFY_FINDING_CATEGORIES = [
  ...ACTIVE_FINDING_CATEGORIES,
  'hub',
  'leak',
  'undrawn',
] as const;

export type ArchifyFindingCategory = (typeof ARCHIFY_FINDING_CATEGORIES)[number];

export interface FindingCategoryMeta {
  readonly label: string;
  readonly plural: string;
  readonly meaning: string;
  readonly defaultSeverity: 'error' | 'warning' | 'info';
  readonly defaultWhy: string;
}

export const FINDING_CATEGORY_META: Readonly<Record<ArchifyFindingCategory, FindingCategoryMeta>> = {
  import_cycle: {
    label: 'Circular import',
    plural: 'Circular imports',
    meaning: 'Two files import each other directly at load time.',
    defaultSeverity: 'error',
    defaultWhy: 'Files that import each other can break startup order and cause undefined values at runtime.',
  },
  cycle: {
    label: 'Circular dependency',
    plural: 'Circular dependencies',
    meaning: 'Two folders depend on each other in both directions.',
    defaultSeverity: 'warning',
    defaultWhy: 'Two-way dependencies tie folders together so neither can be changed or tested independently.',
  },
  boundary: {
    label: 'Boundary violation',
    plural: 'Boundary violations',
    meaning: 'Code imports across a forbidden layer or module boundary.',
    defaultSeverity: 'error',
    defaultWhy: 'Bypassing a module boundary couples callers to internal details that are meant to stay private.',
  },
  stable_dependency: {
    label: 'Core depends on feature',
    plural: 'Core depends on features',
    meaning: 'A shared core module depends on a fast-changing outer module.',
    defaultSeverity: 'warning',
    defaultWhy: 'When core code depends on volatile feature code, small feature edits ripple through the whole app.',
  },
  duplicate: {
    label: 'Duplicated logic',
    plural: 'Duplicated logic',
    meaning: 'The same code block is repeated in multiple modules.',
    defaultSeverity: 'warning',
    defaultWhy: 'Fixing a bug in one copy leaves the other copy broken and causes behavior to drift.',
  },
  hotspot: {
    label: 'Complex function',
    plural: 'Complex functions',
    meaning: 'A long or deeply nested function that is hard to read and change safely.',
    defaultSeverity: 'info',
    defaultWhy: 'Functions with many branches are easy to break and hard for new developers to test.',
  },
  uncovered: {
    label: 'No module owner',
    plural: 'Unassigned folders',
    meaning: 'Folder is not covered by any entry in your Modules list.',
    defaultSeverity: 'info',
    defaultWhy: 'Without an assigned owner, Relay cannot guard imports into this folder.',
  },
  mixed_responsibilities: {
    label: 'Mixed responsibilities',
    plural: 'Mixed responsibilities',
    meaning: 'One module handles multiple unrelated jobs.',
    defaultSeverity: 'warning',
    defaultWhy: 'Unrelated code living in one module makes changes risky and hides clear ownership.',
  },
  split_concern: {
    label: 'Split across modules',
    plural: 'Split concerns',
    meaning: 'One shared responsibility is re-implemented in several places.',
    defaultSeverity: 'warning',
    defaultWhy: 'Scattered implementations drift over time and force every change to touch multiple folders.',
  },
  conflicting_rules: {
    label: 'Conflicting rules',
    plural: 'Conflicting rules',
    meaning: 'Two modules enforce different behavior for the same condition.',
    defaultSeverity: 'error',
    defaultWhy: 'Conflicting rules create subtle bugs where the app behaves differently depending on the entry point.',
  },
  hub: {
    label: 'Heavy hub',
    plural: 'Heavy hubs',
    meaning: 'Many modules depend on this module at once.',
    defaultSeverity: 'info',
    defaultWhy: 'Changes here affect a wide surface area across the codebase.',
  },
  leak: {
    label: 'Internal import',
    plural: 'Internal imports',
    meaning: 'External code reaches past a module entry point into private files.',
    defaultSeverity: 'info',
    defaultWhy: 'Importing private files makes internal refactoring break unrelated callers.',
  },
  undrawn: {
    label: 'Additional dependency',
    plural: 'Additional dependencies',
    meaning: 'Dependency link omitted from the simplified diagram view.',
    defaultSeverity: 'info',
    defaultWhy: 'Hidden links still couple modules together at build and runtime.',
  },
};

export const CONCERN_STATES = ['one_owner', 'split', 'bypassed', 'inconsistent'] as const;
export type ConcernState = (typeof CONCERN_STATES)[number];

export const CONCERN_STATE_META: Readonly<Record<ConcernState, { readonly label: string; readonly tone: 'ok' | 'warn' | 'err'; readonly description: string }>> = {
  one_owner: { label: 'One owner', tone: 'ok', description: 'Cleanly handled in a single canonical module.' },
  split: { label: 'Split', tone: 'warn', description: 'Implemented in multiple places instead of one shared owner.' },
  bypassed: { label: 'Bypassed', tone: 'warn', description: 'Has a canonical owner, but some callers go around it.' },
  inconsistent: { label: 'Conflicting', tone: 'err', description: 'Different modules enforce conflicting rules for this concern.' },
};

export const BANNED_ARCHITECTURE_JARGON = [
  'fan-in',
  'fan-out',
  'afferent coupling',
  'efferent coupling',
  'instability index',
  'readingWeight',
  'god-class',
  'SCC',
  'hotspot',
  'internal-leak',
] as const;

export function formatUsageSummary(dependentsCount: number, dependenciesCount: number): string {
  const used = dependentsCount === 1 ? 'Used by 1 module' : `Used by ${dependentsCount} modules`;
  const deps = dependenciesCount === 1 ? 'Depends on 1' : `Depends on ${dependenciesCount}`;
  return `${used} · ${deps}`;
}
