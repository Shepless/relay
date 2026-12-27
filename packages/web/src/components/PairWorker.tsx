import type { RpcOutput } from '@relay-v3/contract';
import { useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { Modal } from '../ui/modal';
import { Button } from './relay/Button';
import { Field, Input } from './relay/Form';

type Pairing = NonNullable<RpcOutput<'global.workers'>['pairing']>;

/** A value to paste on the other machine, with its Copy button. */
function Copyable({ label, value, onFailure }: { readonly label: string; readonly value: string; readonly onFailure: (message: string) => void }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const written = navigator.clipboard === undefined ? Promise.reject(new Error('No clipboard outside a secure context')) : navigator.clipboard.writeText(value);
    written.then(() => setCopied(true), (error: unknown) => onFailure(`Copy failed: ${messageOf(error)}`));
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="small font-medium text-muted-foreground">{label}</span>
      <div className="flex min-w-0 items-center gap-2">
        <code aria-label={label} className="min-w-0 flex-1 rounded-md border border-field-edge bg-composer px-2.5 py-1.5 text-xs break-all select-all">{value}</code>
        <Button size="sm" icon={copied ? 'check' : 'copy'} aria-label={`Copy ${label.toLowerCase()}`} onClick={copy}>{copied ? 'Copied' : 'Copy'}</Button>
      </div>
    </div>
  );
}

/** Asks for a single-use pairing code, then shows it with the command to run on the new Linux machine. */
export function PairWorker({ open, onClose, onPaired }: { readonly open: boolean; readonly onClose: () => void; readonly onPaired: (state: RpcOutput<'global.workers'>) => void }) {
  const socket = useTransport();
  const [name, setName] = useState('');
  const [serverUrl, setServerUrl] = useState(() => window.location.origin);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const create = () => {
    setBusy(true);
    setFailure(null);
    const given = { ...(name.trim() === '' ? {} : { name: name.trim() }), ...(serverUrl.trim() === '' ? {} : { serverUrl: serverUrl.trim() }) };
    socket
      .call('global.workers', { op: 'pair', ...given })
      .then(
        (state) => {
          setPairing(state.pairing ?? null);
          onPaired(state);
        },
        (error: unknown) => setFailure(messageOf(error)),
      )
      .finally(() => setBusy(false));
  };

  return (
    <Modal size="dialog" open={open} onOpenChange={(next) => !next && onClose()} title="Pair a worker" description="Join a Linux machine to this Relay server">
      <form className="flex min-w-0 flex-col gap-4 p-4" onSubmit={(event) => { event.preventDefault(); create(); }}>
        {pairing === null ? (
          <>
            <Field label="Name" hint="Optional. How the machine is listed here.">
              <Input aria-label="Worker name" maxLength={64} placeholder="Linux worker" className="max-md:text-base" value={name} onChange={(event) => setName(event.target.value)} />
            </Field>
            <Field label="Server address" hint="The address the new machine uses to reach this Relay server: HTTPS, a private network or Tailscale.">
              <Input code aria-label="Server address" className="max-md:text-base" value={serverUrl} onChange={(event) => setServerUrl(event.target.value)} />
            </Field>
          </>
        ) : (
          <>
            <p className="text-sm">Run this command on the new machine, then paste the code when it asks.</p>
            <Copyable label="Join command" value={pairing.command} onFailure={setFailure} />
            <Copyable label="Pairing code" value={pairing.code} onFailure={setFailure} />
            <p className="small text-muted-foreground">The code works once, until {new Date(pairing.expiresAt).toLocaleTimeString()}.</p>
          </>
        )}
        {failure !== null && <p role="alert" className="small text-destructive">{failure}</p>}
        <div className="flex justify-end gap-2">
          <Button size="sm" onClick={onClose}>{pairing === null ? 'Cancel' : 'Done'}</Button>
          {pairing === null && <Button size="sm" type="submit" variant="primary" loading={busy}>Create code</Button>}
        </div>
      </form>
    </Modal>
  );
}
