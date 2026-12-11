import { INTEGRATION_CATALOG, type IntegrationConnection, type RpcInput } from '@relay-v3/contract';
import { Eye, EyeOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { Button as IconToggle } from '../ui/button';
import { cn } from '../ui/cn';
import { Modal } from '../ui/modal';
import { BrandIcon } from './relay/BrandIcon';
import { Button } from './relay/Button';
import { Field, Input, Select } from './relay/Form';
import { Icon, type IconName } from './relay/Icon';
import { Column, Row, Text } from './relay/Layout';

/** The registry a new connection starts on: Docker Hub. */
const DEFAULT_HOST = 'docker.io';

/** What can be added: every external integration in the catalog. */
const ADDABLE = INTEGRATION_CATALOG.filter((definition) => !definition.builtIn);
/** The integration an add starts on. */
const FIRST_ADDABLE = ADDABLE[0]?.key;

type Outcome = { readonly kind: 'testing' } | { readonly kind: 'passed' | 'failed'; readonly message: string };


interface IntegrationModalProps {
  /** The saved connection to edit; null adds a new one. */
  readonly connection: IntegrationConnection | null;
  /** Opens with the token field focused: the connection still waits on its token. */
  readonly focusToken?: boolean;
  readonly onClose: () => void;
}

type ConnectionsInput = RpcInput<'integrations.connections'>;
type RegistryConfig = Extract<ConnectionsInput, { op: 'add' }>['config'];
type Scheme = NonNullable<RegistryConfig['scheme']>;
const SCHEMES: readonly Scheme[] = ['auto', 'https', 'http'];

/** The saved connection's scheme, kept as it is so an edit or test reaches the registry the way it was set (by Lead or the API). */
const schemeOf = (connection: IntegrationConnection | null): { readonly scheme?: Scheme } => {
  const scheme = SCHEMES.find((each) => each === connection?.config.scheme);
  return scheme === undefined ? {} : { scheme };
};

/** What the fields hold, trimmed where whitespace is never meant. */
interface Draft {
  readonly config: RegistryConfig;
  readonly label: string;
  readonly token: string;
  readonly clearToken: boolean;
}

const tokenOf = (token: string) => (token === '' ? {} : { secret: token });

/** A test of the draft: of the saved connection when editing (so its stored token stands in for a blank one), unless that token is being cleared. */
const testInputOf = (connection: IntegrationConnection | null, { config, token, clearToken }: Draft): ConnectionsInput =>
  connection !== null && !clearToken
    ? { op: 'test', id: connection.id, config, ...tokenOf(token) }
    : { op: 'test', integrationKey: 'docker-registry', config, ...tokenOf(token) };

/** The save: a new connection, or an edit where a blank token keeps the stored one and Clear token drops it. */
function saveInputOf(connection: IntegrationConnection | null, { config, label, token, clearToken }: Draft): ConnectionsInput {
  if (connection === null) return { op: 'add', integrationKey: 'docker-registry', label, config, ...tokenOf(token) };
  return { op: 'edit', id: connection.id, label, config, ...(token === '' && clearToken ? { secret: null } : tokenOf(token)) };
}

/** What a test answered, as the modal says it. */
const outcomeOf = (result: { readonly ok: boolean; readonly message: string } | undefined): Outcome =>
  result === undefined ? { kind: 'failed', message: 'The server gave no result' } : { kind: result.ok ? 'passed' : 'failed', message: result.message };

/** The stored token's masked hint; null when none is stored. */
const savedHintOf = (connection: IntegrationConnection | null): string | null => (connection?.hasSecret === true ? (connection.secretHint ?? '') : null);

/**
 * Saves the draft and closes. A passed Test of these exact fields (any edit clears it) is recorded on the saved
 * connection, so its card opens Connected; a failed save stays open and says why.
 */
function useSave(connection: IntegrationConnection | null, onClose: () => void) {
  const socket = useTransport();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // a save answering after the modal closed must not close the next one opened
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => void (open.current = false);
  }, []);
  const save = (draft: Draft, verified: boolean) => {
    setSaving(true);
    setSaveError(null);
    socket.call('integrations.connections', saveInputOf(connection, draft)).then(
      async ({ connection: saved }) => {
        const id = connection?.id ?? saved?.id;
        // best-effort: the connection is saved either way, and a card's Test can run it again
        if (verified && id !== undefined) await socket.call('integrations.connections', { op: 'test', id }).catch(() => undefined);
        if (open.current) onClose();
      },
      (failure: unknown) => {
        if (!open.current) return;
        setSaving(false);
        setSaveError(`Not saved: ${messageOf(failure)}`);
      },
    );
  };
  return { saving, saveError, save };
}

