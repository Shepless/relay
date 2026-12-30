import { INTEGRATION_CATALOG, integrationByKey, type IntegrationConnection, type McpServer } from '@relay-v3/contract';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { IntegrationModal } from '../components/IntegrationModal';
import { IntegrationRemoveDialog, McpRemoveDialog } from '../components/IntegrationRemoveDialog';
import { AddConnectionSheet } from '../components/AddConnectionSheet';
import { CONNECTION_TILE_DIVIDER, ConnectionStatus, McpCard } from '../components/McpCard';
import { McpServerSheet } from '../components/McpServerSheet';
import { BrandIcon } from '../components/relay/BrandIcon';
import { Button, IconButton } from '../components/relay/Button';
import { Banner, Skeleton } from '../components/relay/Extras';
import { Icon } from '../components/relay/Icon';
import { Column, Text } from '../components/relay/Layout';
import { ActionMenu } from '../components/relay/Menu';
import { EmptyState, FlatGroup, FlatList, FlatListRow } from '../components/relay/Panel';
import type { StatusTone } from '../components/relay/Status';
import { ghHint, useHostTools } from '../components/host-tools';
import { ago } from '../components/work-index';
import { SettingsModalChrome } from '../layouts/SettingsModal';
import { useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { ExitPresence } from '../ui/presence';

type Definition = (typeof INTEGRATION_CATALOG)[number];

const INTEGRATIONS = { name: 'integrations' } as const;
const STATUS: Readonly<Record<IntegrationConnection['status'], { readonly label: string; readonly tone: StatusTone }>> = {
  connected: { label: 'Connected', tone: 'completed' },
  error: { label: 'Error', tone: 'failed' },
  needs_secret: { label: 'Needs token', tone: 'needs_user' },
  untested: { label: 'Untested', tone: 'planned' },
};

/** What the registry modal is open on: a new connection, or a saved one (token field first when it still needs one). */
type Editing = { readonly connection: IntegrationConnection | null; readonly focusToken: boolean };

type ConnectionsTab = 'registries' | 'tools' | 'work';

/**
 * Connections (`?settings=subscriptions.registries` / `.tools`): container registries and agent tool servers, one tab each, with one Add
 * connection button for both. `tab` is for a screen's own test; the modal gives it through the location.
 */
export function Integrations({ tab }: { readonly tab?: string | undefined }) {
  const location = useLocation();
  // bumped by Retry, so a failed read subscribes afresh
  const [attempt, setAttempt] = useState(0);
  const wanted = tab ?? location.settings?.tab;
  const active: ConnectionsTab = wanted === 'tools' || wanted === 'work' ? wanted : 'registries';
  return <IntegrationsScreen key={attempt} tab={active} onRetry={() => setAttempt((count) => count + 1)} />;
}

function IntegrationsScreen({ tab, onRetry }: { readonly tab: ConnectionsTab; readonly onRetry: () => void }) {
  const phone = useMediaQuery(BELOW_MD);
  const view = useView(INTEGRATIONS);
  const listing = useLastReady(view);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removing, setRemoving] = useState<IntegrationConnection | null>(null);
  const [removingServer, setRemovingServer] = useState<McpServer | null>(null);
  // the id, not the server, so the open sheet follows the live view (an OAuth sign-in lands while it is open)
  const [serverId, setServerId] = useState<string | null>(null);
  const editingServer = listing?.mcpServers.find((each) => each.id === serverId) ?? null;
  const add = () => setAdding(true);
  const registries = listing?.connections.length;
  const tools = listing?.mcpServers.length;
  const tabCounts = useMemo(() => ({ registries, tools }), [registries, tools]);
  let body: ReactNode;
  if (tab === 'work') {
    body = <WorkAndDocsTab />;
  } else if (listing !== null) {
    body = tab === 'tools'
      ? <ToolsTab servers={listing.mcpServers} onAdd={add} onEdit={(server) => setServerId(server.id)} onRemove={setRemovingServer} />
      : <RegistriesTab connections={listing.connections} onAdd={add} onEdit={(connection, focusToken) => setEditing({ connection, focusToken })} onRemove={setRemoving} />;
  } else if (view.status === 'error') {
    body = <ReadFailure message={view.message} onRetry={onRetry} />;
  } else body = <Loading tab={tab} />;
  return (
    <>
      <SettingsModalChrome
        tabCounts={tabCounts}
        tabActions={tab === 'work' ? undefined : phone
          ? <IconButton icon="plus" label="Add connection" variant="primary" size="md" onClick={add} />
          : <Button size="sm" variant="primary" icon="plus" onClick={add}>Add connection</Button>}
      />
      {body}
      <ExitPresence value={adding || null}>
        {() => (
          <AddConnectionSheet
            servers={listing?.mcpServers ?? []}
            onDockerRegistry={() => { setAdding(false); setEditing({ connection: null, focusToken: false }); }}
            onClose={() => setAdding(false)}
          />
        )}
      </ExitPresence>
      <EditOverlays
        editing={editing}
        removing={removing}
        removingServer={removingServer}
        editingServer={editingServer}
        onCloseEditing={() => setEditing(null)}
        onCloseRemoving={() => setRemoving(null)}
        onCloseRemovingServer={() => setRemovingServer(null)}
        onCloseServer={() => setServerId(null)}
      />
    </>
  );
}

