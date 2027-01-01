import { effectiveUsagePercent, quotaWindowsFor, type QuotaWindow, type Subscription } from '@relay-v3/contract';
import { useId, useState, type ComponentProps } from 'react';
import { cn } from '../ui/cn';
import { ConfirmModal } from '../ui/modal';
import { formatAccountParts, formatQuotaWindow, resetNote } from './format-tokens';
import { Badge, PlanBadge } from './relay/Badge';
import { BrandIcon } from './relay/BrandIcon';
import { brandOfProvider } from './relay/brands';
import { OwnerSurface } from './relay/OwnerSurface';
import { Button } from './relay/Button';
import { Progress } from './relay/Form';
import { Icon } from './relay/Icon';
import { Text } from './relay/Layout';
import { ActionMenu } from './relay/Menu';
import { FlatListRow } from './relay/Panel';
import { StatusIcon, type StatusTone } from './relay/Status';
import { formatEffortName, formatModelName } from './relay/StepRunner';
import { isActiveAuthFlow, type AuthSheetTab } from './SubscriptionAuthSheet';

/** What a row asks the screen to do with its subscription. */
export type SubscriptionAction =
  | { readonly op: 'probe' }
  | { readonly op: 'carryOn' }
  | { readonly op: 'update'; readonly targetVersion: string }
  | { readonly op: 'auth'; readonly tab?: AuthSheetTab }
  | { readonly op: 'signOut' }
  | { readonly op: 'edit' }
  | { readonly op: 'remove' };

interface SubscriptionCardProps {
  readonly subscription: Subscription;
  /** A call this row made is still under way, so its actions wait. */
  readonly busy: boolean;
  readonly onAction: (action: SubscriptionAction) => void;
}

type OnAction = SubscriptionCardProps['onAction'];

const STATUS: Readonly<Record<Subscription['status'], { readonly label: string; readonly tone: StatusTone }>> = {
  ready: { label: 'Connected', tone: 'completed' },
  probing: { label: 'Probing', tone: 'building' },
  updating: { label: 'Updating', tone: 'building' },
  auth_required: { label: 'Needs sign-in', tone: 'needs_user' },
  error: { label: 'Error', tone: 'failed' },
};

const WARN_AT = 80;
const CRIT_AT = 95;
const TILE_DIVIDER = 'before:left-16 md:before:left-15';

/** A version as shown: `v1.2.0` for a number, any other tag (such as `latest`) as it is. */
const versionText = (version: string): string => (/^\d/.test(version) ? `v${version}` : version);

function availableUpdate(version: Subscription['version']): string | null {
  return version.updateKind !== 'own' && version.available !== null && version.available !== version.current && version.trying === null
    ? version.available
    : null;
}