/**
 * Adds or edits one connection: which integration (when adding), then its fields (a registry's host, label, user and
 * access token). Test signs in with what the fields hold without saving and says how it went inline; Save after a
 * passing Test records that pass on the saved connection, and the modal stays open until Save or Cancel.
 */
export function IntegrationModal({ connection, focusToken = false, onClose }: IntegrationModalProps) {
  const socket = useTransport();
  const [integrationKey, setIntegrationKey] = useState<string | undefined>(FIRST_ADDABLE);
  const [host, setHost] = useState(connection?.config.registry ?? DEFAULT_HOST);
  const [label, setLabel] = useState(connection?.label ?? '');
  const [username, setUsername] = useState(connection?.config.username ?? '');
  const [token, setToken] = useState('');
  const [clearToken, setClearToken] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const { saving, saveError, save } = useSave(connection, onClose);
  // bumped by every test and edit, so only the latest test's answer about the fields as they stand is shown
  const testRun = useRef(0);
  const edit = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    testRun.current += 1;
    setOutcome(null);
  };
  const typeToken = (value: string) => {
    edit(setToken)(value);
    // a typed token replaces the saved one, so it is no longer being cleared
    if (value !== '') setClearToken(false);
  };
  const draft: Draft = { config: { registry: host.trim(), username: username.trim(), ...schemeOf(connection) }, label: label.trim(), token, clearToken };
  const test = () => {
    const run = ++testRun.current;
    const settle = (next: Outcome) => run === testRun.current && setOutcome(next);
    setOutcome({ kind: 'testing' });
    socket.call('integrations.connections', testInputOf(connection, draft)).then(
      ({ testResult }) => settle(outcomeOf(testResult)),
      (failure: unknown) => settle({ kind: 'failed', message: messageOf(failure) }),
    );
  };
  const title = connection === null ? 'Add integration' : `Edit ${connection.label}`;
  return (
    <Modal size="dialog" open onOpenChange={(open) => !open && onClose()} title={title} description="Pick an integration, then enter its connection details.">
      <Column gap={4} className="px-4 py-4">
        {connection === null && <IntegrationPicker value={integrationKey} onChange={setIntegrationKey} />}
        <Field label="Registry host" hint="Any host[:port], such as docker.io, ghcr.io or registry.example.com:8443.">
          <Input code value={host} autoComplete="off" spellCheck={false} onChange={(event) => edit(setHost)(event.target.value)} />
        </Field>
        <Field label="Label">
          <Input value={label} placeholder="Docker Hub · me" onChange={(event) => setLabel(event.target.value)} />
        </Field>
        <Field label="Username">
          <Input value={username} autoComplete="off" spellCheck={false} onChange={(event) => edit(setUsername)(event.target.value)} />
        </Field>
        <TokenField token={token} saved={savedHintOf(connection)} cleared={clearToken} autoFocus={focusToken} onChange={typeToken} onClear={edit(setClearToken)} />
        <TestOutcome outcome={outcome} host={draft.config.registry} />
        {saveError !== null && <div role="alert"><Text variant="small" as="p" className="break-words text-destructive">{saveError}</Text></div>}
      </Column>
      <Footer draft={draft} adding={connection === null} testing={outcome?.kind === 'testing'} saving={saving} onTest={test} onCancel={onClose} onSave={() => save(draft, outcome?.kind === 'passed')} />
    </Modal>
  );
}

/** The integration an add is for, each with its brand mark; the fields below are the chosen one's. */
function IntegrationPicker({ value, onChange }: { readonly value: string | undefined; readonly onChange: (key: string) => void }) {
  return (
    <Field label="Integration">
      <Select
        aria-label="Integration"
        value={value ?? ''}
        onValueChange={onChange}
        options={ADDABLE.map((definition) => ({
          value: definition.key,
          label: (
            <span className="flex items-center gap-2">
              <BrandIcon name={definition.logo} />
              {definition.name}
            </span>
          ),
        }))}
        className="w-full"
      />
    </Field>
  );
}

