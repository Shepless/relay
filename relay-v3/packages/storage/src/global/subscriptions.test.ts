import { DEFAULT_VERSION } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import { expect, test } from 'vitest';
import { migratedGlobalDb, storeAt } from './fixture';

const LIST = 'the subscriptions list returns every subscription and every window';
const launch = (command: string) => ({ command, args: ['acp'], env: { MODE: 'x' } });
const window = (id: string, usedPercent: number, scope: string | null = 'Gemini') => ({ id, label: id, scope, usedPercent, resetsAt: 9_000, status: null });
const MODEL_OPTION = { id: 'model', category: 'model', label: 'Model', current: 'opus', values: [{ id: 'opus', label: 'Opus' }] } as const;
const NPM = { packageName: 'opencode-ai', updateKind: 'npm' } as const;

test('subscriptions read in two queries, single ones by index, and their windows change in one transaction with one event', async () => {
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

  await withinBudget(db, { maxQueries: 2, allowScans: { subscriptions: LIST, subscription_quota_windows: LIST } }, (counted) => {
    expect(counting(counted).list()).toMatchObject([
      { id: 'agy', auth: { signedIn: true }, quotaWindows: [{ id: 'weekly', usedPercent: 55, polledAt: 1_600 }] },
      { id: 'codex' },
      {
        id: 'opencode', label: 'Open Code', launch: launch('oc'), status: 'probing', auth: { signedIn: true }, models: [{ id: 'opus', label: 'Opus' }],
        version: { current: '1.3.0', available: '1.3.0', packageName: null, updateKind: 'own' }, quotaWindows: [{ id: '5h', usedPercent: 25, polledAt: 1_800 }],
      },
    ]);
  });
  await withinBudget(db, { maxQueries: 2 }, (counted) => {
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