/** One configured AI tool as a flat hairline row: brand tile, calm status, single meta line, quota meters, and trailing action. */
export function SubscriptionCard({ subscription, busy, onAction }: SubscriptionCardProps) {
  const status = STATUS[subscription.status];
  const newer = availableUpdate(subscription.version);
  const isLive = subscription.status === 'probing' || subscription.status === 'updating';
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const modelsListId = useId();
  const hasModels = subscription.models.length > 0;
  const showModels = hasModels && modelsOpen;
  const toggleModels = () => setModelsOpen((open) => !open);
  return (
    <FlatListRow className={cn(TILE_DIVIDER, 'hover:bg-transparent focus-within:bg-transparent')}>
      <article
        aria-label={subscription.label}
        className="grid min-w-0 grid-cols-[2.25rem_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 px-4 py-3 tabular-nums md:px-3"
      >
        <BrandIcon name={brandOfProvider(subscription.providerKey)} size={20} tile />
        <div className="col-span-2 col-start-2 row-start-1 flex min-w-0 flex-col gap-0.5 md:col-span-1 md:col-start-auto md:row-start-auto">
          <div className="flex min-h-5 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 max-md:pr-9">
            <Text variant="label" truncate as="h2">{subscription.label}</Text>
            {subscription.auth.signedIn && <PlanBadge plan={subscription.auth.account?.plan} />}
            <span
              data-tone={status.tone}
              role={isLive ? 'status' : undefined}
              className={cn('inline-flex shrink-0 items-center gap-1 text-xs leading-4 whitespace-nowrap', subscription.status === 'error' ? 'text-destructive' : 'text-muted-foreground')}
            >
              <StatusIcon tone={status.tone} size={14} />
              <span>{status.label}</span>
            </span>
            {newer !== null && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onAction({ op: 'update', targetVersion: newer })}
                className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-sm px-1.5 text-xs font-medium whitespace-nowrap text-primary transition-colors hover:bg-selection focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Icon name="arrow-up" size={14} />
                <span>Update to {versionText(newer)}</span>
              </button>
            )}
          </div>
          <MetaLine
            subscription={subscription}
            modelsOpen={showModels}
            modelsListId={modelsListId}
            onToggleModels={toggleModels}
          />
          <RowDetails
            subscription={subscription}
            busy={busy}
            onAction={onAction}
            modelsOpen={showModels}
            modelsListId={modelsListId}
          />
        </div>
        <RowActions
          subscription={subscription}
          busy={busy}
          onAction={onAction}
          modelsToggle={hasModels ? { open: showModels, onToggle: toggleModels } : null}
          onSignOut={() => setConfirmingSignOut(true)}
          onRemove={() => setConfirmingRemove(true)}
        />
      </article>
      <ConfirmModal
        open={confirmingSignOut}
        title={`Sign out of ${subscription.label}?`}
        message="Relay will clear stored credentials and sign out this tool on this host. You can sign in again at any time."
        action="Confirm sign out"
        onConfirm={() => {
          setConfirmingSignOut(false);
          onAction({ op: 'signOut' });
        }}
        onCancel={() => setConfirmingSignOut(false)}
      />
      <ConfirmModal
        open={confirmingRemove}
        title={`Remove ${subscription.label}?`}
        message="Relay stops using this tool; work that would use it goes to another subscription."
        action="Confirm remove"
        onConfirm={() => {
          setConfirmingRemove(false);
          onAction({ op: 'remove' });
        }}
        onCancel={() => setConfirmingRemove(false)}
      />
    </FlatListRow>
  );
}

function modelSummary(subscription: Subscription): string {
  const { models, status, auth } = subscription;
  if (models.length === 0) {
    if (status === 'probing') return 'Reading its models…';
    return auth.signedIn ? 'No models found yet' : 'No models until you sign in';
  }
  return models.length === 1 ? '1 model' : `${models.length} models`;
}

function metaPrefix(subscription: Subscription): string {
  const { id, auth, version, toolBridge } = subscription;
  const accountParts = auth.signedIn ? formatAccountParts(auth.account, true, false) : ['Signed out'];
  const ver = version.current === null ? 'Connector version unknown' : versionText(version.current);
  const trying = version.trying === null ? null : `trying ${versionText(version.trying)}…`;
  return [
    id,
    ...accountParts,
    toolBridge === 'cli' ? 'CLI bridge' : null,
    ver,
    trying,
  ].filter((part): part is string => part !== null && part !== '').join(' · ');
}

