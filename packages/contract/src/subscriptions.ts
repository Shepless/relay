// One configured AI tool or account (a `Subscription`) and the usage windows its provider reports for it (its child
// `QuotaWindow`s), with the pure rules every package shares: which launch commands are safe to run, and how full a
// subscription is for a given model right now. Nothing here imports Node or the DOM.
import type { RunnerKind } from './pipeline';

export const SUBSCRIPTION_STATUSES = ['ready', 'probing', 'updating', 'auth_required', 'error'] as const;
type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export const SUBSCRIPTION_AUTH_PHASES = ['starting', 'waiting', 'verifying', 'succeeded', 'failed', 'cancelled'] as const;
export type SubscriptionAuthPhase = (typeof SUBSCRIPTION_AUTH_PHASES)[number];

/** How a subscription's agents reach Relay's tools: `mcp` registers relay-mcp with the runner, `cli` gives it a `relay-tool` command instead. */
export const TOOL_BRIDGES = ['mcp', 'cli'] as const;
export type ToolBridge = (typeof TOOL_BRIDGES)[number];

/** The ACP config option categories Relay understands; any other category the runner reports is `other`. */
export const ACP_OPTION_CATEGORIES = ['model', 'thought_level', 'mode', 'other'] as const;
type AcpOptionCategory = (typeof ACP_OPTION_CATEGORIES)[number];

/** How a connector is updated: an npm or uvx package, a CLI's own allowlisted self-update, or not by Relay at all. */
export const UPDATE_KINDS = ['npm', 'uvx', 'cli', 'own'] as const;
type UpdateKind = (typeof UPDATE_KINDS)[number];

/** Which provider plugin serves a subscription: a built-in runner's, or `acp` for any other ACP tool. A runner slug. */
type ProviderKey = RunnerKind;