interface EditOverlaysProps {
  readonly editing: Editing | null;
  readonly removing: IntegrationConnection | null;
  readonly removingServer: McpServer | null;
  readonly editingServer: McpServer | null;
  readonly onCloseEditing: () => void;
  readonly onCloseRemoving: () => void;
  readonly onCloseRemovingServer: () => void;
  readonly onCloseServer: () => void;
}

/** Whichever edit sheet or remove confirmation is open on a saved registry or tool server. */
function EditOverlays({ editing, removing, removingServer, editingServer, onCloseEditing, onCloseRemoving, onCloseRemovingServer, onCloseServer }: EditOverlaysProps) {
  return (
    <>
      <ExitPresence value={editing}>{(shown) => <IntegrationModal key={shown.connection?.id ?? 'new'} connection={shown.connection} focusToken={shown.focusToken} onClose={onCloseEditing} />}</ExitPresence>
      <ExitPresence value={removing}>{(connection) => <IntegrationRemoveDialog key={connection.id} connection={connection} onClose={onCloseRemoving} />}</ExitPresence>
      <ExitPresence value={removingServer}>{(server) => <McpRemoveDialog key={server.id} server={server} onClose={onCloseRemovingServer} />}</ExitPresence>
      <ExitPresence value={editingServer}>{(server) => <McpServerSheet key={server.id} server={server} onClose={onCloseServer} />}</ExitPresence>
    </>
  );
}

function ReadFailure({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <EmptyState
      size="page"
      tone="error"
      icon="circle-alert"
      title="Couldn’t load connections"
      description={message}
      action={<Button size="sm" icon="refresh-cw" onClick={onRetry}>Retry</Button>}
    />
  );
}

function Loading({ tab }: { readonly tab: ConnectionsTab }) {
  const label = tab === 'tools' ? 'MCP servers' : tab === 'work' ? 'Work & docs' : 'Container registries';
  return (
    <div role="status" aria-busy="true" aria-label="Loading connections">
      <FlatGroup label={label} className="max-md:-mx-4">
        <FlatList aria-label="Loading connections">
          {[['w-2/5', 'w-3/5'], ['w-1/3', 'w-1/2']].map(([titleW, subW], index) => (
            <FlatListRow key={index} className={cn(CONNECTION_TILE_DIVIDER, 'hover:bg-transparent focus-within:bg-transparent')}>
              <div className="grid grid-cols-[2.25rem_minmax(0,1fr)_auto] items-start gap-3 px-4 py-3 md:px-3">
                <Skeleton className="size-9 rounded-md" />
                <div className="flex min-w-0 flex-col gap-1.5 pt-0.5">
                  <Skeleton className={cn('h-3.5', titleW)} />
                  <Skeleton className={cn('h-3', subW)} />
                </div>
                <Skeleton className="h-7 w-16 rounded-sm" />
              </div>
            </FlatListRow>
          ))}
        </FlatList>
      </FlatGroup>
    </div>
  );
}