function MetaLine({
  subscription,
  modelsOpen,
  modelsListId,
  onToggleModels,
}: {
  readonly subscription: Subscription;
  readonly modelsOpen: boolean;
  readonly modelsListId: string;
  readonly onToggleModels: () => void;
}) {
  const prefix = metaPrefix(subscription);
  const summary = modelSummary(subscription);
  if (subscription.models.length === 0) {
    return (
      <Text variant="caption" muted className="min-w-0 wrap-anywhere md:truncate">
        {`${prefix} · ${summary}`}
      </Text>
    );
  }
  return (
    <Text variant="caption" muted className="min-w-0 wrap-anywhere md:flex md:items-center">
      <span className="min-w-0 md:truncate">{prefix}</span>
      <span className="shrink-0 whitespace-pre">{' · '}</span>
      <button
        type="button"
        aria-expanded={modelsOpen}
        aria-controls={modelsOpen ? modelsListId : undefined}
        onClick={onToggleModels}
        className="inline-flex shrink-0 cursor-pointer touch-target items-center gap-0.5 rounded-sm align-baseline text-muted-foreground underline decoration-muted-foreground/45 underline-offset-2 transition-colors hover:text-foreground hover:decoration-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      >
        <span>{summary}</span>
        <Icon name="chevron-down" size={12} className={cn('transition-transform duration-150', modelsOpen && 'rotate-180')} />
      </button>
    </Text>
  );
}

type ModelsToggle = { readonly open: boolean; readonly onToggle: () => void } | null;

function RowActions({
  subscription,
  busy,
  onAction,
  modelsToggle,
  onSignOut,
  onRemove,
}: {
  readonly subscription: Subscription;
  readonly busy: boolean;
  readonly onAction: OnAction;
  readonly modelsToggle: ModelsToggle;
  readonly onSignOut: () => void;
  readonly onRemove: () => void;
}) {
  const activeFlow = isActiveAuthFlow(subscription.auth.authFlow);
  return (
    <div className="contents md:flex md:shrink-0 md:items-center md:gap-1">
      <div className="col-span-2 col-start-2 row-start-2 flex flex-wrap items-center gap-2 md:col-auto md:row-auto">
        {activeFlow ? (
          <Button variant="primary" size="sm" icon="key-round" disabled={busy} onClick={() => onAction({ op: 'auth', tab: 'interactive' })}>
            Continue sign-in
          </Button>
        ) : subscription.auth.signedIn ? (
          <>
            <Button size="sm" icon="refresh-cw" loading={busy} onClick={() => onAction({ op: 'probe' })}>
              Refresh
            </Button>
            <Button size="sm" icon="eraser" disabled={busy} onClick={onSignOut}>
              Sign out
            </Button>
          </>
        ) : (
          <Button variant="primary" size="sm" icon="key-round" disabled={busy} onClick={() => onAction({ op: 'auth', tab: 'interactive' })}>
            Sign in
          </Button>
        )}
      </div>
      <ActionMenu
        label={`${subscription.label} actions`}
        variant="ghost"
        size="sm"
        className="col-start-3 row-start-1 -mt-1 -mr-1.5 justify-self-end md:m-0"
        items={menuItems(subscription, busy, onAction, modelsToggle, onSignOut, onRemove)}
      />
    </div>
  );
}

/** What the ⋯ menu holds: auth/credential controls, maintenance actions, and destructive items last. */
function menuItems(
  { version, auth }: Subscription,
  busy: boolean,
  onAction: OnAction,
  modelsToggle: ModelsToggle,
  onSignOut: () => void,
  onRemove: () => void,
): ComponentProps<typeof ActionMenu>['items'] {
  const newer = availableUpdate(version);
  const undo = version.note?.undo ?? null;
  return [
    ...(auth.signedIn
      ? [
          { id: 'reauth', label: 'Re-authenticate', icon: 'key-round' as const, disabled: busy, onSelect: () => onAction({ op: 'auth', tab: 'interactive' }) },
          { id: 'secret', label: 'Manage token / API key', icon: 'shield' as const, disabled: busy, onSelect: () => onAction({ op: 'auth', tab: 'secret' }) },
          'separator' as const,
        ]
      : [
          { id: 'secret', label: 'Manage token / API key', icon: 'shield' as const, disabled: busy, onSelect: () => onAction({ op: 'auth', tab: 'secret' }) },
          // a signed-out row's own action is Sign in, so Refresh (to check again once signed in) moves here
          { id: 'probe', label: 'Refresh', icon: 'refresh-cw' as const, disabled: busy, onSelect: () => onAction({ op: 'probe' }) },
          'separator' as const,
        ]),
    ...(modelsToggle === null ? [] : [{ id: 'models', label: modelsToggle.open ? 'Hide models' : 'View models', icon: 'cpu' as const, onSelect: modelsToggle.onToggle }]),
    { id: 'edit', label: 'Edit', icon: 'pen-line', onSelect: () => onAction({ op: 'edit' }) },
    ...(newer === null ? [] : [{ id: 'update', label: `Update to ${versionText(newer)}`, icon: 'arrow-up' as const, disabled: busy, onSelect: () => onAction({ op: 'update', targetVersion: newer }) }]),
    ...(undo === null ? [] : [{ id: 'undo', label: `Undo to ${versionText(undo)}`, icon: 'undo-2' as const, disabled: busy, onSelect: () => onAction({ op: 'update', targetVersion: undo }) }]),
    'separator',
    ...(auth.signedIn ? [{ id: 'signOut', label: 'Sign out…', icon: 'eraser' as const, destructive: true, disabled: busy, onSelect: onSignOut }] : []),
    { id: 'remove', label: 'Remove…', icon: 'trash-2', destructive: true, onSelect: onRemove },
  ];
}

