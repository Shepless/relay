// Project settings → Integrations → External MCP servers: each project opts into the host's MCP servers one by one (off by
// default) and picks which roles see an enabled one. Servers come from the live `integrations` view; the opt-ins are
// `integrations.mcpBindings`, applied optimistically and rolled back for that server alone when the host refuses.
import { MCP_ROLE_SCOPES, mcpAttachable, mcpCardStatus, mcpIsLarge, type McpRoleScope, type McpServer, type RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useState } from 'react';
import { navigate, settingsHref } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Switch } from './relay/Form';
import { Icon } from './relay/Icon';
import { Panel, PanelRow } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { StatusBadge } from './relay/Status';

type Bound = ReadonlyMap<string, McpRoleScope>;

const SCOPE_LABEL: Readonly<Record<McpRoleScope, string>> = { lead_and_playbooks: 'Lead & Playbooks', all_agents: 'All agents' };
const SCOPE_ITEMS = MCP_ROLE_SCOPES.map((value) => ({ value, label: SCOPE_LABEL[value] }));
const isScope = (value: string): value is McpRoleScope => MCP_ROLE_SCOPES.some((scope) => scope === value);
const boundOf = ({ bindings }: RpcOutput<'integrations.mcpBindings'>): Bound => new Map(bindings.map(({ serverId, scope }) => [serverId, scope]));

/** The server's rolled-back entry: `before` is what the project had for it ahead of the change (undefined = off). */
function restored(current: Bound, serverId: string, before: McpRoleScope | undefined): Bound {
  const next = new Map(current);
  if (before === undefined) next.delete(serverId);
  else next.set(serverId, before);
  return next;
}

/** What a not-attachable server says instead of its off note. */
const BLOCKED_TONE = { error: 'failed', auth_required: 'needs_user' } as const;

function offNote(server: McpServer): string {
  return mcpIsLarge(server) ? 'Off — large toolset, best kept on Lead & Playbooks' : 'Off — agents in this project can’t see it';
}

function ServerRow({ server, scope, busy, onToggle, onScope }: {
  readonly server: McpServer;
  /** The scope it is on at; undefined while off. */
  readonly scope: McpRoleScope | undefined;
  readonly busy: boolean;
  readonly onToggle: (enabled: boolean) => void;
  readonly onScope: (scope: McpRoleScope) => void;
}) {
  const on = scope !== undefined;
  const attachable = mcpAttachable(server);
  const status = mcpCardStatus(server);
  return (
    <PanelRow className="flex-wrap md:flex-nowrap">
      <span className="grid size-8 shrink-0 place-items-center rounded-md bg-secondary text-muted-foreground"><Icon name={server.transport === 'http' ? 'globe' : 'terminal'} /></span>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-2">
          <span className={attachable || on ? 'label truncate' : 'label truncate text-muted-foreground'}>{server.name}</span>
          <Badge variant="outline">{server.transport === 'http' ? 'HTTP' : 'Command'}</Badge>
          {server.toolCount !== null && <Badge>{server.toolCount} {server.toolCount === 1 ? 'tool' : 'tools'}</Badge>}
          {!attachable && (status === 'error' || status === 'auth_required') && <StatusBadge tone={BLOCKED_TONE[status]}>{status === 'error' ? 'Error' : 'Sign-in needed'}</StatusBadge>}
        </span>
        {!on && <span className="small truncate text-muted-foreground">{attachable ? offNote(server) : 'Fix its connection in System settings first'}</span>}
      </div>
      {on && <SegmentedControl size="sm" aria-label={`${server.name} role scope`} items={SCOPE_ITEMS} value={scope} onValueChange={(next) => isScope(next) && onScope(next)} />}
      <Switch aria-label={`Enable ${server.name} for this project`} checked={on} disabled={busy || (!on && !attachable)} onCheckedChange={onToggle} />
    </PanelRow>
  );
}

function Empty({ projectId }: { readonly projectId: string }) {
  return (
    <PanelRow className="flex-col justify-center py-6 text-center">
      <Icon name="plug" className="text-muted-foreground" />
      <p className="small text-muted-foreground">Add MCP servers in System settings → Integrations to enable them for this project.</p>
      <Button size="sm" iconRight="external-link" onClick={() => navigate(settingsHref('integrations', projectId))}>Open System settings</Button>
    </PanelRow>
  );
}

export function ProjectMcpPanel({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const servers = useLastReady(useView({ name: 'integrations' }))?.mcpServers ?? null;
  const [bound, setBound] = useState<Bound | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());

  const read = useCallback(() => {
    setError(null);
    socket.call('integrations.mcpBindings', { op: 'get' }, projectId).then(
      (answer) => setBound(boundOf(answer)),
      (failure: unknown) => setError(`Could not read: ${messageOf(failure)}`),
    );
  }, [socket, projectId]);
  useEffect(read, [read]);

  const change = (serverId: string, enabled: boolean, scope: McpRoleScope | undefined, optimistic: McpRoleScope | undefined) => {
    if (bound === null) return;
    const before = bound.get(serverId);
    setError(null);
    setBusy((now) => new Set(now).add(serverId));
    setBound((now) => restored(now ?? bound, serverId, optimistic));
    const settle = () => setBusy((now) => new Set([...now].filter((id) => id !== serverId)));
    socket.call('integrations.mcpBindings', { op: 'set', serverId, enabled, ...(scope === undefined ? {} : { scope }) }, projectId).then(
      (answer) => (setBound(boundOf(answer)), settle()),
      (failure: unknown) => (setBound((now) => restored(now ?? bound, serverId, before)), setError(`Not saved: ${messageOf(failure)}`), settle()),
    );
  };

  const on = servers === null || bound === null ? 0 : servers.filter(({ id }) => bound.has(id)).length;
  const ready = servers !== null && bound !== null;
  const manage = <a className="small hidden text-primary underline-offset-4 hover:underline md:inline" href={settingsHref('integrations', projectId)}>Manage in System settings → Integrations</a>;
  const header = ready && servers.length > 0 ? { count: `${on} of ${servers.length} on`, actions: manage } : {};
  return (
    <Panel title="External MCP servers" {...header}>
      {error !== null && bound === null && (
        <PanelRow top>
          <div className="flex min-w-0 flex-col items-start gap-3">
            <p role="alert" className="text-sm break-words text-destructive">{error}</p>
            <Button size="sm" icon="rotate-cw" onClick={read}>Try again</Button>
          </div>
        </PanelRow>
      )}
      {!ready && error === null && <PanelRow><Skeleton className="h-8 w-full" /></PanelRow>}
      {ready && servers.length === 0 && <Empty projectId={projectId} />}
      {ready && servers.map((server) => (
        <ServerRow
          key={server.id} server={server} scope={bound.get(server.id)} busy={busy.has(server.id)}
          // switching on omits the scope, so the host keeps one it already has or takes the server's default
          onToggle={(enabled) => change(server.id, enabled, undefined, enabled ? server.defaultScope : undefined)}
          onScope={(scope) => change(server.id, true, scope, scope)}
        />
      ))}
      {ready && error !== null && <PanelRow><p role="alert" className="small text-destructive">{error}</p></PanelRow>}
    </Panel>
  );
}
