import { mcpNameProblem, mcpSlugOf, mcpUrlProblem, type McpRoleScope, type McpServer, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { entriesOf, entryRowsOf, EntryRows, type EntryRow } from './McpEntryRows';
import { SignIn } from './McpSignIn';
import { Button, IconButton } from './relay/Button';
import { Callout } from './relay/Extras';
import { Field, Input } from './relay/Form';
import { Column, Row, Text } from './relay/Layout';
import { SegmentedControl } from './relay/SegmentedControl';
import { Sheet } from './relay/Templates';
import type { McpPreset } from './mcp-presets';
import { duration } from './SliceStepTrack';

type McpInput = RpcInput<'integrations.mcp'>;
type McpOutput = RpcOutput<'integrations.mcp'>;
type McpConfig = NonNullable<Extract<McpInput, { op: 'test' }>['config']>;
type TestResult = NonNullable<McpOutput['testResult']>;
type AuthMode = 'none' | 'oauth' | 'headers';
type Transport = 'http' | 'stdio';

/**
 * Splits on spaces, keeping a quoted run as one argument; no shell expansion happens. Single quotes are literal; a
 * backslash escapes a quote, and inside double quotes another backslash. Any other backslash is literal (Windows paths).
 */
function splitArgs(text: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: string | null = null;
  let open = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    const next = text.charAt(i + 1);
    const escapes = char === '\\' && (quote === null ? next === '"' || next === "'" : quote === '"' && (next === '"' || next === '\\'));
    if (escapes) {
      current += next;
      i += 1;
    } else if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      open = true;
    } else if (/\s/.test(char)) {
      if (open || current !== '') args.push(current);
      current = '';
      open = false;
    } else {
      current += char;
    }
  }
  if (open || current !== '') args.push(current);
  return args;
}

