// Pure readers of what a tool says about its own usage: the `/usage` text Claude Code and Antigravity print, and the
// rate-limit events Codex writes to its session files, and what `codex app-server` answers. No model call is ever needed to produce either.
import { quotaWindowsFor, type QuotaUnit } from '@relay-v3/contract';
import { asObject, type Json } from './json';
import type { UsageReadResult } from './types';

type Window = UsageReadResult['windows'][number];
type SubscriptionAccount = NonNullable<UsageReadResult['account']>;

const nonEmptyText = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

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
  individual_edu: 'EDU',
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

/** Normalizes a provider's raw plan slug to a human-readable tier label, or null when unrecognized. */
export function normalizePlanTier(raw: unknown): string | null {
  const text = nonEmptyText(raw);
  if (text === null) return null;
  const slug = text.toLowerCase().replace(/[\s-]+/g, '_');
  if (Object.hasOwn(PLAN_EXACT, slug)) return PLAN_EXACT[slug]!;
  const spaced = slug.replace(/_/g, ' ');
  return PLAN_TOKENS.find(([pattern]) => pattern.test(spaced))?.[1] ?? null;
}

const buildAccount = (label: string | null, email: string | null, plan: string | null): SubscriptionAccount | null =>
  label === null && email === null && plan === null ? null : { label, email, plan };

const isApiKeyAuthMethod = (method: unknown): boolean => method === 'api_key' || method === 'console';

function claudeStatusFields(statusJson: unknown): { loggedOut: boolean; label: string | null; email: string | null; plan: string | null } {
  const status = asObject(statusJson);
  if (!status) return { loggedOut: false, label: null, email: null, plan: null };
  if (status['loggedIn'] === false) return { loggedOut: true, label: null, email: null, plan: null };
  const plan = normalizePlanTier(status['subscriptionType']) ?? (isApiKeyAuthMethod(status['authMethod']) ? 'API' : null);
  return {
    loggedOut: false,
    label: nonEmptyText(status['orgName']) ?? nonEmptyText(status['displayName']),
    email: nonEmptyText(status['email']),
    plan,
  };
}

function claudeOauthFields(configJson: unknown): { label: string | null; email: string | null; plan: string | null } {
  const oauth = asObject(asObject(configJson)?.['oauthAccount']);
  if (!oauth) return { label: null, email: null, plan: null };
  return {
    label: nonEmptyText(oauth['organizationName']) ?? nonEmptyText(oauth['displayName']),
    email: nonEmptyText(oauth['emailAddress']) ?? nonEmptyText(oauth['email']),
    plan: normalizePlanTier(oauth['subscriptionType'] ?? oauth['plan'] ?? oauth['planType']),
  };
}

/** Extracts Claude account/plan metadata from `claude auth status` JSON, `~/.claude.json` `oauthAccount`, and API-key env fallback. */
export function parseClaudeAccount(
  statusJson: unknown,
  configJson?: unknown,
  env?: Readonly<Record<string, string>>,
): SubscriptionAccount | null {
  const status = claudeStatusFields(statusJson);
  const apiFallback = nonEmptyText(env?.['ANTHROPIC_API_KEY']) !== null && nonEmptyText(env?.['CLAUDE_CODE_OAUTH_TOKEN']) === null;
  if (status.loggedOut) return apiFallback ? { label: null, email: null, plan: 'API' } : null;
  const oauth = claudeOauthFields(configJson);
  const plan = status.plan ?? oauth.plan ?? (apiFallback ? 'API' : null);
  return buildAccount(status.label ?? oauth.label, status.email ?? oauth.email, plan);
}

/** Decodes the JSON payload of a local JWT without signature verification; null on any malformed input. */
function decodeJwtPayload(token: unknown): Json | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    return asObject(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')));
  } catch {
    return null;
  }
}

function rateLimitsPlan(result: unknown): string | null {
  const root = asObject(result);
  const direct = normalizePlanTier(asObject(root?.['rateLimits'])?.['planType']);
  if (direct !== null) return direct;
  const byId = asObject(root?.['rateLimitsByLimitId']);
  if (!byId) return null;
  for (const bucket of Object.values(byId)) {
    const plan = normalizePlanTier(asObject(bucket)?.['planType']);
    if (plan !== null) return plan;
  }
  return null;
}