function ModelsList({ subscription, id }: { readonly subscription: Subscription; readonly id: string }) {
  const defaultModelId = subscription.options.find((option) => option.category === 'model')?.current ?? null;
  const thoughtLevels = (subscription.options.find((option) => option.category === 'thought_level')?.values ?? [])
    .map((value) => formatEffortName(value.label || value.id))
    .filter((label) => label !== '');
  return (
    <div className="mt-1 flex min-w-0 flex-col gap-1.5 rounded-md bg-secondary/45 px-3 py-2">
      <ul
        id={id}
        aria-label={`${subscription.label} models`}
        className="m-0 flex list-none flex-col divide-y divide-hairline p-0"
      >
        {subscription.models.map((model) => {
          const displayLabel = formatModelName(model.label.trim() || model.id);
          const showId = model.id !== '' && model.id !== displayLabel;
          const isDefault = defaultModelId !== null && model.id === defaultModelId;
          return (
            <li
              key={model.id}
              className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 py-1.5 text-xs leading-[18px] first:pt-0 last:pb-0"
            >
              <span className="min-w-0 wrap-anywhere font-medium text-foreground">{displayLabel}</span>
              {isDefault && <Badge variant="outline">Default</Badge>}
              {showId && <span className="min-w-0 wrap-anywhere font-mono text-[11px] leading-4 text-muted-foreground">{model.id}</span>}
            </li>
          );
        })}
      </ul>
      {thoughtLevels.length > 0 && (
        <Text variant="caption" muted className="border-t border-hairline pt-1.5 wrap-anywhere">
          {`Thinking levels: ${thoughtLevels.join(' · ')}`}
        </Text>
      )}
    </div>
  );
}

