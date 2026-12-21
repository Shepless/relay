import { mcpCardStatus, mcpIsLarge, type McpServer } from '@relay-v3/contract';
import { useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { MCP_PRESETS, presetServers } from './mcp-presets';
import { oauthFailed, SignIn } from './McpSignIn';
import { BrandIcon } from './relay/BrandIcon';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { Column, Text } from './relay/Layout';
import { ActionMenu } from './relay/Menu';
import { StatusIcon, type StatusTone } from './relay/Status';
import { ago } from './work-index';

/** Hairline inset past the 36px leading tile (`px-4 + size-9 + gap-3` mobile, `md:px-3 + size-9 + gap-3` desktop). */
export const CONNECTION_TILE_DIVIDER = 'before:left-16 md:before:left-15';

const STATUS: Readonly<Record<ReturnType<typeof mcpCardStatus>, { readonly label: string; readonly tone: StatusTone }>> = {
  connected: { label: 'Connected', tone: 'completed' },
  untested: { label: 'Not tested', tone: 'planned' },
  error: { label: 'Error', tone: 'failed' },
  auth_required: { label: 'Sign-in needed', tone: 'needs_user' },
};

const GITHUB_PRESET = MCP_PRESETS.find((preset) => preset.id === 'github');

/** Calm glyph + word status shared by registry and agent tool rows; error text takes destructive tint, others stay muted. */
export function ConnectionStatus({ tone, label, suffix }: { readonly tone: StatusTone; readonly label: string; readonly suffix?: string | null }) {
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 text-xs leading-4 whitespace-nowrap ${tone === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}>
      <StatusIcon tone={tone} size={14} />
      <span>{suffix ? `${label} · ${suffix}` : label}</span>
    </span>
  );
}

/** The server's 36px leading tile — GitHub brand when it matches the preset, else its transport glyph — on every connection row. */
export function ServerMark({ server }: { readonly server: McpServer }) {
  if (GITHUB_PRESET !== undefined && presetServers(GITHUB_PRESET, [server]).length > 0) {
    return <BrandIcon name="github" size={20} tile />;
  }
  return (
    <span className="grid size-9 shrink-0 place-items-center rounded-md bg-secondary text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)]">
      <Icon name={server.transport === 'http' ? 'globe' : 'terminal'} size={18} />
    </span>
  );
}

/** Meta-line wording shared by every connection row: `HTTP`/`stdio`, and `N tool(s)` once probed (null before). */
export const transportOf = (server: McpServer): string => (server.transport === 'http' ? 'HTTP' : 'stdio');
export const toolCountOf = ({ toolCount }: McpServer): string | null => (toolCount === null ? null : `${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}`);

/** One quiet meta line: transport, auth mode (or stdio spawn note), probed tool count, project count, and test age when not errored. */
function metaLineOf(server: McpServer, showTested: boolean): string {
  const parts: string[] = [transportOf(server)];
  if (server.transport === 'http') {
    parts.push(server.authMode === 'oauth' ? 'OAuth' : server.authMode === 'headers' ? 'Headers' : 'No auth');
  } else {
    parts.push('Spawns per session');
  }
  const tools = toolCountOf(server);
  if (tools !== null) parts.push(tools);
  parts.push(`Used by ${server.usedByProjects} ${server.usedByProjects === 1 ? 'project' : 'projects'}`);
  if (showTested) {
    parts.push(server.lastTestedAt === null ? 'not tested yet' : `tested ${ago(server.lastTestedAt)}`);
  }
  return parts.join(' · ');
}

interface CardProps {
  readonly server: McpServer;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}

/** One external MCP server as a flat hairline row: brand/transport tile, calm status, one summary line, and trailing actions. */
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
        // some failures (probe cap, OAuth not signed in) are answered but not recorded on the server, so the row must say them
        const saved = servers.find((each) => each.id === server.id);
        if (saved?.status !== 'error' || saved.lastError !== testResult.message) setError(`Test failed: ${testResult.message}`);
      })
      .catch((failure: unknown) => setError(`Test failed: ${messageOf(failure)}`))
      .finally(() => setTesting(false));
  };
  const savedError = status === 'error' ? (oauthFailed(server) ? (server.oauth?.lastError ?? server.lastError) : server.lastError) : null;
  const entry = server.entries[0];
  const items = [
    { id: 'edit', label: 'Edit', icon: 'pen-line', onSelect: onEdit } as const,
    'separator' as const,
    { id: 'remove', label: 'Remove…', icon: 'trash-2', destructive: true, onSelect: onRemove } as const,
  ];
  return (
    <article
      aria-label={`${server.name}, agent tools`}
      className="grid min-w-0 grid-cols-[2.25rem_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 px-4 py-3 md:px-3"
    >
      <ServerMark server={server} />
      <Column gap={0} className="min-w-0 gap-0.5">
        <div className="flex min-h-5 min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <Text variant="label" truncate as="h3">{server.name}</Text>
          <ConnectionStatus tone={badge.tone} label={badge.label} />
        </div>
        <Text variant="small" muted truncate className="font-mono">
          {server.transport === 'http' ? server.url : [server.command, ...server.args].join(' ')}
        </Text>
        <Text variant="small" muted as="p" className="tabular-nums wrap-anywhere">
          {metaLineOf(server, savedError === null)}
        </Text>
        {mcpIsLarge(server) && (
          <p className="small m-0 flex items-start gap-1.5 text-warning">
            <Icon name="triangle-alert" size={14} className="mt-0.5 shrink-0" />
            <span>Large toolset — keep it on Lead &amp; Playbooks to save context.</span>
          </p>
        )}
        {entry !== undefined && (
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 font-mono text-xs text-muted-foreground">
            <Icon name="shield" size={14} className="shrink-0" />
            <span className="truncate">{`${entry.key} · ${entry.hint}`}</span>
          </span>
        )}
        {savedError !== null && (
          <Text variant="small" as="p" className="wrap-anywhere text-destructive">{savedError}</Text>
        )}
        {error !== null && (
          <Text variant="small" as="p" className="wrap-anywhere text-destructive"><span role="alert">{error}</span></Text>
        )}
      </Column>
      <div className="contents md:flex md:shrink-0 md:items-start md:gap-1">
        <div className="col-span-2 col-start-2 flex flex-wrap items-center gap-1.5 md:col-auto md:max-w-sm md:justify-end">
          {needsSignIn(server, status) && <SignIn server={server} />}
          <Button size="sm" icon="refresh-cw" loading={testing} disabled={testing} onClick={runTest}>{testing ? 'Testing…' : 'Test'}</Button>
        </div>
        <ActionMenu
          label={`${server.name} actions`}
          variant="ghost"
          size="sm"
          className="col-start-3 row-start-1 justify-self-end"
          items={items}
        />
      </div>
    </article>
  );
}

const needsSignIn = (server: McpServer, status: ReturnType<typeof mcpCardStatus>) => status === 'auth_required' || oauthFailed(server);