/** How an engine or a probe starts the tool: a program and its arguments, never a shell line. */
export interface LaunchConfig {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

interface SubscriptionAccount {
  readonly label: string | null;
  readonly email: string | null;
  readonly plan: string | null;
}

const PLAN_EXACT: Readonly<Record<string, string>> = {
  max: 'Max',
  claude_max: 'Max',
  pro: 'Pro',
  claude_pro: 'Pro',
  prolite: 'Pro',
  pro_lite: 'Pro',
  proplus: 'Pro+',
  pro_plus: 'Pro+',
  'pro+': 'Pro+',
  plus: 'Plus',
  chatgpt_plus: 'Plus',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
  education: 'Edu',
  free: 'Free',
  api: 'API',
  api_key: 'API',
  console: 'API',
  ultra: 'Ultra',
  individual: 'Pro',
  individual_pro: 'Pro+',
  individual_max: 'Max',
  individual_edu: 'Edu',
};

const PLAN_TOKENS: readonly (readonly [RegExp, string])[] = [
  [/\benterprise\b/, 'Enterprise'],
  [/\bteam\b/, 'Team'],
  [/\bbusiness\b/, 'Business'],
  [/\bultra\b/, 'Ultra'],
  [/\bmax\b/, 'Max'],
  [/\bprolite\b|\bpro\b/, 'Pro'],
  [/\bplus\b/, 'Plus'],
  [/\bedu(?:cation)?\b/, 'Edu'],
  [/\bfree\b/, 'Free'],
  [/\bapi(?:_key)?\b|\bconsole\b/, 'API'],
];

/**
 * A provider's raw plan slug (`claude_max`, `prolite`, `chatgpt_plus`, `api_key`…) as its display tier (`Max`, `Pro`,
 * `Plus`, `API`…), or null when unrecognized. The server stores it normalized; the web normalizes again for accounts
 * recorded raw (a sign-in flow's `subscriptionType`), so the rule lives here once.
 */
export function normalizePlanTier(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const slug = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (Object.hasOwn(PLAN_EXACT, slug)) return PLAN_EXACT[slug]!;
  const spaced = slug.replace(/_/g, ' ');
  const maxMultiplier = /\bmax\s+([1-9]\d*)x\b/.exec(spaced);
  if (maxMultiplier !== null) return `Max ${maxMultiplier[1]}x`;
  return PLAN_TOKENS.find(([pattern]) => pattern.test(spaced))?.[1] ?? null;
}

/** One way of signing in that the tool advertised in its ACP `initialize` answer. */
export interface AcpAuthMethod {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
}

/** Masked metadata for one sealed secret stored in `subscription_secrets`; plaintext never crosses contract boundaries. */
export interface SubscriptionSecretHint {
  readonly envKey: string;
  readonly hint: string;
  readonly updatedAt: number;
}

/** Interactive prompt presented to the owner while an auth flow is in `waiting`. */
export type SubscriptionAuthInteraction =
  | {
      readonly kind: 'browser_code';
      readonly url: string;
      readonly prompt: string;
      readonly inputLabel: string;
      readonly secretInput: boolean;
    }
  | {
      readonly kind: 'device_code';
      readonly url: string;
      readonly code: string;
      readonly prompt: string;
      readonly expiresAt: number | null;
    }
  | {
      readonly kind: 'command';
      readonly command: string;
      readonly prompt: string;
    };

/** Live server-owned state of an interactive sign-in flow for one subscription (in-memory only). */
export interface SubscriptionAuthFlow {
  readonly phase: SubscriptionAuthPhase;
  readonly methodId: string;
  readonly interaction: SubscriptionAuthInteraction | null;
  readonly message: string | null;
  readonly startedAt: number;
  readonly expiresAt: number;
}

interface ProviderAuthMethodSpec {
  readonly id: string;
  readonly label: string;
  readonly description: string;
}

interface ProviderSecretKeySpec {
  readonly envKey: string;
  readonly label: string;
  readonly placeholder: string;
  readonly help: string;
}

interface ProviderAuthSpec {
  readonly methods: readonly ProviderAuthMethodSpec[];
  readonly secretKeys: readonly ProviderSecretKeySpec[];
  readonly allowCustomSecretKeys: boolean;
}

interface SubscriptionAuth {
  readonly signedIn: boolean;
  readonly account: SubscriptionAccount | null;
  /** The terminal command that signs in when the tool cannot sign in over ACP; null when none is known. */
  readonly signInCommand: string | null;
  readonly authMethods: readonly AcpAuthMethod[];
  readonly secretHints?: readonly SubscriptionSecretHint[];
  readonly authFlow?: SubscriptionAuthFlow | null;
}

/** What the tool said it can do in its ACP `initialize` answer; anything it did not say is false. */
export interface AcpCapabilities {
  readonly loadSession: boolean;
  readonly resumeSession: boolean;
  readonly closeSession: boolean;
  readonly images: boolean;
  readonly steer: boolean;
  readonly additionalDirectories: boolean;
}

export interface AcpOptionValue {
  readonly id: string;
  readonly label: string;
}

/** One session config option the tool advertised; an empty `values` list means it takes any value. */
export interface AcpConfigOption {
  readonly id: string;
  readonly category: AcpOptionCategory;
  readonly label: string;
  readonly current: string | null;
  readonly values: readonly AcpOptionValue[];
}

interface VersionNote {
  readonly text: string;
  readonly bad: boolean;
  /** The version an update can be undone to; null when there is nothing to undo. */
  readonly undo: string | null;
}

export interface SubscriptionVersion {
  readonly current: string | null;
  readonly available: string | null;
  readonly packageName: string | null;
  readonly updateKind: UpdateKind;
  /** The version a probe-before-switch update is trying now; null when no update is under way. */
  readonly trying: string | null;
  readonly note: VersionNote | null;
}

/** What a window's `usedValue` / `limitValue` count; a percent-only window is `percent`. */
export const QUOTA_UNITS = ['percent', 'credits', 'requests', 'usd'] as const;
export type QuotaUnit = (typeof QUOTA_UNITS)[number];

/**
 * One usage window a provider reports, such as a 5-hour or weekly limit; `scope` names the models it limits (null: all).
 * A metered window also carries its raw `usedValue` / `limitValue` in `unit`; an `unlimited` one (an org plan with no
 * cap) never counts toward quota decisions, and says why in `note`.
 */
export interface QuotaWindow {
  readonly id: string;
  readonly label: string;
  readonly scope: string | null;
  readonly usedPercent: number;
  readonly resetsAt: number | null;
  readonly status: string | null;
  readonly polledAt: number;
  readonly usedValue?: number | null;
  readonly limitValue?: number | null;
  readonly unit?: QuotaUnit;
  readonly unlimited?: boolean;
  readonly note?: string | null;
}

export interface Subscription {
  readonly id: RunnerKind;
  readonly label: string;
  readonly providerKey: ProviderKey;
  readonly launch: LaunchConfig;
  readonly status: SubscriptionStatus;
  readonly lastError: string | null;
  readonly lastProbedAt: number | null;
  readonly auth: SubscriptionAuth;
  readonly capabilities: AcpCapabilities;
  readonly options: readonly AcpConfigOption[];
  /** Deterministic projection of the `category === 'model'` entry in `options` (`modelsFromOptions`). */
  readonly models: readonly AcpOptionValue[];
  readonly version: SubscriptionVersion;
  readonly quotaWindows: readonly QuotaWindow[];
  /** How its agents reach Relay's tools; left out (as from an older host) it is `mcp`. */
  readonly toolBridge?: ToolBridge;
}

/** A built-in way to add a tool, with whether its program is installed on this host. */
export interface SubscriptionPreset {
  readonly id: string;
  readonly label: string;
  readonly providerKey: ProviderKey;
  readonly description: string;
  readonly launch: LaunchConfig;
  readonly signInCommand: string | null;
  readonly installed: boolean;
}

/** One agent listed by the ACP Registry; `launch` null when it gives no way Relay can start it. */
export interface RegistryAgent {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly website: string | null;
  readonly launch: LaunchConfig | null;
  readonly version: string | null;
  readonly packageName: string | null;
  readonly updateKind: UpdateKind;
}

export const EMPTY_CAPABILITIES: AcpCapabilities = {
  loadSession: false,
  resumeSession: false,
  closeSession: false,
  images: false,
  steer: false,
  additionalDirectories: false,
};

export const DEFAULT_VERSION: SubscriptionVersion = { current: null, available: null, packageName: null, updateKind: 'own', trying: null, note: null };

/** Single source of truth for each provider's interactive sign-in methods and known SecretBox credential env keys. */
export const PROVIDER_AUTH_SPECS: Readonly<Record<string, ProviderAuthSpec>> = {
  claude: {
    methods: [
      { id: 'claudeai', label: 'Claude.ai account', description: 'Sign in with a Claude Pro or Max subscription.' },
      { id: 'console', label: 'Anthropic Console', description: 'Sign in with an Anthropic Console account.' },
      { id: 'sso', label: 'Enterprise SSO', description: 'Sign in through your organization SSO provider.' },
    ],
    secretKeys: [
      {
        envKey: 'CLAUDE_CODE_OAUTH_TOKEN',
        label: '1-Year Setup Token',
        placeholder: 'sk-ant-oat01-…',
        help: 'Generated with `claude setup-token` on a trusted machine.',
      },
      {
        envKey: 'ANTHROPIC_API_KEY',
        label: 'Anthropic API Key',
        placeholder: 'sk-ant-api03-…',
        help: 'An Anthropic Console API key billed per token.',
      },
    ],
    allowCustomSecretKeys: false,
  },
  agy: {
    methods: [
      { id: 'google', label: 'Google account (ACP)', description: 'Sign in with Google via Antigravity ACP login.' },
    ],
    secretKeys: [
      {
        envKey: 'GEMINI_API_KEY',
        label: 'Gemini API Key',
        placeholder: 'AIza…',
        help: 'A Google AI Studio / Gemini API key.',
      },
    ],
    allowCustomSecretKeys: false,
  },
  codex: {
    methods: [
      { id: 'device', label: 'ChatGPT Device Code', description: 'Sign in with a one-time ChatGPT device verification code.' },
    ],
    secretKeys: [
      {
        envKey: 'OPENAI_API_KEY',
        label: 'OpenAI API Key',
        placeholder: 'sk-…',
        help: 'An OpenAI API key synced to Codex via `codex login --with-api-key`.',
      },
    ],
    allowCustomSecretKeys: false,
  },
  copilot: {
    methods: [
      { id: 'device', label: 'GitHub Device Code', description: 'Sign in with a one-time GitHub device verification code.' },
    ],
    secretKeys: [
      {
        envKey: 'COPILOT_GITHUB_TOKEN',
        label: 'Copilot GitHub Token',
        placeholder: 'github_pat_…',
        help: 'A GitHub fine-grained token with the Copilot Requests permission.',
      },
      {
        envKey: 'GH_TOKEN',
        label: 'GitHub Token',
        placeholder: 'ghp_…',
        help: 'A GitHub token used when no Copilot-specific token is set.',
      },
    ],
    allowCustomSecretKeys: false,
  },
  acp: {
    methods: [],
    secretKeys: [],
    allowCustomSecretKeys: true,
  },
};

/** Auth spec for `providerKey`, falling back to the generic `acp` spec for custom tools. */
export function providerAuthSpec(providerKey: string): ProviderAuthSpec {
  return Object.hasOwn(PROVIDER_AUTH_SPECS, providerKey) ? PROVIDER_AUTH_SPECS[providerKey]! : PROVIDER_AUTH_SPECS['acp']!;
}

const ALLOWED_AUTH_HOSTS: Readonly<Record<string, readonly string[]>> = {
  claude: ['claude.ai', 'claude.com', 'anthropic.com'],
  agy: ['accounts.google.com'],
  codex: ['auth.openai.com'],
  copilot: ['github.com'],
};

const HTTPS_AUTH_URL = /^https:\/\/([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)(?:[/?#]\S*)?$/i;

/** Whether `rawUrl` is an HTTPS sign-in URL on an allowlisted host (or subdomain) for `providerKey`. */
export function isAllowedAuthUrl(providerKey: string, rawUrl: string): boolean {
  const allowed = Object.hasOwn(ALLOWED_AUTH_HOSTS, providerKey) ? ALLOWED_AUTH_HOSTS[providerKey]! : [];
  if (allowed.length === 0 || CONTROL_CHARS.test(rawUrl)) return false;
  const match = HTTPS_AUTH_URL.exec(rawUrl);
  if (!match) return false;
  const host = match[1]!.toLowerCase();
  return allowed.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** Environment variables that change how a program loads its code, so a launch config may never set them. */
const BLOCKED_LAUNCH_ENV_KEYS: ReadonlySet<string> = new Set([
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'NODE_OPTIONS', 'PYTHONPATH', 'BASH_ENV', 'ENV', 'IFS',
]);

const MAX_COMMAND = 256;
const MAX_ARGS = 64;
const MAX_ARG = 1024;
const MAX_ENV_KEY = 128;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const SHELL_METACHARS = /[;&|`$<>\\'"()\r\n]/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

function commandProblems(command: string): string[] {
  if (command.trim() === '') return ['needs a command'];
  return [
    ...(command.length > MAX_COMMAND ? [`command is longer than ${MAX_COMMAND} characters`] : []),
    ...(CONTROL_CHARS.test(command) ? ['command has a control character'] : []),
    ...(SHELL_METACHARS.test(command) ? ['command has a shell metacharacter'] : []),
    // a command read as a flag by a wrapper (`taskset`, `nice`, `ionice`) or the spawn would run something else
    ...(command.trimStart().startsWith('-') ? ['command starts with "-"'] : []),
  ];
}

function argProblems(args: readonly string[]): string[] {
  return [
    ...(args.length > MAX_ARGS ? [`more than ${MAX_ARGS} arguments`] : []),
    ...args.flatMap((arg, index) => [
      ...(arg.length > MAX_ARG ? [`argument ${index} is longer than ${MAX_ARG} characters`] : []),
      ...(arg.includes('\0') ? [`argument ${index} has a NUL byte`] : []),
    ]),
  ];
}

/** Why `envKey` may not be stored as a subscription secret or launch env var, or `[]` when it is safe. */
export function subscriptionSecretKeyProblems(envKey: string): string[] {
  if (!ENV_KEY.test(envKey)) return [`environment variable ${JSON.stringify(envKey)} is not a valid name`];
  return [
    ...(envKey.length > MAX_ENV_KEY ? [`environment variable ${envKey} is longer than ${MAX_ENV_KEY} characters`] : []),
    ...(BLOCKED_LAUNCH_ENV_KEYS.has(envKey) || envKey.startsWith('DYLD_') ? [`environment variable ${envKey} may not be set`] : []),
  ];
}

function envProblems(env: Readonly<Record<string, string>>): string[] {
  return Object.keys(env).flatMap(subscriptionSecretKeyProblems);
}

/** Why `launch` is unsafe to start, or `[]` when it is safe: it is run without a shell, but is refused shell syntax all the same. */
export function launchConfigProblems(launch: LaunchConfig): string[] {
  return [...commandProblems(launch.command), ...argProblems(launch.args), ...envProblems(launch.env)];
}

/**
 * Whether a window limits `model`: always when it has no scope or no model is asked about; otherwise when one of the
 * scope's words (split on `&`, `/` or `,`) appears in the model's name, so `Claude & GPT` limits `gpt-5`.
 */
function windowAppliesToModel(window: Pick<QuotaWindow, 'scope'>, model?: string): boolean {
  if (window.scope === null || model === undefined) return true;
  const name = model.toLowerCase();
  return window.scope
    .split(/[&/,]/)
    .map((token) => token.trim().toLowerCase())
    .some((token) => token !== '' && name.includes(token));
}

/** How full a subscription is for `model` now: its fullest applicable window, a reset one counting as empty; null when none applies. */
export function effectiveUsagePercent(windows: readonly QuotaWindow[], now: number, model?: string): number | null {
  const active = windows
    .filter((window) => window.unlimited !== true && windowAppliesToModel(window, model))
    .map((window) => (window.resetsAt !== null && window.resetsAt <= now ? 0 : window.usedPercent));
  return active.length === 0 ? null : Math.max(...active);
}

/** The soonest future reset of an applicable window at or above `threshold` percent; null when none waits on one. */
export function earliestQuotaReset(windows: readonly QuotaWindow[], now: number, model?: string, threshold = 100): number | null {
  const resets = windows
    .filter((window) => window.unlimited !== true && windowAppliesToModel(window, model) && window.usedPercent >= threshold)
    .flatMap((window) => (window.resetsAt !== null && window.resetsAt > now ? [window.resetsAt] : []));
  return resets.length === 0 ? null : Math.min(...resets);
}

/** Whether `scope` names Gemini models and no Claude or GPT ones (Antigravity's only usage Relay counts). */
function geminiOnly(scope: string | null): boolean {
  const name = scope?.toLowerCase() ?? '';
  return name.includes('gemini') && !name.includes('claude') && !name.includes('gpt');
}

/**
 * The windows that count for a subscription of `providerKey`: Antigravity (`agy`) keeps only its Gemini windows, since
 * Relay runs no Claude or GPT model through it; every other provider keeps all of them.
 */
export function quotaWindowsFor<W extends Pick<QuotaWindow, 'scope'>>(providerKey: string, windows: readonly W[]): readonly W[] {
  return providerKey === 'agy' ? windows.filter((window) => geminiOnly(window.scope)) : windows;
}