interface RegistriesTabProps {
  readonly connections: readonly IntegrationConnection[];
  readonly onEdit: (connection: IntegrationConnection, focusToken: boolean) => void;
  readonly onRemove: (connection: IntegrationConnection) => void;
  readonly onAdd: () => void;
}

/** The saved container registries as pure flat hairline rows directly on `--background`. */
function RegistriesTab({ connections, onAdd, onEdit, onRemove }: RegistriesTabProps) {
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
  if (connections.length === 0) {
    return (
      <>
        {testError !== null && <Banner icon="circle-alert"><span role="alert" className="text-destructive">{testError}</span></Banner>}
        <EmptyState
          size="page"
          icon="package"
          title="No registries yet"
          description="Connect Docker Hub, GHCR or a private registry for releases. Each project then picks where to push."
          action={<Button variant="primary" icon="plus" onClick={onAdd}>Add connection</Button>}
        />
      </>
    );
  }
  return (
    <>
      {testError !== null && <Banner icon="circle-alert"><span role="alert" className="text-destructive">{testError}</span></Banner>}
      <FlatGroup label="Container registries" count={connections.length} className="max-md:-mx-4">
        <FlatList aria-label="Container registries">
          {connections.map((connection) => (
            <FlatListRow key={connection.id} className={CONNECTION_TILE_DIVIDER}>
              <ConnectionRow
                connection={connection}
                testing={testing.has(connection.id)}
                onTest={() => test(connection.id)}
                onEdit={(focusToken) => onEdit(connection, focusToken)}
                onRemove={() => onRemove(connection)}
              />
            </FlatListRow>
          ))}
        </FlatList>
      </FlatGroup>
    </>
  );
}

interface ToolsTabProps {
  readonly servers: readonly McpServer[];
  readonly onAdd: () => void;
  readonly onEdit: (server: McpServer) => void;
  readonly onRemove: (server: McpServer) => void;
}

/** The agent tool (MCP) servers as pure flat hairline rows directly on `--background`. */
function ToolsTab({ servers, onAdd, onEdit, onRemove }: ToolsTabProps) {
  if (servers.length === 0) {
    return (
      <EmptyState
        size="page"
        icon="wrench"
        title="No agent tools yet"
        description="Add an MCP server here, then turn it on per project under Pipeline › Agent tools."
        action={<Button variant="primary" icon="plus" onClick={onAdd}>Add connection</Button>}
      />
    );
  }
  return (
    <FlatGroup label="MCP servers" count={servers.length} className="max-md:-mx-4">
      <FlatList aria-label="MCP servers">
        {servers.map((server) => (
          <FlatListRow key={server.id} className={CONNECTION_TILE_DIVIDER}>
            <McpCard server={server} onEdit={() => onEdit(server)} onRemove={() => onRemove(server)} />
          </FlatListRow>
        ))}
      </FlatList>
    </FlatGroup>
  );
}

/** An integration's real brand mark in a 36px tile; an unknown integration gets the plug icon at the same size. */
function Mark({ definition }: { readonly definition: Definition | undefined }) {
  if (definition !== undefined) return <BrandIcon name={definition.logo} size={20} tile />;
  return (
    <span className="grid size-9 shrink-0 place-items-center rounded-md bg-secondary text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)]">
      <Icon name="plug" size={18} />
    </span>
  );
}

interface ConnectionRowProps {
  readonly connection: IntegrationConnection;
  readonly testing: boolean;
  readonly onTest: () => void;
  readonly onEdit: (focusToken: boolean) => void;
  readonly onRemove: () => void;
}