function RowDetails({
  subscription,
  busy,
  onAction,
  modelsOpen,
  modelsListId,
}: {
  readonly subscription: Subscription;
  readonly busy: boolean;
  readonly onAction: OnAction;
  readonly modelsOpen: boolean;
  readonly modelsListId: string;
}) {
  const { auth, lastError, version } = subscription;
  const hints = auth.secretHints ?? [];
  const activeFlow = isActiveAuthFlow(auth.authFlow);
  return (
    <div className="flex min-w-0 flex-col gap-1.5 pt-0.5 empty:hidden">
      {!auth.signedIn && !activeFlow && (
        <Text variant="caption" muted>Work that would use it spills to another subscription.</Text>
      )}
      {lastError !== null && (
        <OwnerSurface variant="inline" prefix="Couldn’t check this subscription" failure={lastError} />
      )}
      {modelsOpen && <ModelsList subscription={subscription} id={modelsListId} />}
      {auth.signedIn && (
        <QuotaWindows
          windows={quotaWindowsFor(subscription.providerKey, subscription.quotaWindows)}
          busy={busy}
          onCarryOn={() => onAction({ op: 'carryOn' })}
        />
      )}
      {hints.length > 0 && (
        <ul aria-label="Stored credentials" className="m-0 flex list-none flex-col gap-0.5 p-0">
          {hints.map((item) => (
            <li key={item.envKey} className="flex min-w-0 items-center gap-1.5 font-mono text-xs text-muted-foreground">
              <Icon name="shield" size={14} className="shrink-0" />
              <span className="min-w-0 truncate"><span>{item.envKey}</span><span>·</span><span>{item.hint}</span></span>
            </li>
          ))}
        </ul>
      )}
      {version.note && (version.note.bad
        ? <OwnerSurface variant="inline" prefix="Update failed" failure={version.note.text} />
        : <Text variant="caption" className="wrap-anywhere text-muted-foreground">{version.note.text}</Text>)}
    </div>
  );
}

function percentToneClass(percent: number | null): string {
  if (percent === null) return 'text-muted-foreground';
  if (percent >= CRIT_AT) return 'text-destructive';
  return percent >= WARN_AT ? 'text-warning' : 'text-foreground';
}

/** Each usage window as the router sees it: a window whose reset has passed counts as empty, so Carry on shows only while one in force is full. */
function QuotaWindows({ windows, busy, onCarryOn }: { readonly windows: readonly QuotaWindow[]; readonly busy: boolean; readonly onCarryOn: () => void }) {
  if (windows.length === 0) return <Text variant="caption" muted>No usage reported yet</Text>;
  const now = Date.now();
  const shown = windows.map((window) => {
    const percent = effectiveUsagePercent([window], now) ?? 0;
    return { window, percent, quota: formatQuotaWindow(window, percent, now), reset: resetNote(window, now) };
  });
  const firstFullIndex = shown.findIndex(({ percent }) => percent >= 100);
  return (
    <ul aria-label="Usage" className="m-0 mt-1 flex list-none flex-col gap-1.5 p-0">
      {shown.map(({ window, quota, reset }, index) => {
        const label = window.scope === null ? window.label : `${window.label} · ${window.scope}`;
        const showCarryOn = index === firstFullIndex;
        return (
          <li key={window.id} className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 md:grid-cols-[6.5rem_minmax(4rem,1fr)_auto_minmax(0,8.5rem)_auto] md:gap-x-2.5">
            <span className="col-start-1 row-start-1 min-w-0 truncate text-xs leading-[18px] text-foreground md:col-auto md:row-auto">
              {label}
            </span>
            {quota.percent !== null ? (
              <Progress
                variant="meter"
                warnAt={WARN_AT}
                critAt={CRIT_AT}
                value={quota.percent}
                aria-label={label}
                className="col-span-full row-start-2 h-1 md:col-auto md:row-auto"
              />
            ) : (
              <span aria-hidden="true" className="hidden md:block" />
            )}
            <span className={cn('col-start-3 row-start-1 text-right text-xs leading-[18px] tabular-nums md:col-auto md:row-auto', percentToneClass(quota.percent))}>
              {quota.text}
            </span>
            <span className="col-start-2 row-start-1 min-w-0 truncate text-right text-xs leading-[18px] text-muted-foreground tabular-nums md:col-auto md:row-auto md:text-left">
              {reset ?? ''}
            </span>
            {showCarryOn ? (
              <div className="col-span-full md:col-auto md:justify-self-start">
                <Button size="sm" icon="play" disabled={busy} onClick={onCarryOn}>Carry on</Button>
              </div>
            ) : (
              <span aria-hidden="true" className="hidden md:block" />
            )}
            {quota.detail !== null && (
              <Text variant="caption" muted className="col-span-full wrap-anywhere">{quota.detail}</Text>
            )}
          </li>
        );
      })}
    </ul>
  );
}