function codexApiKeyConfigured(acct: Json | null, auth: Json | null, env?: Readonly<Record<string, string>>): boolean {
  return (
    acct?.['type'] === 'apiKey' ||
    auth?.['auth_mode'] === 'apikey' ||
    (nonEmptyText(auth?.['OPENAI_API_KEY']) !== null && asObject(auth?.['tokens']) === null) ||
    nonEmptyText(env?.['OPENAI_API_KEY']) !== null
  );
}

const firstText = (...values: readonly unknown[]): string | null => values.map(nonEmptyText).find((value) => value !== null) ?? null;

function codexAccountFields(accountResult: unknown): { acct: Json | null; label: string | null; email: string | null; plan: string | null } {
  const acctRoot = asObject(accountResult);
  const acct = asObject(acctRoot?.['account']) ?? acctRoot;
  if (!acct) return { acct: null, label: null, email: null, plan: null };
  return {
    acct,
    label: firstText(acct['name'], acct['organizationName']),
    email: nonEmptyText(acct['email']),
    plan: normalizePlanTier(acct['planType'] ?? acct['plan']),
  };
}

function codexAuthClaims(authJson: unknown): { auth: Json | null; label: string | null; email: string | null; plan: string | null } {
  const auth = asObject(authJson);
  const claims = decodeJwtPayload(asObject(auth?.['tokens'])?.['id_token']);
  const openaiAuth = asObject(claims?.['https://api.openai.com/auth']);
  return {
    auth,
    label: nonEmptyText(claims?.['name']),
    email: nonEmptyText(claims?.['email']),
    plan: normalizePlanTier(openaiAuth?.['chatgpt_plan_type'] ?? claims?.['chatgpt_plan_type']),
  };
}

/** Extracts Codex account/plan metadata from `account/rateLimits/read`, `account/read`, `CODEX_HOME/auth.json` JWT claims, and API-key fallback. */
export function parseCodexAccount(
  rateLimitsResult: unknown,
  accountResult?: unknown,
  authJson?: unknown,
  env?: Readonly<Record<string, string>>,
): SubscriptionAccount | null {
  const live = codexAccountFields(accountResult);
  const stored = codexAuthClaims(authJson);
  const fallbackPlan = codexApiKeyConfigured(live.acct, stored.auth, env) ? 'API' : null;
  const plan = rateLimitsPlan(rateLimitsResult) ?? live.plan ?? stored.plan ?? fallbackPlan;
  return buildAccount(live.label ?? stored.label, live.email ?? stored.email, plan);
}

const AGY_PLAN_LINE = /^(?:current\s+)?(?:plan|tier|subscription)\s*(?::|\t|\s{2,})\s*(.+)$/i;
const AGY_EMAIL_LINE = /^(?:account|email|user)\s*(?::|\t|\s{2,})\s*(\S+@\S+)$/i;
const AGY_SIGNED_IN_AS = /\bsigned\s+in\s+as\s+(\S+@\S+)/i;

/** Extracts optional plan/tier/account metadata from `agy -p /usage` text or `GEMINI_API_KEY` env fallback. */
export function parseAntigravityAccount(text: string, env?: Readonly<Record<string, string>>): SubscriptionAccount | null {
  let plan: string | null = null;
  let email: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    const planMatch = AGY_PLAN_LINE.exec(line);
    if (planMatch && plan === null) plan = normalizePlanTier(planMatch[1]);
    const emailMatch = AGY_EMAIL_LINE.exec(line) ?? AGY_SIGNED_IN_AS.exec(line);
    if (emailMatch && email === null) email = nonEmptyText(emailMatch[1]);
  }
  if (plan === null && nonEmptyText(env?.['GEMINI_API_KEY']) !== null) plan = 'API';
  return buildAccount(null, email, plan);
}

