import { expect, test } from 'vitest';
import { LEAD_INSTRUCTIONS, stepCoreInstructions, stepIdentity } from './step-prompts';

test("Lead's instructions carry Relay's operating rules and name neither the retired agent tool nor an agents screen", () => {
  expect(LEAD_INSTRUCTIONS).toMatch(/Relay tools \(the relay MCP server\) and their instructions/);
  expect(LEAD_INSTRUCTIONS).toMatch(/video or audio file has no extracted frames or transcript[^]*say so plainly/);
  expect(LEAD_INSTRUCTIONS).toMatch(/never change the project's files yourself/);
  expect(LEAD_INSTRUCTIONS).toMatch(/slice_run "build"/);
  expect(LEAD_INSTRUCTIONS).toMatch(/Default to slice_run "quick" for any small, self-contained fix[^]*1-2 files[^]*full planned slice[^]*adversarial review[^]*save_batch[^]*A \(the shared contract\) → \{B, C\}[^]*never because of list order/);
  expect(LEAD_INSTRUCTIONS).toMatch(/Never call your CLI's built-in timer, background-task, or delegation tools[^]*schedule[^]*invoke_subagent[^]*define_subagent[^]*run_workflow[^]*swarm[^]*hold this turn open inside the CLI and vanish on restart/);
  expect(LEAD_INSTRUCTIONS).toMatch(/Never recommend runner-specific CLI slash commands[^]*\/goal[^]*\/schedule/);
  expect(LEAD_INSTRUCTIONS).toMatch(/workflow "run"[^]*research, architecture, ui_design/);
  expect(LEAD_INSTRUCTIONS).not.toMatch(/\bagents?\b/i);
});

test('owner-facing words are plain and technical detail stays exact in the role prompts', () => {
  expect(LEAD_INSTRUCTIONS).toMatch(/outcomes and checks are for the owner: everyday English[^]*only in a slice's tasks/);
  expect(stepCoreInstructions({ step_name: 'review', step_type: 'review' })).toMatch(/`summary`: write it in plain everyday English\. Findings and check reasons stay exact/);
  expect(stepCoreInstructions({ step_name: 'release_notes', step_type: 'agent', output: 'report' })).toMatch(/no file paths, code names or internal ids/);
});

test.each([
  { name: 'a review', step: { step_name: 'review', step_type: 'review' }, expected: /adversarial reviewer[^]*Never edit files[^]*one relay `verdict` tool call/ },
  { name: 'a step that outputs a verdict', step: { step_name: 'x', step_type: 'agent', output: 'verdict' }, expected: /adversarial reviewer/ },
  { name: 'a repair', step: { step_name: 'repair', step_type: 'repair' }, expected: /root causes[^]*targeted checks only[^]*`task_done`/ },
  { name: 'a design agent', step: { step_name: 'x', step_type: 'agent', output: 'design' }, expected: /Never edit the project's source files[^]*`save_design`[^]*`visual_qa`/ },
  { name: 'any other agent', step: { step_name: 'x', step_type: 'agent', output: 'report' }, expected: /`ask_user`/ },
  { name: 'the release notes step', step: { step_name: 'release_notes', step_type: 'agent', output: 'report' }, expected: /release notes[^]*final message is the notes themselves/ },
] as const)('$name gets its own core mechanics', ({ step, expected }) => {
  expect(stepCoreInstructions(step)).toMatch(expected);
});

test.each([
  { name: 'a delivery build', step: { step_name: 'build', step_type: 'agent' }, has: true },
  { name: 'a renamed delivery build', step: { step_name: 'implement', step_type: 'agent', output: 'code' }, has: true },
  { name: 'repair', step: { step_name: 'repair', step_type: 'repair' }, has: true },
  { name: 'review', step: { step_name: 'review', step_type: 'review' }, has: true },
  { name: 'a report-only agent', step: { step_name: 'x', step_type: 'agent', output: 'report' }, has: false },
] as const)('the lean testing rules are built into $name: $has', ({ step, has }) => {
  expect(stepCoreInstructions(step, true).includes('Testing rules: extend an existing test')).toBe(has);
});

test('a step runs as itself with its core mechanics, never a host agent', () => {
  const step = { step_name: 'mockup', step_type: 'agent', output: 'design' } as const;
  expect(stepIdentity(step)).toEqual({ name: 'mockup', instructions: stepCoreInstructions(step) });
});
