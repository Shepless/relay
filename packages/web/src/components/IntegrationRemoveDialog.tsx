import type { RenderedSurface, IntegrationConnection, McpServer } from '@relay-v3/contract';
import { useEffect, useState, type ReactNode } from 'react';
import { describeSurface } from '../transport/error';
import { useTransport } from '../transport/react';
import { Modal } from '../ui/modal';
import { OwnerSurface } from './relay/OwnerSurface';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { Column, Row, Text } from './relay/Layout';

interface ShellProps {
  readonly title: string;
  readonly description: string;
  readonly warning: ReactNode;
  readonly remove: () => Promise<unknown>;
  readonly onClose: () => void;
}

/** The confirm every removable integration shares: what goes, what depends on it, and the one RPC that removes it. */
function RemoveShell({ title, description, warning, remove, onClose }: ShellProps) {
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const confirm = () => {
    setRemoving(true);
    setError(null);
    remove().then(onClose, (failure: unknown) => {
      setRemoving(false);
      setError(describeSurface(failure));
    });
  };
  return (
    <Modal size="dialog" open onOpenChange={(open) => !open && onClose()} title={title} description={description}>
      <Column gap={3} className="px-4 py-4">
        <Text variant="body" as="p">{description}</Text>
        <p className="small m-0 flex items-start gap-2 rounded-md bg-warning/12 px-2.5 py-2 break-words text-warning">
          <Icon name="triangle-alert" size={14} className="mt-0.5 shrink-0" />
          <span>{warning}</span>
        </p>
        {error !== null && <OwnerSurface variant="inline" prefix="Not removed" surface={error} />}
      </Column>
      <Row justify="end" className="border-t border-border px-4 py-3">
        <Button variant="ghost" autoFocus onClick={onClose}>Cancel</Button>
        <Button variant="danger" disabled={removing} onClick={confirm}>{removing ? 'Removing…' : 'Remove'}</Button>
      </Row>
    </Modal>
  );
}

/**
 * Asks before a connection goes, saying what depends on it: every project deploying through it, and Relay's own
 * updates when it is the update registry connection (read once as the dialog opens).
 */
export function IntegrationRemoveDialog({ connection, onClose }: { readonly connection: IntegrationConnection; readonly onClose: () => void }) {
  const socket = useTransport();
  const [updatesUseIt, setUpdatesUseIt] = useState(false);
  useEffect(() => {
    let live = true;
    socket.call('global.settings.get', {}).then(
      ({ settings }) => live && setUpdatesUseIt(settings.updateConnectionId === connection.id),
      // the warning about projects still stands without it; only the line about updates needs the settings
      () => undefined,
    );
    return () => void (live = false);
  }, [socket, connection.id]);
  return (
    <RemoveShell
      title={`Remove ${connection.label}?`}
      description="Its saved token is deleted from this server."
      warning={
        <>
          Projects that deploy through it can’t push until you pick another connection in their Project Settings → Pipeline.
          {updatesUseIt && ' Relay updates use it too, and fail until you pick another update registry connection in System Settings.'}
        </>
      }
      remove={() => socket.call('integrations.connections', { op: 'remove', id: connection.id })}
      onClose={onClose}
    />
  );
}

/** Asks before an external MCP server goes: its sealed headers, env and sign-in are deleted and every project using it loses its tools. */
export function McpRemoveDialog({ server, onClose }: { readonly server: McpServer; readonly onClose: () => void }) {
  const socket = useTransport();
  const used = server.usedByProjects;
  return (
    <RemoveShell
      title={`Remove ${server.name}?`}
      description="Its saved headers, environment values and sign-in are deleted from this server."
      warning={used === 0 ? 'No project uses it.' : `${used === 1 ? '1 project uses it and loses' : `${used} projects use it and lose`} its tools in new agent sessions.`}
      remove={() => socket.call('integrations.mcp', { op: 'remove', id: server.id })}
      onClose={onClose}
    />
  );
}