const PERCENT_USED = /(\d+(?:\.\d+)?)\s*%\s*used/i;
const RESETS = /^resets?\b/i;
/** `**Weekly · all models** — **71%** · Resets Dec 11, 5:00 PM UTC` */
const BOLD_WINDOW = /^\*\*(.+?)\*\*\s*[—–-]\s*\*\*(\d+(?:\.\d+)?)%\*\*(?:\s*·\s*(resets?\b.*))?$/i;
/** `Current week (all models): 63% used · resets Nov 20 at 4:59pm (Europe/London)` */
const INLINE_WINDOW = /^(current [^:]+):\s*(\d+(?:\.\d+)?)%\s*used(?:\s*·\s*(resets?\b.*))?$/i;
/** `Dec 11, 5:00 PM UTC`, `Nov 20 at 4:59pm (Europe/London)`, `3pm (Europe/London)`: an optional date, a time, a zone. */
const RESET_TIME = /^(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(?([^()]+?)\)?$/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_MS = 86_400_000;

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'usage';

/** The models a heading limits, `Current week (Opus)` or `Weekly · Fable`; null for all models. */
function scopeOf(heading: string): string | null {
  const scope = (/\(([^)]+)\)\s*$/.exec(heading) ?? /·\s*([^·]+)$/.exec(heading))?.[1]?.trim() ?? null;
  return scope === null || /^all\b/i.test(scope) ? null : scope;
}

/** `base`, else `base-2`, `base-3`…: an id no window in `windows` has, so two headings never share one. */
function freeId(base: string, windows: readonly Window[]): string {
  let id = base;
  for (let n = 2; windows.some((window) => window.id === id); n += 1) id = `${base}-${n}`;
  return id;
}

/** Minutes `zone` (`UTC`, `GMT+7`, `UTC-05:30` or an IANA name) is ahead of UTC at `at`; null when it is not a zone. */
function zoneOffset(zone: string, at: number): number | null {
  const fixed = /^(?:utc|gmt|z)(?:([+-])(\d{1,2})(?::?(\d{2}))?)?$/i.exec(zone.trim());
  if (fixed) return fixed[1] === undefined ? 0 : (fixed[1] === '-' ? -1 : 1) * (Number(fixed[2]) * 60 + Number(fixed[3] ?? 0));
  try {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: zone.trim(), timeZoneName: 'longOffset' }).formatToParts(at).find((part) => part.type === 'timeZoneName')?.value;
    return name === undefined ? null : zoneOffset(name, at);
  } catch {
    return null; // not an IANA zone Node knows
  }
}

/** The epoch ms of `hour:minute` in a zone `offset` minutes ahead of UTC, on `month`/`day` (else today), next after `now`. */
function nextMoment(month: number | null, day: number, hour: number, minute: number, offset: number, now: number): number {
  const local = new Date(now + offset * 60_000);
  const year = local.getUTCFullYear();
  const at = (inYear: number, dayShift = 0): number =>
    Date.UTC(inYear, month ?? local.getUTCMonth(), (month === null ? local.getUTCDate() : day) + dayShift, hour, minute) - offset * 60_000;
  if (month === null) return at(year) > now ? at(year) : at(year, 1);
  // a reset is in the future: a date that looks past belongs to next year
  return at(year) < now - DAY_MS ? at(year + 1) : at(year);
}

/**
 * The moment a `Resets …` phrase names, in epoch ms: the next such moment after `now`, since Claude writes no year
 * (and no date at all for a reset later today). Null when it names no zone, as a wall-clock time alone is no moment.
 */
function parseReset(phrase: string, now: number): number | null {
  const match = RESET_TIME.exec(phrase.replace(RESETS, '').trim());
  if (!match) return null;
  const [, monthName, day, hour, minute = '0', half, zone] = match;
  const offset = zoneOffset(zone!, now);
  const month = monthName === undefined ? null : MONTHS.indexOf(monthName.toLowerCase());
  if (offset === null || month === -1 || Number(hour) < 1 || Number(hour) > 12 || Number(minute) > 59) return null;
  const hour24 = (Number(hour) % 12) + (half!.toLowerCase() === 'pm' ? 12 : 0);
  const guess = nextMoment(month, Number(day), hour24, Number(minute), offset, now);
  // the zone's offset at the reset itself, which a daylight-saving change between now and then moves
  const offsetThen = zoneOffset(zone!, guess) ?? offset;
  return offsetThen === offset ? guess : nextMoment(month, Number(day), hour24, Number(minute), offsetThen, now);
}

/** A one-line window, bold or `Current …:`, as its label, percent used and reset phrase; null for any other line. */
function inlineWindow(line: string): [label: string, usedPercent: number, reset: string | null] | null {
  const match = BOLD_WINDOW.exec(line) ?? INLINE_WINDOW.exec(line);
  return match ? [match[1]!.replace(/\\(.)/g, '$1').trim(), Number(match[2]), match[3]?.trim() ?? null] : null;
}

