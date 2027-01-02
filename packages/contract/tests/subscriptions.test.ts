import { describe, expect, test } from 'vitest';
import {
  LEGACY_MODEL_OPTION_ID,
  modelsFromOptions,
  parseAcpAgentVersion,
  parseAcpAuthMethods,
  parseAcpCapabilities,
  parseAcpOptions,
  parseAcpPlanTier,
  resolveAcpConfigValues,
} from '../src/acp-options';
import { COST_SOURCES, type CostSource, estimateCost } from '../src/index';
import { MODEL_ALIASES, MODEL_PRICES, PRICES_CHECKED_AT } from '../src/model-prices';
import { DEFAULT_WORKFLOW_TEMPLATES, workflowProblems } from '../src/pipeline';
import { RPC_CATALOG } from '../src/rpc/catalog';
import {
  DEFAULT_VERSION,
  earliestQuotaReset,
  effectiveUsagePercent,
  EMPTY_CAPABILITIES,
  launchConfigProblems,
  normalizePlanTier,
  type QuotaWindow,
  type Subscription,
  type SubscriptionSecretHint,
  subscriptionSecretKeyProblems,
} from '../src/subscriptions';

describe('subscriptions', () => {
  const window = (id: string, usedPercent: number, resetsAt: number | null, scope: string | null = null): QuotaWindow =>
    ({ id, label: id, scope, usedPercent, resetsAt, status: null, polledAt: 1 });

  /** `value` without its `key` property. */
  const without = (value: object, key: string): Record<string, unknown> => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

  const subscription: Subscription = {
    id: 'opencode',
    label: 'OpenCode',
    providerKey: 'acp',
    launch: { command: 'npx', args: ['-y', 'opencode-ai@1.2.3', 'acp'], env: { OPENCODE_HOME: '/home/relay/.opencode' } },
    status: 'ready',
    lastError: null,
    lastProbedAt: 5,
    auth: { signedIn: true, account: { label: null, email: null, plan: 'Pro' }, signInCommand: 'opencode auth login', authMethods: [{ id: 'oauth', name: 'OAuth', description: null }] },
    capabilities: { ...EMPTY_CAPABILITIES, loadSession: true },
    options: [{ id: 'model', category: 'model', label: 'Model', current: 'gpt-5', values: [{ id: 'gpt-5', label: 'GPT-5' }] }],
    models: [{ id: 'gpt-5', label: 'GPT-5' }],
    version: { ...DEFAULT_VERSION, current: '1.2.3', packageName: 'opencode-ai', updateKind: 'npm', note: { text: 'Updated', bad: false, undo: '1.2.2' } },
    quotaWindows: [window('5h', 40, 9_000, 'Claude & GPT')],
  };

  test('a Subscription and its child QuotaWindows pass the schema only with every required property, and unsafe launch configs are refused', () => {
    const list = RPC_CATALOG['global.subscriptions.list'].output;
    expect(list.parse({ subscriptions: [subscription] })).toEqual({ subscriptions: [subscription] });
    expect(list.safeParse({ subscriptions: [{ ...subscription, id: 'agy:Gemini · 5-hour limit' }] }).ok).toBe(true);
    const missing = ['launch', 'status', 'auth', 'capabilities', 'options', 'models', 'version', 'quotaWindows'];
    expect(missing.map((key) => list.safeParse({ subscriptions: [without(subscription, key)] }).ok)).toEqual(missing.map(() => false));
    expect(list.safeParse({ subscriptions: [{ ...subscription, quotaWindows: [without(window('w', 1, null), 'polledAt')] }] }).ok).toBe(false);
    expect(list.safeParse({ subscriptions: [{ ...subscription, status: 'stuck' }] }).ok).toBe(false);
    // the tool bridge is optional (an older host sends none), and only mcp or cli
    expect(list.safeParse({ subscriptions: [{ ...subscription, toolBridge: 'cli' }] }).ok).toBe(true);
    expect(list.safeParse({ subscriptions: [{ ...subscription, toolBridge: 'http' }] }).ok).toBe(false);

    expect(launchConfigProblems(subscription.launch)).toEqual([]);
    const launch = { command: 'opencode', args: [], env: {} };
    expect(launchConfigProblems({ ...launch, command: 'opencode; rm -rf ~' })).toEqual(['command has a shell metacharacter']);
    expect(launchConfigProblems({ ...launch, command: '$(curl evil)' })).toEqual(['command has a shell metacharacter']);
    expect(launchConfigProblems({ ...launch, command: 'open\u0007code' })).toEqual(['command has a control character']);
    expect(launchConfigProblems({ ...launch, command: '--help' })).toEqual(['command starts with "-"']);
    expect(launchConfigProblems({ ...launch, command: '-p' })).toEqual(['command starts with "-"']);
    expect(launchConfigProblems({ ...launch, command: ' ' })).toEqual(['needs a command']);
    expect(launchConfigProblems({ ...launch, args: ['ok', 'nul\0byte'] })).toEqual(['argument 1 has a NUL byte']);
    expect(launchConfigProblems({ ...launch, env: { LD_PRELOAD: '/tmp/x.so', NODE_OPTIONS: '--require x', 'BAD KEY': '1' } })).toEqual([
      'environment variable LD_PRELOAD may not be set', 'environment variable NODE_OPTIONS may not be set', 'environment variable "BAD KEY" is not a valid name',
    ]);

    const hint: SubscriptionSecretHint = { envKey: 'CLAUDE_CODE_OAUTH_TOKEN', hint: '••••1234', updatedAt: 10 };
    const withHints: Subscription = { ...subscription, auth: { ...subscription.auth, secretHints: [hint] } };
    expect(list.parse({ subscriptions: [withHints] })).toEqual({ subscriptions: [withHints] });
    expect(list.safeParse({ subscriptions: [{ ...subscription, auth: { ...subscription.auth, secretHints: [{ ...hint, secret: 'raw' }] } }] }).ok).toBe(false);
    expect(list.safeParse({ subscriptions: [{ ...subscription, auth: { ...subscription.auth, secretHints: [{ ...hint, hint: '' }] } }] }).ok).toBe(false);

    expect(subscriptionSecretKeyProblems('CLAUDE_CODE_OAUTH_TOKEN')).toEqual([]);
    expect(subscriptionSecretKeyProblems('OPENAI_API_KEY')).toEqual([]);
    expect(subscriptionSecretKeyProblems('1BAD')).toEqual(['environment variable "1BAD" is not a valid name']);
    expect(subscriptionSecretKeyProblems('A:B')).toEqual(['environment variable "A:B" is not a valid name']);
    expect(subscriptionSecretKeyProblems('A'.repeat(129))).toEqual([`environment variable ${'A'.repeat(129)} is longer than 128 characters`]);
    expect(subscriptionSecretKeyProblems('LD_PRELOAD')).toEqual(['environment variable LD_PRELOAD may not be set']);
    expect(subscriptionSecretKeyProblems('NODE_OPTIONS')).toEqual(['environment variable NODE_OPTIONS may not be set']);
    expect(subscriptionSecretKeyProblems('DYLD_CUSTOM_FLAG')).toEqual(['environment variable DYLD_CUSTOM_FLAG may not be set']);
  });

  test('ACP answers are read by category first, legacy model and mode lists stand in, and extraConfig only adds advertised non-standard options', () => {
    const init = {
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: null } },
      authMethods: [{ id: 'login', name: 'Log in', description: 'Browser' }, { name: 'no id' }],
      agentInfo: { name: 'tool', version: '0.9.1' },
    };
    expect(parseAcpCapabilities(init)).toEqual({ ...EMPTY_CAPABILITIES, loadSession: true, images: true, resumeSession: true });
    expect(parseAcpCapabilities('garbage')).toEqual(EMPTY_CAPABILITIES);
    // Steering, as `sessionCapabilities.steer` or as the steering extension's `_meta` (v2 `acp/session/options.ts`), even alone.
    expect(parseAcpCapabilities({ agentCapabilities: { sessionCapabilities: { steer: {} } } }).steer).toBe(true);
    expect(parseAcpCapabilities({ _meta: { steering: { supported: true } } })).toEqual({ ...EMPTY_CAPABILITIES, steer: true });
    expect(parseAcpCapabilities({ _meta: { steering: { supported: 'yes' } } }).steer).toBe(false);
    expect(parseAcpAuthMethods(init)).toEqual([{ id: 'login', name: 'Log in', description: 'Browser' }]);
    expect(parseAcpAgentVersion(init)).toBe('0.9.1');

    const session = {
      configOptions: [
        { id: 'llm', name: 'Model', category: 'model', currentValue: 'opus', options: [{ value: 'opus', name: 'Opus' }, { group: 'More', options: [{ value: 'sonnet' }] }] },
        { id: 'think', category: 'thought_level', options: [{ value: 'low' }, { value: 'high' }] },
        { id: 'fast_mode', category: '_vendor', options: [{ value: 'on' }, { value: 'off' }] },
      ],
      models: { availableModels: [{ modelId: 'ignored' }] },
      modes: { currentModeId: 'code', availableModes: [{ id: 'code', name: 'Code' }] },
    };
    const options = parseAcpOptions(session);
    expect(options.map((option) => [option.id, option.category])).toEqual([['llm', 'model'], ['think', 'thought_level'], ['fast_mode', 'other'], ['__legacy_mode', 'mode']]);
    expect(modelsFromOptions(options)).toEqual([{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'sonnet' }]);

    const fastMode = () => [{ configId: 'fast_mode', value: 'on' }, { configId: 'llm', value: 'haiku' }, { configId: 'speed', value: 'fast' }];
    expect(resolveAcpConfigValues({ model: 'SONNET', effort: 'high', speed: 'fast' }, options, fastMode)).toEqual([
      { method: 'session/set_config_option', configId: 'llm', value: 'sonnet' },
      { method: 'session/set_config_option', configId: 'think', value: 'high' },
      { method: 'session/set_config_option', configId: 'fast_mode', value: 'on' },
    ]);
    // an effort the tool does not list is never sent
    expect(resolveAcpConfigValues({ model: 'opus', effort: 'medium' }, options)).toEqual([{ method: 'session/set_config_option', configId: 'llm', value: 'opus' }]);

    const legacy = parseAcpOptions({ models: { currentModelId: 'gpt-5', availableModels: [{ modelId: 'gpt-5', name: 'GPT-5' }] } });
    expect(legacy).toEqual([{ id: LEGACY_MODEL_OPTION_ID, category: 'model', label: 'Model', current: 'gpt-5', values: [{ id: 'gpt-5', label: 'GPT-5' }] }]);
    expect(resolveAcpConfigValues({ model: 'gpt-5', effort: 'high' }, legacy)).toEqual([{ method: 'session/set_model', configId: LEGACY_MODEL_OPTION_ID, value: 'gpt-5' }]);
    // a runner that advertises nothing still takes its provider's own values
    expect(resolveAcpConfigValues({ model: 'm' }, [], () => [{ configId: 'model', value: 'm' }])).toEqual([{ method: 'session/set_config_option', configId: 'model', value: 'm' }]);
  });

  test('runner ids accept built-in and custom slugs only, and quota math ignores reset windows and scopes model windows', () => {
    const research = DEFAULT_WORKFLOW_TEMPLATES.research;
    const withRunner = (runner: string) => {
      const steps = research.steps.map((step) => (step.adapter === null ? { ...step, models: [{ runner, model: 'm' }] } : step));
      return workflowProblems({ ...research, steps }).filter((problem) => problem.includes('runner'));
    };
    expect(['claude', 'agy', 'codex', 'opencode', 'claude-work'].flatMap(withRunner)).toEqual([]);
    expect(withRunner('Bad Runner!')[0]).toMatch(/invalid runner Bad Runner!$/);
    expect(withRunner('')[0]).toMatch(/invalid runner $/);
    const slot = RPC_CATALOG['global.workflows.replaceModel'].input;
    expect(slot.safeParse({ from: { runner: 'claude-work', model: 'm' }, to: { runner: 'opencode', model: 'm' } }).ok).toBe(true);
    expect(slot.safeParse({ from: { runner: 'Claude', model: 'm' }, to: { runner: 'opencode', model: 'm' } }).ok).toBe(false);

    const now = 10_000;
    const windows = [window('5h', 100, 5_000), window('weekly', 60, 20_000), window('gpt', 95, 30_000, 'Claude & GPT'), window('gemini', 99, 15_000, 'Gemini')];
    expect(effectiveUsagePercent(windows, now)).toBe(99);
    expect(effectiveUsagePercent(windows, now, 'gpt-5')).toBe(95);
    expect(effectiveUsagePercent(windows, now, 'claude-opus')).toBe(95);
    expect(effectiveUsagePercent(windows, now, 'gemini-2.5-pro')).toBe(99);
    expect(effectiveUsagePercent([window('5h', 100, 5_000)], now)).toBe(0);
    expect(effectiveUsagePercent([window('gemini', 99, null, 'Gemini')], now, 'gpt-5')).toBeNull();
    expect(earliestQuotaReset(windows, now, 'gpt-5', 90)).toBe(30_000);
    expect(earliestQuotaReset(windows, now)).toBeNull(); // the full window has already reset
    expect(earliestQuotaReset([...windows, window('sonnet', 100, 12_000, 'Sonnet')], now, 'claude-sonnet-4')).toBe(12_000);

    // an uncapped org plan reports its spend but never limits anything
    const uncapped = { ...window('credits', 100, 50_000), unlimited: true, usedValue: 62_056, unit: 'credits' as const, note: 'No monthly limit' };
    expect(effectiveUsagePercent([uncapped], now)).toBeNull();
    expect(effectiveUsagePercent([uncapped, window('weekly', 60, 20_000)], now)).toBe(60);
    expect(earliestQuotaReset([uncapped], now)).toBeNull();
  });

  test('normalizePlanTier turns provider plan slugs into display tiers, is idempotent, and drops unknown ones', () => {
    const tiers = [
      'max', 'claude_max_5x', 'default_claude_max_20x', 'max_20x', 'prolite', 'chatgpt_plus', 'Google AI Ultra',
      'g1-ultra-tier', 'team', 'enterprise', 'edu', 'individual_edu', 'free', 'api_key', 'stripe_subscription', '', null,
    ].map(normalizePlanTier);
    expect(tiers).toEqual([
      'Max', 'Max 5x', 'Max 20x', 'Max 20x', 'Pro', 'Plus', 'Ultra',
      'Ultra', 'Team', 'Enterprise', 'Edu', 'Edu', 'Free', 'API', null, null, null,
    ]);
    expect(['Max', 'Max 5x', 'Max 20x', 'Pro+', 'Plus', 'Business', 'Ultra', 'API'].map(normalizePlanTier))
      .toEqual(['Max', 'Max 5x', 'Max 20x', 'Pro+', 'Plus', 'Business', 'Ultra', 'API']);
  });

  test('parseAcpPlanTier reads _meta.antigravity.tier as object or string and falls back from name to id', () => {
    expect(parseAcpPlanTier({ _meta: { antigravity: { tier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' } } } })).toBe('Ultra');
    expect(parseAcpPlanTier({ _meta: { antigravity: { tier: { id: 'g1-pro-tier', name: 'Custom Plan' } } } })).toBe('Pro');
    expect(parseAcpPlanTier({ _meta: { antigravity: { tier: 'Google AI Plus' } } })).toBe('Plus');
    expect(parseAcpPlanTier({ _meta: { antigravity: { tier: 'g1-ultra-tier' } } })).toBe('Ultra');
    expect(parseAcpPlanTier({ _meta: { antigravity: { tier: { id: 'unknown' } } } })).toBeNull();
    expect(parseAcpPlanTier({ _meta: {} })).toBeNull();
    expect(parseAcpPlanTier(null)).toBeNull();
  });
});

describe('pricing', () => {
  const tokens = (input: number, output = 0, cacheRead = 0, cacheWrite = 0, thought = 0) =>
    ({ inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, thoughtTokens: thought });
  const M = 1_000_000;
  const cost = (modelId: string | null, t: ReturnType<typeof tokens>) => estimateCost(modelId, t).costUsd;

  test('the price list is internally consistent: dated once, aliases point at priced models', () => {
    expect(PRICES_CHECKED_AT).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const target of Object.values(MODEL_ALIASES)) expect(MODEL_PRICES).toHaveProperty([target]);
  });

  test('flat formula: 20 x (100,000 input + 1,000 output) on Astra is $16.80, with no long-request surcharge', () => {
    expect(cost('gpt-6.2-astra', tokens(20 * 100_000, 20 * 1_000))).toBeCloseTo(16.8, 9);
    expect(cost('gpt-6.3-astra', tokens(20 * 100_000, 20 * 1_000))).toBeCloseTo(16.8, 9);
    expect(cost('gpt-6.3-astra', tokens(M, M, M, M))).toBeCloseTo(8 + 40 + 0.4 + 10, 9);
    expect(cost('gemini-pro', tokens(300_000, M))).toBeCloseTo(0.6 + 12, 9);
    expect(cost('gemini-4-argon', tokens(M, M, M))).toBeCloseTo(4 + 20 + 0.2, 9);
  });

  test('Astra is never priced as Sol', () => {
    expect(estimateCost('gpt-6.2-astra', tokens(M)).pricingId).toBe('gpt-6.2-astra');
    expect(cost('gpt-6.2-sol', tokens(M, M, M, M))).toBeCloseTo(2 + 10 + 0.1 + 2.5, 9);
    expect(cost('gpt-6.2-astra', tokens(M, M, M, M))).toBeCloseTo(8 + 40 + 0.4 + 8, 9);
  });

  test('thinking tokens change nothing', () => {
    expect(cost('gpt-6.3-astra', tokens(M, M, 0, 0, M))).toBe(cost('gpt-6.3-astra', tokens(M, M)));
  });

  test('Claude cache writes use the one-hour rate; full names, aliases and snapshot suffixes resolve', () => {
    const writeOnly = (id: string) => cost(id, tokens(0, 0, 0, M));
    expect(writeOnly('claude-fable-5-2')).toBe(16);
    expect(writeOnly('claude-opus-5-5')).toBe(8);
    expect(writeOnly('claude-opus-5-6')).toBe(8);
    expect(writeOnly('claude-sonnet-5-5')).toBe(4);
    expect(writeOnly('claude-sonnet-5-6')).toBe(4);
    expect(writeOnly('claude-haiku-5-5')).toBeCloseTo(0.2, 9);
    expect(cost('gpt-5.2-codex', tokens(0, 0, M))).toBeCloseTo(0.175, 9);
    expect(estimateCost('anthropic/claude-opus-5-5[1m]', tokens(1)).pricingId).toBe('claude-opus-5-5');
    expect(estimateCost('claude-sonnet-4-20250514', tokens(1)).pricingId).toBe('claude-sonnet-4');
    expect(estimateCost('opus', tokens(1)).pricingId).toBe('claude-opus-5-5');
    // Ids the claude runner reports live (engine/src/acp/fixture.ts) stay priced.
    expect(cost('claude-fable-5', tokens(M, M, M, M))).toBeCloseTo(10 + 50 + 1 + 20, 9);
    expect(estimateCost('claude-opus-4-8', tokens(1)).pricingId).toBe('claude-opus-5');
  });

  test('models Relay does not price stay unpriced at $0, never guessed from a neighbour', () => {
    for (const unknown of [null, '', 'default', 'mystery-model', 'gpt-9', 'gpt-6', 'claude-opus-9', 'toString']) {
      expect(estimateCost(unknown, tokens(M))).toEqual({ costUsd: 0, costSource: 'unknown', pricingId: null });
    }
    expect(COST_SOURCES).toContain<CostSource>(estimateCost('opus', tokens(1)).costSource);
  });
});
