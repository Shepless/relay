import { INTEGRATION_AREAS, INTEGRATION_CATALOG, integrationByKey, type IntegrationConnection } from '@relay-v3/contract';
import { Plug, Plus, RotateCw, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { IntegrationLogo } from '../components/IntegrationLogo';
import { IntegrationModal } from '../components/IntegrationModal';
import { ago } from '../components/WorkBoard';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { Modal } from '../ui/modal';
import { Skeleton } from '../ui/skeleton';
import { StatusBadge } from '../ui/status-badge';
import type { StatusTone } from '../ui/status-dot';

type Definition = (typeof INTEGRATION_CATALOG)[number];
type Area = (typeof INTEGRATION_AREAS)[number];

const INTEGRATIONS = { name: 'integrations' } as const;
const AREA_LABELS: Readonly<Record<Area, string>> = { deployment: 'Deployment', preview: 'Preview', events: 'Events' };
const STATUS: Readonly<Record<IntegrationConnection['status'], { readonly label: string; readonly tone: StatusTone }>> = {
  connected: { label: 'Connected', tone: 'completed' },
  error: { label: 'Error', tone: 'failed' },
  needs_secret: { label: 'Needs token', tone: 'needs_user' },
  untested: { label: 'Untested', tone: 'planned' },
};
const BUILT_IN = INTEGRATION_CATALOG.filter((definition) => definition.builtIn);
const AVAILABLE = INTEGRATION_CATALOG.filter((definition) => !definition.builtIn);

const messageOf = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));

/** What the Add/Edit modal is open on: a new connection, or a saved one (token field first when it still needs one). */
type Editing = { readonly connection: IntegrationConnection | null; readonly focusToken: boolean; readonly initialKey?: string | undefined };

/** Every outside service Relay can reach: the host's connections, what can still be added, and what is built in. */
export function Integrations() {
  // bumped by Try again, so a failed read subscribes afresh
  const [attempt, setAttempt] = useState(0);
  return <IntegrationsScreen key={attempt} onRetry={() => setAttempt((count) => count + 1)} />;
}

function IntegrationsScreen({ onRetry }: { readonly onRetry: () => void }) {
  const view = useView(INTEGRATIONS);
  const connections = useLastReady(view)?.connections ?? null;
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removing, setRemoving] = useState<IntegrationConnection | null>(null);
  const add = (initialKey?: string) => setEditing({ connection: null, focusToken: false, initialKey });
  let body: ReactNode;
  if (connections !== null) {
    body = <Listing connections={connections} onAdd={add} onEdit={(connection, focusToken) => setEditing({ connection, focusToken })} onRemove={setRemoving} />;
  } else if (view.status === 'error') {
    body = (
      <div className="flex flex-col items-start gap-3">
        <p role="alert" className="text-sm break-words text-destructive">Couldn’t load integrations: {view.message}</p>
        <Button size="sm" variant="outline" onClick={onRetry}><RotateCw /> Try again</Button>
      </div>
    );
  } else body = <Loading />;
  return (
    <div className="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-4 p-4 md:p-8">
      <header className="flex flex-wrap items-center gap-2">
        <h1 className="min-w-0 flex-1 text-lg font-semibold tracking-tight">Integrations</h1>
        <Button size="sm" onClick={() => add()}><Plus /> Add integration</Button>
      </header>
      <p className="text-sm text-muted-foreground">Connect Relay to outside services. Each one unlocks Areas that a project can use in Project Settings → Integrations.</p>
      {body}
      {editing !== null && <IntegrationModal key={editing.connection?.id ?? 'new'} connection={editing.connection} initialKey={editing.initialKey} focusToken={editing.focusToken} onClose={() => setEditing(null)} />}
      {removing !== null && <RemoveDialog key={removing.id} connection={removing} onClose={() => setRemoving(null)} />}
    </div>
  );
}

function Loading() {
  return (
    <div aria-busy="true" className="flex flex-col gap-3">
      <p role="status" className="text-sm text-muted-foreground">Loading integrations…</p>
      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
        {[0, 1].map((index) => <Skeleton key={index} className="h-28 rounded-xl" />)}
      </div>
    </div>
  );
}

interface ListingProps {
  readonly connections: readonly IntegrationConnection[];
  readonly onAdd: (key: string) => void;
  readonly onEdit: (connection: IntegrationConnection, focusToken: boolean) => void;
  readonly onRemove: (connection: IntegrationConnection) => void;
}