/** A line that only draws the meter (`███▌`) or is blank says nothing of its own. */
const isHeading = (line: string): boolean => /[A-Za-z]/.test(line) && !PERCENT_USED.test(line) && !RESETS.test(line);

/**
 * The windows Claude Code's `/usage` answer lists, in any of the shapes it has printed: one line each
 * (`**Weekly · Fable** — **84%** · Resets …` or `Current week (Opus): 63% used · resets …`), or a heading, a `N% used`
 * line and an optional `Resets …` line. The reset phrase is kept as the window's status and read as a time when it can be.
 */
export function parseClaudeUsage(text: string, now: number): Window[] {
  const windows: Window[] = [];
  const add = (label: string, usedPercent: number, reset: string | null): void => {
    windows.push({ id: freeId(slug(label), windows), label, scope: scopeOf(label), usedPercent, resetsAt: reset === null ? null : parseReset(reset, now), status: reset });
  };
  let heading: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[█▉▊▋▌▍▎▏░▒▓]/g, '').trim();
    const inline = inlineWindow(line);
    const used = PERCENT_USED.exec(line);
    const last = windows.at(-1);
    if (inline) {
      add(...inline);
      heading = null;
    } else if (used && heading !== null) {
      add(heading, Number(used[1]), null);
      heading = null;
    } else if (RESETS.test(line) && last && last.status === null && heading === null) {
      windows[windows.length - 1] = { ...last, resetsAt: parseReset(line, now), status: line };
    } else if (isHeading(line)) {
      heading = line.replace(/\*\*/g, '').trim();
    }
  }
  return windows;
}

/** `Gemini Models` → `Gemini`, `Claude and GPT models` → `Claude & GPT`. */
const groupScope = (group: string): string => group.replace(/\s+models?$/i, '').replace(/\s+and\s+/i, ' & ').trim();

/** `Weekly Limit Remaining` → `Weekly limit`, `Five Hour Limit Remaining` → `5-hour limit`. */
function agyLimitLabel(limit: string): string {
  const plain = limit.replace(/\s*remaining$/i, '').trim().toLowerCase();
  const named = plain.replace(/^five[\s-]hour\b/, '5-hour');
  return named.charAt(0).toUpperCase() + named.slice(1);
}

/** `2026-12-11 17:00 UTC` or ISO → epoch ms; null when unreadable or at/before the epoch (Antigravity's "no reset set"). */
function agyReset(text: string | undefined): number | null {
  const iso = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(?:z|utc)?$/i.exec(text?.trim() ?? '');
  const at = iso ? Date.parse(`${iso[1]}T${iso[2]}Z`) : NaN;
  return Number.isFinite(at) && at > 0 ? at : null;
}

/**
 * The windows `agy -p /usage` prints: rows of model group, limit, percentage and reset, its columns split by tabs or
 * aligned with two or more spaces. A `… Remaining` limit gives what is left, so what is used is the rest of 100. Only the
 * Gemini rows are kept: Relay runs no Claude or GPT model through Antigravity.
 */
export function parseAntigravityUsage(text: string): readonly Window[] {
  const windows: Window[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [group, limit, percent, reset] = line.trim().split(/\s*\t\s*|\s{2,}/).map((cell) => cell.trim());
    const value = /^(\d+(?:\.\d+)?)%$/.exec(percent ?? '');
    if (!value || !group || !limit) continue;
    const scope = groupScope(group);
    const label = `${scope} · ${agyLimitLabel(limit)}`;
    const shown = Number(value[1]);
    const usedPercent = /remaining$/i.test(limit) ? Math.max(0, Math.round((100 - shown) * 10) / 10) : shown;
    windows.push({ id: freeId(slug(label), windows), label, scope, usedPercent, resetsAt: agyReset(reset), status: null });
  }
  return quotaWindowsFor('agy', windows);
}

const asNumber = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** Epoch ms of a Codex reset time: `codex app-server` counts Unix seconds, though a value this large can only be ms already. */
const codexMoment = (value: number): number => (value >= 1e11 ? value : value * 1000);

/** The first of `keys` that `entry` holds as a number: Codex session files write snake_case fields, `codex app-server` camelCase ones. */
const numberOf = (entry: Json, ...keys: string[]): number | null => keys.map((key) => asNumber(entry[key])).find((value) => value !== null) ?? null;

