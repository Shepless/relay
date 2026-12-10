import { effectiveUsagePercent, quotaWindowsFor, type AcpCapabilities, type QuotaWindow, type Subscription } from '@relay-v3/contract';
import { KeyRound, Pencil, RefreshCw, Search, Trash2, Undo2, ArrowUpCircle, Play } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Badge, type BadgeVariant } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { cn } from '../ui/cn';
import { ProviderLogo } from './ProviderLogo';
import { UsageMeter } from './UsageMeter';

/** What a card asks the screen to do with its subscription. */
export type SubscriptionAction =
  | { readonly op: 'probe' }
  | { readonly op: 'refreshUsage' }
  | { readonly op: 'carryOn' }
  | { readonly op: 'update'; readonly targetVersion: string }
  | { readonly op: 'signIn'; readonly methodId?: string }
  | { readonly op: 'edit' }
  | { readonly op: 'remove' };

interface SubscriptionCardProps {
  readonly subscription: Subscription;
  /** A call this card made is still under way, so its actions wait. */
  readonly busy: boolean;
  /** What its last sign-in or call said, such as the terminal command that signs it in; null when nothing. */
  readonly notice: string | null;
  readonly onAction: (action: SubscriptionAction) => void;
}

const STATUS: Readonly<Record<Subscription['status'], { readonly label: string; readonly variant: BadgeVariant }>> = {
  ready: { label: 'Ready', variant: 'success' },
  probing: { label: 'Probing', variant: 'info' },
  updating: { label: 'Updating', variant: 'info' },
  auth_required: { label: 'Sign-in needed', variant: 'warning' },
  error: { label: 'Error', variant: 'destructive' },
};

const CAPABILITIES: Readonly<Record<keyof AcpCapabilities, string>> = {
  loadSession: 'Load session',
  resumeSession: 'Resume',
  closeSession: 'Close session',
  images: 'Images',
  steer: 'Steer',
  additionalDirectories: 'Extra folders',
};

/** One configured AI tool: its state, sign-in, usage windows, what it can do and offers, its connector version, and its actions. */
export function SubscriptionCard({ subscription, busy, notice, onAction }: SubscriptionCardProps) {
  const status = STATUS[subscription.status];
  return (
    <Card aria-label={subscription.label} className="min-w-0 gap-3 py-4">
      <div className="flex min-w-0 flex-wrap items-center gap-2 px-4">
        <ProviderLogo provider={subscription.providerKey} className="size-5" />
        <h2 className="min-w-0 flex-1 truncate font-semibold">{subscription.label}</h2>
        <Badge variant={status.variant}>{status.label}</Badge>
      </div>
      <div className="flex min-w-0 flex-col gap-3 px-4 text-sm">
        <AccountLine subscription={subscription} busy={busy} onAction={onAction} />
        {subscription.lastError !== null && <p className="break-words text-xs text-destructive">{subscription.lastError}</p>}
        {notice !== null && <p role="status" className="break-words rounded-md bg-muted/60 px-2 py-1 text-xs">{notice}</p>}
        <QuotaWindows windows={quotaWindowsFor(subscription.providerKey, subscription.quotaWindows)} busy={busy} onCarryOn={() => onAction({ op: 'carryOn' })} />
        <CapabilityChips capabilities={subscription.capabilities} />
        <ModelList subscription={subscription} />
        <VersionLine version={subscription.version} busy={busy} onAction={onAction} />
      </div>
      <CardFooter busy={busy} onAction={onAction} />
    </Card>
  );
}

function AccountLine({ subscription, busy, onAction }: Pick<SubscriptionCardProps, 'subscription' | 'busy' | 'onAction'>) {
  const { auth } = subscription;
  const account = [auth.account?.label, auth.account?.email, auth.account?.plan].filter((part): part is string => typeof part === 'string' && part !== '');
  if (auth.signedIn) {
    return <p className="truncate text-xs text-muted-foreground">{[subscription.id, ...account].join(' · ')}</p>;
  }
  const methods = auth.authMethods.length > 1 ? auth.authMethods : [null];
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="min-w-0 flex-1 text-xs text-muted-foreground">{subscription.id} · Not signed in</span>
      {methods.map((method) => (
        <Button key={method?.id ?? 'sign-in'} size="sm" disabled={busy} onClick={() => onAction(method === null ? { op: 'signIn' } : { op: 'signIn', methodId: method.id })}>
          <KeyRound /> {method === null ? 'Sign in' : `Sign in with ${method.name}`}
        </Button>
      ))}
    </div>
  );
}