/** The inverse of `splitArgs` for one argument. */
function quoteArg(arg: string): string {
  if (arg !== '' && !/[\s"']/.test(arg)) return arg;
  if (!/["\\]/.test(arg)) return `"${arg}"`;
  return arg.includes("'") ? `"${arg.replace(/["\\]/g, '\\$&')}"` : `'${arg}'`;
}

const TRANSPORTS = [{ value: 'http', label: 'HTTP URL' }, { value: 'stdio', label: 'Local command' }] as const;
const AUTH_MODES = [{ value: 'none', label: 'No auth' }, { value: 'oauth', label: 'OAuth' }, { value: 'headers', label: 'Headers' }] as const;
const SCOPES: readonly { readonly value: McpRoleScope; readonly title: string; readonly note: string; readonly recommended?: true }[] = [
  { value: 'lead_and_playbooks', title: 'Lead & Playbooks only', note: 'Keeps short-lived builders and reviewers fast and focused.', recommended: true },
  { value: 'all_agents', title: 'All agents', note: 'Lead, Playbooks, Builders & Reviewers.' },
];

interface Draft {
  readonly name: string;
  readonly transport: Transport;
  readonly url: string;
  readonly authMode: AuthMode;
  readonly headers: readonly EntryRow[];
  readonly command: string;
  readonly args: string;
  readonly env: readonly EntryRow[];
  readonly scope: McpRoleScope;
}

const BLANK_DRAFT: Draft = { name: '', transport: 'http', url: '', authMode: 'none', headers: [], command: '', args: '', env: [], scope: 'lead_and_playbooks' };

const presetDraftOf = (preset: McpPreset): Draft => ({
  ...BLANK_DRAFT,
  name: preset.serverName,
  url: preset.url,
  authMode: preset.authMode,
  headers: (preset.defaultHeaders ?? []).map(({ key, secret }, uid) => ({ uid, key, value: '', sealed: secret, hint: null, kept: false })),
  scope: preset.defaultScope,
});

const draftOf = (server: McpServer | null, preset?: McpPreset): Draft => server === null ? (preset === undefined ? BLANK_DRAFT : presetDraftOf(preset)) : {
  name: server.name,
  transport: server.transport,
  url: server.url ?? '',
  authMode: server.authMode,
  headers: entryRowsOf(server, 'header'),
  command: server.command ?? '',
  args: server.args.map(quoteArg).join(' '),
  env: entryRowsOf(server, 'env'),
  scope: server.defaultScope,
};

const isAuthorization = (row: EntryRow) => row.key.trim().toLowerCase() === 'authorization';

/** The custom headers sent: OAuth keeps all but `Authorization`, which its sign-in supplies; no auth sends none. */
function headersOf({ authMode, headers }: Draft) {
  if (authMode === 'none') return [];
  return [...entriesOf(authMode === 'oauth' ? headers.filter((row) => !isAuthorization(row)) : headers)];
}

function configOf(draft: Draft): McpConfig {
  if (draft.transport === 'http') {
    return { transport: 'http', url: draft.url.trim(), authMode: draft.authMode, headers: headersOf(draft) };
  }
  return { transport: 'stdio', command: draft.command.trim(), args: splitArgs(draft.args), env: [...entriesOf(draft.env)] };
}

const connectionProblem = (draft: Draft): string | null =>
  draft.transport === 'http' ? (draft.url.trim() === '' ? 'an endpoint URL is required' : mcpUrlProblem(draft.url.trim())) : draft.command.trim() === '' ? 'a command is required' : null;

type TestState = { readonly phase: 'idle' } | { readonly phase: 'running' } | { readonly phase: 'done'; readonly result: TestResult } | { readonly phase: 'failed'; readonly message: string };

interface SheetProps {
  /** The stored server when editing, null when adding. */
  readonly server: McpServer | null;
  /** Initial form state for an Add; every field stays editable. */
  readonly preset?: McpPreset;
  /** Returns to the catalog the preset was picked from. */
  readonly onBack?: () => void;
  readonly onClose: () => void;
}

/** Saves the draft (Add, or Edit once an id exists), then optionally starts OAuth sign-in in a tab opened in the click. */
function useSave(server: McpServer | null, draft: Draft, onClose: () => void) {
  const socket = useTransport();
  // once an Add has landed, the sheet is editing that server, so a retry never adds a second one
  const [savedId, setSavedId] = useState<string | null>(null);
  const id = server?.id ?? savedId;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = (thenSignIn: boolean) => {
    // the tab opens in the click so popup blockers allow it; the sign-in page must not be able to script this one (see opener below)
    const tab = thenSignIn ? window.open('', '_blank') : null;
    setSaving(true);
    setError(null);
    const config = configOf(draft);
    const write: McpInput = id === null
      ? { op: 'add', name: draft.name.trim(), defaultScope: draft.scope, config }
      : { op: 'edit', id, name: draft.name.trim(), defaultScope: draft.scope, config };
    socket.call('integrations.mcp', write)
      .then(async (saved) => {
        const savedServerId = id ?? saved.server?.id;
        if (savedServerId === undefined) throw new Error('the server was not saved');
        setSavedId(savedServerId);
        if (thenSignIn) {
          const { authorizationUrl } = await socket.call('integrations.mcp', { op: 'oauthStart', id: savedServerId, redirectOrigin: window.location.origin });
          // a blocked tab leaves the server saved with its Sign in button on the card
          if (authorizationUrl !== undefined && tab !== null && !tab.closed) {
            // detached only now: while the opener is still attached a failed save can close the blank tab
            tab.opener = null;
            tab.location.href = authorizationUrl;
          }
        }
        onClose();
      })
      .catch((failure: unknown) => {
        tab?.close();
        setError(messageOf(failure));
      })
      .finally(() => setSaving(false));
  };

  return { id, saving, error, save };
}

/** Add / Edit one external MCP server: connection, auth, sealed secrets, default role scope and a live Test connection. */
export function McpServerSheet({ server, preset, onBack, onClose }: SheetProps) {
  const socket = useTransport();
  const phone = useMediaQuery(BELOW_MD);
  const [draft, setDraft] = useState(() => draftOf(server, preset));
  const { id, saving, error, save } = useSave(server, draft, onClose);
  const [test, setTest] = useState<TestState>({ phase: 'idle' });
  const set = (change: Partial<Draft>) => setDraft((current) => ({ ...current, ...change }));

  const nameProblem = mcpNameProblem(draft.name);
  const urlProblem = connectionProblem(draft);
  const signInOnSave = draft.transport === 'http' && draft.authMode === 'oauth' && server?.authMode !== 'oauth';
  const httpWithoutOAuth = draft.transport === 'http' && draft.authMode !== 'oauth';

  const runTest = () => {
    setTest({ phase: 'running' });
    socket.call('integrations.mcp', { op: 'test', ...(id !== null && { id }), config: configOf(draft) })
      .then(({ testResult }) => setTest(testResult === undefined ? { phase: 'idle' } : { phase: 'done', result: testResult }))
      .catch((failure: unknown) => setTest({ phase: 'failed', message: messageOf(failure) }));
  };
  const switchToOAuth = () => {
    set({ authMode: 'oauth' });
    setTest({ phase: 'idle' });
  };

  const footer = (
    <SheetFooter
      testing={test.phase === 'running'}
      saving={saving}
      canTest={urlProblem === null}
      canSave={nameProblem === null && urlProblem === null}
      signInOnSave={signInOnSave}
      onCancel={onClose}
      onTest={runTest}
      onSave={() => save(signInOnSave)}
    />
  );

  // a preset only seeds an Add; editing a stored server never shows it
  const shownPreset = server === null ? preset : undefined;
  const heading = headingOf(shownPreset, id);
  return (
    <Sheet open kind="form" {...heading} onOpenChange={(open) => { if (!open) onClose(); }} footer={footer}>
      <Column gap={4} className="px-4 py-4 md:px-6">
        {shownPreset !== undefined && <PresetNotice preset={shownPreset} onBack={onBack} />}
        {error !== null && <div role="alert"><Callout tone="destructive" icon="octagon-x" title="Could not save" description={error} /></div>}
        <NameField name={draft.name} problem={nameProblem} onChange={(name) => set({ name })} />
        <Column gap={2}>
          <Text variant="small" muted>Transport</Text>
          <TransportPicker value={draft.transport} locked={id !== null} phone={phone} onChange={(transport) => set({ transport })} />
        </Column>
        {draft.transport === 'http'
          ? <HttpFields draft={draft} problem={urlProblem} server={server} phone={phone} authHint={shownPreset?.authHint} set={set} />
          : <StdioFields draft={draft} problem={urlProblem} set={set} />}
        <ScopePicker value={draft.scope} onChange={(scope) => set({ scope })} />
        <TestPanel state={test} onSwitchToOAuth={httpWithoutOAuth ? switchToOAuth : null} />
      </Column>
    </Sheet>
  );
}

function headingOf(preset: McpPreset | undefined, id: string | null): { readonly title: string; readonly breadcrumb: string; readonly className?: string } {
  if (preset !== undefined) return { title: `Add ${preset.name}`, breadcrumb: `Add connection › ${preset.name}`, className: 'md:w-sheet-lg md:max-w-sheet-lg' };
  return { title: id === null ? 'Add MCP server' : 'Edit MCP server', breadcrumb: 'MCP servers' };
}

function PresetNotice({ preset, onBack }: { readonly preset: McpPreset; readonly onBack: (() => void) | undefined }) {
  return (
    <Row gap={2} align="start">
      {onBack !== undefined && <IconButton icon="arrow-left" label="Back to catalog" onClick={onBack} />}
      <div className="min-w-0 flex-1"><Callout tone="neutral" icon="circle-alert" title={`Pre-filled from the ${preset.name} preset`} description="Every field stays editable." /></div>
    </Row>
  );
}

interface FooterProps {
  readonly testing: boolean;
  readonly saving: boolean;
  readonly canTest: boolean;
  readonly canSave: boolean;
  readonly signInOnSave: boolean;
  readonly onCancel: () => void;
  readonly onTest: () => void;
  readonly onSave: () => void;
}

function SheetFooter({ testing, saving, canTest, canSave, signInOnSave, onCancel, onTest, onSave }: FooterProps) {
  return (
    <>
      <Button block onClick={onCancel}>Cancel</Button>
      <Button block icon="refresh-cw" loading={testing} disabled={!canTest || saving} onClick={onTest} className="whitespace-nowrap">Test connection</Button>
      <Button block variant="primary" loading={saving} disabled={!canSave || saving} onClick={onSave} className="whitespace-nowrap">{signInOnSave ? 'Save & sign in' : 'Save'}</Button>
    </>
  );
}

function NameField({ name, problem, onChange }: { readonly name: string; readonly problem: string | null; readonly onChange: (name: string) => void }) {
  const shown = name !== '' && problem !== null;
  return (
    <Field label="Name" hint={`Agents see its tools as ${mcpSlugOf(name) || 'name'}__*. Names starting relay- are reserved.`} {...(shown && { error: problem })}>
      <Input value={name} invalid={shown} placeholder="Linear" onChange={(event) => onChange(event.target.value)} />
    </Field>
  );
}

function TransportPicker({ value, locked, phone, onChange }: { readonly value: Transport; readonly locked: boolean; readonly phone: boolean; readonly onChange: (value: Transport) => void }) {
  return (
    <>
      <SegmentedControl block size={phone ? 'touch' : 'md'} aria-label="Transport" items={TRANSPORTS.map((item) => ({ ...item, disabled: locked && item.value !== value }))} value={value} onValueChange={(next) => onChange(next as Transport)} />
      {locked && <Text variant="small" muted as="p">The transport is fixed once a server is saved.</Text>}
    </>
  );
}

interface FieldsProps {
  readonly draft: Draft;
  readonly problem: string | null;
  readonly set: (change: Partial<Draft>) => void;
}

function HttpFields({ draft, problem, server, phone, authHint, set }: FieldsProps & { readonly server: McpServer | null; readonly phone: boolean; readonly authHint: string | undefined }) {
  const shown = draft.url.trim() !== '' && problem !== null;
  return (
    <>
      <Field label="Endpoint URL" {...(shown && { error: problem })}>
        <Input code type="url" invalid={shown} placeholder="https://mcp.example.com/mcp" value={draft.url} onChange={(event) => set({ url: event.target.value })} />
      </Field>
      <Column gap={2}>
        <Text variant="small" muted>Authentication</Text>
        <SegmentedControl block size={phone ? 'touch' : 'md'} aria-label="Authentication" items={AUTH_MODES} value={draft.authMode} onValueChange={(next) => set({ authMode: next as AuthMode })} />
      </Column>
      {draft.authMode === 'oauth' && <OAuthStatus server={server} />}
      {draft.authMode !== 'none' && (
        <>
          {draft.authMode === 'headers' && authHint !== undefined && <Text variant="small" muted as="p">{authHint}</Text>}
          <EntryRows label="Headers" addLabel="Add header" keyPlaceholder={draft.authMode === 'oauth' ? 'X-Header-Name' : 'Authorization'} rows={draft.headers} onChange={(headers) => set({ headers })} />
          {draft.authMode === 'oauth' && draft.headers.some(isAuthorization) && <Text variant="small" muted as="p">The Authorization header is not saved: OAuth sign-in supplies it.</Text>}
        </>
      )}
    </>
  );
}

function oauthLine(server: McpServer | null): string {
  if (server?.authMode !== 'oauth' || server.oauth === null) return 'Not signed in';
  if (server.oauth.status === 'connected') return server.oauth.expiresAt === null ? 'Signed in' : `Signed in · expires in ${duration(server.oauth.expiresAt - Date.now())}`;
  return `Sign-in needed${server.oauth.lastError === null ? '' : `: ${server.oauth.lastError}`}`;
}

function OAuthStatus({ server }: { readonly server: McpServer | null }) {
  const socket = useTransport();
  const [error, setError] = useState<string | null>(null);
  const saved = server?.authMode === 'oauth' ? server : null;
  const disconnect = () => {
    if (saved === null) return;
    setError(null);
    socket.call('integrations.mcp', { op: 'oauthDisconnect', id: saved.id }).catch((failure: unknown) => setError(messageOf(failure)));
  };
  return (
    <Column gap={2}>
      <Text variant="small" as="p">{oauthLine(server)}</Text>
      {saved === null
        ? <Text variant="small" muted as="p">Save to sign in — you will be sent to the server's sign-in page.</Text>
        : <Row gap={2} wrap><SignIn server={saved} />{saved.oauth !== null && <Button size="sm" variant="ghost" onClick={disconnect}>Disconnect</Button>}</Row>}
      {error !== null && <Text variant="small" as="p" className="break-words text-destructive"><span role="alert">{error}</span></Text>}
    </Column>
  );
}

function StdioFields({ draft, problem, set }: FieldsProps) {
  return (
    <>
      <Field label="Command" {...(problem !== null && draft.command.trim() !== '' && { error: problem })}>
        <Input code placeholder="sentry-mcp" value={draft.command} onChange={(event) => set({ command: event.target.value })} />
      </Field>
      <Field label="Arguments" hint="Space-separated; quote values with spaces. No shell expansion.">
        <Input code placeholder="--stdio" value={draft.args} onChange={(event) => set({ args: event.target.value })} />
      </Field>
      <EntryRows label="Environment variables" addLabel="Add variable" keyPlaceholder="API_TOKEN" rows={draft.env} onChange={(env) => set({ env })} />
      <Callout tone="neutral" icon="terminal" title="Local command MCPs start a subprocess for each agent session." description="Prefer HTTP or pre-installed binaries over npx." />
    </>
  );
}

function ScopePicker({ value, onChange }: { readonly value: McpRoleScope; readonly onChange: (value: McpRoleScope) => void }) {
  return (
    <Column gap={2}>
      <Text variant="small" muted>Default role scope</Text>
      <div role="radiogroup" aria-label="Default role scope" className="-mx-4 flex min-w-0 flex-col md:-mx-3">
        {SCOPES.map((scope) => {
          const checked = value === scope.value;
          return (
            <button
              key={scope.value}
              type="button"
              role="radio"
              aria-checked={checked}
              onClick={() => onChange(scope.value)}
              className={cn(
                'relative touch-row flex w-full min-w-0 items-start gap-3 px-4 py-2.5 text-left outline-none hover:bg-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary md:rounded-md md:px-3',
                'before:pointer-events-none before:absolute before:top-0 before:right-0 before:left-11 before:h-px before:bg-hairline first:before:hidden md:before:right-3 md:before:left-10',
                'hover:before:opacity-0 focus-within:before:opacity-0',
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border-[1.5px]',
                  checked ? 'border-primary' : 'border-input',
                )}
              >
                {checked && <span className="size-2 rounded-full bg-primary" />}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                  <span className="label">{scope.title}</span>
                  {scope.recommended && <span className="small text-muted-foreground">Recommended</span>}
                </span>
                <span className="small wrap-anywhere text-muted-foreground">{scope.note}</span>
              </span>
            </button>
          );
        })}
      </div>
      <Text variant="small" muted as="p">Each project can narrow or widen this when it switches the server on.</Text>
    </Column>
  );
}

function TestPanel({ state, onSwitchToOAuth }: { readonly state: TestState; readonly onSwitchToOAuth: (() => void) | null }) {
  const [showTools, setShowTools] = useState(false);
  if (state.phase === 'idle') return <Text variant="small" muted as="p">Test the connection to discover its tools before saving.</Text>;
  if (state.phase === 'running') return <div role="status"><Callout tone="neutral" icon="refresh-cw" title="Connecting… listing tools" /></div>;
  if (state.phase === 'failed') return <div role="alert"><Callout tone="destructive" icon="octagon-x" title="Couldn’t connect" description={state.message} /></div>;
  const { result } = state;
  if (!result.ok) return <TestFailure message={result.message} onSwitchToOAuth={result.authRequired ? onSwitchToOAuth : null} />;
  const count = result.toolCount ?? result.toolNames.length;
  return (
    <div role="status">
      <Callout tone="neutral" icon="circle-check" title={`Connected · ${count} ${count === 1 ? 'tool' : 'tools'} discovered`} actions={result.toolNames.length > 0 && <Button size="sm" variant="ghost" onClick={() => setShowTools(!showTools)}>{showTools ? 'Hide tool names' : 'Show tool names'}</Button>}>
        {showTools && <Text variant="small" as="p" className="break-words font-mono">{result.toolNames.join(' ')}</Text>}
      </Callout>
    </div>
  );
}

/** A failed probe; a 401 from an HTTP server not yet on OAuth offers the switch. */
function TestFailure({ message, onSwitchToOAuth }: { readonly message: string; readonly onSwitchToOAuth: (() => void) | null }) {
  return (
    <div role="alert">
      <Callout
        tone="destructive"
        icon="octagon-x"
        title="Couldn’t connect"
        description={message}
        {...(onSwitchToOAuth !== null && { actions: <Button size="sm" onClick={onSwitchToOAuth}>Switch to OAuth</Button> })}
      >
        {onSwitchToOAuth !== null && <Text variant="small" as="p">This server offers OAuth sign-in</Text>}
      </Callout>
    </div>
  );
}
