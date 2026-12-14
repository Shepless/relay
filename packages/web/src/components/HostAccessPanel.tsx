import type { RpcInput, RpcOutput } from '@relay-v3/contract';
import { Fragment, useMemo, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { ConfirmModal } from '../ui/modal';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { ChoiceCards } from './relay/ChoiceCards';
import { Callout } from './relay/Extras';
import { Field, Input } from './relay/Form';
import { Icon } from './relay/Icon';
import { Panel, PanelRow, SettingRow } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { StatusBadge } from './relay/Status';
import { useDraft, useRemote } from './SettingsPanel';

type Access = RpcOutput<'global.host.access'>['access'];
type Change = Extract<RpcInput<'global.host.access'>, { op: 'set' }>;
type Reach = 'local' | 'network';
type Method = 'token' | 'cloudflare';
/** The Test certs button's state: nothing asked, asking, or the answer — each about the team domain it was asked for. */
type CertTest = { readonly state: 'idle' } | { readonly state: 'busy'; readonly domain: string } | { readonly state: 'done'; readonly domain: string; readonly ok: boolean; readonly keyCount: number | undefined; readonly url: string; readonly error: string | undefined };

interface Form {
  readonly reach: Reach;
  readonly method: Method;
  readonly teamDomain: string;
  readonly audience: string;
  readonly emails: string;
  readonly previewDomain: string;
}

const list = (text: string): string[] => text.split(/[,\n]/).map((part) => part.trim()).filter((part) => part !== '');

const formOf = (access: Access): Form => ({
  reach: access.listenMode,
  method: access.authMode === 'cloudflare' ? 'cloudflare' : 'token',
  teamDomain: access.cloudflare?.teamDomain ?? '',
  audience: access.cloudflare?.audience.join(', ') ?? '',
  emails: access.cloudflare?.allowedEmails.join(', ') ?? '',
  previewDomain: access.previewDomain ?? '',
});

/** Why the form cannot be applied: a network listener needs a sign-in that can actually let someone in, and the server refuses the same. */
const blocker = (form: Form): string | null =>
  form.reach === 'network' && form.method === 'cloudflare' && (form.teamDomain.trim() === '' || list(form.audience).length === 0) ? 'Cloudflare Access needs a team domain and at least one audience tag before Relay listens on the network.' : null;

/** The change that applies `form`; what the environment fixes is left out, as the server would refuse it. */
function changeOf(form: Form, { envManaged }: Access): Change {
  const authMode = form.reach === 'local' ? 'local' : form.method;
  return {
    op: 'set',
    ...(envManaged.host ? {} : { listenMode: form.reach }),
    ...(envManaged.cloudflare ? {} : {
      authMode,
      ...(authMode === 'cloudflare' ? { cloudflare: { teamDomain: form.teamDomain.trim(), audience: list(form.audience), allowedEmails: list(form.emails) } } : {}),
    }),
    ...(envManaged.previewDomain ? {} : { previewDomain: form.previewDomain.trim() === '' ? null : form.previewDomain.trim() }),
  };
}

/** Who can reach this host and how they sign in, read and applied live (`global.host.access`); no dotfile or restart. */
export function HostAccessPanel() {
  const socket = useTransport();
  const remote = useRemote(() => socket.call('global.host.access', { op: 'get' }));
  const access = remote.value?.access ?? null;
  const saved = useMemo(() => (access === null ? null : formOf(access)), [access]);
  if (access === null || saved === null) {
    return <Panel title="Access & Network"><PanelRow><span className="small text-muted-foreground" role={remote.error === null ? undefined : 'alert'}>{remote.error ?? 'Reading access settings…'}</span></PanelRow></Panel>;
  }
  return <AccessForm access={access} saved={saved} saving={remote.busy} error={remote.error} onApply={(change) => remote.run(() => socket.call('global.host.access', change))} onRotate={() => remote.run(() => socket.call('global.host.access', { op: 'rotateToken' }), 'Rotate failed')} />;
}

interface AccessFormProps {
  readonly access: Access;
  readonly saved: Form;
  readonly saving: boolean;
  readonly error: string | null;
  readonly onApply: (change: Change) => Promise<boolean>;
  readonly onRotate: () => Promise<boolean>;
}

function AccessForm({ access, saved, saving, error, onApply, onRotate }: AccessFormProps) {
  const [form, setForm] = useDraft(saved);
  const { envManaged } = access;
  const set = (patch: Partial<Form>) => setForm({ ...form, ...patch });
  const dirty = JSON.stringify(form) !== JSON.stringify(saved);
  const problem = blocker(form);
  const editable = !(envManaged.host && envManaged.cloudflare && envManaged.previewDomain);
  return (
    <Panel title="Access & Network" actions={envManaged.any ? <Badge variant="outline" title={envManaged.vars.join(', ')}><Icon name="terminal" size={12} />Set by environment</Badge> : null}>
      {envManaged.any && <EnvBanner vars={envManaged.vars} />}
      <ChoiceCards
        label="Who can reach Relay"
        value={form.reach}
        disabled={envManaged.host}
        layout="grid"
        onChoose={(reach) => set({ reach })}
        options={[
          { value: 'local', icon: 'monitor', label: 'This machine only', badge: <Badge variant="outline">Recommended for laptops</Badge>, description: `127.0.0.1:${access.port} · No sign-in needed` },
          { value: 'network', icon: 'globe', label: 'Network / Remote', description: `0.0.0.0:${access.port} · Requires sign-in · For homelabs, Tailscale or tunnels` },
        ]}
      />
      {form.reach === 'network' && <NetworkRows access={access} form={form} saving={saving} onChange={set} onRotate={onRotate} />}
      <AccessFooter editable={editable} dirty={dirty} saving={saving} error={error} problem={problem} onDiscard={() => setForm(saved)} onSave={() => void onApply(changeOf(form, access))} />
    </Panel>
  );
}

function EnvBanner({ vars }: { readonly vars: readonly string[] }) {
  const single = vars.length === 1;
  return (
    <PanelRow top>
      <div className="min-w-0 flex-1">
        <Callout tone="neutral" icon="terminal" title="Managed by environment" description={<>{vars.map((name) => <Fragment key={name}><code className="break-all">{name}</code>{' '}</Fragment>)}{single ? 'is' : 'are'} set where Relay starts. Unset {single ? 'it' : 'them'} to edit these settings here.</>} />
      </div>
    </PanelRow>
  );
}

interface AccessFooterProps {
  readonly editable: boolean;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly error: string | null;
  readonly problem: string | null;
  readonly onDiscard: () => void;
  readonly onSave: () => void;
}

function AccessFooter({ editable, dirty, saving, error, problem, onDiscard, onSave }: AccessFooterProps) {
  const hint = problem ?? (editable ? 'Applies at once — Relay rebinds its listener, no restart needed.' : 'Read-only while set by environment.');
  return (
    <PanelRow>
      {error !== null ? <span role="alert" className="small min-w-0 flex-1 text-destructive">{error}</span> : <span className="small min-w-0 flex-1 text-muted-foreground">{hint}</span>}
      {editable && (
        <>
          <Button size="sm" variant="ghost" disabled={!dirty || saving} onClick={onDiscard}>Discard</Button>
          <Button size="sm" variant="primary" loading={saving} disabled={!dirty || problem !== null} onClick={onSave}>Save &amp; apply</Button>
        </>
      )}
    </PanelRow>
  );
}

interface NetworkRowsProps {
  readonly access: Access;
  readonly form: Form;
  readonly saving: boolean;
  readonly onChange: (patch: Partial<Form>) => void;
  readonly onRotate: () => Promise<boolean>;
}

/** What a network listener adds: the sign-in method and its settings, and the preview domain. */
function NetworkRows({ access, form, saving, onChange, onRotate }: NetworkRowsProps) {
  const { envManaged } = access;
  const authLocked = envManaged.cloudflare;
  return (
    <>
      <SettingRow
        label="Sign-in method"
        description="How remote browsers prove who they are."
        control={<SegmentedControl size="sm" aria-label="Sign-in method" value={authLocked ? 'cloudflare' : form.method} onValueChange={(method) => !authLocked && onChange({ method: method as Method })} items={[{ value: 'token', label: 'Access token', disabled: authLocked }, { value: 'cloudflare', label: 'Cloudflare Access' }]} />}
      />
      {form.method === 'token' ? <TokenRow access={access} saving={saving} onRotate={onRotate} /> : <CloudflareRows form={form} locked={authLocked} onChange={onChange} />}
      <SettingRow
        label="Preview domain"
        description={<>Leave blank to serve previews at <code>/preview/&lt;project&gt;/</code>.</>}
        control={<Input code aria-label="Preview domain" className="w-full md:w-64" readOnly={envManaged.previewDomain} value={form.previewDomain} onChange={(event) => onChange({ previewDomain: event.target.value })} />}
      />
    </>
  );
}

/** The access token, shown only as a hint; Copy asks the server for the real one at that moment. */
function TokenRow({ access, saving, onRotate }: { readonly access: Access; readonly saving: boolean; readonly onRotate: () => Promise<boolean> }) {
  const socket = useTransport();
  const [asking, setAsking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const copy = () => {
    setFailure(null);
    socket.call('global.host.access', { op: 'revealToken' }).then(
      ({ token }) => {
        if (token === undefined) return undefined;
        if (navigator.clipboard === undefined) throw new Error('No clipboard outside a secure context');
        return navigator.clipboard.writeText(token);
      },
    ).catch((cause: unknown) => setFailure(`Copy failed: ${messageOf(cause)}`));
  };
  const sessions = access.activeSessionCount;
  return (
    <PanelRow top>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <span className="label">Access token<span className="small ml-2 font-normal text-muted-foreground">· {sessions} active {sessions === 1 ? 'session' : 'sessions'}</span></span>
        <div className="flex flex-wrap items-center gap-2">
          <code aria-label="Access token" className="rounded-md bg-secondary px-2 py-1 text-xs">{access.tokenHint ?? 'Created when you save'}</code>
          <Button size="sm" icon="copy" disabled={access.tokenHint === null} onClick={copy}>Copy</Button>
          <Button size="sm" variant="danger" icon="rotate-cw" disabled={saving || access.tokenHint === null || access.authMode !== 'token'} onClick={() => setAsking(true)}>Rotate &amp; sign out all</Button>
        </div>
        <span className="small text-muted-foreground">Paste this once in each remote browser. Rotating ends every session immediately.</span>
        {failure !== null && <span role="alert" className="small text-destructive">{failure}</span>}
        <span className="small flex items-start gap-2 text-muted-foreground"><Icon name="circle-alert" size={14} className="mt-0.5" /><span><code>localhost</code> stays reachable without a token on this machine, so you can never lock yourself out.</span></span>
      </div>
      <ConfirmModal
        open={asking}
        title="Rotate the access token?"
        message="Every signed-in browser is signed out at once and needs the new token."
        action="Rotate & sign out all"
        onCancel={() => setAsking(false)}
        onConfirm={() => { setAsking(false); void onRotate(); }}
      />
    </PanelRow>
  );
}

function CloudflareRows({ form, locked, onChange }: { readonly form: Form; readonly locked: boolean; readonly onChange: (patch: Partial<Form>) => void }) {
  const socket = useTransport();
  const [asked, setTest] = useState<CertTest>({ state: 'idle' });
  const domain = form.teamDomain.trim();
  // A result speaks only for the domain it was asked about; editing Team domain hides it.
  const test: CertTest = asked.state !== 'idle' && asked.domain === domain ? asked : { state: 'idle' };
  const run = () => {
    setTest({ state: 'busy', domain });
    socket.call('global.host.access', { op: 'testCloudflareCerts', teamDomain: domain }).then(
      ({ certTest }) => setTest(certTest === undefined ? { state: 'idle' } : { state: 'done', domain, ok: certTest.ok, keyCount: certTest.keyCount, url: certTest.url, error: certTest.error }),
      (cause: unknown) => setTest({ state: 'done', domain, ok: false, keyCount: undefined, url: '', error: messageOf(cause) }),
    );
  };
  const field = (label: string, key: 'teamDomain' | 'audience' | 'emails', code: boolean, hint?: string) => (
    <Field label={label} {...(hint === undefined ? {} : { hint })}>
      <Input code={code} readOnly={locked} value={form[key]} onChange={(event) => onChange({ [key]: event.target.value })} />
    </Field>
  );
  return (
    <PanelRow top>
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="grid gap-3 md:grid-cols-2">
          {field('Team domain', 'teamDomain', true)}
          {field('Audience tag(s)', 'audience', true, 'Comma-separated, one per Access application.')}
        </div>
        {field('Allowed emails', 'emails', false)}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" icon="shield" disabled={domain === '' || test.state === 'busy'} onClick={run}>Test certs</Button>
          {test.state === 'busy' && <span role="status" className="small flex items-center gap-1 text-info"><Icon name="loader-circle" size={14} className="motion-safe:animate-spin" />Fetching certs…</span>}
          {test.state === 'done' && test.ok && <span role="status"><StatusBadge tone="completed">Verified · {test.keyCount ?? 0} public signing {test.keyCount === 1 ? 'key' : 'keys'} found</StatusBadge></span>}
        </div>
        {test.state === 'done' && !test.ok && (
          <div role="alert"><Callout tone="destructive" icon="x" title="Couldn't read signing keys" description={<><code>{test.url}</code> {test.error ?? 'did not answer'}. Check the team domain spelling.</>} /></div>
        )}
        <span className="small text-muted-foreground">Relay only reads Cloudflare&apos;s public <code>/cdn-cgi/access/certs</code> URL — no Cloudflare API key is needed.</span>
      </div>
    </PanelRow>
  );
}
