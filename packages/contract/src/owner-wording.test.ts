import { expect, test } from 'vitest';
import { serverToClient } from './ipc';
import * as ownerLabels from './owner-labels';
import { mergeActivityLabel, modelLabel, ownerLabel, plainLabel, platformLabel, projectDisplayName, readinessLabel, routeLabel, toolLabel } from './owner-labels';
import { AUDIT_REASONS, PROBLEM_REASONS, ProblemError, describeProblem, problem, problemPayload, splitDetails, withDetails } from './owner-problems';
import type { MergeActivity } from './pipeline';

// An identifier leaking through looks like snake_case, a dotted name, a path, or an ID.
// Relay's own insides, error codes, env vars and schema paths are just as foreign to the owner.
const INTERNAL = new RegExp([
  /[a-z]+_[a-z]+|[a-z]\.[a-z]+\(|\/(?:home|Users|var|tmp|etc|opt|srv|root|usr|bin)\b|[A-Za-z]:\\/.source,
  /\b[0-9a-f]{40,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|[0-9a-f]{8}-/.source,
  /\bundefined\b|\bnull\b|\[object|[\r\n]/.source,
  /\b(lease|leases|dispatch|dispatched|engine|worktree|worktrees|reprobe[sd]?|reprobing|baselines?|cut|saved models|committed work|subsystem owners?|relay-docker|human gate|escalations?)\b/.source,
  /\b(ENOENT|EACCES)\b|\bRELAY_[A-Z0-9_]+|\$\./.source,
].join('|'), 'i');

// Every exported *_LABELS map, found by name so a new one is scanned without being listed here.
const LABEL_MAPS = Object.entries(ownerLabels).filter(([name]) => name.endsWith('_LABELS')).map(([, map]) => map as Record<string, string>);

// Typical values a producer fills in: names and folders, never IDs.
const PARAMS = { name: 'Shop', file: 'notes.md', step: 'Build', attempts: 3, folder: 'docs', branch: 'main' };

test('every label map reads as plain English, and unknown stored values fall back to readable text', () => {
  expect(LABEL_MAPS.length).toBeGreaterThanOrEqual(11);
  for (const label of LABEL_MAPS.flatMap((map) => Object.values(map))) {
    expect(label).toMatch(/^[A-Za-z0-9]/);
    expect(label).not.toMatch(INTERNAL);
  }
  expect(plainLabel('tests_failed')).toBe('Tests failed');
  expect(plainLabel('plan-review')).toBe('Plan review');
  expect(plainLabel('')).toBe('Unknown');
  expect(ownerLabel('os', 'darwin')).toBe('macOS');
  expect(['resolve_conflict', 'check_repair', 'post_rebase_repair', 'rebase_repair', 'replan'].map((key) => ownerLabel('step', key)))
    .toEqual(['Conflict resolution', 'Check repair', 'Post-rebase repair', 'Merge repair', 'Replan']);
  expect(ownerLabel('timelineEvent', 'check_repair')).toBe('Fixing a failed check');
  expect(LABEL_MAPS.flatMap((map) => Object.values(map)).filter((label) => /^rebase repair/i.test(label))).toEqual([]);
  expect([{ phase: 'queued', count: 2 }, { phase: 'queued' }, { phase: 'batch_checking', count: 3 }, { phase: 'rechecking' }, { phase: 'opening_pr' }].map((a) => mergeActivityLabel(a as MergeActivity)))
    .toEqual(['Queued behind 2 slices', 'Preparing to merge', 'Batch-checking 3 slices', 'Rebasing & re-checking', 'Opening pull request']);
  expect(ownerLabel('aiTool', 'toString')).toBe('To string');
  expect([modelLabel('claude/claude-haiku-4-5@low'), modelLabel('claude-opus-5-6'), modelLabel('mystery_model')]).toEqual(['Haiku 4.5', 'Opus 5.6', 'Mystery model']);
  expect([modelLabel('claude-haiku-4-5-20251001'), modelLabel('gpt-6.3-astra')]).toEqual(['Haiku 4.5', 'GPT-6.3 Astra']);
  expect(routeLabel({ runner: 'claude', model: 'claude-opus-5-6', effort: 'high' })).toBe('Opus 5.6 · High effort (Claude)');
  expect(routeLabel({ runner: 'agy', model: null })).toBe('Gemini');
});

test('machines, tools and projects are named for the owner, never by their stored keys or IDs', () => {
  expect([platformLabel('darwin', 'arm64'), platformLabel('linux', 'x64'), platformLabel('linux', 'arm64')])
    .toEqual(['macOS · Apple silicon', 'Linux · Intel/AMD', 'Linux · ARM']);
  expect(['python3', 'agy', 'webgl'].map(toolLabel)).toEqual(['Python', 'Gemini', '3D graphics']);
  expect([readinessLabel({ ready: true }), readinessLabel({ ready: false, problem: 'not installed' }), readinessLabel({ ready: false, problem: 'failed (exit 1)' })])
    .toEqual([null, 'not installed', 'needs attention']);
  expect([projectDisplayName('Shop', '/code/shop-api'), projectDisplayName('', '/code/shop-api/'), projectDisplayName('', 'C:\\code\\shop'), projectDisplayName('')])
    .toEqual(['Shop', 'shop-api', 'shop', 'Untitled project']);
});

test('every problem reason gives a plain sentence, with or without its values, and raw text only in details', () => {
  for (const reason of PROBLEM_REASONS) {
    const bare = describeProblem(reason);
    const filled = describeProblem(reason, PARAMS);
    for (const part of [bare.title, bare.body, bare.nextStep ?? '', filled.title, filled.body, filled.nextStep ?? '']) expect(part).not.toMatch(INTERNAL);
    expect(bare.details).toBeUndefined();
    expect(bare.body.endsWith('.')).toBe(true);
  }
  const clash = describeProblem('step_failed_repeatedly', { step: 'Resolve conflict', attempts: 3 }, 'ENOENT /home/x');
  expect(clash.body).toBe('The “Resolve conflict” step failed 3 times in a row.');
  expect(clash.details).toBe('ENOENT /home/x');
  expect(`${clash.title}${clash.body}${clash.nextStep}`).not.toContain('ENOENT');
});

test('architecture problems travel as typed reasons with a clear next step', () => {
  for (const reason of AUDIT_REASONS) {
    expect(problemPayload.parse({ reason })).toEqual({ reason });
    expect(describeProblem(reason).nextStep).toMatch(/^[A-Z].+\.$/);
  }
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

test('raw text travels after the sentence and comes apart again', () => {
  expect(splitDetails(withDetails('It failed', 'exit 1\nboom'))).toEqual({ sentence: 'It failed', details: 'exit 1\nboom' });
  expect(splitDetails(withDetails('It failed'))).toEqual({ sentence: 'It failed', details: null });
});