interface FooterProps {
  readonly draft: Draft;
  readonly adding: boolean;
  readonly testing: boolean;
  readonly saving: boolean;
  readonly onTest: () => void;
  readonly onCancel: () => void;
  readonly onSave: () => void;
}

/** Test connection, Cancel and Save: a test needs a host and user; a save also a label and, when adding, a token. */
function Footer({ draft: { config, label, token }, adding, testing, saving, onTest, onCancel, onSave }: FooterProps) {
  const addressed = config.registry !== '' && config.username !== '';
  const filled = addressed && label !== '' && (!adding || token !== '');
  return (
    <Row gap={2} wrap className="border-t border-border px-4 py-3">
      <Button disabled={testing || !addressed} onClick={onTest}>{testing ? 'Testing…' : 'Test connection'}</Button>
      <span className="flex-1" />
      <Button variant="ghost" onClick={onCancel}>Cancel</Button>
      <Button variant="primary" disabled={!filled || saving} onClick={onSave}>{saving ? 'Saving…' : 'Save'}</Button>
    </Row>
  );
}

interface TokenFieldProps {
  readonly token: string;
  /** The stored token's masked hint; null when none is stored. */
  readonly saved: string | null;
  readonly cleared: boolean;
  readonly autoFocus: boolean;
  readonly onChange: (token: string) => void;
  readonly onClear: (cleared: boolean) => void;
}

/** The masked access token with a show/hide toggle; on a saved connection, blank keeps the stored token and Clear drops it on save. */
function TokenField({ token, saved, cleared, autoFocus, onChange, onClear }: TokenFieldProps) {
  const [shown, setShown] = useState(false);
  const kept = cleared ? null : saved;
  return (
    <>
      <Field label="Access token" hint="Stored encrypted on this server. Relay never shows it again, and Lead never sees it.">
        <span className="relative flex">
          <Input
            className="pr-10"
            code
            type={shown ? 'text' : 'password'}
            value={token}
            autoComplete="off"
            spellCheck={false}
            autoFocus={autoFocus}
            placeholder={kept !== null ? 'Leave blank to keep existing token' : undefined}
            onChange={(event) => onChange(event.target.value)}
          />
          <IconToggle type="button" size="icon" variant="ghost" className="absolute top-0 right-0" aria-label={shown ? 'Hide token' : 'Show token'} aria-pressed={shown} onClick={() => setShown((now) => !now)}>
            {shown ? <EyeOff /> : <Eye />}
          </IconToggle>
        </span>
      </Field>
      {saved !== null && (
        <Row gap={2} wrap className="small text-muted-foreground">
          {kept !== null ? <span className="min-w-0 flex-1">Saved token <span className="font-mono">{kept}</span></span> : <span className="min-w-0 flex-1">The saved token is cleared when you save.</span>}
          <Button size="sm" variant="ghost" onClick={() => onClear(!cleared)}>{cleared ? 'Keep token' : 'Clear token'}</Button>
        </Row>
      )}
    </>
  );
}

const OUTCOME_ICON: Readonly<Record<Outcome['kind'], IconName>> = { testing: 'loader-circle', passed: 'circle-check', failed: 'circle-alert' };

/** What the last Test said, inline; before any test, what Test does. */
function TestOutcome({ outcome, host }: { readonly outcome: Outcome | null; readonly host: string }) {
  if (outcome === null) return <Text variant="small" muted as="p">Test checks the host, username and token against the registry without saving.</Text>;
  const tone = { testing: 'bg-secondary text-muted-foreground', passed: 'bg-success/12 text-success', failed: 'bg-destructive/12 text-destructive' }[outcome.kind];
  return (
    <p role={outcome.kind === 'failed' ? 'alert' : 'status'} aria-live="polite" className={cn('small m-0 flex items-start gap-2 rounded-md px-2.5 py-2 break-words', tone)}>
      <Icon name={OUTCOME_ICON[outcome.kind]} size={14} className={cn('mt-0.5 shrink-0', outcome.kind === 'testing' && 'motion-safe:animate-spin')} />
      <span className="min-w-0">{outcome.kind === 'testing' ? `Contacting ${host}…` : outcome.message}</span>
    </p>
  );
}
