import { effectiveUsagePercent, quotaWindowsFor, type AcpCapabilities, type QuotaWindow, type Subscription } from '@relay-v3/contract';
import { useState, type ComponentProps } from 'react';
import { Modal } from '../ui/modal';
import { formatQuotaWindow } from './format-tokens';
import { BrandIcon } from './relay/BrandIcon';
import { brandOfProvider } from './relay/brands';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Progress } from './relay/Form';
import { Icon } from './relay/Icon';
import { Column, Divider, Row, Text } from './relay/Layout';
import { ActionMenu } from './relay/Menu';
import { Card } from './relay/Panel';
import { StatusBadge, type StatusTone } from './relay/Status';
import { isActiveAuthFlow, type AuthSheetTab } from './SubscriptionAuthSheet';

/** What a card asks the screen to do with its subscription. */
export type SubscriptionAction =
  | { readonly op: 'probe' }
  | { readonly op: 'refreshUsage' }
  | { readonly op: 'carryOn' }
  | { readonly op: 'update'; readonly targetVersion: string }
  | { readonly op: 'auth'; readonly tab?: AuthSheetTab }
  | { readonly op: 'signOut' }
  | { readonly op: 'edit' }
  | { readonly op: 'remove' };

interface SubscriptionCardProps {
  readonly subscription: Subscription;
  /** A call this card made is still under way, so its actions wait. */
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

const CAPABILITIES: Readonly<Record<keyof AcpCapabilities, string>> = {
  loadSession: 'Load session',
  resumeSession: 'Resume',
  closeSession: 'Close session',
  images: 'Images',
  steer: 'Steer',
  additionalDirectories: 'Extra folders',
};

/** A version as shown: `v1.2.0` for a number, any other tag (such as `latest`) as it is. */
const versionText = (version: string): string => (/^\d/.test(version) ? `v${version}` : version);

/** One configured AI tool: its state, usage windows, models and connector version, with one action and a menu for the rest. */
export function SubscriptionCard({ subscription, busy, onAction }: SubscriptionCardProps) {
  const status = STATUS[subscription.status];
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  return (
    <Card aria-label={subscription.label}>
      <Row gap={3}>
        <BrandIcon name={brandOfProvider(subscription.providerKey)} size={20} tile />
        <Column gap={0} className="flex-1">
          <Text variant="label" truncate as="h2">{subscription.label}</Text>
          <Text variant="small" muted truncate>{accountText(subscription)}</Text>
        </Column>
        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
        <ActionMenu
          label={`${subscription.label} actions`}
          variant="ghost"
          size="sm"
          items={menuItems(subscription, busy, onAction, () => setConfirmingSignOut(true), () => setConfirmingRemove(true))}
        />
      </Row>
      <Body subscription={subscription} busy={busy} onAction={onAction} />
      <CardFooter subscription={subscription} busy={busy} onAction={onAction} />
      {confirmingSignOut && (
        <ConfirmSignOut
          label={subscription.label}
          busy={busy}
          onConfirm={() => {
            setConfirmingSignOut(false);
            onAction({ op: 'signOut' });
          }}
          onClose={() => setConfirmingSignOut(false)}
        />
      )}
      {confirmingRemove && (
        <ConfirmRemove
          label={subscription.label}
          busy={busy}
          onConfirm={() => {
            setConfirmingRemove(false);
            onAction({ op: 'remove' });
          }}
          onClose={() => setConfirmingRemove(false)}
        />
      )}
    </Card>
  );
}

/** Who the tool is signed in as, or that it is not. */
function accountText({ id, auth }: Subscription): string {
  if (!auth.signedIn) return `${id} · Signed out`;
  const account = [auth.account?.label, auth.account?.email, auth.account?.plan].filter((part): part is string => typeof part === 'string' && part !== '');
  return [id, ...account].join(' · ');
}

/** What the ⋯ menu holds: auth/credential controls, maintenance actions, and destructive items last. */
function menuItems(
  { version, auth }: Subscription,
  busy: boolean,
  onAction: OnAction,
  onSignOut: () => void,
  onRemove: () => void,
): ComponentProps<typeof ActionMenu>['items'] {
  const newer = version.updateKind !== 'own' && version.available !== null && version.available !== version.current && version.trying === null ? version.available : null;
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
          // a signed-out card's own action is Sign in, so Probe (to check again once signed in) moves here
          { id: 'probe', label: 'Probe', icon: 'refresh-cw' as const, disabled: busy, onSelect: () => onAction({ op: 'probe' }) },
          'separator' as const,
        ]),
    { id: 'edit', label: 'Edit', icon: 'pen-line', onSelect: () => onAction({ op: 'edit' }) },
    { id: 'usage', label: 'Refresh usage', icon: 'refresh-cw', disabled: busy, onSelect: () => onAction({ op: 'refreshUsage' }) },
    ...(newer === null ? [] : [{ id: 'update', label: `Update to ${versionText(newer)}`, icon: 'arrow-up' as const, disabled: busy, onSelect: () => onAction({ op: 'update', targetVersion: newer }) }]),
    ...(undo === null ? [] : [{ id: 'undo', label: `Undo to ${versionText(undo)}`, icon: 'undo-2' as const, disabled: busy, onSelect: () => onAction({ op: 'update', targetVersion: undo }) }]),
    'separator',
    ...(auth.signedIn ? [{ id: 'signOut', label: 'Sign out…', icon: 'eraser' as const, destructive: true, disabled: busy, onSelect: onSignOut }] : []),
    { id: 'remove', label: 'Remove…', icon: 'trash-2', destructive: true, onSelect: onRemove },
  ];
}

