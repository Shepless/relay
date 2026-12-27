import { expect, test } from 'vitest';
import { serverToClient } from './ipc';
import {
  AI_TOOL_LABELS, ARCH_LABELS, CAPABILITY_CHIP_LABELS, CHECK_OUTCOME_LABELS, CHECK_PHASE_LABELS, EFFORT_LABELS, OS_LABELS,
  RESERVED_STEP_LABELS, STEP_TYPE_LABELS, TIMELINE_EVENT_LABELS, modelLabel, ownerLabel, plainLabel,
} from './owner-labels';
import { PROBLEM_REASONS, ProblemError, describeProblem, problem, problemPayload } from './owner-problems';

// An identifier leaking through looks like snake_case, a dotted name, a path, or an ID.
const INTERNAL = /[a-z]+_[a-z]+|[a-z]\.[a-z]+\(|\/home|[0-9a-f]{8}-|\bundefined\b|\bnull\b|\[object/;

test('every label map reads as plain English, and unknown stored values fall back to readable text', () => {
  const maps = [AI_TOOL_LABELS, ARCH_LABELS, CAPABILITY_CHIP_LABELS, CHECK_OUTCOME_LABELS, CHECK_PHASE_LABELS, EFFORT_LABELS, OS_LABELS,
    RESERVED_STEP_LABELS, STEP_TYPE_LABELS, TIMELINE_EVENT_LABELS];
  for (const label of maps.flatMap((map) => Object.values(map))) {
    expect(label).toMatch(/^[A-Za-z0-9]/);
    expect(label).not.toMatch(INTERNAL);
  }
  expect(plainLabel('tests_failed')).toBe('Tests failed');
  expect(plainLabel('plan-review')).toBe('Plan review');
  expect(plainLabel('')).toBe('Unknown');
  expect(ownerLabel('os', 'darwin')).toBe('macOS');
  expect(ownerLabel('step', 'rebase_repair')).toBe('Rebase repair');
  expect(ownerLabel('aiTool', 'toString')).toBe('To string');
  expect([modelLabel('claude/claude-haiku-4-5@low'), modelLabel('claude-opus-5-6'), modelLabel('mystery_model')]).toEqual(['Haiku 4.5', 'Opus 5.6', 'Mystery model']);
});

test('every problem reason gives a plain sentence, with or without its values, and raw text only in details', () => {
  for (const reason of PROBLEM_REASONS) {
    const bare = describeProblem(reason);
    for (const part of [bare.title, bare.body, bare.nextStep ?? '']) expect(part).not.toMatch(INTERNAL);
    expect(bare.details).toBeUndefined();
    expect(bare.body.endsWith('.')).toBe(true);
  }
  const clash = describeProblem('step_failed_repeatedly', { step: 'Resolve conflict', attempts: 3 }, 'ENOENT /home/x');
  expect(clash.body).toBe('The “Resolve conflict” step failed 3 times in a row.');
  expect(clash.details).toBe('ENOENT /home/x');
  expect(`${clash.title}${clash.body}${clash.nextStep}`).not.toContain('ENOENT');
});

test('error replies carry a structured reason, and legacy replies still parse', () => {
  const reply = (error: unknown) => serverToClient.safeParse({ type: 'rpc.error', callId: 1, error });
  expect(reply({ code: 'failed', message: 'The project engine stopped' }).ok).toBe(true);
  expect(reply({ code: 'failed', message: 'x', reason: 'project_restarting', params: { n: 1, s: 'a' }, detail: 'raw' }).ok).toBe(true);
  expect(reply({ code: 'failed', message: 'x', reason: 'made_up' }).ok).toBe(false);
  const thrown = problem('file_exists', { file: 'notes.md' }, 'raw');
  expect(thrown).toBeInstanceOf(ProblemError);
  expect(thrown.message).toContain('notes.md is already in this project.');
  expect(problemPayload.safeParse(thrown.payload).ok).toBe(true);
});
