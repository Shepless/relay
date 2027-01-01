import { type RenderedSurface, isLoopbackUrl, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { useState, type FormEvent, type ReactNode } from 'react';
import { describeSurface } from '../transport/error';
import { useTransport } from '../transport/react';
import { Modal } from '../ui/modal';
import { OwnerSurface } from './relay/OwnerSurface';
import { Button } from './relay/Button';
import { Field, Input } from './relay/Form';
import { SegmentedControl } from './relay/SegmentedControl';
import { StatusIcon, type StatusTone } from './relay/Status';

type State = RpcOutput<'global.workers'>;
type Setup = State['setups'][number];
type Mode = 'ssh' | 'manual';
type Change = Extract<RpcInput<'global.workers'>, { op: 'sshSetup' }>;
type Send = (change: Change, then?: (state: State) => void) => void;

const INSTALL_COMMAND = 'curl -fsSL https://raw.githubusercontent.com/Shepless/relay/main/install.sh | sh -s -- --no-service';
const MODES = [
  { value: 'ssh', label: 'Set up over SSH' },
  { value: 'manual', label: 'Manual install' },
];
const STEP_TONE: Readonly<Record<Setup['steps'][number]['status'], StatusTone>> = {
  pending: 'planned', running: 'building', done: 'completed', failed: 'failed',
};

/** A value to paste on the other machine, with its Copy button. */
function Copyable({ label, value, onFailure }: { readonly label: string; readonly value: string; readonly onFailure: (message: RenderedSurface) => void }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const written = navigator.clipboard === undefined ? Promise.reject(new Error('Open Relay over HTTPS to copy to the clipboard.')) : navigator.clipboard.writeText(value);
    written.then(() => setCopied(true), (error: unknown) => onFailure(describeSurface(error)));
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

interface Fields {
  readonly name: string;
  readonly setName: (name: string) => void;
  readonly serverUrl: string;
  readonly setServerUrl: (url: string) => void;
}

function ServerAddress({ serverUrl, setServerUrl }: Pick<Fields, 'serverUrl' | 'setServerUrl'>) {
  const problem = isLoopbackUrl(serverUrl.trim()) ? { error: 'This address only works on the Relay computer itself. Enter one the new machine can reach.' } : {};
  return (
    <Field label="Server address" hint="The address the new machine uses to reach this Relay server: HTTPS, a private network or Tailscale." {...problem}>
      <Input code aria-label="Server address" className="max-md:text-base" value={serverUrl} onChange={(event) => setServerUrl(event.target.value)} />
    </Field>
  );
}

function CommonFields({ name, setName, serverUrl, setServerUrl }: Fields) {
  return (
    <>
      <Field label="Name" hint="Optional. How the machine is listed here.">
        <Input aria-label="Worker name" maxLength={64} placeholder="Remote worker" className="max-md:text-base" value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <ServerAddress serverUrl={serverUrl} setServerUrl={setServerUrl} />
    </>
  );
}

const Actions = ({ onClose, closeLabel, children }: { readonly onClose: () => void; readonly closeLabel: string; readonly children?: ReactNode }) => (
  <div className="flex justify-end gap-2">
    <Button size="sm" onClick={onClose}>{closeLabel}</Button>
    {children}
  </div>
);

/** Adds a Linux or macOS machine: set it up over SSH or run a command on it, or run one command on it. */
export function PairWorker({ open, onClose, state, onState }: {
  readonly open: boolean; readonly onClose: () => void; readonly state: State | null; readonly onState: (state: State) => void;
}) {
  const socket = useTransport();
  const [mode, setMode] = useState<Mode>('ssh');
  const [name, setName] = useState('');
  const [serverUrl, setServerUrl] = useState(() => window.location.origin);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<RenderedSurface | null>(null);

  const send: Send = (change, then) => {
    setBusy(true);
    setFailure(null);
    socket
      .call('global.workers', change)
      .then(
        (next) => {
          onState(next);
          then?.(next);
        },
        (error: unknown) => setFailure(describeSurface(error)),
      )
      .finally(() => setBusy(false));
  };

  const fields = { name, setName, serverUrl, setServerUrl };
  const shared = { fields, state, send, busy, onClose, onFailure: setFailure };
  return (
    <Modal size="dialog" open={open} onOpenChange={(next) => !next && onClose()} title="Add a worker" description="Join a Linux or macOS machine to this Relay server">
      <div className="flex min-w-0 flex-col gap-4 p-4">
        <SegmentedControl aria-label="How to add the machine" size="sm" block items={MODES} value={mode} onValueChange={(next) => { setMode(next as Mode); setFailure(null); }} />
        {mode === 'ssh' && <SshMode {...shared} />}
        {mode === 'manual' && <ManualMode {...shared} />}
        {failure !== null && <OwnerSurface variant="inline" surface={failure} />}
      </div>
    </Modal>
  );
}

interface ModeProps {
  readonly fields: Fields;
  readonly state: State | null;
  readonly send: Send;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onFailure: (message: RenderedSurface) => void;
}

const given = ({ name }: Fields) => (name.trim() === '' ? {} : { name: name.trim() });

/** Relay's own SSH key, to authorize on a new machine (or paste when creating a cloud server) before setting it up. */
function RelayKey({ state, onFailure }: { readonly state: State | null; readonly onFailure: (message: RenderedSurface) => void }) {
  const publicKey = state?.sshPublicKey;
  if (publicKey == null) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Copyable label="Relay SSH public key" value={publicKey} onFailure={onFailure} />
      <p className="small text-muted-foreground">Paste this key into Hetzner or your cloud provider when you create the server, so Relay can sign in.</p>
    </div>
  );
}

function SshMode({ fields, state, send, busy, onClose, onFailure }: ModeProps) {
  const [host, setHost] = useState('');
  const target = host.trim();
  // finished before this form opened: the worker may since have been revoked, so the machine can be set up afresh
  const [past] = useState(() => new Set(state?.setups.filter((each) => each.status === 'ready').map((each) => each.id)));
  // the latest attempt at this machine, so a retry shows its own steps
  const latest = state?.setups.filter((each) => each.host === target).at(-1);
  const setup = latest !== undefined && past.has(latest.id) ? undefined : latest;
  const running = setup?.status === 'running';
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (target !== '' && !running) send({ op: 'sshSetup', host: target, serverUrl: fields.serverUrl.trim(), ...given(fields) });
  };
  return (
    <form className="flex min-w-0 flex-col gap-4" onSubmit={submit}>
      <RelayKey state={state} onFailure={onFailure} />
      <Field label="Machine" hint="An IP address (signs in as root) or user@host, or an SSH alias. This Relay computer must be able to sign in with a key.">
        <Input code aria-label="Machine address" className="max-md:text-base" placeholder="203.0.113.10 or root@203.0.113.10" value={host} onChange={(event) => setHost(event.target.value)} />
      </Field>
      <CommonFields {...fields} />
      {setup !== undefined && <Progress setup={setup} />}
      <Actions onClose={onClose} closeLabel={setup === undefined ? 'Cancel' : 'Close'}>
        {setup?.status !== 'ready' && (
          <Button size="sm" type="submit" variant="primary" loading={busy || running} disabled={target === ''}>
            {setup?.status === 'failed' ? 'Try again' : 'Set up'}
          </Button>
        )}
      </Actions>
    </form>
  );
}