function Body({ subscription, busy, onAction }: { readonly subscription: Subscription; readonly busy: boolean; readonly onAction: OnAction }) {
  const { auth, lastError, version } = subscription;
  const hints = auth.secretHints ?? [];
  return (
    <Column gap={2}>
      {!auth.signedIn && <Text variant="small" muted>Relay cannot reach this tool. Work that would use it spills to another subscription.</Text>}
      {lastError !== null && <Text variant="small" className="break-words text-destructive">{lastError}</Text>}
      {hints.length > 0 && (
        <ul aria-label="Stored credentials" className="m-0 flex list-none flex-wrap gap-1.5 p-0">
          {hints.map((item) => (
            <li key={item.envKey} className="min-w-0 max-w-full">
              <Badge variant="outline" className="max-w-full font-mono">
                <Icon name="shield" size={12} />
                <span className="truncate">{item.envKey}</span>
                <span>·</span>
                <span>{item.hint}</span>
              </Badge>
            </li>
          ))}
        </ul>
      )}
      {auth.signedIn && <QuotaWindows windows={quotaWindowsFor(subscription.providerKey, subscription.quotaWindows)} busy={busy} onCarryOn={() => onAction({ op: 'carryOn' })} />}
      <CapabilityChips capabilities={subscription.capabilities} />
      {subscription.toolBridge === 'cli' && <div><Badge variant="outline">CLI bridge</Badge></div>}
      {version.note !== null && <Text variant="small" className={version.note.bad ? 'break-words text-destructive' : 'break-words text-muted-foreground'}>{version.note.text}</Text>}
    </Column>
  );
}

