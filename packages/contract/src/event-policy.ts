import { INBOX_TYPES, INBOX_WIRE_RULES } from './inbox-policy';
import type { TriggerEventKind } from './rpc/triggers';
import { oneOf, SchemaError, type Infer, type Schema } from './schema';
import { HOLD_CODES, isOwnerHoldCode } from './slice-status';

type Source = 'owner' | 'chat' | 'pipeline' | 'github' | 'release' | 'baseline' | 'preview' | 'auth' | 'worker'
  | 'playbook' | 'abtest' | 'architecture' | 'reminder' | 'pair';
type Context = 'primary' | 'conversation' | 'work' | 'releases' | 'preview' | 'subscriptions' | 'workers'
  | 'workflows' | 'architecture' | 'pairing';
type Summary = 'quick' | 'milestone' | 'batch' | 'playbook' | 'scorecard' | 'audit' | 'reminder';
type Subscriber = 'lead' | 'conversation' | `trigger:${TriggerEventKind}` | 'audit:milestone_completed';

function inbox(type: keyof typeof INBOX_TYPES, wire: string = type, eligibility: 'open' | 'unfolded' | 'unread' = 'open') {
  const rule = INBOX_WIRE_RULES.get(wire)?.find(({ alertKey }) => alertKey === INBOX_TYPES[type].alertKey);
  if (!rule) throw new Error(`Invalid Inbox route ${wire} for ${type}`);
  return Object.freeze({ type, wire, eligibility, ...rule, canDismiss: !rule.blocker, canSnooze: rule.snoozable });
}

interface Options {
  readonly inbox?: ReturnType<typeof inbox>;
  readonly clears?: 'pr' | 'release' | 'baseline' | 'gate';
  readonly summary?: Summary;
  readonly listeners?: readonly Exclude<Subscriber, 'lead'>[];
}

interface Rule {
  readonly source: Source;
  readonly context: Context;
  readonly inbox: ReturnType<typeof inbox> | null;
  readonly clears: NonNullable<Options['clears']> | null;
  readonly summary: Summary | null;
  readonly wakesLead: boolean;
  readonly subscribers: readonly Subscriber[];
}

// Inbox and push are live projections. Only a permitted summary creates a Lead delivery.
function route(source: Source, context: Context, options: Options = {}): Rule {
  const { summary = null, inbox = null, clears = null, listeners = [] } = options;
  const subscribers: readonly Subscriber[] = summary ? ['lead', ...listeners] : listeners;
  return Object.freeze({ source, context, inbox, clears, summary, wakesLead: summary !== null, subscribers: Object.freeze(subscribers) });
}

const owner = route('owner', 'primary');
const work = route('pipeline', 'work');
const prResolved = route('github', 'work', { clears: 'pr' });
const releaseWait = route('release', 'releases', { inbox: inbox('release', 'release', 'unfolded') });
const scorecard = route('abtest', 'workflows', { summary: 'scorecard' });
const unread = inbox('reminder', 'chat', 'unread');

// Scope belongs to the committed fact. Never infer it from the current queue or the chat that started work.
function scoped<T extends string>(schema: Schema<T>, resolve: (scope: T) => Rule) {
  return { schema, resolve: (value: unknown) => resolve(schema.parse(value)) };
}