function Progress({ setup }: { readonly setup: Setup }) {
  return (
    <div className="flex min-w-0 flex-col gap-2" aria-live="polite">
      <ul aria-label="Setup progress" className="flex min-w-0 flex-col gap-1">
        {setup.steps.map((step) => (
          <li key={step.label} data-status={step.status} className="small flex min-w-0 items-center gap-2">
            <StatusIcon tone={STEP_TONE[step.status]} size={14} />
            <span className="min-w-0 wrap-anywhere">{step.label}</span>
          </li>
        ))}
      </ul>
      {setup.status === 'ready' && <p className="small">The worker is online. It is listed in the Workers tab. Expand its card there to sign in to Claude, Codex, or Gemini before it can take work.</p>}
      {setup.status === 'running' && <p className="small text-muted-foreground">Setup keeps going if you close this.</p>}
      {setup.error !== null && <OwnerSurface variant="inline" prefix="Couldn’t set up this worker" failure={setup.error} />}
    </div>
  );
}

function ManualMode({ fields, onClose, onFailure }: ModeProps) {
  const command = `${INSTALL_COMMAND} && ~/.relay/bin/relay worker join ${fields.serverUrl.trim()}`;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ServerAddress serverUrl={fields.serverUrl} setServerUrl={fields.setServerUrl} />
      <p className="text-sm">Run this on the new machine. It then appears in the Workers tab, where you approve it.</p>
      <Copyable label="Install command" value={command} onFailure={onFailure} />
      <Actions onClose={onClose} closeLabel="Done" />
    </div>
  );
}