const resetText = (resetsAt: number): string => `resets ${new Date(resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;

/** When a window resets: its time while still ahead, else what the tool said about it; null when neither. */
const resetNote = (window: QuotaWindow, now: number): string | null => (window.resetsAt !== null && window.resetsAt > now ? resetText(window.resetsAt) : window.status);

/** Each usage window as the router sees it: a window whose reset has passed counts as empty, so Carry on shows only while one in force is full. */
function QuotaWindows({ windows, busy, onCarryOn }: { readonly windows: readonly QuotaWindow[]; readonly busy: boolean; readonly onCarryOn: () => void }) {
  if (windows.length === 0) return <Text variant="small" muted>No usage reported yet</Text>;
  const now = Date.now();
  const shown = windows.map((window) => {
    const percent = effectiveUsagePercent([window], now) ?? 0;
    return { window, percent, quota: formatQuotaWindow(window, percent), reset: resetNote(window, now) };
  });
  const full = shown.some(({ percent }) => percent >= 100);
  return (
    <ul aria-label="Usage" className="m-0 flex list-none flex-col gap-3 p-0">
      {shown.map(({ window, quota, reset }) => (
        <li key={window.id} className="flex flex-col gap-1">
          <Row justify="between" gap={2}>
            <Text variant="small" truncate>{window.scope === null ? window.label : `${window.label} · ${window.scope}`}</Text>
            <Text variant="small" muted className="shrink-0 tabular-nums">{quota.text}</Text>
          </Row>
          {quota.percent !== null && <Progress variant="meter" warnAt={80} value={quota.percent} />}
          {quota.detail !== null && <Text variant="caption" muted className="break-words">{quota.detail}</Text>}
          {reset !== null && <Text variant="caption" muted className="break-words">{reset}</Text>}
        </li>
      ))}
      {full && (
        <li>
          <Button size="sm" icon="play" disabled={busy} onClick={onCarryOn}>Carry on</Button>
        </li>
      )}
    </ul>
  );
}

function CapabilityChips({ capabilities }: { readonly capabilities: AcpCapabilities }) {
  const on = (Object.keys(CAPABILITIES) as (keyof AcpCapabilities)[]).filter((key) => capabilities[key]);
  if (on.length === 0) return null;
  return (
    <ul aria-label="Capabilities" className="m-0 flex list-none flex-wrap gap-1 p-0">
      {on.map((key) => (
        <li key={key}>
          <Badge>{CAPABILITIES[key]}</Badge>
        </li>
      ))}
    </ul>
  );
}

/** The models it offers as one line, opening to their names, and the connector's version. */
function CardFooter({ subscription, busy, onAction }: { readonly subscription: Subscription; readonly busy: boolean; readonly onAction: OnAction }) {
  const { auth } = subscription;
  const activeFlow = isActiveAuthFlow(auth.authFlow);
  return (
    <>
      <Divider />
      <Row gap={2} wrap>
        <Column gap={1} className="flex-1">
          <ModelList subscription={subscription} />
          <ConnectorLine version={subscription.version} />
        </Column>
        {activeFlow ? (
          <Button variant="primary" size="sm" icon="key-round" disabled={busy} onClick={() => onAction({ op: 'auth', tab: 'interactive' })}>
            Continue sign-in
          </Button>
        ) : auth.signedIn ? (
          <Button size="sm" icon="refresh-cw" disabled={busy} onClick={() => onAction({ op: 'probe' })}>Probe</Button>
        ) : (
          <Button variant="primary" size="sm" icon="key-round" disabled={busy} onClick={() => onAction({ op: 'auth', tab: 'interactive' })}>
            Sign in
          </Button>
        )}
      </Row>
    </>
  );
}

function ModelList({ subscription }: { readonly subscription: Subscription }) {
  const { models } = subscription;
  if (models.length === 0) {
    const empty = subscription.status === 'probing' ? 'Reading its models…' : subscription.auth.signedIn ? 'No models found yet' : 'No models until you sign in';
    return <Text variant="small" muted>{empty}</Text>;
  }
  return (
    <details className="small">
      <summary className="cursor-pointer text-muted-foreground">{models.length === 1 ? '1 model' : `${models.length} models`}</summary>
      <ul className="mt-1 mb-0 flex list-none flex-col gap-0.5 pl-3">
        {models.map((model) => (
          <li key={model.id} className="break-words">{model.label}</li>
        ))}
      </ul>
    </details>
  );
}

function ConnectorLine({ version }: { readonly version: Subscription['version'] }) {
  return (
    <Text variant="caption" muted>
      Connector {version.current === null ? 'version unknown' : versionText(version.current)}
      {version.trying !== null && ` · trying ${versionText(version.trying)}…`}
    </Text>
  );
}

/** Signing out asks once more before clearing stored credentials and logging out the host CLI. */
function ConfirmSignOut({ label, busy, onConfirm, onClose }: { readonly label: string; readonly busy: boolean; readonly onConfirm: () => void; readonly onClose: () => void }) {
  return (
    <Modal size="dialog" open onOpenChange={(open) => !open && onClose()} title={`Sign out of ${label}?`} description="Relay will clear stored credentials and sign out this tool on this host.">
      <div className="flex flex-col gap-3 px-4 py-3">
        <Text variant="body">Relay will clear stored credentials and sign out this tool on this host. You can sign in again at any time.</Text>
        <Row justify="end">
          <Button variant="ghost" autoFocus onClick={onClose}>Cancel</Button>
          <Button variant="danger" disabled={busy} onClick={onConfirm}>Confirm sign out</Button>
        </Row>
      </div>
    </Modal>
  );
}

/** Removing always asks once more before it goes. */
function ConfirmRemove({ label, busy, onConfirm, onClose }: { readonly label: string; readonly busy: boolean; readonly onConfirm: () => void; readonly onClose: () => void }) {
  return (
    <Modal size="dialog" open onOpenChange={(open) => !open && onClose()} title={`Remove ${label}?`} description="Relay stops using this tool; work that would use it goes to another subscription.">
      <div className="flex flex-col gap-3 px-4 py-3">
        <Text variant="body">Relay stops using this tool; work that would use it goes to another subscription.</Text>
        <Row justify="end">
          <Button variant="ghost" autoFocus onClick={onClose}>Keep</Button>
          <Button variant="danger" disabled={busy} onClick={onConfirm}>Confirm remove</Button>
        </Row>
      </div>
    </Modal>
  );
}
