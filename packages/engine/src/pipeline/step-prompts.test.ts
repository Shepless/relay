import { expect, test } from 'vitest';
import { LEAD_INSTRUCTIONS } from './step-prompts';

test("Lead's instructions carry Relay's operating rules and name neither the retired agent tool nor an agents screen", () => {
  expect(LEAD_INSTRUCTIONS).toMatch(/Relay tools \(the relay MCP server\) and their instructions/);
  expect(LEAD_INSTRUCTIONS).toMatch(/video or audio file has no extracted frames or transcript[^]*say so plainly/);
  expect(LEAD_INSTRUCTIONS).toMatch(/never change the project's files yourself/);
  expect(LEAD_INSTRUCTIONS).toMatch(/slice_run "build"/);
  expect(LEAD_INSTRUCTIONS).toMatch(/workflow "run"[^]*research, architecture, ui_design/);
  expect(LEAD_INSTRUCTIONS).not.toMatch(/\bagents?\b/i);
});