const catalog = {
  'owner.message': owner,
  'owner.reply': owner,
  'owner.retry': owner,
  'owner.ask_lead': owner,
  'lead.question_open': route('chat', 'conversation', { inbox: inbox('question') }),
  'lead.approval_open': route('chat', 'conversation', { inbox: inbox('approval') }),
  'slice.held': scoped(oneOf(HOLD_CODES), (code) => isOwnerHoldCode(code)
    ? route('pipeline', 'work', { inbox: inbox('held_build', 'slice', 'unfolded') }) : work),
  'slice.completed': scoped(oneOf(['standalone_quick', 'batch', 'milestone']), (scope) =>
    scope === 'standalone_quick' ? route('pipeline', 'work', { summary: 'quick' }) : work),
  'milestone.completed': route('pipeline', 'work', { summary: 'milestone' }),
  'batch.completed': route('pipeline', 'work', { summary: 'batch' }),
  'milestone.landed': work,
  'milestone.target_reached': route('pipeline', 'work', { listeners: ['audit:milestone_completed'] }),
  'pr.checks_failed': route('github', 'work', { inbox: inbox('github_ci') }),
  'pr.review_commented': route('github', 'work', { inbox: inbox('github_review') }),
  'pr.conflicting': route('github', 'work', { inbox: inbox('github_conflict') }),
  'pr.merged': prResolved,
  'pr.closed': prResolved,
  'release.ready': releaseWait,
  'release.held': releaseWait,
  'release.shipped': route('release', 'releases', { clears: 'release', listeners: ['trigger:release_shipped'] }),
  'baseline.failed': route('baseline', 'work', { inbox: inbox('baseline_failed', 'baseline'), listeners: ['trigger:baseline_failed'] }),
  'baseline.passed': route('baseline', 'work', { clears: 'baseline' }),
  'preview.unhealthy': route('preview', 'preview', { inbox: inbox('preview_down'), listeners: ['trigger:preview_unhealthy'] }),
  'auth.expired': route('auth', 'subscriptions', { inbox: inbox('sign_in') }),
  'worker.join_requested': route('worker', 'workers', { inbox: inbox('approval', 'worker_join') }),
  'playbook.gate_waiting': route('playbook', 'workflows', { inbox: inbox('approval', 'playbook', 'unfolded') }),
  'playbook.completed': scoped(oneOf(['lead', 'conversation']), (scope) => scope === 'lead'
    ? route('playbook', 'workflows', { clears: 'gate', summary: 'playbook' })
    : route('playbook', 'workflows', { clears: 'gate', listeners: ['conversation'] })),
  'playbook.failed': scoped(oneOf(['lead', 'conversation']), (scope) => scope === 'lead'
    ? route('playbook', 'workflows', { clears: 'gate', summary: 'playbook', inbox: inbox('failed_run', 'playbook') })
    : route('playbook', 'workflows', { clears: 'gate', listeners: ['conversation'], inbox: inbox('failed_run', 'playbook') })),
  'playbook.stopped': route('playbook', 'workflows', { clears: 'gate' }),
  'abtest.completed': scorecard,
  'abtest.failed': scorecard,
  'abtest.stopped': route('abtest', 'workflows'),
  'architecture.audit_ready': route('architecture', 'architecture', { summary: 'audit' }),
  'architecture.scan_skipped': route('architecture', 'architecture'),
  'reminder.due': scoped(oneOf(['lead', 'conversation']), (scope) => scope === 'lead'
    ? route('reminder', 'primary', { inbox: unread, summary: 'reminder' })
    : route('reminder', 'conversation', { inbox: unread, listeners: ['conversation'] })),
  'pair.replied': route('pair', 'pairing', { inbox: unread }),
} as const;

type DomainEventKind = keyof typeof catalog;
export const DOMAIN_EVENT_KINDS = Object.freeze(Object.keys(catalog) as [DomainEventKind, ...DomainEventKind[]]);
export const domainEventKindSchema = oneOf(DOMAIN_EVENT_KINDS);

type ScopedKind = { [K in DomainEventKind]: (typeof catalog)[K] extends Rule ? never : K }[DomainEventKind];
export type DomainEvent = { readonly kind: Exclude<DomainEventKind, ScopedKind> } | {
  [K in ScopedKind]: { readonly kind: K; readonly scope: Infer<(typeof catalog)[K]['schema']> }
}[ScopedKind];

export function eventPolicy(event: DomainEvent): Rule {
  const policy = catalog[domainEventKindSchema.parse(event.kind)];
  if ('resolve' in policy) return policy.resolve('scope' in event ? event.scope : undefined);
  if ('scope' in event) throw new SchemaError([{ path: '$.scope', message: 'unexpected event scope' }]);
  return policy;
}
