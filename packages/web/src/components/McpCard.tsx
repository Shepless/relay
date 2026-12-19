import { mcpCardStatus, mcpIsLarge, type McpServer } from '@relay-v3/contract';
import { useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { oauthFailed, SignIn } from './McpSignIn';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Chip } from './relay/Extras';
import { Icon } from './relay/Icon';
import { Column, Divider, Row, Text } from './relay/Layout';
import { ActionMenu } from './relay/Menu';
import { Card, IconTile } from './relay/Panel';
import { StatusBadge, type StatusTone } from './relay/Status';
import { ago } from './work-index';

const STATUS: Readonly<Record<ReturnType<typeof mcpCardStatus>, { readonly label: string; readonly tone: StatusTone }>> = {
  connected: { label: 'Connected', tone: 'completed' },
  untested: { label: 'Not tested', tone: 'planned' },
  error: { label: 'Error', tone: 'failed' },
  auth_required: { label: 'Sign-in needed', tone: 'needs_user' },
};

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

/** The capability badge: Agent tools, with its tool count once probed; amber when the toolset is large. */
function CapabilityBadge({ server }: { readonly server: McpServer }) {
  const label = server.toolCount === null ? 'Agent tools' : `Agent tools · ${server.toolCount} ${server.toolCount === 1 ? 'tool' : 'tools'}`;
  return mcpIsLarge(server)
    ? <Badge className="bg-warning/12 text-warning"><Icon name="triangle-alert" size={12} />{label}</Badge>
    : <Badge><Icon name="wrench" size={12} />{label}</Badge>;
}

interface CardProps {
  readonly server: McpServer;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}

/** One external MCP server as a connection card: what it is, whether it works, and Test, Sign in, Edit and Remove. */
export function McpCard({ server, onEdit, onRemove }: CardProps) {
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
    <Card aria-label={`${server.name}, agent tools`}>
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
        <CapabilityBadge server={server} />
        <AuthChip server={server} />
        {server.transport === 'stdio' && <Text variant="small" muted>Spawns per session</Text>}
      </Row>
      {mcpIsLarge(server) && <Text variant="small" as="p" className="text-warning">Large toolset — keep it on Lead &amp; Playbooks to save context.</Text>}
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