/** Connected cards (or the empty invitation, which then stands in for Available), Available, and Built-in. */
function Listing({ connections, onAdd, onEdit, onRemove }: ListingProps) {
  const socket = useTransport();
  const [testing, setTesting] = useState<ReadonlySet<string>>(new Set());
  const [testError, setTestError] = useState<string | null>(null);
  // a saved connection's test records its outcome on the connection, which the view then pushes
  const test = useCallback((id: string) => {
    setTesting((now) => new Set(now).add(id));
    setTestError(null);
    socket.call('integrations.connections', { op: 'test', id })
      .catch((failure: unknown) => setTestError(`Test failed: ${messageOf(failure)}`))
      .finally(() => setTesting((now) => {
        const next = new Set(now);
        next.delete(id);
        return next;
      }));
  }, [socket]);
  return (
    <>
      {testError !== null && <p role="alert" className="text-sm break-words text-destructive">{testError}</p>}
      {connections.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-4 py-12 text-center">
          <span className="flex size-10 items-center justify-center rounded-xl bg-primary/15 text-primary"><Plug className="size-5" /></span>
          <p className="text-sm text-muted-foreground">No connections yet. Add one to unlock more Areas for your projects.</p>
          {AVAILABLE.map((definition) => <Button key={definition.key} size="sm" onClick={() => onAdd(definition.key)}><Plus /> Add {definition.name}</Button>)}
        </div>
      ) : (
        <>
          <Heading>Connected</Heading>
          <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
            {connections.map((connection) => (
              <ConnectionCard
                key={connection.id}
                connection={connection}
                testing={testing.has(connection.id)}
                onTest={() => test(connection.id)}
                onEdit={(focusToken) => onEdit(connection, focusToken)}
                onRemove={() => onRemove(connection)}
              />
            ))}
          </div>
          <Heading>Available</Heading>
          <CatalogList label="Available integrations" definitions={AVAILABLE} areaVariant="highlight" action={(definition) => <Button size="sm" variant="outline" onClick={() => onAdd(definition.key)}>Add</Button>} />
        </>
      )}
      <Heading>Built-in · No setup needed</Heading>
      <p className="-mt-2 text-xs text-muted-foreground">Always available to pick in any project — no credentials required.</p>
      <CatalogList label="Built-in integrations" definitions={BUILT_IN} areaVariant="secondary" />
    </>
  );
}

const Heading = ({ children }: { readonly children: ReactNode }) => <h2 className="text-xs font-medium text-muted-foreground">{children}</h2>;

/** The Areas an integration unlocks, in `INTEGRATION_AREAS` order. */
function AreaBadges({ definition, variant }: { readonly definition: Definition | undefined; readonly variant: 'highlight' | 'secondary' }) {
  const areas = INTEGRATION_AREAS.filter((area) => definition?.areas[area] !== undefined);
  return (
    <div className="flex flex-wrap items-center gap-1">
      {areas.map((area) => <Badge key={area} size="xs" variant={variant}>{AREA_LABELS[area]}</Badge>)}
    </div>
  );
}

/** A logo tile beside a name and one truncated line under it. */
function Identity({ logo, name, line }: { readonly logo: Definition['logo'] | undefined; readonly name: string; readonly line: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border bg-secondary">
        {logo !== undefined && <IntegrationLogo logo={logo} />}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-sm font-semibold">{name}</span>
        <span className="truncate text-xs text-muted-foreground">{line}</span>
      </div>
    </div>
  );
}

interface ConnectionCardProps {
  readonly connection: IntegrationConnection;
  readonly testing: boolean;
  readonly onTest: () => void;
  readonly onEdit: (focusToken: boolean) => void;
  readonly onRemove: () => void;
}

/** One saved connection: who it signs in as, its state and what it last said, the Areas it unlocks, and its actions. */
function ConnectionCard({ connection, testing, onTest, onEdit, onRemove }: ConnectionCardProps) {
  const definition = integrationByKey(connection.integrationKey);
  const status = STATUS[connection.status];
  const { registry, username } = connection.config;
  const needsToken = connection.status === 'needs_secret';
  return (
    <Card aria-label={connection.label} className="min-w-0 gap-3 py-4">
      <div className="flex min-w-0 flex-wrap items-center gap-2 px-4">
        <Identity
          logo={definition?.logo}
          name={connection.label}
          line={<>{definition?.name ?? connection.integrationKey} · <span className="font-mono">{registry}</span> · {username}</>}
        />
        <StatusBadge tone={status.tone} dot>{status.label}</StatusBadge>
      </div>
      <div className="flex min-w-0 flex-col gap-2 px-4">
        <AreaBadges definition={definition} variant="highlight" />
        <Detail connection={connection} />
      </div>
      <div className="flex flex-wrap gap-2 border-t px-4 pt-3 [&>button]:flex-1">
        {needsToken ? (
          <Button size="sm" onClick={() => onEdit(true)}>Add token</Button>
        ) : (
          <>
            <Button size="sm" variant="outline" disabled={testing} onClick={onTest}>{testing ? 'Testing…' : 'Test'}</Button>
            <Button size="sm" variant="outline" onClick={() => onEdit(false)}>Edit</Button>
          </>
        )}
        <Button size="sm" variant="outline" className="text-destructive" onClick={onRemove}>Remove</Button>
      </div>
    </Card>
  );
}

