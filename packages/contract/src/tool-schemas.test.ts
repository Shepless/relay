import { expect, test } from 'vitest';
import { TOOL_SCHEMAS, validateToolArgs, type JsonSchema } from './tool-schemas';

test('ai_tools.usageDays takes only the windows global.usage.summary answers', () => {
  for (const usageDays of [7, 30, 90]) expect(validateToolArgs('ai_tools', { include: ['usage'], usageDays }), String(usageDays)).toBeNull();
  for (const usageDays of [14, 45]) expect(validateToolArgs('ai_tools', { include: ['usage'], usageDays }), String(usageDays)).not.toBeNull();
});

test('planning, question, report and command tools ask for plain owner words and keep technical detail in tasks', () => {
  const field = (tool: keyof typeof TOOL_SCHEMAS, name: string, of: JsonSchema = TOOL_SCHEMAS[tool].inputSchema): string => of.properties?.[name]?.description ?? '';
  const batch = TOOL_SCHEMAS.slice.inputSchema.properties?.['slices']?.items;
  const owner = [field('milestone', 'title'), field('milestone', 'purpose'), field('slice', 'title'), field('slice', 'title', batch),
    field('ask_user', 'question'), field('ask_user', 'question', TOOL_SCHEMAS.ask_user.inputSchema.properties?.['questions']?.items), field('artifact', 'title'), field('command_run', 'summary')];
  for (const description of owner) expect(description).toMatch(/plain everyday English for the owner, with no file paths or code identifiers/);
  for (const plan of [field('slice', 'plan'), field('slice', 'plan', batch), TOOL_SCHEMAS.slice.description]) {
    expect(plan).toMatch(/exact file paths[^]*only under "## Tasks"/);
  }
  expect(field('artifact', 'markdown')).toMatch(/plain everyday English[^]*exact paths, code and evidence in the details/);
  expect(field('command_run', 'command')).toBe('The exact command.');
});
