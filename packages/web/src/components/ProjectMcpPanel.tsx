// Project settings → Pipeline → stage 4, Agent Tools: each project opts into the host's MCP servers one by one (off by
// default) and picks which roles see an enabled one. Servers come from the live `integrations` view; the opt-ins are
// `integrations.mcpBindings`, applied optimistically and rolled back for that server alone when the host refuses.
import { MCP_ROLE_SCOPES, mcpAttachable, mcpCardStatus, mcpIsLarge, type McpRoleScope, type McpServer, type RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useState } from 'react';
import { followLink, openSettings, settingsOverlayHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { cn } from '../ui/cn';
import { useLastReady, useTransport, useView } from '../transport/react';
import { MCP_PRESETS, presetServers } from './mcp-presets';
import { ConnectionStatus } from './McpCard';
import { BrandIcon } from './relay/BrandIcon';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Switch } from './relay/Form';
import { EmptyState, FlatList, FlatListRow, IconTile } from './relay/Panel';
import { PipelineStage, StageRow } from './PipelineStage';
import { SegmentedControl } from './relay/SegmentedControl';

type Bound = ReadonlyMap<string, McpRoleScope>;

const GITHUB_PRESET = MCP_PRESETS.find((preset) => preset.id === 'github');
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

function metaOf(server: McpServer, on: boolean, attachable: boolean): string {
  const parts = [server.transport === 'http' ? 'HTTP' : 'stdio'];
  if (server.toolCount !== null) parts.push(`${server.toolCount} ${server.toolCount === 1 ? 'tool' : 'tools'}`);
  if (!on) parts.push(offNote(server, attachable));
  return parts.join(' · ');
}

function BlockedStatus({ server }: { readonly server: McpServer }) {
  const status = mcpCardStatus(server);
  if (status !== 'error' && status !== 'auth_required') return null;
  return <ConnectionStatus tone={BLOCKED_TONE[status]} label={status === 'error' ? 'Error' : 'Sign-in needed'} />;
}

function ServerMark({ server }: { readonly server: McpServer }) {
  if (GITHUB_PRESET !== undefined && presetServers(GITHUB_PRESET, [server]).length > 0) {
    return (
      <span className="grid size-7 shrink-0 place-items-center rounded-md bg-secondary text-foreground">
        <BrandIcon name="github" size={16} />
      </span>
    );
  }
  return <IconTile icon={server.transport === 'http' ? 'globe' : 'terminal'} size="md" />;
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
    <FlatListRow className="before:left-14 md:before:left-13">
      <div className="grid min-h-12 min-w-0 grid-cols-[1.75rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-2.5 md:flex md:px-3 md:py-2">
        <ServerMark server={server} />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className={attachable || on ? 'label truncate' : 'label truncate text-muted-foreground'}>{server.name}</span>
            {!attachable && <BlockedStatus server={server} />}
          </span>
          <span className="small truncate tabular-nums text-muted-foreground">{metaOf(server, on, attachable)}</span>
        </div>
        <div className="col-start-3 row-start-1 flex shrink-0 items-center md:order-last">
          <Switch aria-label={`Enable ${server.name} for this project`} checked={on} disabled={busy || (!on && !attachable)} onCheckedChange={onToggle} />
        </div>
        {on && (
          <div className="col-span-2 col-start-2 flex min-w-0 md:col-auto">
            <SegmentedControl size="sm" aria-label={`${server.name} role scope`} items={scopeItems} value={scope} onValueChange={(next) => isScope(next) && onScope(next)} />
          </div>
        )}
      </div>
    </FlatListRow>
  );
}

function Empty() {
  return (
    <EmptyState
      size="panel"
      icon="plug"
      description="Add connections with tools in System Settings → Connections to enable them for this project."
      action={<Button size="sm" iconRight="external-link" onClick={() => openSettings('connections', 'tools')}>Open Connections</Button>}
    />
  );
}

function ReadError({ error, onRetry }: { readonly error: string; readonly onRetry: () => void }) {
  return (
    <EmptyState
      size="panel"
      tone="error"
      icon="circle-alert"
      description={error}
      action={<Button size="sm" icon="rotate-cw" onClick={onRetry}>Try again</Button>}
    />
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

function ManageLink({ className }: { readonly className?: string }) {
  const location = useLocation();
  return <a className={cn('small text-primary underline-offset-4 hover:underline', className)} href={settingsOverlayHref(location, 'connections', 'tools')} onClick={followLink}>Manage connections</a>;
}

const HEADER = { step: 4, title: 'Agent Tools', sub: 'Connections whose tools this project’s agents may call. Off by default.' } as const;

function actionsOf(servers: readonly McpServer[], bound: Bound) {
  if (servers.length === 0) return null;
  const on = servers.filter(({ id }) => bound.has(id)).length;
  return <><span className="text-xs font-medium tabular-nums text-muted-foreground">{on} of {servers.length} on</span><ManageLink className="hidden md:inline" /></>;
}

export function ProjectMcpPanel({ projectId }: { readonly projectId: string }) {
  const servers = useLastReady(useView({ name: 'integrations' }))?.mcpServers ?? null;
  const { bound, error, busy, read, change } = useMcpBindings(projectId);
  if (servers === null || bound === null) {
    return (
      <PipelineStage {...HEADER} flush>
        {error === null ? <StageRow><Skeleton className="h-10 w-full" /></StageRow> : bound === null && <ReadError error={error} onRetry={read} />}
      </PipelineStage>
    );
  }
  return (
    <PipelineStage {...HEADER} flush actions={actionsOf(servers, bound)}>
      {servers.length === 0 ? <Empty /> : (
        <FlatList aria-label="Agent tools" className="max-md:-mx-4">
          {servers.map((server) => (
            <ServerRow
              key={server.id} server={server} scope={bound.get(server.id)} busy={busy.has(server.id)}
              // switching on omits the scope, so the host keeps one it already has or takes the server's default
              onToggle={(enabled) => change(server.id, enabled, undefined, enabled ? server.defaultScope : undefined)}
              onScope={(scope) => change(server.id, true, scope, scope)}
            />
          ))}
        </FlatList>
      )}
      {servers.length > 0 && <StageRow className="md:hidden"><ManageLink /></StageRow>}
      {error !== null && <StageRow><p role="alert" className="small text-destructive">{error}</p></StageRow>}
    </PipelineStage>
  );
}
