import { INTEGRATION_CATALOG, integrationByKey, type IntegrationConnection, type McpServer } from '@relay-v3/contract';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { IntegrationModal } from '../components/IntegrationModal';
import { IntegrationRemoveDialog, McpRemoveDialog } from '../components/IntegrationRemoveDialog';
import { AddConnectionSheet } from '../components/AddConnectionSheet';
import { McpCard } from '../components/McpCard';
import { McpServerSheet } from '../components/McpServerSheet';
import { Badge } from '../components/relay/Badge';
import { BrandIcon } from '../components/relay/BrandIcon';
import { Icon } from '../components/relay/Icon';
import { Button, IconButton } from '../components/relay/Button';
import { Banner, Callout, Chip, Skeleton } from '../components/relay/Extras';
import { Column, Divider, Grid, Row, Text } from '../components/relay/Layout';
import { ActionMenu } from '../components/relay/Menu';
import { Card, EmptyState, IconTile } from '../components/relay/Panel';
import { StatusBadge, type StatusTone } from '../components/relay/Status';
import { ago } from '../components/work-index';
import { SettingsModalChrome } from '../layouts/SettingsModal';
import { useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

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

type ConnectionsTab = 'registries' | 'tools';

/**
 * Connections (`?settings=connections[.tools]`): container registries and agent tool servers, one tab each, with one Add
 * connection button for both. `tab` is for a screen's own test; the modal gives it through the location.
 */
export function Integrations({ tab }: { readonly tab?: string | undefined }) {
  const location = useLocation();
  // bumped by Retry, so a failed read subscribes afresh
  const [attempt, setAttempt] = useState(0);
  const active: ConnectionsTab = (tab ?? location.settings?.tab) === 'tools' ? 'tools' : 'registries';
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
  if (listing !== null) {
    body = tab === 'tools'
      ? <ToolsTab servers={listing.mcpServers} onAdd={add} onEdit={(server) => setServerId(server.id)} onRemove={setRemovingServer} />
      : <RegistriesTab connections={listing.connections} onAdd={add} onEdit={(connection, focusToken) => setEditing({ connection, focusToken })} onRemove={setRemoving} />;
  } else if (view.status === 'error') {
    body = <ReadFailure message={view.message} onRetry={onRetry} />;
  } else body = <Loading />;
  return (
    <>
      <SettingsModalChrome
        tabCounts={tabCounts}
        tabActions={phone
          ? <IconButton icon="plus" label="Add connection" variant="primary" size="touch" onClick={add} />
          : <Button size="sm" variant="primary" icon="plus" onClick={add}>Add connection</Button>}
      />
      {body}
      {adding && (
        <AddConnectionSheet
          servers={listing?.mcpServers ?? []}
          onDockerRegistry={() => { setAdding(false); setEditing({ connection: null, focusToken: false }); }}
          onClose={() => setAdding(false)}
        />
      )}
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
      {editing !== null && <IntegrationModal key={editing.connection?.id ?? 'new'} connection={editing.connection} focusToken={editing.focusToken} onClose={onCloseEditing} />}
      {removing !== null && <IntegrationRemoveDialog key={removing.id} connection={removing} onClose={onCloseRemoving} />}
      {removingServer !== null && <McpRemoveDialog key={removingServer.id} server={removingServer} onClose={onCloseRemovingServer} />}
      {editingServer !== null && <McpServerSheet key={editingServer.id} server={editingServer} onClose={onCloseServer} />}
    </>
  );
}

function ReadFailure({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <div role="alert">
      <Callout
        tone="destructive"
        icon="circle-alert"
        title="Couldn’t load connections"
        description={message}
        actions={<Button size="sm" icon="refresh-cw" onClick={onRetry}>Retry</Button>}
      />
    </div>
  );
}

function Loading() {
  return (
    <div aria-busy="true" className="flex flex-col gap-3">
      <Text variant="small" muted as="p"><span role="status">Loading connections…</span></Text>
      <Grid cols={2}>{[0, 1].map((index) => <Skeleton key={index} className="h-20 w-full" />)}</Grid>
    </div>
  );
}

interface RegistriesTabProps {
  readonly connections: readonly IntegrationConnection[];
  readonly onEdit: (connection: IntegrationConnection, focusToken: boolean) => void;
  readonly onRemove: (connection: IntegrationConnection) => void;
  readonly onAdd: () => void;
}

/** The saved container registries. */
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
  return (
    <>
      {testError !== null && <Banner icon="circle-alert"><span role="alert" className="text-destructive">{testError}</span></Banner>}
      {connections.length === 0 ? (
        <EmptyState
          size="panel"
          icon="package"
          title="No registries yet"
          description="Connect a container registry like Docker Hub or GHCR for releases. Each project then picks which registry to push to."
          action={<Button variant="primary" icon="plus" onClick={onAdd}>Add connection</Button>}
        />
      ) : (
        <Grid cols={2}>
          {connections.map((connection) => (
            <ConnectionCard key={connection.id} connection={connection} testing={testing.has(connection.id)} onTest={() => test(connection.id)} onEdit={(focusToken) => onEdit(connection, focusToken)} onRemove={() => onRemove(connection)} />
          ))}
        </Grid>
      )}
    </>
  );
}

