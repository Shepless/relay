import { expect, test } from 'vitest';
import { ARCHITECTURE_EXCEPTIONS_LABEL, ARCHITECTURE_SEVERITY_LABELS, ARCHITECTURE_STATUS_LABELS, architectureKindLabel } from './voice';

test('Architecture keys read as the owner words', () => {
  expect(ARCHITECTURE_STATUS_LABELS).toEqual({ good: 'Consistent', mixed: 'Inconsistent', rethink: 'Needs redesign' });
  expect(ARCHITECTURE_SEVERITY_LABELS).toEqual({ trouble: 'High priority', watch: 'Minor', info: 'Information' });
  expect(ARCHITECTURE_EXCEPTIONS_LABEL).toBe('Exceptions');
  expect((['fragile', 'built_twice', 'duplicated_logic', 'wrong_place', 'over_complicated', 'poor_approach', 'competing_approaches',
    'too_much_in_one_file', 'hard_to_change_safely', 'split_across_files', 'mixed_responsibilities', 'circular_imports', 'outdated_doc', 'pattern_drift', 'boundary_leak'] as const).map(architectureKindLabel))
    .toEqual(['Bug risk', 'Duplicate code', 'Duplicate code', 'Misplaced code', 'Too complex', 'Inefficient', 'Conflicting ways',
      'Too many jobs in one file', 'Risky to change', 'Scattered code', 'Unrelated jobs together', 'Files depend on each other', 'Outdated guide', 'Exceptions', 'Uses another part’s private code']);
});