/** The card's one line under its Areas: the failure, the token still to enter, or the masked token and when it was tested. */
function Detail({ connection }: { readonly connection: IntegrationConnection }) {
  const tested = connection.lastTestedAt === null ? null : ago(connection.lastTestedAt);
  if (connection.status === 'error') {
    return <p className="text-xs break-words text-destructive">{[connection.lastError ?? 'The last test failed', tested].filter(Boolean).join(' · ')}</p>;
  }
  if (connection.status === 'needs_secret') {
    return <p className="text-xs text-muted-foreground">{connection.lastError ?? 'Enter the access token here yourself so it never reaches the chat.'}</p>;
  }
  return (
    <p className="text-xs text-muted-foreground">
      {connection.secretHint !== null ? <>Token <span className="font-mono">{connection.secretHint}</span></> : 'No token'}
      {' · '}
      {tested === null ? 'not tested yet' : `tested ${tested}`}
    </p>
  );
}

interface CatalogListProps {
  readonly label: string;
  readonly definitions: readonly Definition[];
  readonly areaVariant: 'highlight' | 'secondary';
  readonly action?: (definition: Definition) => ReactNode;
}

/** Catalog integrations as a compact list: logo, name, one line, the Areas each unlocks and an optional action. */
function CatalogList({ label, definitions, areaVariant, action }: CatalogListProps) {
  return (
    <ul aria-label={label} className="min-w-0 divide-y overflow-hidden rounded-xl border bg-card">
      {definitions.map((definition) => (
        <li key={definition.key} className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
          <div className="flex min-w-0 flex-[1_1_16rem]">
            <Identity logo={definition.logo} name={definition.name} line={definition.description} />
          </div>
          <AreaBadges definition={definition} variant={areaVariant} />
          {action?.(definition)}
        </li>
      ))}
    </ul>
  );
}

/**
 * Asks before a connection goes, saying what depends on it: every project deploying through it, and Relay's own
 * updates when it is the update registry connection (read once as the dialog opens).
 */
function RemoveDialog({ connection, onClose }: { readonly connection: IntegrationConnection; readonly onClose: () => void }) {
  const socket = useTransport();
  const [updatesUseIt, setUpdatesUseIt] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    socket.call('global.settings.get', {}).then(
      ({ settings }) => live && setUpdatesUseIt(settings.updateConnectionId === connection.id),
      // the warning about projects still stands without it; only the line about updates needs the settings
      () => undefined,
    );
    return () => void (live = false);
  }, [socket, connection.id]);
  const remove = () => {
    setRemoving(true);
    setError(null);
    socket.call('integrations.connections', { op: 'remove', id: connection.id }).then(onClose, (failure: unknown) => {
      setRemoving(false);
      setError(`Not removed: ${messageOf(failure)}`);
    });
  };
  const title = `Remove ${connection.label}?`;
  return (
    <Modal size="dialog" open onOpenChange={(open) => !open && onClose()} title={title} description="Its saved token is deleted from this server.">
      <div className="flex flex-col gap-3 px-4 py-3 text-sm">
        <p>Its saved token is deleted from this server.</p>
        <p className="flex items-start gap-2 rounded-md bg-warning/10 px-2.5 py-2 text-xs break-words text-warning">
          <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
          <span>
            Projects that deploy through it can’t push until you pick another connection in their Project Settings → Integrations.
            {updatesUseIt && ' Relay updates use it too, and fail until you pick another update registry connection in System Settings.'}
          </span>
        </p>
        {error !== null && <p role="alert" className="break-words text-destructive">{error}</p>}
      </div>
      <div className="flex justify-end gap-2 border-t px-4 py-3">
        <Button size="sm" variant="ghost" autoFocus onClick={onClose}>Cancel</Button>
        <Button size="sm" variant="destructive" disabled={removing} onClick={remove}>{removing ? 'Removing…' : 'Remove'}</Button>
      </div>
    </Modal>
  );
}
