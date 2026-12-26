import { DEFAULT_VERSION } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import { expect, test } from 'vitest';
import { migratedGlobalDb, storeAt } from './fixture';

const LIST = 'the subscriptions list returns every subscription, window and secret hint';
const launch = (command: string) => ({ command, args: ['acp'], env: { MODE: 'x' } });
const window = (id: string, usedPercent: number, scope: string | null = 'Gemini') => ({ id, label: id, scope, usedPercent, resetsAt: 9_000, status: null });
const MODEL_OPTION = { id: 'model', category: 'model', label: 'Model', current: 'opus', values: [{ id: 'opus', label: 'Opus' }] } as const;
const NPM = { packageName: 'opencode-ai', updateKind: 'npm' } as const;

test('subscriptions read in three queries, single ones by index, and their windows change in one transaction with one event', async () => {
  const db = migratedGlobalDb();
  const announced: (readonly [string, string | number])[] = [];
  const store = storeAt(db, { now: 1_000 }, announced);
  const counting = (counted: typeof db) => storeAt(counted, { now: 2_000 }, announced).subscriptions;
  store.subscriptions.save({ id: 'agy', label: 'Antigravity', providerKey: 'agy', launch: launch('agy') });
  store.subscriptions.save({ id: 'opencode', label: 'OpenCode', providerKey: 'acp', launch: launch('opencode'), version: NPM });
  store.subscriptions.save({ id: 'codex', label: 'Codex', providerKey: 'codex', launch: launch('codex') });
  announced.length = 0;

  // one transaction: BEGIN, the sign-in, the delete, one insert per window Antigravity counts (Gemini only), COMMIT
  await withinBudget(db, { maxQueries: 6 }, (counted) => {
    const windows = [window('weekly', 40), window('daily', 10), window('claude-5h', 90, 'Claude & GPT'), window('all', 90, null)];
    expect(counting(counted).replaceQuotaWindows('agy', windows, 1_500, true)).toBe(true);
  });
  expect(store.subscriptions.replaceQuotaWindows('agy', [window('weekly', 55)], 1_600)).toBe(true);
  expect(store.subscriptions.replaceQuotaWindows('missing', [window('weekly', 1)], 1_600)).toBe(false);
  expect(announced).toEqual([['subscriptions', 'agy'], ['subscriptions', 'agy']]);

  // A pushed reading adds or refreshes its one window by key (BEGIN, the upsert, COMMIT each), and is refused for no subscription.
  await withinBudget(db, { maxQueries: 9 }, (counted) => {
    expect(counting(counted).upsertQuotaWindow('opencode', window('5h', 20, null), 1_700)).toBe(true);
    expect(counting(counted).upsertQuotaWindow('opencode', window('5h', 25, null), 1_800)).toBe(true);
    expect(counting(counted).upsertQuotaWindow('missing', window('5h', 1), 1_800)).toBe(false);
  });

  store.subscriptions.recordProbe('opencode', {
    status: 'probing', lastError: null, versionCurrent: '1.2.0', capabilities: { loadSession: true, resumeSession: false, closeSession: false,
      images: false, steer: false, additionalDirectories: false },
    auth: { signedIn: true, account: { label: 'Me', email: null, plan: 'pro' }, signInCommand: null, authMethods: [] }, options: [MODEL_OPTION],
  });
  // A probe-before-switch records the version and the launch it moved to in one write.
  await withinBudget(db, { maxQueries: 3 }, (counted) => {
    expect(counting(counted).recordVersion('opencode', { ...DEFAULT_VERSION, ...NPM, current: '1.3.0', available: '1.3.0' }, launch('opencode-1.3'))).toBe(true);
  });
  // A Claude window that reached Antigravity's rows anyway is never read back for it.
  expect(store.subscriptions.upsertQuotaWindow('agy', window('claude-week', 100, 'Claude'), 1_650)).toBe(true);
  // Editing keeps the probe and the windows; an explicit custom binary clears the package it was updated from.
  store.subscriptions.save({ id: 'opencode', label: 'Open Code', providerKey: 'acp', launch: launch('oc'), version: { packageName: null, updateKind: 'own' } });

  await withinBudget(db, { maxQueries: 3, allowScans: { subscriptions: LIST, subscription_quota_windows: LIST, subscription_secrets: LIST } }, (counted) => {
    expect(counting(counted).list()).toMatchObject([
      { id: 'agy', auth: { signedIn: true, secretHints: [] }, quotaWindows: [{ id: 'weekly', usedPercent: 55, polledAt: 1_600 }] },
      { id: 'codex', auth: { secretHints: [] } },
      {
        id: 'opencode', label: 'Open Code', launch: launch('oc'), status: 'probing', auth: { signedIn: true, secretHints: [] }, models: [{ id: 'opus', label: 'Opus' }],
        version: { current: '1.3.0', available: '1.3.0', packageName: null, updateKind: 'own' }, quotaWindows: [{ id: '5h', usedPercent: 25, polledAt: 1_800 }],
      },
    ]);
  });
  await withinBudget(db, { maxQueries: 3 }, (counted) => {
    expect(counting(counted).get('agy')?.quotaWindows).toHaveLength(1);
  });

  // Editing a tool into Antigravity deletes, in the same write, every window it does not count.
  store.subscriptions.upsertQuotaWindow('opencode', window('gemini-week', 5), 1_900);
  store.subscriptions.save({ id: 'opencode', label: 'Open Code', providerKey: 'agy', launch: launch('oc') });
  expect(db.prepare("SELECT window_key AS id FROM subscription_quota_windows WHERE subscription_id = 'opencode'").all()).toEqual([{ id: 'gemini-week' }]);

  // A crash mid-probe or mid-update leaves no stuck badge: the startup sweep settles it, once, to an error when it
  // failed; a subscription waiting on sign-in is left as it is.
  store.subscriptions.setStatus('agy', 'updating', 'the new version did not start', '2.0.0');
  store.subscriptions.setStatus('codex', 'auth_required');
  expect(store.subscriptions.resetTransientStates()).toBe(2);
  expect(store.subscriptions.list().map(({ id, status, version }) => [id, status, version.trying])).toEqual([
    ['agy', 'error', null], ['codex', 'auth_required', null], ['opencode', 'ready', null],
  ]);
  expect(store.subscriptions.resetTransientStates()).toBe(0);

  // Removing a subscription takes its windows with it, by index, and leaves every other one's.
  await withinBudget(db, { maxQueries: 3 }, (counted) => {
    expect(counting(counted).remove('agy')).toBe(true);
  });
  expect(db.prepare('SELECT subscription_id AS owner FROM subscription_quota_windows').all()).toEqual([{ owner: 'opencode' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('subscription secrets store sealed blobs, project masked hints only, reject blocked keys, cascade on delete, and sync auth_required status', () => {
  const db = migratedGlobalDb();
  const clock = { now: 1_000 };
  const announced: (readonly [string, string | number])[] = [];
  const store = storeAt(db, clock, announced);
  store.subscriptions.save({ id: 'claude', label: 'Claude Code', providerKey: 'claude', launch: launch('claude') });
  store.subscriptions.save({ id: 'codex', label: 'Codex', providerKey: 'codex', launch: launch('codex') });
  announced.length = 0;

  const blobA = Uint8Array.from(Buffer.from('CIPHERTEXT_SENTINEL_A'));
  const blobB = Uint8Array.from(Buffer.from('CIPHERTEXT_SENTINEL_B'));
  const blobC = Uint8Array.from(Buffer.from('CIPHERTEXT_SENTINEL_C'));

  expect(() => store.subscriptions.setSecret('claude', 'LD_PRELOAD', { blob: blobA, keyVersion: 1, hint: '••••1111' })).toThrow(/LD_PRELOAD/);
  expect(() => store.subscriptions.setSecret('claude', 'NODE_OPTIONS', { blob: blobA, keyVersion: 1, hint: '••••1111' })).toThrow(/NODE_OPTIONS/);
  expect(() => store.subscriptions.setSecret('claude', 'BAD KEY', { blob: blobA, keyVersion: 1, hint: '••••1111' })).toThrow(/not a valid name/);
  expect(store.subscriptions.setSecret('missing', 'OPENAI_API_KEY', { blob: blobA, keyVersion: 1, hint: '••••1111' })).toBe(false);

  clock.now = 1_100;
  expect(store.subscriptions.setSecret('claude', 'CLAUDE_CODE_OAUTH_TOKEN', { blob: blobA, keyVersion: 1, hint: '••••1111' })).toBe(true);
  clock.now = 1_200;
  expect(store.subscriptions.setSecret('claude', 'ANTHROPIC_API_KEY', { blob: blobB, keyVersion: 1, hint: '••••2222' })).toBe(true);
  clock.now = 1_300;
  expect(store.subscriptions.setSecret('codex', 'OPENAI_API_KEY', { blob: blobC, keyVersion: 2, hint: '••••3333' })).toBe(true);
  // Overwriting an existing key updates blob, hint, keyVersion, and updatedAt in place.
  clock.now = 1_400;
  expect(store.subscriptions.setSecret('claude', 'CLAUDE_CODE_OAUTH_TOKEN', { blob: blobB, keyVersion: 2, hint: '••••9999' })).toBe(true);

  const claude = store.subscriptions.get('claude')!;
  const all = store.subscriptions.list();
  expect(claude.auth.secretHints).toEqual([
    { envKey: 'ANTHROPIC_API_KEY', hint: '••••2222', updatedAt: 1_200 },
    { envKey: 'CLAUDE_CODE_OAUTH_TOKEN', hint: '••••9999', updatedAt: 1_400 },
  ]);
  expect(all.find((s) => s.id === 'codex')!.auth.secretHints).toEqual([
    { envKey: 'OPENAI_API_KEY', hint: '••••3333', updatedAt: 1_300 },
  ]);
  // Zero ciphertext ever leaks through `get()` or `list()`.
  expect(JSON.stringify(claude)).not.toContain('CIPHERTEXT_SENTINEL');
  expect(JSON.stringify(all)).not.toContain('CIPHERTEXT_SENTINEL');

  expect(store.subscriptions.listSecretRows('claude')).toEqual([
    { subscriptionId: 'claude', envKey: 'ANTHROPIC_API_KEY', secretBlob: blobB, keyVersion: 1 },
    { subscriptionId: 'claude', envKey: 'CLAUDE_CODE_OAUTH_TOKEN', secretBlob: blobB, keyVersion: 2 },
  ]);
  expect(store.subscriptions.listSecretRows()).toHaveLength(3);

  expect(store.subscriptions.clearSecret('claude', 'ANTHROPIC_API_KEY')).toBe(true);
  expect(store.subscriptions.clearSecret('claude', 'ANTHROPIC_API_KEY')).toBe(false);
  expect(store.subscriptions.get('claude')!.auth.secretHints).toEqual([
    { envKey: 'CLAUDE_CODE_OAUTH_TOKEN', hint: '••••9999', updatedAt: 1_400 },
  ]);

  expect(store.subscriptions.clearAllSecrets('claude')).toBe(1);
  expect(store.subscriptions.clearAllSecrets('claude')).toBe(0);
  expect(store.subscriptions.listSecretRows('claude')).toEqual([]);

  // Removing a subscription cascades to its secrets and leaves every other subscription's intact.
  expect(store.subscriptions.setSecret('claude', 'CLAUDE_CODE_OAUTH_TOKEN', { blob: blobA, keyVersion: 1, hint: '••••1111' })).toBe(true);
  expect(store.subscriptions.remove('claude')).toBe(true);
  expect(store.subscriptions.listSecretRows()).toEqual([
    { subscriptionId: 'codex', envKey: 'OPENAI_API_KEY', secretBlob: blobC, keyVersion: 2 },
  ]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  // `markAuthRequired` and `replaceQuotaWindows(..., signedIn)` keep `status` and `signed_in` in sync.
  expect(store.subscriptions.markAuthRequired('missing', 'expired')).toBe(false);
  expect(store.subscriptions.replaceQuotaWindows('codex', [window('5h', 10, null)], 2_000, true)).toBe(true);
  expect(store.subscriptions.get('codex')).toMatchObject({ status: 'ready', auth: { signedIn: true } });

  expect(store.subscriptions.markAuthRequired('codex', 'session expired')).toBe(true);
  expect(store.subscriptions.get('codex')).toMatchObject({ status: 'auth_required', lastError: 'session expired', auth: { signedIn: false } });

  expect(store.subscriptions.replaceQuotaWindows('codex', [window('5h', 15, null)], 2_100, true)).toBe(true);
  expect(store.subscriptions.get('codex')).toMatchObject({ status: 'ready', auth: { signedIn: true } });

  expect(store.subscriptions.replaceQuotaWindows('codex', [], 2_200, false)).toBe(true);
  expect(store.subscriptions.get('codex')).toMatchObject({ status: 'auth_required', auth: { signedIn: false } });

  // An unrelated `error` status is not cleared to `ready` by a quota poll.
  expect(store.subscriptions.setStatus('codex', 'error', 'probe failed')).toBe(true);
  expect(store.subscriptions.replaceQuotaWindows('codex', [window('5h', 20, null)], 2_300, true)).toBe(true);
  expect(store.subscriptions.get('codex')).toMatchObject({ status: 'error', auth: { signedIn: true } });

  // `replaceQuotaWindows` persists `account` when given, preserves it when undefined, and clears it on null;
  // `setAccount` updates account metadata without touching quota windows or status.
  const acct = { label: 'Personal', email: 'me@example.test', plan: 'Pro' };
  expect(store.subscriptions.replaceQuotaWindows('codex', [window('5h', 25, null)], 2_400, true, acct)).toBe(true);
  expect(store.subscriptions.get('codex')?.auth.account).toEqual(acct);
  expect(store.subscriptions.replaceQuotaWindows('codex', [window('5h', 30, null)], 2_500, true)).toBe(true);
  expect(store.subscriptions.get('codex')?.auth.account).toEqual(acct);
  const updated = { label: null, email: 'me@example.test', plan: 'Team' };
  expect(store.subscriptions.setAccount('codex', updated)).toBe(true);
  expect(store.subscriptions.setAccount('missing', updated)).toBe(false);
  expect(store.subscriptions.get('codex')).toMatchObject({ status: 'error', auth: { account: updated }, quotaWindows: [{ usedPercent: 30 }] });
  expect(store.subscriptions.replaceQuotaWindows('codex', [], 2_600, false, null)).toBe(true);
  expect(store.subscriptions.get('codex')?.auth.account).toBeNull();

  expect(announced.filter(([table]) => table === 'subscriptions').length).toBeGreaterThan(0);
});

test('a metered, uncapped quota window keeps its raw figures and unit while a percent one reads back as plain percent', () => {
  // A metered, uncapped window keeps its raw figures and unit; a percent one reads back as plain percent.
  const store = storeAt(migratedGlobalDb(), { now: 1_000 });
  store.subscriptions.save({ id: 'copilot', label: 'GitHub Copilot', providerKey: 'copilot', launch: launch('copilot') });
  const metered = { id: 'credits', label: 'AI credits', scope: null, usedPercent: 0, resetsAt: null, status: null, usedValue: 62_056, limitValue: null, unit: 'credits', unlimited: true, note: 'No monthly limit' } as const;
  expect(store.subscriptions.replaceQuotaWindows('copilot', [metered, window('plain', 5, null)], 1_900)).toBe(true);
  expect(store.subscriptions.get('copilot')?.quotaWindows).toMatchObject([
    metered,
    { id: 'plain', usedValue: null, limitValue: null, unit: 'percent', unlimited: false, note: null },
  ]);
  expect(store.subscriptions.builtIn('copilot')).toMatchObject({ label: 'GitHub Copilot', launch: { command: 'npx', args: ['-y', '@github/copilot', '--acp'] } });
});

test('a subscription\'s tool bridge defaults to mcp, is set on add or edit, and an edit that leaves it out keeps it', () => {
  const store = storeAt(migratedGlobalDb(), { now: 1_000 });
  store.subscriptions.save({ id: 'claude', label: 'Claude', providerKey: 'claude', launch: launch('claude') });
  expect(store.subscriptions.get('claude')?.toolBridge).toBe('mcp');

  store.subscriptions.save({ id: 'claude', label: 'Claude', providerKey: 'claude', launch: launch('claude'), toolBridge: 'cli' });
  store.subscriptions.save({ id: 'claude', label: 'Claude 2', providerKey: 'claude', launch: launch('claude') });
  expect(store.subscriptions.get('claude')).toMatchObject({ label: 'Claude 2', toolBridge: 'cli' });

  store.subscriptions.save({ id: 'codex', label: 'Codex', providerKey: 'codex', launch: launch('codex'), toolBridge: 'cli' });
  expect(store.subscriptions.list().map(({ id, toolBridge }) => [id, toolBridge])).toEqual([['claude', 'cli'], ['codex', 'cli']]);
  store.subscriptions.save({ id: 'claude', label: 'Claude 2', providerKey: 'claude', launch: launch('claude'), toolBridge: 'mcp' });
  expect(store.subscriptions.get('claude')?.toolBridge).toBe('mcp');
});

test('a lapsed sign-in is stamped once, whatever probes are running, and forgotten on sign-in, sign-out or removal', () => {
  const clock = { now: 1_000 };
  const store = storeAt(migratedGlobalDb(), clock);
  const subs = store.subscriptions;
  subs.save({ id: 'claude', label: 'Claude', providerKey: 'claude', launch: launch('claude') });
  const probe = (signedIn: boolean) => subs.recordProbe('claude', {
    status: signedIn ? 'ready' : 'auth_required', lastError: null, versionCurrent: null, options: [],
    capabilities: { loadSession: true, resumeSession: false, closeSession: false, images: false, steer: false, additionalDirectories: false },
    auth: { signedIn, account: null, signInCommand: null, authMethods: [] },
  });
  const lost = () => subs.authLosses().map(({ lostAt }) => lostAt);

  probe(false); // never signed in: nothing was lost
  expect(lost()).toEqual([]);

  const lapses = [() => subs.markAuthRequired('claude', 'expired'), () => probe(false), () => subs.replaceQuotaWindows('claude', [], 0, false)];
  for (const [at, lapse] of lapses.entries()) {
    probe(true);
    expect(lost()).toEqual([]);
    clock.now = 2_000 + at;
    lapse();
    clock.now = 5_000;
    subs.setStatus('claude', 'probing');
    probe(false);
    subs.replaceQuotaWindows('claude', [], 0);
    subs.markAuthRequired('claude', 'again');
    expect(subs.authLosses()).toEqual([{ id: 'claude', label: 'Claude', lostAt: 2_000 + at }]);
  }

  subs.replaceQuotaWindows('claude', [], 0, true);
  expect(lost()).toEqual([]);
  subs.markAuthRequired('claude', 'expired');
  subs.markAuthRequired('claude', null, true); // signing out
  expect(lost()).toEqual([]);
  probe(true);
  probe(false);
  subs.remove('claude');
  expect(lost()).toEqual([]);
});