interface ToolsTabProps {
  readonly servers: readonly McpServer[];
  readonly onAdd: () => void;
  readonly onEdit: (server: McpServer) => void;
  readonly onRemove: (server: McpServer) => void;
}

/** The agent tool (MCP) servers. */
function ToolsTab({ servers, onAdd, onEdit, onRemove }: ToolsTabProps) {
  if (servers.length === 0) {
    return (
      <EmptyState
        size="panel"
        icon="plug"
        title="No agent tools yet"
        description="Add an MCP server here, then turn it on per project under Pipeline › Agent tools."
        action={<Button variant="primary" icon="plus" onClick={onAdd}>Add connection</Button>}
      />
    );
  }
  return <Grid cols={2}>{servers.map((server) => <McpCard key={server.id} server={server} onEdit={() => onEdit(server)} onRemove={() => onRemove(server)} />)}</Grid>;
}

/** An integration's real brand mark in a tile; a connection whose integration this build does not know gets the plug. */
function Mark({ definition }: { readonly definition: Definition | undefined }) {
  return definition === undefined ? <IconTile icon="plug" size="lg" /> : <BrandIcon name={definition.logo} size={20} tile />;
}

interface ConnectionCardProps {
  readonly connection: IntegrationConnection;
  readonly testing: boolean;
  readonly onTest: () => void;
  readonly onEdit: (focusToken: boolean) => void;
  readonly onRemove: () => void;
}

/** One saved connection: who it signs in as, its state, what it last said, one action, and Edit and Remove in the menu. */
function ConnectionCard({ connection, testing, onTest, onEdit, onRemove }: ConnectionCardProps) {
  const definition = integrationByKey(connection.integrationKey);
  const status = STATUS[connection.status];
  const { registry, username } = connection.config;
  return (
    <Card aria-label={`${connection.label}, container registry`}>
      <Row gap={3}>
        <Mark definition={definition} />
        <Column gap={0} className="flex-1">
          <Text variant="label" truncate as="h3">{connection.label}</Text>
          <Text variant="small" muted truncate>{definition?.name ?? connection.integrationKey} · {registry} · {username}</Text>
        </Column>
        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
        <ActionMenu
          label={`${connection.label} actions`}
          variant="ghost"
          size="sm"
          items={[
            { id: 'edit', label: 'Edit', icon: 'pen-line', onSelect: () => onEdit(false) },
            'separator',
            { id: 'remove', label: 'Remove…', icon: 'trash-2', destructive: true, onSelect: onRemove },
          ]}
        />
      </Row>
      <Row gap={2} wrap>
        <Badge><Icon name="package" size={12} />Container registry</Badge>
        {connection.secretHint !== null && <Chip icon="key-round" code>{`Token · ${connection.secretHint}`}</Chip>}
      </Row>
      <Divider />
      <Row gap={2} wrap>
        <Detail connection={connection} />
        {connection.status === 'needs_secret' ? (
          <Button size="sm" onClick={() => onEdit(true)}>Add token</Button>
        ) : (
          <Button size="sm" icon="refresh-cw" loading={testing} disabled={testing} onClick={onTest}>{testing ? 'Testing…' : 'Test'}</Button>
        )}
      </Row>
    </Card>
  );
}

/** The card's one line: the failure, the token still to enter, or the masked token and when it was tested. */
function Detail({ connection }: { readonly connection: IntegrationConnection }) {
  const tested = connection.lastTestedAt === null ? null : ago(connection.lastTestedAt);
  if (connection.status === 'error') {
    return <Text variant="small" as="p" className="min-w-0 flex-1 break-words text-destructive">{[connection.lastError ?? 'The last test failed', tested].filter(Boolean).join(' · ')}</Text>;
  }
  if (connection.status === 'needs_secret') {
    return <Text variant="small" muted as="p" className="min-w-0 flex-1">{connection.lastError ?? 'Enter the access token here yourself so it never reaches the chat.'}</Text>;
  }
  return (
    <Text variant="small" muted as="p" className="min-w-0 flex-1">
      {tested === null ? 'Not tested yet' : `Tested ${tested}`}
    </Text>
  );
}