/** One Codex rate-limit entry (`primary` or `secondary`) as a window; its reset is absolute or counted from `at` (when known). */
function codexWindow(key: string, entry: Json | null, at: number | null): Window[] {
  const used = entry && numberOf(entry, 'used_percent', 'usedPercent');
  if (!entry || used === null || used === undefined) return [];
  const minutes = numberOf(entry, 'window_minutes', 'windowDurationMins');
  const resetsAtAbsolute = numberOf(entry, 'resets_at', 'resetsAt');
  const resetsIn = numberOf(entry, 'resets_in_seconds');
  const resetsAt = resetsAtAbsolute !== null ? codexMoment(resetsAtAbsolute) : resetsIn !== null && at !== null ? at + resetsIn * 1000 : null;
  const label = minutes === null ? key : minutes % 1440 === 0 ? `${minutes / 1440}-day limit` : `${Math.round(minutes / 60)}-hour limit`;
  return [{ id: key, label, scope: null, usedPercent: used, resetsAt, status: null }];
}

/** The limit id of Codex's own default quota: the one every model shares, so it limits no model in particular. */
const CODEX_DEFAULT_LIMIT = 'codex';

/** The model scope of an app-server bucket: its name (else its id), or null for the default quota. */
function codexBucketScope(limitId: string, bucket: Json): string | null {
  if (limitId === CODEX_DEFAULT_LIMIT) return null;
  return typeof bucket['limitName'] === 'string' && bucket['limitName'] !== '' ? bucket['limitName'] : limitId;
}

/**
 * The windows `codex app-server`'s `account/rateLimits/read` answers: one per `primary`/`secondary` of each bucket of
 * `rateLimitsByLimitId` (else of `rateLimits`). A named bucket (a model's own limit) scopes its windows to its name.
 */
export function parseCodexAppServerRateLimits(result: unknown): Window[] {
  const root = asObject(result);
  const byId = asObject(root?.['rateLimitsByLimitId']);
  const buckets = byId !== null && Object.keys(byId).length > 0 ? Object.entries(byId) : [[CODEX_DEFAULT_LIMIT, root?.['rateLimits']] as const];
  const windows: Window[] = [];
  for (const [limitId, value] of buckets) {
    const bucket = asObject(value);
    if (bucket === null) continue;
    const scope = codexBucketScope(limitId, bucket);
    for (const key of ['primary', 'secondary']) {
      for (const window of codexWindow(key, asObject(bucket[key]), null)) {
        const id = freeId(scope === null ? key : `${slug(scope)}-${key}`, windows);
        windows.push(scope === null ? { ...window, id } : { ...window, id, label: `${scope} · ${window.label}`, scope });
      }
    }
  }
  return windows;
}

/** The windows of the last `token_count` event with `rate_limits` in a Codex session file's JSON lines; [] when none. */
export function parseCodexRateLimits(jsonl: string): Window[] {
  const lines = jsonl.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (!line.includes('rate_limits')) continue;
    let event: Json | null;
    try {
      event = asObject(JSON.parse(line));
    } catch {
      continue;
    }
    const limits = asObject(asObject(event?.['payload'])?.['rate_limits']);
    if (!limits) continue;
    const parsed = Date.parse(String(event?.['timestamp'] ?? ''));
    const at = Number.isFinite(parsed) ? parsed : null;
    return [...codexWindow('primary', asObject(limits['primary']), at), ...codexWindow('secondary', asObject(limits['secondary']), at)];
  }
  return [];
}

const COPILOT_PLANS: Readonly<Record<string, string>> = {
  individual: 'Pro', individual_pro: 'Pro+', individual_max: 'Max', individual_edu: 'EDU', business: 'Business', enterprise: 'Enterprise',
};

/** The plan tier of a `copilot_internal/user` answer; the Free SKU is checked first because a Free account reports `copilot_plan: "individual"`. */
function parseCopilotPlan(user: Json): string | null {
  if (user['access_type_sku'] === 'free_limited_copilot') return 'Free';
  const plan = user['copilot_plan'];
  return typeof plan === 'string' ? (COPILOT_PLANS[plan] ?? null) : null;
}

