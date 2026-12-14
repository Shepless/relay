import { mcpCardStatus, mcpIsLarge, type McpServer } from '@relay-v3/contract';
import { useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { McpRemoveDialog } from './IntegrationRemoveDialog';
import { Badge } from './relay/Badge';
import { Button, ButtonGroup } from './relay/Button';
import { Chip, Section, Skeleton } from './relay/Extras';
import { Input } from './relay/Form';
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
  /** Hidden until the owner can act on them. */
  readonly onAdd?: () => void;
  readonly onEdit?: (server: McpServer) => void;
}

/** The host's external MCP servers: what each is, whether it works, and Test, Sign in and Remove. */
export function McpServersSection({ servers, onAdd, onEdit }: SectionProps) {
  const [removing, setRemoving] = useState<McpServer | null>(null);
  let body;
  if (servers === null) {
    body = (
      <div aria-busy="true">
        <Grid cols={2}>{[0, 1].map((index) => <Skeleton key={index} className="h-28 w-full" />)}</Grid>
      </div>
    );
  } else if (servers.length === 0) {
    body = (
      <EmptyState
        size="panel"
        icon="plug"
        title="No MCP servers yet"
        description="Add a server to give AI agents extra tools they can call on demand. Each project switches on the ones it wants."
        action={onAdd && <Button size="sm" icon="plus" onClick={onAdd}>Add MCP server</Button>}
      />
    );
  } else {
    body = (
      <Grid cols={2}>
        {servers.map((server) => <McpCard key={server.id} server={server} onEdit={onEdit} onRemove={() => setRemoving(server)} />)}
      </Grid>
    );
  }
  return (
    <>
      <Section title="MCP servers" {...(servers !== null && { count: servers.length })} hint="Tools AI agents can call on demand — enabled per project">
        {servers !== null && servers.length > 0 && onAdd && <ButtonGroup><Button size="sm" icon="plus" onClick={onAdd}>Add MCP server</Button></ButtonGroup>}
        {body}
      </Section>
      {removing !== null && <McpRemoveDialog key={removing.id} server={removing} onClose={() => setRemoving(null)} />}
    </>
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
  readonly onEdit: ((server: McpServer) => void) | undefined;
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
    ...(onEdit ? [{ id: 'edit', label: 'Edit', icon: 'pen-line', onSelect: () => onEdit(server) } as const] : []),
    ...(onEdit ? ['separator' as const] : []),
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

/** An OAuth refresh failure lives on `oauth`, leaving the server's own probe status untouched. */
const oauthFailed = (server: McpServer) => server.authMode === 'oauth' && server.oauth?.status === 'error';

function Footer({ server, status }: StatusProps) {
  const error = status === 'error' ? (oauthFailed(server) ? (server.oauth?.lastError ?? server.lastError) : server.lastError) : null;
  if (error !== null) {
    return <Text variant="small" as="p" className="min-w-0 flex-1 break-words text-destructive">{error}</Text>;
  }
  const used = `Used by ${server.usedByProjects} ${server.usedByProjects === 1 ? 'project' : 'projects'}`;
  return <Text variant="small" muted as="p" className="min-w-0 flex-1">{used} · {server.lastTestedAt === null ? 'not tested yet' : `tested ${ago(server.lastTestedAt)}`}</Text>;
}

const needsSignIn = (server: McpServer, status: StatusProps['status']) => status === 'auth_required' || oauthFailed(server);

/**
 * OAuth sign-in. The tab opens synchronously in the click so popup blockers allow it; if it was blocked the authorization
 * address is shown as a link instead, with a field to paste the address the server sent the owner back to.
 */
function SignIn({ server }: { readonly server: McpServer }) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blockedUrl, setBlockedUrl] = useState<string | null>(null);
  const [pasted, setPasted] = useState('');
  const reconnect = oauthFailed(server);
  const start = () => {
    const tab = window.open('', '_blank');
    // the third-party sign-in page must not be able to script this one
    if (tab !== null) tab.opener = null;
    setBusy(true);
    setError(null);
    setBlockedUrl(null);
    socket.call('integrations.mcp', { op: 'oauthStart', id: server.id, redirectOrigin: window.location.origin }).then(
      ({ authorizationUrl }) => {
        if (authorizationUrl === undefined) throw new Error('the server gave no sign-in address');
        if (tab === null || tab.closed) setBlockedUrl(authorizationUrl);
        else tab.location.href = authorizationUrl;
      },
    ).catch((failure: unknown) => {
      tab?.close();
      setError(`Sign-in failed: ${messageOf(failure)}`);
    }).finally(() => setBusy(false));
  };
  const finish = () => {
    setBusy(true);
    setError(null);
    socket.call('integrations.mcp', { op: 'oauthFinish', id: server.id, callbackUrl: pasted.trim() })
      .then(() => { setBlockedUrl(null); setPasted(''); })
      .catch((failure: unknown) => setError(`Sign-in failed: ${messageOf(failure)}`))
      .finally(() => setBusy(false));
  };
  return (
    <>
      <Button size="sm" icon="key-round" disabled={busy} onClick={start}>{reconnect ? 'Reconnect' : 'Sign in'}</Button>
      {blockedUrl !== null && (
        <Column gap={2} className="w-full">
          <Text variant="small" as="p">Your browser blocked the sign-in tab. <a className="underline" href={blockedUrl} target="_blank" rel="noreferrer">Open the sign-in page</a>, then paste the address you were sent back to.</Text>
          <Row gap={2}>
            <Input size="sm" aria-label="Paste the address you were sent back to" placeholder="Paste the address you were sent back to" value={pasted} onChange={(event) => setPasted(event.target.value)} />
            <Button size="sm" disabled={busy || pasted.trim() === ''} onClick={finish}>Finish</Button>
          </Row>
        </Column>
      )}
      {error !== null && <Text variant="small" as="p" className="w-full break-words text-destructive"><span role="alert">{error}</span></Text>}
    </>
  );
}
