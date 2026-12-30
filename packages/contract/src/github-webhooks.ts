// Pure GitHub webhook rules shared by server, engine, UI and Lead: which events matter and what they point at, the
// public-address check, how GitHub's own delivery record maps to a problem, and the one warning wording.
// No network, no storage, no Node, no DOM.
import { boolean, nullable, number, object, oneOf, string, type Infer } from './schema';

export const GITHUB_WEBHOOK_PATH = '/api/webhooks/github';
export const GITHUB_WEBHOOK_EVENTS = [
  'pull_request', 'pull_request_review', 'pull_request_review_comment', 'issue_comment', 'check_run', 'check_suite', 'status', 'push',
] as const;
export const GITHUB_WEBHOOK_MAX_BYTES = 1_048_576;
export const GITHUB_WEBHOOK_STATES = ['off', 'no_public_url', 'pending', 'registered', 'verified', 'blocked', 'removed'] as const;
export const GITHUB_WEBHOOK_PROBLEMS = [
  'no_admin', 'gh_missing', 'gh_signed_out', 'hook_limit', 'rejected', 'delivery_blocked', 'delivery_unreachable', 'delivery_failed', 'github_error',
] as const;

type GithubWebhookState = (typeof GITHUB_WEBHOOK_STATES)[number];
export type GithubWebhookProblem = (typeof GITHUB_WEBHOOK_PROBLEMS)[number];

// ---------- public address ----------

/** The WHATWG `URL` every runtime provides; this package's `lib` has no DOM or Node typings, so only what is read is declared. */
interface ParsedUrl { readonly origin: string }
declare const URL: new (value: string) => ParsedUrl;

export type PublicUrlResult = { ok: true; value: string } | { ok: false; problem: string };

/**
 * A bare `https://host[:port]` origin: no path, query, fragment or credentials; one trailing slash is dropped. The raw
 * text is checked before `URL` parses it, because parsing quietly resolves `/app/..`, `/%2e` and `\` down to `/`.
 */