const resetText = (resetsAt: number): string => `resets ${new Date(resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;

/** When a window resets: its time while still ahead, else what the tool said about it; null when neither. */
const resetNote = (window: QuotaWindow, now: number): string | null => (window.resetsAt !== null && window.resetsAt > now ? resetText(window.resetsAt) : window.status);

/** Each usage window as the router sees it: a window whose reset has passed counts as empty, so Carry on shows only while one in force is full. */
function QuotaWindows({ windows, busy, onCarryOn }: { readonly windows: readonly QuotaWindow[]; readonly busy: boolean; readonly onCarryOn: () => void }) {
  if (windows.length === 0) return <p className="text-xs text-muted-foreground">No usage reported yet</p>;
  const now = Date.now();
  const shown = windows.map((window) => ({ window, percent: effectiveUsagePercent([window], now) ?? 0, reset: resetNote(window, now) }));
  const full = shown.some(({ percent }) => percent >= 100);
  return (
    <ul aria-label="Usage" className="flex flex-col gap-2">
      {shown.map(({ window, percent, reset }) => (
        <li key={window.id} className="flex flex-col gap-1">
          <span className="flex min-w-0 items-baseline justify-between gap-2 text-xs">
            <span className="min-w-0 truncate">{window.scope === null ? window.label : `${window.label} · ${window.scope}`}</span>
            <span className="shrink-0 text-muted-foreground tabular-nums">{Math.round(percent)}%</span>
          </span>
          <UsageMeter label={`${window.label} used`} percent={percent} />
          {reset !== null && <span className="break-words text-xs text-muted-foreground">{reset}</span>}
        </li>
      ))}
      {full && (
        <li>
          <Button size="sm" variant="outline" disabled={busy} onClick={onCarryOn}>
            <Play /> Carry on
          </Button>
        </li>
      )}
    </ul>
  );
}

function CapabilityChips({ capabilities }: { readonly capabilities: AcpCapabilities }) {
  const on = (Object.keys(CAPABILITIES) as (keyof AcpCapabilities)[]).filter((key) => capabilities[key]);
  if (on.length === 0) return null;
  return (
    <ul aria-label="Capabilities" className="flex flex-wrap gap-1">
      {on.map((key) => (
        <li key={key}>
          <Badge variant="secondary">{CAPABILITIES[key]}</Badge>
        </li>
      ))}
    </ul>
  );
}

function ModelList({ subscription }: { readonly subscription: Subscription }) {
  const { models } = subscription;
  if (models.length === 0) return <p className="text-xs text-muted-foreground">{subscription.status === 'probing' ? 'Reading its models…' : 'No models found yet'}</p>;
  return (
    <details className="text-xs">
      <summary className="cursor-pointer text-muted-foreground">{models.length === 1 ? '1 model' : `${models.length} models`}</summary>
      <ul className="mt-1 flex flex-col gap-0.5 pl-3">
        {models.map((model) => (
          <li key={model.id} className="break-words">
            {model.label}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** A version as shown: `v1.2.0` for a number, any other tag (such as `latest`) as it is. */
const versionText = (version: string): string => (/^\d/.test(version) ? `v${version}` : version);

function VersionLine({ version, busy, onAction }: { readonly version: Subscription['version']; readonly busy: boolean; readonly onAction: (action: SubscriptionAction) => void }) {
  const newer = version.available !== null && version.available !== version.current && version.trying === null ? version.available : null;
  const undo = version.note?.undo ?? null;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="min-w-0 flex-1 text-muted-foreground">
          Connector {version.current === null ? 'version unknown' : versionText(version.current)}
          {version.trying !== null && ` · trying ${versionText(version.trying)}…`}
        </span>
        {newer !== null && (
          <VersionButton icon={<ArrowUpCircle />} label={`Update to ${versionText(newer)}`} disabled={busy} onClick={() => onAction({ op: 'update', targetVersion: newer })} />
        )}
        {undo !== null && <VersionButton icon={<Undo2 />} label={`Undo to ${versionText(undo)}`} disabled={busy} onClick={() => onAction({ op: 'update', targetVersion: undo })} />}
      </div>
      {version.note !== null && <p className={cn('break-words text-xs', version.note.bad ? 'text-destructive' : 'text-muted-foreground')}>{version.note.text}</p>}
    </div>
  );
}

function VersionButton({ icon, label, disabled, onClick }: { readonly icon: ReactNode; readonly label: string; readonly disabled: boolean; readonly onClick: () => void }) {
  return (
    <Button size="sm" variant="outline" className="h-7 text-xs" disabled={disabled} onClick={onClick}>
      {icon} {label}
    </Button>
  );
}

/** Probe, read usage, edit, and remove: removing asks once more before it goes. */
function CardFooter({ busy, onAction }: { readonly busy: boolean; readonly onAction: (action: SubscriptionAction) => void }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="flex flex-wrap gap-2 border-t px-4 pt-3">
      <Button size="sm" variant="outline" disabled={busy} onClick={() => onAction({ op: 'probe' })}>
        <Search /> Probe
      </Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => onAction({ op: 'refreshUsage' })}>
        <RefreshCw /> Refresh usage
      </Button>
      <Button size="sm" variant="ghost" onClick={() => onAction({ op: 'edit' })}>
        <Pencil /> Edit
      </Button>
      {confirming ? (
        <>
          <Button size="sm" variant="destructive" disabled={busy} onClick={() => onAction({ op: 'remove' })}>
            <Trash2 /> Confirm remove
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
            Keep
          </Button>
        </>
      ) : (
        <Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>
          <Trash2 /> Remove
        </Button>
      )}
    </div>
  );
}
