import { describe, expect, test } from 'vitest';
import { vmStatAvailableBytes } from '../src/host-memory';
import { compareSpec, parseCompareSpec } from '../src/index';
import { serverToClient } from '../src/ipc';
import * as ownerLabels from '../src/owner-labels';
import { mergeActivityLabel, modelLabel, ownerLabel, plainLabel, platformLabel, projectDisplayName, readinessLabel, routeLabel, toolLabel } from '../src/owner-labels';
import { AUDIT_REASONS, describeProblem, problem, PROBLEM_REASONS, ProblemError, problemPayload, splitDetails, withDetails } from '../src/owner-problems';
import type { MergeActivity } from '../src/pipeline';
import { cleanPlainText } from '../src/plain-text';
import { compareSemver, formatSemver, isNewerVersion, parseSemver } from '../src/semver';
import { OWNER_VOICE_RULE } from '../src/voice';

describe('compare', () => {
  const columns = ['A', 'B', 'C', 'D'].map(id => ({ id, label: id }));
  const rows = [{ label: 'Cost', values: ['Free', { text: '$5', tone: 'warn' }, '$10', '$20'] }];
  const spec = { title: 'Plans', columns, rows };

  test('accepts four options and preserves ordered mixed values', () => {
    expect(parseCompareSpec(JSON.stringify(spec))).toEqual({ ok: true, spec });
  });

  test('rejects oversized malformed arrays before collecting element issues', () => {
    const oversized = Array(80_000).fill({});
    for (const patch of [{ columns: oversized }, { rows: oversized }, { rows: [{ label: 'Cost', values: oversized }] }]) {
      const result = compareSpec.safeParse({ ...spec, ...patch });
      expect(result).toMatchObject({ ok: false, issues: [{ path: '$' }] });
    }
  });

  test.each([
    { columns: columns.slice(0, 1), rows: [{ label: 'Cost', values: ['Free'] }] },
    { columns: [...columns, { id: 'E', label: 'E' }], rows: [{ label: 'Cost', values: Array(5).fill('Free') }] },
    { columns: [...columns.slice(1), columns[1]] },
    { rows: [{ label: 'Cost', values: ['Free'] }] },
    { rows: [{ label: 'Cost', values: ['Free', 'Free', 'Free', { text: '$5', tone: 'green' }] }] },
    { rows: [] },
    { extra: true },
    { title: '' },
  ])('rejects invalid comparison %#', patch => {
    expect(compareSpec.safeParse({ ...spec, ...patch }).ok).toBe(false);
  });
});

describe('semver', () => {
  test('parseSemver reads v-prefixed and bare versions and rejects anything else', () => {
    expect(parseSemver('v3.20.1')).toEqual([3, 20, 1]);
    expect(parseSemver(' 3.20.1 ')).toEqual([3, 20, 1]);
    expect(parseSemver('3.20.1-rc.1')).toBeNull();
    expect(parseSemver('sha256:0123')).toBeNull();
    expect(parseSemver('3.20')).toBeNull();
  });

  test('compareSemver orders numerically and formatSemver round-trips', () => {
    expect(compareSemver([3, 9, 0], [3, 20, 0])).toBeLessThan(0);
    expect(compareSemver([3, 20, 1], [3, 20, 0])).toBeGreaterThan(0);
    expect(compareSemver([3, 20, 0], [3, 20, 0])).toBe(0);
    expect(formatSemver([3, 20, 0])).toBe('v3.20.0');
  });

  test('isNewerVersion is true only for a strictly newer semver, and defers to the digest otherwise', () => {
    expect(isNewerVersion('v3.21.0', '3.20.0', false)).toBe(true);
    expect(isNewerVersion('v3.19.0', '3.20.0', true)).toBe(false);
    expect(isNewerVersion('3.20.0', '3.20.0', true)).toBe(false);
    expect(isNewerVersion(null, '3.20.0', true)).toBe(true);
    expect(isNewerVersion('3.21.0', null, false)).toBe(false);
    expect(isNewerVersion('latest', '3.20.0', true)).toBe(true);
    expect(isNewerVersion('3.21.0', 'dev', false)).toBe(false);
  });
});

describe('plain-text', () => {
  test.each([
    'Set RELAY_INSTALL_DIR in src/user_profile.ts',
    '__init__.py and __main__ in C# code',
    'Guard __DEV__ builds with __RELAY_BUILD_VERSION__, __FILE__ and __LINE__',
    'Move __Fixtures__/a.ts to src/__tests__/a.ts',
    'Match **/*.ts and **/*.js, **/dist and build/**, or **/node_modules/**',
    'Match src/**/*.test.ts, *.js and lib/*',
    'Open C:\\Users\\_tmp_\\a_b.txt',
    'Say "**not** _bold_" and \'__Keep__\' here',
    'Call handlers[0](value), then 2**8 * 3',
    "The users' files aren't the devs' files",
  ])('leaves literals as written: %s', (text) => {
    expect(cleanPlainText(text)).toBe(text);
  });

  test('removes real headings, links and word-boundary emphasis, around literals too', () => {
    expect(cleanPlainText('## **Fix** the _flaky_ [C# test](https://x.dev/a_b_).')).toBe('Fix the flaky C# test.');
    expect(cleanPlainText('> *Rename* **src/user_profile.ts** and ~~old~~ `__init__.py`')).toBe('Rename src/user_profile.ts and old __init__.py');
  });

  test.each([
    ['**.env** file', '.env file'],
    ['**src/** folder', 'src/ folder'],
    ['Read **/etc/hosts** first', 'Read /etc/hosts first'],
    ['**./run.sh** fails', './run.sh fails'],
    ['**Save**/**Cancel** buttons', 'Save/Cancel buttons'],
    ['**Match src/**/*.ts** only', 'Match src/**/*.ts only'],
    ['~~.env~~ and __src/__ and __Important__', '.env and src/ and Important'],
    ['***Both*** and ~~**nested**~~ and **__DEV__**', 'Both and nested and __DEV__'],
  ])('removes whole emphasis around and next to paths: %s', (markdown, text) => {
    expect(cleanPlainText(markdown)).toBe(text);
  });

  test('keeps Python snake-case names, leading underscores included', () => {
    const text = 'Call _commit_replacements, update_fast_tracking, worker_control and notify_dispatch';
    expect(cleanPlainText(text)).toBe(text);
  });
});

describe('voice', () => {
  test('owner voice rule tells agents to write in plain words with exact technical details separate', () => {
    expect(OWNER_VOICE_RULE).toContain('Write for the person using the product.');
    expect(OWNER_VOICE_RULE).toContain('Put exact technical evidence in the details.');
  });
});

describe('host-memory', () => {
  // verbatim `vm_stat` from an Apple silicon Mac (macOS 27)
  const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                   150850.
Pages active:                                 275005.
Pages inactive:                               261869.
Pages speculative:                             12924.
Pages throttled:                                   0.
Pages wired down:                             158837.
Pages purgeable:                               12025.
"Translation faults":                      925044881.
`;

  test('available memory on macOS counts free and inactive pages, and nothing from unreadable output', () => {
    expect(vmStatAvailableBytes(VM_STAT)).toBe((150_850 + 261_869) * 16_384);
    expect(vmStatAvailableBytes('Pages free: 1.\n')).toBeNull();
  });
});

describe('owner-wording', () => {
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
});
