import { expect, test } from 'vitest';
import { readPlan, TOOL_REGISTRY, validatePlan } from './index';

const plan = (...lines: string[]): string => lines.join('\n');

const VALID = plan(
  '<!-- Written by Relay from its store. -->', '---', 'kind: feature', '---', '# M40/04a · Plan validation', '',
  '## Outcome', 'Plans are validated in one place.', '', 'Simpler because: reuses the one plan parser.', '',
  '## Acceptance',
  '- [ ] Proofs are read (proof: tests | id: proofs)',
  '- [x] Owner sees it (proof: in the product | id: seen)',
  '## Tasks', '- [ ] Write it', '- [ ] Export it',
);

test('readPlan reads each acceptance check with its id, text and proof', () => {
  const read = readPlan(VALID.replace(/\n/g, '\r\n'));
  expect(read.checkItems).toEqual([
    { id: 'proofs', text: 'Proofs are read', proof: 'tests' },
    { id: 'seen', text: 'Owner sees it', proof: 'in the product' },
  ]);
  expect([...read.checks]).toEqual([['proofs', 'Proofs are read'], ['seen', 'Owner sees it']]);
  expect(read.hasOutcomeSection).toBe(true);
});

test('title, frontmatter and preamble lines never leak into a "## Outcome" plan\'s outcome', () => {
  const read = readPlan(VALID);
  expect(read.outcome).toBe('Plans are validated in one place.\n\nSimpler because: reuses the one plan parser.');
  expect(read.outcomeLine).toBe('Plans are validated in one place.');
});

test('validatePlan accepts a canonical plan, CRLF or not, and counts its checks and tasks', () => {
  expect(validatePlan(VALID)).toEqual({ ok: true, checks: 2, tasks: 2 });
  expect(validatePlan(VALID.replace(/\n/g, '\r\n'))).toEqual({ ok: true, checks: 2, tasks: 2 });
});

test('validatePlan rejects each departure from the canonical structure', () => {
  const errorsOf = (text: string): readonly string[] => {
    const result = validatePlan(text);
    return result.ok ? [] : result.errors;
  };
  // No `## Outcome`, or an empty one.
  expect(errorsOf(VALID.replace('## Outcome', '## Summary'))).toEqual([expect.stringContaining('## Outcome')]);
  expect(errorsOf(VALID.replace('Plans are validated in one place.\n\nSimpler because: reuses the one plan parser.', '') + '\nSimpler because: x'))
    .toEqual([expect.stringContaining('## Outcome')]);
  // A `## Checks` numbered list parses to 0 checks (the T2/03 failure) and includes the checkbox example.
  const numbered = VALID.replace('## Acceptance', '## Checks')
    .replace('- [ ] Proofs are read', '1. Proofs are read').replace('- [x] Owner sees it', '2. Owner sees it');
  expect(errorsOf(numbered)).toEqual([expect.stringContaining('- [ ] <check> (proof: <how shown> | id: <id>)')]);
  // Plain bullets or numbered lines under `## Acceptance` / `## Tasks` are flagged explicitly.
  expect(errorsOf(VALID.replace('- [ ] Proofs are read', '- Proofs are read')))
    .toEqual([expect.stringContaining('## Acceptance')]);
  expect(errorsOf(VALID.replace('- [ ] Write it', '1. Write it')))
    .toEqual([expect.stringContaining('## Tasks')]);
  // An indented sub-bullet under a checkbox is detail, not a loose item.
  expect(validatePlan(VALID.replace('- [ ] Write it', '- [ ] Write it\n  - detail'))).toMatchObject({ ok: true });
  expect(errorsOf(VALID.replace('- [ ] Proofs are read', '1. Proofs are read').replace('- [x] Owner sees it', '2. Owner sees it'))).toEqual([
    expect.stringContaining('- [ ] <check> (proof: <how shown> | id: <id>)'),
    expect.stringContaining('## Acceptance'),
  ]);
  // Items without `(proof: ... | id: ...)` are not checks.
  expect(errorsOf(VALID.replace(/ \(proof: [^)]*\)/g, ''))).toEqual([expect.stringContaining('at least one'), expect.stringContaining('fix: "- [ ] Proofs are read"')]);
  // A malformed checkbox is reported even beside a good one, not dropped.
  for (const line of [
    '- [ ] No proof', '- [ ] Blank id (proof: tests | id:   )', '- [ ] Blank proof (proof:   | id: blank)', '- [ ] (proof: tests | id: bare)',
    '-[ ] No space (proof: tests | id: tight)', '  - [ ] Indented (proof: tests | id:  )',
  ]) {
    expect(errorsOf(VALID.replace('## Tasks', `${line}\n## Tasks`)), line).toContainEqual(expect.stringContaining(JSON.stringify(line.trim())));
  }
  // Trailing spaces and an indented detail checkbox are fine.
  expect(validatePlan(VALID.replace('id: proofs)', 'id: proofs)  \n  - [ ] detail'))).toMatchObject({ ok: true, checks: 2 });
  // Missing or empty `Simpler because:`.
  expect(errorsOf(VALID.replace('Simpler because: reuses the one plan parser.', 'It reuses the parser.'))).toEqual([expect.stringContaining('Simpler because:')]);
  expect(errorsOf(VALID.replace('Simpler because: reuses the one plan parser.', 'Simpler because:'))).toEqual([expect.stringContaining('Simpler because:')]);
  // Duplicate check ids.
  expect(errorsOf(VALID.replace('id: seen', 'id: proofs'))).toEqual(['Check ids must be unique; repeated: proofs.']);
});

test('the slice tool\'s description includes the canonical checkbox plan template', () => {
  const description = TOOL_REGISTRY.slice?.description ?? '';
  expect(validatePlan(description)).toEqual({ ok: true, checks: 3, tasks: 1 });
  expect(readPlan(description).checkItems.map((check) => check.proof)).toEqual(['tests', 'check', 'review']);
});
