import type { IntegrationConnection } from '@relay-v3/contract';
import { useEffect, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { Modal } from '../ui/modal';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { Column, Row, Text } from './relay/Layout';

/**
 * Asks before a connection goes, saying what depends on it: every project deploying through it, and Relay's own
 * updates when it is the update registry connection (read once as the dialog opens).
 */
export function IntegrationRemoveDialog({ connection, onClose }: { readonly connection: IntegrationConnection; readonly onClose: () => void }) {
  const socket = useTransport();
  const [updatesUseIt, setUpdatesUseIt] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    socket.call('global.settings.get', {}).then(
      ({ settings }) => live && setUpdatesUseIt(settings.updateConnectionId === connection.id),
      // the warning about projects still stands without it; only the line about updates needs the settings
      () => undefined,
    );
    return () => void (live = false);
  }, [socket, connection.id]);
  const remove = () => {
    setRemoving(true);
    setError(null);
    socket.call('integrations.connections', { op: 'remove', id: connection.id }).then(onClose, (failure: unknown) => {
      setRemoving(false);
      setError(`Not removed: ${messageOf(failure)}`);
    });
  };
  const title = `Remove ${connection.label}?`;
  return (
    <Modal size="dialog" open onOpenChange={(open) => !open && onClose()} title={title} description="Its saved token is deleted from this server.">
      <Column gap={3} className="px-4 py-4">
        <Text variant="body" as="p">Its saved token is deleted from this server.</Text>
        <p className="small m-0 flex items-start gap-2 rounded-md bg-warning/12 px-2.5 py-2 break-words text-warning">
          <Icon name="triangle-alert" size={14} className="mt-0.5 shrink-0" />
          <span>
            Projects that deploy through it can’t push until you pick another connection in their Project Settings → Integrations.
            {updatesUseIt && ' Relay updates use it too, and fail until you pick another update registry connection in System Settings.'}
          </span>
        </p>
        {error !== null && <div role="alert"><Text variant="small" as="p" className="break-words text-destructive">{error}</Text></div>}
      </Column>
      <Row justify="end" className="border-t border-border px-4 py-3">
        <Button variant="ghost" autoFocus onClick={onClose}>Cancel</Button>
        <Button variant="danger" disabled={removing} onClick={remove}>{removing ? 'Removing…' : 'Remove'}</Button>
      </Row>
    </Modal>
  );
}
