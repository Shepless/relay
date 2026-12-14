import { INTEGRATION_CATALOG, integrationByKey, type IntegrationConnection, type McpServer } from '@relay-v3/contract';
import { useCallback, useState, type ReactNode } from 'react';
import { IntegrationModal } from '../components/IntegrationModal';
import { IntegrationRemoveDialog, McpRemoveDialog } from '../components/IntegrationRemoveDialog';
import { AddConnectionSheet } from '../components/AddConnectionSheet';
import { McpCard } from '../components/McpCard';
import { McpServerSheet } from '../components/McpServerSheet';
import { Badge } from '../components/relay/Badge';
import { BrandIcon } from '../components/relay/BrandIcon';
import { Icon } from '../components/relay/Icon';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { Banner, Chip, Section, Skeleton } from '../components/relay/Extras';
import { Column, Divider, Grid, Row, Text } from '../components/relay/Layout';
import { ActionMenu } from '../components/relay/Menu';
import { Card, EmptyState, IconTile, Panel, PanelRow } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { withHostScope } from '../components/SettingsPanel';
import { StatusBadge, type StatusTone } from '../components/relay/Status';
import { Page } from '../components/relay/Templates';
import { ago } from '../components/WorkBoard';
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

/** Every outside service the host connects to — container registries and agent tool servers in one grid; add one from the header. */
export function Integrations() {
  // bumped by Try again, so a failed read subscribes afresh
  const [attempt, setAttempt] = useState(0);
  return <IntegrationsScreen key={attempt} onRetry={() => setAttempt((count) => count + 1)} />;
}

function IntegrationsScreen({ onRetry }: { readonly onRetry: () => void }) {
  const phone = useMediaQuery(BELOW_MD);
  const view = useView(INTEGRATIONS);
  const listing = useLastReady(view);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removing, setRemoving] = useState<IntegrationConnection | null>(null);
  const [removingServer, setRemovingServer] = useState<McpServer | null>(null);
  // the id, not the server, so the open sheet follows the live view (an OAuth sign-in lands while it is open)
  const [serverId, setServerId] = useState<string | null>(null);
  const editingServer = serverId === null ? null : (listing?.mcpServers.find((each) => each.id === serverId) ?? null);
  const add = () => setAdding(true);
  let body: ReactNode;
  if (listing !== null) {
    body = (
      <Listing
        connections={listing.connections}
        mcpServers={listing.mcpServers}
        onAdd={add}
        onEdit={(connection, focusToken) => setEditing({ connection, focusToken })}
        onRemove={setRemoving}
        onEditServer={(server) => setServerId(server.id)}
        onRemoveServer={setRemovingServer}
      />
    );
  } else if (view.status === 'error') {
    body = <ReadFailure message={view.message} onRetry={onRetry} />;
  } else body = <Loading />;
  return (
    <>
      <PageHeader
        title="Connections"
        meta={phone ? undefined : withHostScope()}
        actions={
          <ButtonGroup>
            {phone ? <IconButton icon="plus" label="Add connection" size="touch" onClick={add} /> : <Button variant="primary" icon="plus" onClick={add}>Add connection</Button>}
          </ButtonGroup>
        }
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
    <Page gap={4}>
      <Panel tone="failed">
        <PanelRow>
          <p role="alert" className="small m-0 min-w-0 flex-1 break-words text-destructive">Couldn’t load connections: {message}</p>
          <Button size="sm" icon="rotate-cw" onClick={onRetry}>Try again</Button>
        </PanelRow>
      </Panel>
    </Page>
  );
}

function Loading() {
  return (
    <Page gap={4}>
      <div aria-busy="true" className="flex flex-col gap-3">
        <Text variant="small" muted as="p"><span role="status">Loading connections…</span></Text>
        <Grid cols={2}>{[0, 1].map((index) => <Skeleton key={index} className="h-20 w-full" />)}</Grid>
      </div>
    </Page>
  );
}

interface ListingProps {
  readonly connections: readonly IntegrationConnection[];
  readonly mcpServers: readonly McpServer[];
  readonly onEdit: (connection: IntegrationConnection, focusToken: boolean) => void;
  readonly onRemove: (connection: IntegrationConnection) => void;
  readonly onAdd: () => void;
  readonly onEditServer: (server: McpServer) => void;
  readonly onRemoveServer: (server: McpServer) => void;
}

/** One grid of every connection: registries first, then agent tool servers. */
function Listing({ connections, mcpServers, onAdd, onEdit, onRemove, onEditServer, onRemoveServer }: ListingProps) {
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
      <Page gap={4}>
        <Section title="All connections" count={connections.length + mcpServers.length} hint="Registries for releases and tools for agents, in one place">
          {connections.length + mcpServers.length === 0 ? (
            <EmptyState
              size="panel"
              icon="plug"
              title="No connections yet"
              description="Connect a container registry for releases, or a tool service like Jira or Cloudflare for your agents. Each project then switches on what it uses."
              action={<Button variant="primary" icon="plus" onClick={onAdd}>Add connection</Button>}
            />
          ) : (
            <Grid cols={2}>
              {connections.map((connection) => (
                <ConnectionCard key={connection.id} connection={connection} testing={testing.has(connection.id)} onTest={() => test(connection.id)} onEdit={(focusToken) => onEdit(connection, focusToken)} onRemove={() => onRemove(connection)} />
              ))}
              {mcpServers.map((server) => <McpCard key={server.id} server={server} onEdit={() => onEditServer(server)} onRemove={() => onRemoveServer(server)} />)}
            </Grid>
          )}
        </Section>
      </Page>
    </>
  );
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