/** What the card says about the account beside a window: plan and organization, and a disabled MCP policy. */
function copilotAccountNote(user: Json): string[] {
  const plan = parseCopilotPlan(user);
  const orgs = Array.isArray(user['organization_login_list']) ? user['organization_login_list'].filter((org): org is string => typeof org === 'string') : [];
  return [
    ...(plan === null ? [] : [orgs.length === 0 ? plan : `${plan} (${orgs.join(', ')})`]),
    ...(user['is_mcp_enabled'] === false ? ['MCP disabled by your organization'] : []),
  ];
}

/** What a Copilot window says when its plan permits paid use past the allowance; `exhausted()` in the subscription service reads it back. */
export const OVERAGE_NOTE = 'Additional paid usage allowed';

/** A Copilot window; a capped one carries its percent, an uncapped one never limits anything. */
function copilotWindow(id: string, unit: QuotaUnit, label: string, used: number, limit: number | null, resetsAt: number | null, notes: readonly string[]): Window {
  return {
    id, label, scope: null, usedPercent: limit === null ? 0 : Math.min(100, (used / limit) * 100), resetsAt, status: null,
    usedValue: used, limitValue: limit, unit, unlimited: limit === null, note: notes.length === 0 ? null : notes.join(' · '),
  };
}

/** The window of an org pool with no per-seat budget: `credits_used` has no denominator, and a spent pool blocks the seat. */
function copilotPooledWindow(base: Window, snapshot: Json): Window[] {
  if (snapshot['has_quota'] === false) {
    return [{ ...base, usedPercent: 100, unlimited: false, status: 'exhausted', note: ['Your organization has used up its Copilot credits', base.note].filter(Boolean).join(' · ') }];
  }
  return asNumber(snapshot['credits_used']) === null ? [] : [{ ...base, note: [base.note, 'No monthly limit set by your organization'].filter(Boolean).join(' · ') }];
}

const copilotReset = (user: Json): number | null => {
  const parsed = Date.parse(String(user['quota_reset_date_utc'] ?? user['quota_reset_date'] ?? ''));
  return Number.isFinite(parsed) ? parsed : null;
};

/** The window of a seat with its own budget: `entitlement - quota_remaining` of `entitlement`; a zero entitlement is no quota. */
function copilotCappedWindow(base: Window, snapshot: Json): Window[] {
  const entitlement = asNumber(snapshot['entitlement']);
  const remaining = asNumber(snapshot['quota_remaining']) ?? asNumber(snapshot['remaining']);
  if (entitlement === null || entitlement <= 0 || remaining === null) return [];
  const used = Math.max(0, entitlement - remaining);
  return [{ ...base, usedPercent: Math.min(100, (used / entitlement) * 100), usedValue: used, limitValue: entitlement, unlimited: false }];
}

/** Extracts GitHub Copilot account metadata (`label`: login, `plan`: normalized tier) from `copilot_internal/user`. */
export function parseCopilotAccount(body: unknown): SubscriptionAccount | null {
  const user = asObject(body);
  if (!user) return null;
  return buildAccount(nonEmptyText(user['login']), null, parseCopilotPlan(user));
}

/**
 * The window of GitHub's `copilot_internal/user` answer, mirroring the way GitHub's own client reads it: the unit follows
 * `token_based_billing`; a pooled seat shows `credits_used`, a capped one `entitlement - quota_remaining`; a Free
 * account's allowance is its `chat` snapshot. `quota_reset_date_utc` is the reset.
 */
export function parseCopilotUserUsage(body: unknown): Window[] {
  const user = asObject(body);
  if (!user) return [];
  const key = user['access_type_sku'] === 'free_limited_copilot' ? 'chat' : 'premium_interactions';
  const snapshot = asObject(asObject(user['quota_snapshots'])?.[key]);
  if (!snapshot) return [];
  const credits = user['token_based_billing'] === true || snapshot['token_based_billing'] === true;
  const notes = [...copilotAccountNote(user), ...(snapshot['overage_permitted'] === true ? [OVERAGE_NOTE] : [])];
  const base = copilotWindow(
    slug(key), credits ? 'credits' : 'requests', credits ? 'AI Credits' : 'Premium requests',
    asNumber(snapshot['credits_used']) ?? 0, null, copilotReset(user), notes,
  );
  return snapshot['unlimited'] === true ? copilotPooledWindow(base, snapshot) : copilotCappedWindow(base, snapshot);
}
