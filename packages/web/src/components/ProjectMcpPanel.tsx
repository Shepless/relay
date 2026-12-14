// Project settings → Pipeline → stage 4, Agent Tools: each project opts into the host's MCP servers one by one (off by
// default) and picks which roles see an enabled one. Servers come from the live `integrations` view; the opt-ins are
// `integrations.mcpBindings`, applied optimistically and rolled back for that server alone when the host refuses.
import { MCP_ROLE_SCOPES, mcpAttachable, mcpCardStatus, mcpIsLarge, type McpRoleScope, type McpServer, type RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useState } from 'react';
import { navigate, settingsHref } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { cn } from '../ui/cn';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Switch } from './relay/Form';
import { Icon } from './relay/Icon';
import { PanelRow } from './relay/Panel';
import { PipelineStage } from './PipelineStage';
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

function offNote(server: McpServer, attachable: boolean): string {
  if (!attachable) return mcpCardStatus(server) === 'auth_required' ? 'Sign in under Connections first' : 'Fix its connection first';
  return mcpIsLarge(server) ? 'Off — large toolset, best kept on Lead & Playbooks' : 'Off — agents in this project can’t see it';
}

function BlockedBadge({ server }: { readonly server: McpServer }) {
  const status = mcpCardStatus(server);
  if (status !== 'error' && status !== 'auth_required') return null;
  return <StatusBadge tone={BLOCKED_TONE[status]}>{status === 'error' ? 'Error' : 'Sign-in needed'}</StatusBadge>;
}

function ServerTitle({ server, attachable, on }: { readonly server: McpServer; readonly attachable: boolean; readonly on: boolean }) {
  const http = server.transport === 'http';
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-2 gap-y-1">
      <span className={attachable || on ? 'label truncate' : 'label truncate text-muted-foreground'}>{server.name}</span>
      <Badge variant="outline">{http ? 'HTTP' : 'Command'}</Badge>
      {server.toolCount !== null && <Badge>{server.toolCount} {server.toolCount === 1 ? 'tool' : 'tools'}</Badge>}
      {!attachable && <BlockedBadge server={server} />}
    </span>
  );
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
  // a scope change re-sends `enabled: true`, which the host refuses for a server it can't attach, and must not overlap
  // the server's in-flight change, whose rollback would then restore the other's unconfirmed state
  const scopeItems = busy || !attachable ? SCOPE_ITEMS.map((item) => ({ ...item, disabled: true })) : SCOPE_ITEMS;
  return (
    <PanelRow className="flex-wrap md:flex-nowrap">
      <span className="grid size-8 shrink-0 place-items-center rounded-md bg-secondary text-muted-foreground"><Icon name={server.transport === 'http' ? 'globe' : 'terminal'} /></span>
      <div className="flex min-w-0 flex-1 flex-col">
        <ServerTitle server={server} attachable={attachable} on={on} />
        {!on && <span className="small truncate text-muted-foreground">{offNote(server, attachable)}</span>}
      </div>
      {on && <SegmentedControl size="sm" aria-label={`${server.name} role scope`} items={scopeItems} value={scope} onValueChange={(next) => isScope(next) && onScope(next)} />}
      <Switch aria-label={`Enable ${server.name} for this project`} checked={on} disabled={busy || (!on && !attachable)} onCheckedChange={onToggle} />
    </PanelRow>
  );
}

function Empty({ projectId }: { readonly projectId: string }) {
  return (
    <PanelRow className="flex-col justify-center py-6 text-center">
      <Icon name="plug" className="text-muted-foreground" />
      <p className="small text-muted-foreground">Add connections with tools in System Settings → Connections to enable them for this project.</p>
      <Button size="sm" iconRight="external-link" onClick={() => navigate(settingsHref('connections', projectId))}>Open Connections</Button>
    </PanelRow>
  );
}

function ReadError({ error, onRetry }: { readonly error: string; readonly onRetry: () => void }) {
  return (
    <PanelRow top>
      <div className="flex min-w-0 flex-col items-start gap-3">
        <p role="alert" className="text-sm break-words text-destructive">{error}</p>
        <Button size="sm" icon="rotate-cw" onClick={onRetry}>Try again</Button>
      </div>
    </PanelRow>
  );
}

/** The project's opt-ins: read once, then changed one server at a time with a per-server rollback on refusal. */
function useMcpBindings(projectId: string) {
  const socket = useTransport();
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
    if (bound === null || busy.has(serverId)) return;
    const before = bound.get(serverId);
    setError(null);
    setBusy((now) => new Set(now).add(serverId));
    setBound((now) => restored(now ?? bound, serverId, optimistic));
    const settle = () => setBusy((now) => new Set([...now].filter((id) => id !== serverId)));
    socket.call('integrations.mcpBindings', { op: 'set', serverId, enabled, ...(scope === undefined ? {} : { scope }) }, projectId).then(
      // only this server's entry: another server's change may still be in flight, and answers can arrive out of order
      (answer) => (setBound((now) => restored(now ?? bound, serverId, boundOf(answer).get(serverId))), settle()),
      (failure: unknown) => (setBound((now) => restored(now ?? bound, serverId, before)), setError(`Not saved: ${messageOf(failure)}`), settle()),
    );
  };
  return { bound, error, busy, read, change };
}

function ManageLink({ projectId, className }: { readonly projectId: string; readonly className?: string }) {
  return <a className={cn('small text-primary underline-offset-4 hover:underline', className)} href={settingsHref('connections', projectId)}>Manage connections</a>;
}

const HEADER = { step: 4, title: 'Agent Tools', sub: 'Connections whose tools this project’s agents may call. Off by default.' } as const;

function actionsOf(servers: readonly McpServer[], bound: Bound, projectId: string) {
  if (servers.length === 0) return null;
  const on = servers.filter(({ id }) => bound.has(id)).length;
  return <><span className="text-xs font-medium tabular-nums text-muted-foreground">{on} of {servers.length} on</span><ManageLink projectId={projectId} className="hidden md:inline" /></>;
}

export function ProjectMcpPanel({ projectId }: { readonly projectId: string }) {
  const servers = useLastReady(useView({ name: 'integrations' }))?.mcpServers ?? null;
  const { bound, error, busy, read, change } = useMcpBindings(projectId);
  if (servers === null || bound === null) {
    return (
      <PipelineStage {...HEADER}>
        {error === null ? <PanelRow><Skeleton className="h-8 w-full" /></PanelRow> : bound === null && <ReadError error={error} onRetry={read} />}
      </PipelineStage>
    );
  }
  return (
    <PipelineStage {...HEADER} actions={actionsOf(servers, bound, projectId)}>
      {servers.length === 0 && <Empty projectId={projectId} />}
      {servers.map((server) => (
        <ServerRow
          key={server.id} server={server} scope={bound.get(server.id)} busy={busy.has(server.id)}
          // switching on omits the scope, so the host keeps one it already has or takes the server's default
          onToggle={(enabled) => change(server.id, enabled, undefined, enabled ? server.defaultScope : undefined)}
          onScope={(scope) => change(server.id, true, scope, scope)}
        />
      ))}
      {servers.length > 0 && <PanelRow className="md:hidden"><ManageLink projectId={projectId} /></PanelRow>}
      {error !== null && <PanelRow><p role="alert" className="small text-destructive">{error}</p></PanelRow>}
    </PipelineStage>
  );
}
