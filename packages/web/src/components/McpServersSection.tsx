import { mcpCardStatus, mcpIsLarge, type McpServer } from '@relay-v3/contract';
import { useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { McpRemoveDialog } from './IntegrationRemoveDialog';
import { McpServerSheet } from './McpServerSheet';
import { oauthFailed, SignIn } from './McpSignIn';
import { Badge } from './relay/Badge';
import { Button, ButtonGroup } from './relay/Button';
import { Chip, Section, Skeleton } from './relay/Extras';
import { Icon } from './relay/Icon';
import { Column, Divider, Grid, Row, Text } from './relay/Layout';
import { ActionMenu } from './relay/Menu';
import { Card, EmptyState, IconTile } from './relay/Panel';
import { StatusBadge, type StatusTone } from './relay/Status';
import { ago } from './WorkBoard';

const STATUS: Readonly<Record<ReturnType<typeof mcpCardStatus>, { readonly label: string; readonly tone: StatusTone }>> = {
  connected: { label: 'Connected', tone: 'completed' },
  untested: { label: 'Not tested', tone: 'planned' },
  error: { label: 'Error', tone: 'failed' },
  auth_required: { label: 'Sign-in needed', tone: 'needs_user' },
};

interface SectionProps {
  /** The servers from the `integrations` view; null until it has a value. */
  readonly servers: readonly McpServer[] | null;
}

/** The host's external MCP servers: what each is, whether it works, and Add, Edit, Test, Sign in and Remove. */
export function McpServersSection({ servers }: SectionProps) {
  const [removing, setRemoving] = useState<McpServer | null>(null);
  // the id, not the server, so the open sheet follows the live view (an OAuth sign-in lands while it is open)
  const [sheet, setSheet] = useState<'new' | string | null>(null);
  const onAdd = () => setSheet('new');
  const editing = sheet === null || sheet === 'new' ? null : (servers?.find((each) => each.id === sheet) ?? null);
  return (
    <>
      <Section title="MCP servers" {...(servers !== null && { count: servers.length })} hint="Tools AI agents can call on demand — enabled per project">
        {servers !== null && servers.length > 0 && <ButtonGroup><Button size="sm" icon="plus" onClick={onAdd}>Add MCP server</Button></ButtonGroup>}
        <SectionBody servers={servers} onAdd={onAdd} onEdit={(server) => setSheet(server.id)} onRemove={setRemoving} />
      </Section>
      {removing !== null && <McpRemoveDialog key={removing.id} server={removing} onClose={() => setRemoving(null)} />}
      {sheet !== null && (sheet === 'new' || editing !== null) && <McpServerSheet key={sheet} server={editing} onClose={() => setSheet(null)} />}
    </>
  );
}

interface BodyProps extends SectionProps {
  readonly onAdd: () => void;
  readonly onEdit: (server: McpServer) => void;
  readonly onRemove: (server: McpServer) => void;
}

function SectionBody({ servers, onAdd, onEdit, onRemove }: BodyProps) {
  if (servers === null) {
    return (
      <div aria-busy="true">
        <Grid cols={2}>{[0, 1].map((index) => <Skeleton key={index} className="h-28 w-full" />)}</Grid>
      </div>
    );
  }
  if (servers.length === 0) {
    return (
      <EmptyState
        size="panel"
        icon="plug"
        title="No MCP servers yet"
        description="Add a server to give AI agents extra tools they can call on demand. Each project switches on the ones it wants."
        action={<Button size="sm" icon="plus" onClick={onAdd}>Add MCP server</Button>}
      />
    );
  }
  return (
    <Grid cols={2}>
      {servers.map((server) => <McpCard key={server.id} server={server} onEdit={() => onEdit(server)} onRemove={() => onRemove(server)} />)}
    </Grid>
  );
}

/** How the server authenticates: OAuth (alongside any custom header it also sends), its first sealed or plain entry, or the bare mode. */
function AuthChip({ server }: { readonly server: McpServer }) {
  const entry = server.entries[0];
  const entryChip = entry !== undefined && <Chip icon="key-round" code>{`${entry.key} · ${entry.hint}`}</Chip>;
  if (server.authMode === 'oauth') return <><Chip icon="shield">OAuth</Chip>{entryChip}</>;
  if (entryChip !== false) return entryChip;
  if (server.transport === 'stdio') return null;
  // a headers server added without any header yet (e.g. by Lead's mcp_add) is not the same as one that needs none
  return <Chip icon="shield">{server.authMode === 'headers' ? 'Headers' : 'No auth'}</Chip>;
}

function ToolsBadge({ server }: { readonly server: McpServer }) {
  if (server.toolCount === null) return null;
  const label = `${server.toolCount} ${server.toolCount === 1 ? 'tool' : 'tools'}`;
  return mcpIsLarge(server)
    ? <Badge className="bg-warning/12 text-warning"><Icon name="triangle-alert" size={12} />{label}</Badge>
    : <Badge>{label}</Badge>;
}

interface CardProps {
  readonly server: McpServer;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}

function McpCard({ server, onEdit, onRemove }: CardProps) {
  const status = mcpCardStatus(server);
  const badge = STATUS[status];
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // a saved server's test records its outcome on the server, which the view then pushes
  const socket = useTransport();
  const runTest = () => {
    setTesting(true);
    setError(null);
    socket.call('integrations.mcp', { op: 'test', id: server.id })
      .then(({ servers, testResult }) => {
        if (testResult === undefined || testResult.ok) return;
        // some failures (probe cap, OAuth not signed in) are answered but not recorded on the server, so the card must say them
        const saved = servers.find((each) => each.id === server.id);
        if (saved?.status !== 'error' || saved.lastError !== testResult.message) setError(`Test failed: ${testResult.message}`);
      })
      .catch((failure: unknown) => setError(`Test failed: ${messageOf(failure)}`))
      .finally(() => setTesting(false));
  };
  const items = [
    { id: 'edit', label: 'Edit', icon: 'pen-line', onSelect: onEdit } as const,
    'separator' as const,
    { id: 'remove', label: 'Remove…', icon: 'trash-2', destructive: true, onSelect: onRemove } as const,
  ];
  return (
    <Card aria-label={`${server.name} MCP server`}>
      <Row gap={3}>
        <IconTile icon={server.transport === 'http' ? 'globe' : 'terminal'} size="lg" />
        <Column gap={0} className="min-w-0 flex-1">
          <Text variant="label" truncate as="h3">{server.name}</Text>
          <Text variant="small" muted truncate className="font-mono">{server.transport === 'http' ? server.url : [server.command, ...server.args].join(' ')}</Text>
        </Column>
        <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
        <ActionMenu label={`${server.name} actions`} variant="ghost" size="sm" items={items} />
      </Row>
      <Row gap={2} wrap>
        <Badge variant="outline">{server.transport === 'http' ? 'HTTP' : 'Command'}</Badge>
        <ToolsBadge server={server} />
        <AuthChip server={server} />
        {server.transport === 'stdio' && <Text variant="small" muted>Spawns per session</Text>}
      </Row>
      {mcpIsLarge(server) && <Text variant="small" as="p" className="text-warning">Large toolset — keep on Lead &amp; Playbooks only to save context.</Text>}
      <Divider />
      <Row gap={2} wrap>
        <Footer server={server} status={status} />
        {needsSignIn(server, status) && <SignIn server={server} />}
        <Button size="sm" icon="refresh-cw" loading={testing} disabled={testing} onClick={runTest}>{testing ? 'Testing…' : 'Test'}</Button>
      </Row>
      {error !== null && <Text variant="small" as="p" className="break-words text-destructive"><span role="alert">{error}</span></Text>}
    </Card>
  );
}

interface StatusProps {
  readonly server: McpServer;
  readonly status: ReturnType<typeof mcpCardStatus>;
}

function Footer({ server, status }: StatusProps) {
  const error = status === 'error' ? (oauthFailed(server) ? (server.oauth?.lastError ?? server.lastError) : server.lastError) : null;
  if (error !== null) {
    return <Text variant="small" as="p" className="min-w-0 flex-1 break-words text-destructive">{error}</Text>;
  }
  const used = `Used by ${server.usedByProjects} ${server.usedByProjects === 1 ? 'project' : 'projects'}`;
  return <Text variant="small" muted as="p" className="min-w-0 flex-1">{used} · {server.lastTestedAt === null ? 'not tested yet' : `tested ${ago(server.lastTestedAt)}`}</Text>;
}

const needsSignIn = (server: McpServer, status: StatusProps['status']) => status === 'auth_required' || oauthFailed(server);