export function normalizePublicUrl(input: string): PublicUrlResult {
  const text = input.trim();
  if (!/^https:\/\//i.test(text)) return { ok: false, problem: 'The public address must start with https://.' };
  const rest = text.slice('https://'.length);
  const authority = rest.split(/[/\\?#]/, 1)[0] ?? '';
  if (authority.includes('@')) return { ok: false, problem: 'The public address cannot contain a user name or password.' };
  if (/[?#]/.test(rest)) return { ok: false, problem: 'The public address cannot contain a query or fragment.' };
  if (authority === '') return { ok: false, problem: 'The public address is not a valid web address.' };
  if (rest !== authority && rest !== `${authority}/`) return { ok: false, problem: 'The public address cannot contain a path.' };
  try {
    return { ok: true, value: new URL(`https://${authority}`).origin };
  } catch {
    return { ok: false, problem: 'The public address is not a valid web address.' };
  }
}

export const githubWebhookUrl = (publicUrl: string): string => `${publicUrl}${GITHUB_WEBHOOK_PATH}`;

// ---------- event targeting ----------

export interface GithubWebhookTarget {
  repo: string | null;
  hookId: number | null;
  ping: boolean;
  prNumbers: number[];
  headSha: string | null;
  /** The base branch moved (a merge or a push to the default branch): every open pull request may now conflict. */
  wholeRepo: boolean;
  /** A new pull request may exist that Relay has not seen yet. */
  discover: boolean;
}

type Json = Readonly<Record<string, unknown>>;
const isJson = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Json => (isJson(v) ? v : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const posInt = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null);
const NON_FAILING = new Set(['success', 'neutral', 'skipped']);

function numbersOf(list: unknown): number[] {
  return Array.isArray(list) ? list.map((p) => posInt(obj(p).number)).filter((n): n is number => n !== null) : [];
}

type Base = GithubWebhookTarget;
type Handler = (b: Json, base: Base, viewerLogin?: string | null) => GithubWebhookTarget | null;

const withPull = (b: Json, base: Base): Base | null => {
  const number = posInt(obj(b.pull_request).number);
  return number === null ? null : { ...base, prNumbers: [number] };
};

function pullRequestEvent(b: Json, base: Base, viewerLogin?: string | null): Base | null {
  const pr = obj(b.pull_request);
  const number = posInt(pr.number) ?? posInt(b.number);
  if (number === null) return null;
  const action = str(b.action);
  const author = str(obj(pr.user).login);
  const mine = !viewerLogin || !author || author.toLowerCase() === viewerLogin.toLowerCase();
  return {
    ...base,
    prNumbers: [number],
    headSha: str(obj(pr.head).sha),
    discover: (action === 'opened' || action === 'reopened') && mine,
    wholeRepo: action === 'closed' && pr.merged === true,
  };
}

function issueCommentEvent(b: Json, base: Base): Base | null {
  const issue = obj(b.issue);
  const number = posInt(issue.number);
  return number === null || !isJson(issue.pull_request) ? null : { ...base, prNumbers: [number] };
}

/** A check that finished and did not pass; passing, neutral, skipped and unfinished runs cost a read and tell nothing new. */
function checkRunEvent(b: Json, base: Base): Base | null {
  const run = obj(b.check_run);
  const conclusion = str(run.conclusion);
  if (run.status !== 'completed' || conclusion === null || NON_FAILING.has(conclusion)) return null;
  return { ...base, prNumbers: numbersOf(run.pull_requests), headSha: str(run.head_sha) };
}

function checkSuiteEvent(b: Json, base: Base): Base | null {
  const suite = obj(b.check_suite);
  return suite.status === 'completed' ? { ...base, prNumbers: numbersOf(suite.pull_requests), headSha: str(suite.head_sha) } : null;
}

function statusEvent(b: Json, base: Base): Base | null {
  const sha = str(b.sha);
  return sha === null ? null : { ...base, headSha: sha };
}

/** Only the default branch moving can change other pull requests' conflict state. */
function pushEvent(b: Json, base: Base): Base | null {
  const branch = str(obj(b.repository).default_branch);
  return branch !== null && b.ref === `refs/heads/${branch}` ? { ...base, wholeRepo: true } : null;
}

const HANDLERS: Readonly<Record<string, Handler>> = {
  ping: (_b, base) => ({ ...base, ping: true }),
  pull_request: pullRequestEvent,
  pull_request_review: withPull,
  pull_request_review_comment: withPull,
  issue_comment: issueCommentEvent,
  check_run: checkRunEvent,
  check_suite: checkSuiteEvent,
  status: statusEvent,
  push: pushEvent,
};

/**
 * What a signed GitHub event is about, or null when it should be ignored. `viewerLogin` is the signed-in user: a pull
 * request someone else opens is never discovered (it would not be owned), but an unknown author or viewer still is.
 */
export function githubWebhookTarget(event: string, body: unknown, viewerLogin?: string | null): GithubWebhookTarget | null {
  const handler = Object.hasOwn(HANDLERS, event) ? HANDLERS[event] : undefined;
  if (!handler) return null;
  const b = obj(body);
  const base: Base = {
    repo: str(obj(b.repository).full_name), hookId: posInt(b.hook_id), ping: false, prNumbers: [], headSha: null, wholeRepo: false, discover: false,
  };
  return handler(b, base, viewerLogin);
}

// ---------- GitHub's hook records ----------

export interface GithubHook {
  id: number;
  active: boolean;
  events: string[];
  url: string | null;
  contentType: string | null;
  insecureSsl: boolean;
  lastResponse: { code: number | null; status: string | null; message: string | null } | null;
}

export function parseHook(value: unknown): GithubHook | null {
  const h = obj(value);
  const id = posInt(h.id);
  if (id === null) return null;
  const config = obj(h.config);
  const last = obj(h.last_response);
  const hasLast = isJson(h.last_response) && (typeof last.code === 'number' || str(last.status) !== null || str(last.message) !== null);
  return {
    id,
    active: h.active === true,
    events: Array.isArray(h.events) ? h.events.filter((e): e is string => typeof e === 'string') : [],
    url: str(config.url),
    contentType: str(config.content_type),
    insecureSsl: config.insecure_ssl === '1' || config.insecure_ssl === 1,
    lastResponse: hasLast
      ? { code: typeof last.code === 'number' ? last.code : null, status: str(last.status), message: str(last.message) }
      : null,
  };
}

export function parseHookList(value: unknown): GithubHook[] {
  return Array.isArray(value) ? value.map(parseHook).filter((h): h is GithubHook => h !== null) : [];
}

/** True when GitHub's copy of the hook differs from what Relay wants (address, JSON body, TLS checks, events, on/off). */
export function hookNeedsUpdate(hook: GithubHook, wantUrl: string): boolean {
  const have = new Set(hook.events);
  return (
    !hook.active || hook.url !== wantUrl || hook.contentType !== 'json' || hook.insecureSsl ||
    have.size !== GITHUB_WEBHOOK_EVENTS.length || GITHUB_WEBHOOK_EVENTS.some((e) => !have.has(e))
  );
}

// GitHub's wording when it could not open a connection at all; it may sit in either `status` or `message`.
const CONNECTION_TEXT = /connect|refused|timed? ?out|resolve|unreachable/i;

/**
 * What GitHub's last delivery says about reaching Relay. A reply code wins (GitHub reached something); code 0 or no code
 * with connection wording means nothing answered; no code otherwise (e.g. `unused`) is no evidence either way. An
 * oversized-payload refusal (413) says nothing about the route.
 */
export function deliveryProblem(lastResponse: GithubHook['lastResponse']): GithubWebhookProblem | null {
  if (!lastResponse) return null;
  const { code, status, message } = lastResponse;
  if (code === null) return CONNECTION_TEXT.test(`${status ?? ''} ${message ?? ''}`) ? 'delivery_unreachable' : null;
  if ((code >= 200 && code < 300) || code === 413) return null;
  if ([301, 302, 401, 403].includes(code)) return 'delivery_blocked';
  return code === 0 ? 'delivery_unreachable' : 'delivery_failed';
}

// ---------- status and warning wording ----------

const count = number({ integer: true, min: 0 });

export const webhookStatus = object({
  repo: nullable(string()),
  state: oneOf(GITHUB_WEBHOOK_STATES),
  instant: boolean(),
  problem: nullable(oneOf(GITHUB_WEBHOOK_PROBLEMS)),
  detail: nullable(string()),
  webhookUrl: nullable(string()),
  bypassPath: string(),
  hookId: nullable(count),
  lastDeliveryAt: nullable(count),
  lastSyncAt: nullable(count),
  lastResponseCode: nullable(count),
  sharedProjects: count,
});
export type WebhookStatus = Infer<typeof webhookStatus>;

export interface GithubWebhookNotice { tone: 'attention' | 'destructive'; title: string; description: string }

const PROBLEM_NOTICE: Record<GithubWebhookProblem, GithubWebhookNotice> = {
  no_admin: { tone: 'attention', title: 'Instant alerts need admin access', description: 'Your GitHub sign-in cannot manage webhooks on this repository, so alerts arrive within a few minutes instead.' },
  gh_missing: { tone: 'attention', title: 'GitHub CLI not found', description: 'Install the GitHub command line tool on this computer to turn on instant alerts. Alerts arrive within a few minutes meanwhile.' },
  gh_signed_out: { tone: 'attention', title: 'GitHub is signed out', description: 'Sign in to GitHub on this computer to turn on instant alerts. Alerts arrive within a few minutes meanwhile.' },
  hook_limit: { tone: 'attention', title: 'Too many webhooks on this repository', description: 'GitHub allows 20 webhooks per repository. Remove one you no longer need, then check again.' },
  rejected: { tone: 'attention', title: 'GitHub rejected the webhook', description: 'GitHub refused the webhook settings. Check the public address, then check again.' },
  delivery_blocked: { tone: 'destructive', title: 'Blocked by sign-in', description: `GitHub's messages are stopped before they reach Relay. Add a Cloudflare Access Bypass rule for ${GITHUB_WEBHOOK_PATH}, then check again.` },
  delivery_unreachable: { tone: 'destructive', title: 'GitHub cannot reach Relay', description: 'Check that the public address is correct and reachable from the internet, then check again.' },
  delivery_failed: { tone: 'destructive', title: 'Relay refused GitHub\'s message', description: 'GitHub reached the public address but got an error back. Check that it points at this Relay, then check again.' },
  github_error: { tone: 'attention', title: 'GitHub is not answering', description: 'GitHub returned an error while setting up instant alerts. Relay will try again shortly.' },
};

const STATE_NOTICE: Partial<Record<GithubWebhookState, GithubWebhookNotice>> = {
  no_public_url: { tone: 'attention', title: 'Add a public address', description: 'Instant alerts need an https address that GitHub can reach. Alerts arrive within a few minutes until then.' },
  pending: { tone: 'attention', title: 'Setting up instant alerts', description: 'Relay is registering the webhook with GitHub.' },
  registered: { tone: 'attention', title: 'Waiting for GitHub', description: 'The webhook exists. Waiting for GitHub\'s first message to confirm it reaches Relay.' },
  blocked: { tone: 'attention', title: 'Instant alerts are unavailable', description: 'Alerts arrive within a few minutes instead.' },
  removed: { tone: 'attention', title: 'Instant alerts are removed', description: 'The webhook was removed. Alerts arrive within a few minutes instead. Register again to turn them back on.' },
};

/** The one place warning wording lives. Null when nothing is wrong or the feature is off; polling is never offered as a choice. */
export function githubWebhookNotice(status: Pick<WebhookStatus, 'state' | 'problem'>): GithubWebhookNotice | null {
  if (status.state === 'off' || status.state === 'verified') return null;
  if (status.problem) return PROBLEM_NOTICE[status.problem];
  return STATE_NOTICE[status.state] ?? null;
}