/** One saved registry row: brand tile, calm status glyph + word + tested age, mono host/user & token hint, one action, and Edit/Remove menu. */
function ConnectionRow({ connection, testing, onTest, onEdit, onRemove }: ConnectionRowProps) {
  const definition = integrationByKey(connection.integrationKey);
  const status = STATUS[connection.status];
  const { registry, username } = connection.config;
  const tested = connection.lastTestedAt === null ? null : ago(connection.lastTestedAt);
  const statusSuffix = connection.status === 'connected'
    ? (tested === null ? 'Not tested yet' : `Tested ${tested}`)
    : connection.status === 'untested' && tested !== null
      ? `Tested ${tested}`
      : null;
  return (
    <article
      aria-label={`${connection.label}, container registry`}
      className="grid min-w-0 grid-cols-[2.25rem_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 px-4 py-3 md:px-3"
    >
      <Mark definition={definition} />
      <Column gap={0} className="min-w-0 gap-0.5">
        <div className="flex min-h-5 min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <Text variant="label" truncate as="h3">{connection.label}</Text>
          <ConnectionStatus tone={status.tone} label={status.label} suffix={statusSuffix} />
        </div>
        <Text variant="small" muted truncate className="font-mono">{registry} · {username}</Text>
        <ConnectionNote connection={connection} tested={tested} />
        {connection.secretHint !== null && (
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 font-mono text-xs text-muted-foreground">
            <Icon name="shield" size={14} className="shrink-0" />
            <span className="truncate">{connection.secretHint}</span>
          </span>
        )}
      </Column>
      <div className="contents md:flex md:shrink-0 md:items-center md:gap-1">
        <div className="col-span-2 col-start-2 flex flex-wrap items-center gap-1.5 md:col-auto md:flex-nowrap">
          {connection.status === 'needs_secret' ? (
            <Button variant="primary" size="sm" icon="key-round" onClick={() => onEdit(true)}>Add token</Button>
          ) : (
            <Button size="sm" icon="refresh-cw" loading={testing} disabled={testing} onClick={onTest}>{testing ? 'Testing…' : 'Test'}</Button>
          )}
        </div>
        <ActionMenu
          label={`${connection.label} actions`}
          variant="ghost"
          size="sm"
          className="col-start-3 row-start-1 justify-self-end"
          items={[
            { id: 'edit', label: 'Edit', icon: 'pen-line', onSelect: () => onEdit(false) },
            'separator',
            { id: 'remove', label: 'Remove…', icon: 'trash-2', destructive: true, onSelect: onRemove },
          ]}
        />
      </div>
    </article>
  );
}

/** Shown only when there is an error or a missing token to explain; healthy rows carry tested age in the status line. */
function ConnectionNote({ connection, tested }: { readonly connection: IntegrationConnection; readonly tested: string | null }) {
  if (connection.status === 'error') {
    return (
      <Text variant="small" as="p" className="wrap-anywhere text-destructive">
        {[connection.lastError ?? 'The last test failed', tested].filter(Boolean).join(' · ')}
      </Text>
    );
  }
  if (connection.status === 'needs_secret') {
    return (
      <Text variant="small" muted as="p">
        {connection.lastError ?? 'Enter the access token here yourself so it never reaches the chat.'}
      </Text>
    );
  }
  return null;
}

/** The host's GitHub sign-in, as the Pipeline's GitHub features use it: there is no token to paste, only `gh` on the host. */
function WorkAndDocsTab() {
  const { gh } = useHostTools();
  const hint = ghHint(gh, 'use GitHub issues and pull requests');
  const status = gh === undefined ? { tone: 'planned', label: 'Checking…' } as const
    : gh.state === 'ready' ? { tone: 'completed', label: 'Connected' } as const
      : { tone: 'needs_user', label: gh.state === 'missing' ? 'gh not installed' : 'gh not signed in' } as const;
  return (
    <FlatGroup label="Work & docs" className="max-md:-mx-4">
      <FlatList aria-label="Work and docs connections">
        <FlatListRow className={CONNECTION_TILE_DIVIDER}>
          <article aria-label="GitHub, work and docs" className="grid min-w-0 grid-cols-[2.25rem_minmax(0,1fr)] items-start gap-x-3 px-4 py-3 md:px-3">
            <BrandIcon name="github" size={20} tile />
            <Column gap={0} className="min-w-0 gap-0.5">
              <div className="flex min-h-5 min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <Text variant="label" truncate as="h3">GitHub</Text>
                <ConnectionStatus tone={status.tone} label={status.label} />
              </div>
              <Text variant="small" muted as="p" className="wrap-anywhere">
                {hint ?? 'Uses this machine’s gh sign-in for pull request alerts and issues. No token to add; each project turns them on under Pipeline.'}
              </Text>
            </Column>
          </article>
        </FlatListRow>
      </FlatList>
    </FlatGroup>
  );
}
