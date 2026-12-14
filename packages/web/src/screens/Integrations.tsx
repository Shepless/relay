import { INTEGRATION_CATALOG, integrationByKey, type IntegrationConnection, type McpServer } from '@relay-v3/contract';
import { useCallback, useState, type ReactNode } from 'react';
import { IntegrationModal } from '../components/IntegrationModal';
import { IntegrationRemoveDialog } from '../components/IntegrationRemoveDialog';
import { McpServersSection } from '../components/McpServersSection';
import { BrandIcon } from '../components/relay/BrandIcon';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { Banner, Section, Skeleton } from '../components/relay/Extras';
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
const BUILT_IN = INTEGRATION_CATALOG.filter((definition) => definition.builtIn);

/** What the Add/Edit modal is open on: a new connection, or a saved one (token field first when it still needs one). */
type Editing = { readonly connection: IntegrationConnection | null; readonly focusToken: boolean };

/** Every outside service Relay can reach: what is built in, and the host's connections; add one from the header. */
export function Integrations() {
  // bumped by Try again, so a failed read subscribes afresh
  const [attempt, setAttempt] = useState(0);
  return <IntegrationsScreen key={attempt} onRetry={() => setAttempt((count) => count + 1)} />;
}

function IntegrationsScreen({ onRetry }: { readonly onRetry: () => void }) {
  const phone = useMediaQuery(BELOW_MD);
  const view = useView(INTEGRATIONS);
  const listing = useLastReady(view);
  const connections = listing?.connections ?? null;
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removing, setRemoving] = useState<IntegrationConnection | null>(null);
  const add = () => setEditing({ connection: null, focusToken: false });
  let body: ReactNode;
  if (connections !== null) {
    body = <Listing connections={connections} mcpServers={listing?.mcpServers ?? null} onEdit={(connection, focusToken) => setEditing({ connection, focusToken })} onRemove={setRemoving} />;
  } else if (view.status === 'error') {
    body = <ReadFailure message={view.message} onRetry={onRetry} />;
  } else body = <Loading />;
  return (
    <>
      <PageHeader
        title="Integrations"
        meta={phone ? undefined : withHostScope()}
        actions={
          <ButtonGroup>
            {phone ? <IconButton icon="plus" label="Add integration" size="touch" onClick={add} /> : <Button variant="primary" icon="plus" onClick={add}>Add integration</Button>}
          </ButtonGroup>
        }
      />
      {body}
      {editing !== null && <IntegrationModal key={editing.connection?.id ?? 'new'} connection={editing.connection} focusToken={editing.focusToken} onClose={() => setEditing(null)} />}
      {removing !== null && <IntegrationRemoveDialog key={removing.id} connection={removing} onClose={() => setRemoving(null)} />}
    </>
  );
}

function ReadFailure({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <Page gap={4}>
      <Panel tone="failed">
        <PanelRow>
          <p role="alert" className="small m-0 min-w-0 flex-1 break-words text-destructive">Couldn’t load integrations: {message}</p>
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
        <Text variant="small" muted as="p"><span role="status">Loading integrations…</span></Text>
        <Grid cols={2}>{[0, 1].map((index) => <Skeleton key={index} className="h-20 w-full" />)}</Grid>
      </div>
    </Page>
  );
}

interface ListingProps {
  readonly connections: readonly IntegrationConnection[];
  readonly mcpServers: readonly McpServer[] | null;
  readonly onEdit: (connection: IntegrationConnection, focusToken: boolean) => void;
  readonly onRemove: (connection: IntegrationConnection) => void;
}

/** The two sections: Built in, which needs nothing, and Connected, the saved connections. */
function Listing({ connections, mcpServers, onEdit, onRemove }: ListingProps) {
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
        <Section title="Built in" count={BUILT_IN.length} hint="No setup needed">
          <Grid cols={2}>{BUILT_IN.map((definition) => <BuiltInCard key={definition.key} definition={definition} />)}</Grid>
        </Section>
        <Section title="Connected" count={connections.length}>
          {connections.length === 0 ? (
            <EmptyState size="panel" icon="plug" description="No connections yet. Add one to unlock more Areas for your projects." />
          ) : (
            <Grid cols={2}>
              {connections.map((connection) => (
                <ConnectionCard key={connection.id} connection={connection} testing={testing.has(connection.id)} onTest={() => test(connection.id)} onEdit={(focusToken) => onEdit(connection, focusToken)} onRemove={() => onRemove(connection)} />
              ))}
            </Grid>
          )}
        </Section>
        <McpServersSection servers={mcpServers} />
      </Page>
    </>
  );
}

/** An integration's real brand mark in a tile; a connection whose integration this build does not know gets the plug. */
function Mark({ definition }: { readonly definition: Definition | undefined }) {
  return definition === undefined ? <IconTile icon="plug" size="lg" /> : <BrandIcon name={definition.logo} size={20} tile />;
}

/** A built-in integration: always ready, nothing to set up. */
function BuiltInCard({ definition }: { readonly definition: Definition }) {
  return (
    <Card>
      <Row gap={3}>
        <Mark definition={definition} />
        <Column gap={0} className="flex-1">
          <Text variant="label" truncate as="h3">{definition.name}</Text>
          <Text variant="small" muted truncate>{definition.description}</Text>
        </Column>
        <StatusBadge tone="completed">Ready</StatusBadge>
      </Row>
    </Card>
  );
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
    <Card aria-label={connection.label}>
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
      <Divider />
      <Row gap={2} wrap>
        <Detail connection={connection} />
        {connection.status === 'needs_secret' ? (
          <Button size="sm" onClick={() => onEdit(true)}>Add token</Button>
        ) : (
          <Button size="sm" icon="refresh-cw" disabled={testing} onClick={onTest}>{testing ? 'Testing…' : 'Test'}</Button>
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
      {connection.secretHint !== null ? `Token ${connection.secretHint}` : 'No token'}
      {' · '}
      {tested === null ? 'not tested yet' : `tested ${tested}`}
    </Text>
  );
}
