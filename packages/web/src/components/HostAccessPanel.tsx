import { GITHUB_WEBHOOK_PROBLEMS, githubWebhookNotice, githubWebhookUrl, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';
import { ConfirmModal } from '../ui/modal';
import { Button } from './relay/Button';
import { ChoiceCards } from './relay/ChoiceCards';
import { Callout, Skeleton } from './relay/Extras';
import { Field, Input } from './relay/Form';
import { Icon, Spinner } from './relay/Icon';
import { FlatGroup, FlatList, FlatListRow } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { StatusIcon } from './relay/Status';
import { isPublicHostname, isWebhookWaiting, nextRecheckDelay, publicUrlCheck, splitAttention, suggestPublicUrl } from './host-webhooks';
import { useDraft, useRemote } from './SettingsPanel';

type Access = RpcOutput<'global.host.access'>['access'];
type Webhooks = Access['webhooks'];
type Change = Extract<RpcInput<'global.host.access'>, { op: 'set' }>;
type Reach = 'local' | 'network';
type Method = 'token' | 'cloudflare';
/** The Test certs button's state: nothing asked, asking, or the answer — each about the team domain it was asked for. */
type CertTest = { readonly state: 'idle' } | { readonly state: 'busy'; readonly domain: string } | { readonly state: 'done'; readonly domain: string; readonly ok: boolean; readonly keyCount: number | undefined; readonly url: string; readonly error: string | undefined };
/** The Test route button's state: nothing asked, asking, or the answer — each about the preview domain it was asked for. */
type RouteTest = { readonly state: 'idle' } | { readonly state: 'busy'; readonly domain: string } | { readonly state: 'done'; readonly domain: string; readonly ok: boolean; readonly url: string; readonly error: string | undefined };

interface Form {
  readonly reach: Reach;
  readonly method: Method;
  readonly teamDomain: string;
  readonly audience: string;
  readonly emails: string;
  readonly previewDomain: string;
  readonly publicUrl: string;
}

const list = (text: string): string[] => text.split(/[,\n]/).map((part) => part.trim()).filter((part) => part !== '');

const formOf = (access: Access): Form => ({
  reach: access.listenMode,
  method: access.authMode === 'cloudflare' ? 'cloudflare' : 'token',
  teamDomain: access.cloudflare?.teamDomain ?? '',
  audience: access.cloudflare?.audience.join(', ') ?? '',
  emails: access.cloudflare?.allowedEmails.join(', ') ?? '',
  previewDomain: access.previewDomain ?? '',
  publicUrl: access.publicUrl ?? '',
});

/** Registrable suffixes with two labels, where the parent of `relay.co.uk` is the host itself, never `co.uk`. */
const TWO_PART_TLDS: ReadonlySet<string> = new Set(['co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'com.br', 'com.sg', 'co.za', 'co.in', 'com.mx']);

/** The parent domain of the host Relay is opened on, as a wildcard preview domain guess; null where no public parent exists (IPs, localhost, private suffixes, single labels). */
export function suggestPreviewDomain(hostname: string): string | null {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!isPublicHostname(host)) return null;
  const labels = host.split('.');
  if (labels.length === 2) return TWO_PART_TLDS.has(host) ? null : host;
  return labels.length === 3 && TWO_PART_TLDS.has(labels.slice(1).join('.')) ? host : labels.slice(1).join('.');
}

/** Why the form cannot be applied: a network listener needs a sign-in that can actually let someone in, and the server refuses the same. */
const blocker = (form: Form): string | null =>
  publicUrlCheck(form.publicUrl).problem ?? (form.reach === 'network' && form.method === 'cloudflare' && (form.teamDomain.trim() === '' || list(form.audience).length === 0) ? 'Cloudflare Access needs a team domain and at least one audience tag before Relay listens on the network.' : null);

/** The change that applies `form`; what the environment fixes is left out, as the server would refuse it. */
function changeOf(form: Form, access: Access): Change {
  const { envManaged } = access;
  const authMode = form.reach === 'local' ? 'local' : form.method;
  return {
    op: 'set',
    ...(envManaged.host ? {} : { listenMode: form.reach }),
    ...(envManaged.cloudflare ? {} : {
      authMode,
      ...(authMode === 'cloudflare' ? { cloudflare: { teamDomain: form.teamDomain.trim(), audience: list(form.audience), allowedEmails: list(form.emails) } } : {}),
    }),
    // A local listener serves previews on loopback proxy ports, so a domain left over from network mode must not stay active unseen.
    ...(publicUrlCheck(form.publicUrl).value === (access.publicUrl ?? null) ? {} : { publicUrl: publicUrlCheck(form.publicUrl).value }),
    ...(envManaged.previewDomain ? {} : { previewDomain: form.reach === 'local' || form.previewDomain.trim() === '' ? null : form.previewDomain.trim() }),
  };
}

/** Pure hairline rows sitting directly on `--background` inside a `FlatGroup` (`16px` mobile gutter, flush `24px` desktop keyline). */
const HAIRLINE_ROWS = 'flex flex-col divide-y divide-hairline max-md:px-4';

function SkeletonRow({ labelW, descW, controlW }: { readonly labelW: string; readonly descW: string; readonly controlW: string }) {
  return (
    <div className="flex min-h-12 min-w-0 flex-col gap-2 py-3 md:flex-row md:items-center md:gap-3">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <Skeleton className={cn('h-3.5', labelW)} />
        <Skeleton className={cn('h-3', descW)} />
      </div>
      <Skeleton className={cn('h-7 rounded-sm', controlW)} />
    </div>
  );
}

function AccessLoading() {
  return (
    <div role="status" aria-busy="true" aria-label="Reading access settings" className="flex min-w-0 flex-col gap-5">
      <FlatGroup label="Who can reach Relay" className="pt-0 first:pt-0 max-md:-mx-4">
        <div className="grid gap-2 pt-1 max-md:px-4 md:grid-cols-2">
          <Skeleton className="h-[68px] w-full rounded-lg" />
          <Skeleton className="h-[68px] w-full rounded-lg" />
        </div>
      </FlatGroup>
      <FlatGroup label="Sign-in" className="pt-0 first:pt-0 max-md:-mx-4">
        <div className={HAIRLINE_ROWS}>
          <SkeletonRow labelW="w-1/4" descW="w-2/5" controlW="w-40" />
          <SkeletonRow labelW="w-1/5" descW="w-1/2" controlW="w-44" />
        </div>
      </FlatGroup>
      <FlatGroup label="Previews" className="pt-0 first:pt-0 max-md:-mx-4">
        <div className={HAIRLINE_ROWS}>
          <SkeletonRow labelW="w-1/4" descW="w-3/5" controlW="w-36" />
        </div>
      </FlatGroup>
      <FlatGroup label="Instant pull request alerts" className="pt-0 first:pt-0 max-md:-mx-4">
        <div className={HAIRLINE_ROWS}>
          <SkeletonRow labelW="w-1/5" descW="w-2/5" controlW="w-64" />
          <SkeletonRow labelW="w-1/4" descW="w-1/2" controlW="w-72" />
        </div>
      </FlatGroup>
    </div>
  );
}

/** Who can reach this host and how they sign in, read and applied live (`global.host.access`); no dotfile or restart. */
export function HostAccessPanel() {
  const socket = useTransport();
  const remote = useRemote(() => socket.call('global.host.access', { op: 'get' }));
  const access = remote.value?.access ?? null;
  const saved = useMemo(() => (access === null ? null : formOf(access)), [access]);
  if (access === null || saved === null) {
    if (remote.error !== null) {
      return (
        <div role="alert">
          <Callout tone="destructive" icon="circle-alert" title="Couldn't read access settings" description={remote.error} />
        </div>
      );
    }
    return <AccessLoading />;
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
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <FlatGroup
        label="Who can reach Relay"
        className="pt-0 first:pt-0 max-md:-mx-4"
        actions={envManaged.any ? <span title={envManaged.vars.join(', ')} className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><Icon name="terminal" size={12} />Set by environment</span> : undefined}
      >
        <div className="-my-1 tabular-nums md:-mx-4">
          <ChoiceCards
            label="Who can reach Relay"
            value={form.reach}
            disabled={envManaged.host}
            layout="grid"
            onChoose={(reach) => set({ reach })}
            options={[
              { value: 'local', icon: 'monitor', label: 'This machine only', description: `127.0.0.1:${access.port} · No sign-in needed` },
              { value: 'network', icon: 'globe', label: 'Network / Remote', description: `0.0.0.0:${access.port} · Requires sign-in · For homelabs, Tailscale or tunnels` },
            ]}
          />
        </div>
      </FlatGroup>
      {form.reach === 'local' ? (
        <LocalPreviewGroup access={access} />
      ) : (
        <>
          <SignInGroup access={access} form={form} saving={saving} onChange={set} onRotate={onRotate} />
          <PreviewDomainGroup readOnly={envManaged.previewDomain} form={form} onChange={set} />
        </>
      )}
      <InstantAlertsGroup access={access} form={form} onChange={set} />
      {envManaged.any && <EnvNotice vars={envManaged.vars} />}
      <AccessFooter dirty={dirty} saving={saving} error={error} problem={problem} onDiscard={() => setForm(saved)} onSave={() => void onApply(changeOf(form, access))} />
    </div>
  );
}

function EnvNotice({ vars }: { readonly vars: readonly string[] }) {
  const single = vars.length === 1;
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
      <Icon name="key-round" size={14} className="shrink-0" />
      <span className="font-medium text-foreground">Managed by environment:</span>
      <span>
        {vars.map((name) => <Fragment key={name}><code className="break-all">{name}</code>{' '}</Fragment>)}
        {single ? 'is' : 'are'} set where Relay starts. Unset {single ? 'it' : 'them'} to edit these settings here.
      </span>
    </div>
  );
}

interface AccessFooterProps {
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly error: string | null;
  readonly problem: string | null;
  readonly onDiscard: () => void;
  readonly onSave: () => void;
}

/** Always offers Save: the Public URL has no environment override, so something here is editable even when the environment fixes the rest. */
function AccessFooter({ dirty, saving, error, problem, onDiscard, onSave }: AccessFooterProps) {
  const hint = problem ?? 'Applies at once — Relay rebinds its listener, no restart needed.';
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 border-t border-hairline pt-3">
      {error !== null ? <span role="alert" className="small min-w-0 flex-1 text-destructive">{error}</span> : <span className="small min-w-0 flex-1 text-muted-foreground">{hint}</span>}
      <div className="flex shrink-0 items-center gap-2">
        <Button size="sm" variant="ghost" disabled={!dirty || saving} onClick={onDiscard}>Discard</Button>
        <Button size="sm" variant="primary" loading={saving} disabled={!dirty || problem !== null} onClick={onSave}>Save &amp; apply</Button>
      </div>
    </div>
  );
}

interface SignInGroupProps {
  readonly access: Access;
  readonly form: Form;
  readonly saving: boolean;
  readonly onChange: (patch: Partial<Form>) => void;
  readonly onRotate: () => Promise<boolean>;
}

/** What a network listener adds: the sign-in method and its settings. */
function SignInGroup({ access, form, saving, onChange, onRotate }: SignInGroupProps) {
  const authLocked = access.envManaged.cloudflare;
  return (
    <FlatGroup label="Sign-in" className="pt-0 first:pt-0 max-md:-mx-4">
      <div className={HAIRLINE_ROWS}>
        <div className="flex min-h-12 min-w-0 flex-col gap-2 py-3 md:flex-row md:items-center md:gap-3 md:py-2">
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="label">Sign-in method</span>
            <span className="small text-muted-foreground">How remote browsers prove who they are.</span>
          </div>
          <div className="flex items-center gap-2 md:shrink-0">
            <SegmentedControl
              size="sm"
              aria-label="Sign-in method"
              value={authLocked ? 'cloudflare' : form.method}
              onValueChange={(method) => !authLocked && onChange({ method: method as Method })}
              items={[{ value: 'token', label: 'Access token', disabled: authLocked }, { value: 'cloudflare', label: 'Cloudflare Access' }]}
            />
          </div>
        </div>
        {form.method === 'token' ? <TokenRow access={access} saving={saving} onRotate={onRotate} /> : <CloudflareRows form={form} locked={authLocked} onChange={onChange} />}
      </div>
    </FlatGroup>
  );
}

/** Local mode needs no preview setup: each preview gets its own loopback port, unless the environment pins a domain. */
function LocalPreviewGroup({ access }: { readonly access: Access }) {
  const pinned = access.envManaged.previewDomain && access.previewDomain !== null;
  return (
    <FlatGroup label="Previews" className="pt-0 first:pt-0 max-md:-mx-4">
      <div className={HAIRLINE_ROWS}>
        <div className="flex min-h-12 min-w-0 flex-col gap-2 py-3 md:flex-row md:items-center md:gap-3 md:py-2">
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="label">Previews</span>
            <span className="small text-muted-foreground">
              {pinned ? <><code className="break-all">https://preview-&lt;project&gt;.{access.previewDomain}/</code> (set by environment)</> : <>Each running preview gets its own <code>http://127.0.0.1:&lt;port&gt;/</code> origin.</>}
            </span>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground">
            <StatusIcon tone="completed" size={14} />
            {pinned ? 'Subdomain · env' : 'Automatic · local proxy ports'}
          </span>
        </div>
      </div>
    </FlatGroup>
  );
}

/** The route test for `domain`: a result speaks only for the domain it was asked about, so editing the domain hides it. */
function useRouteTest(domain: string): readonly [RouteTest, () => void] {
  const socket = useTransport();
  const [asked, setTest] = useState<RouteTest>({ state: 'idle' });
  const run = () => {
    setTest({ state: 'busy', domain });
    socket.call('global.host.access', { op: 'testPreviewRoute', domain }).then(
      ({ previewRouteTest }) => setTest(previewRouteTest === undefined ? { state: 'idle' } : { state: 'done', domain, ok: previewRouteTest.ok, url: previewRouteTest.url, error: previewRouteTest.error }),
      (cause: unknown) => setTest({ state: 'done', domain, ok: false, url: '', error: messageOf(cause) }),
    );
  };
  return [asked.state !== 'idle' && asked.domain === domain ? asked : { state: 'idle' }, run];
}

function RouteTestStatus({ test }: { readonly test: RouteTest }) {
  if (test.state === 'busy') return <span role="status" className="inline-flex items-center gap-1.5 text-xs text-info"><Spinner size={14} />Checking wildcard route…</span>;
  if (test.state !== 'done') return null;
  return test.ok
    ? <span role="status" className="inline-flex items-center gap-1.5 text-xs text-foreground"><StatusIcon tone="completed" size={14} />Verified · wildcard route reached this server</span>
    : <div role="alert" className="w-full"><Callout tone="destructive" icon="x" title="Wildcard route check failed" description={<><code className="break-all">{test.url}</code> — {test.error ?? 'did not reach Relay'}</>} /></div>;
}

/** The wildcard preview domain: a one-click guess from the address bar, the URL previews will open at, and a route test. */
function PreviewDomainGroup({ readOnly, form, onChange }: { readonly readOnly: boolean; readonly form: Form; readonly onChange: (patch: Partial<Form>) => void }) {
  const inputId = useId();
  const domain = form.previewDomain.trim();
  const [test, run] = useRouteTest(domain);
  const suggested = suggestPreviewDomain(window.location.hostname);
  return (
    <FlatGroup label="Previews" className="pt-0 first:pt-0 max-md:-mx-4">
      <div className={HAIRLINE_ROWS}>
        <div className="flex min-w-0 flex-col gap-2 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={inputId} className="label">Preview domain</label>
            {!readOnly && suggested !== null && domain !== suggested && <Button size="sm" variant="ghost" onClick={() => onChange({ previewDomain: suggested })}>Use {suggested}</Button>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input id={inputId} code aria-label="Preview domain" placeholder="example.com" className="w-full md:w-64" readOnly={readOnly} value={form.previewDomain} onChange={(event) => onChange({ previewDomain: event.target.value })} />
            <Button size="sm" icon="globe" disabled={domain === '' || test.state === 'busy'} onClick={run}>Test route</Button>
          </div>
          <span className="small text-muted-foreground">
            {domain === '' ? <>Leave blank to serve previews at <code>/preview/&lt;project&gt;/</code> (LAN fallback).</> : <>Previews open at <code className="break-all">https://preview-&lt;project&gt;.{domain}/</code></>}
          </span>
          <RouteTestStatus test={test} />
        </div>
      </div>
    </FlatGroup>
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
    <div className="flex min-w-0 flex-col gap-2 py-3">
      <span className="label">Access token<span className="small ml-2 font-normal tabular-nums text-muted-foreground">· {sessions} active {sessions === 1 ? 'session' : 'sessions'}</span></span>
      <div className="flex flex-wrap items-center gap-2">
        <code aria-label="Access token" className="rounded-md border border-field-edge bg-composer px-2.5 py-1 text-xs tabular-nums">{access.tokenHint ?? 'Created when you save'}</code>
        <Button size="sm" icon="copy" disabled={access.tokenHint === null} onClick={copy}>Copy</Button>
        <Button size="sm" variant="danger" icon="rotate-cw" disabled={saving || access.tokenHint === null || access.authMode !== 'token'} onClick={() => setAsking(true)}>Rotate &amp; sign out all</Button>
      </div>
      <span className="small text-muted-foreground">Paste this once in each remote browser. Rotating ends every session immediately.</span>
      {failure !== null && <span role="alert" className="small text-destructive">{failure}</span>}
      <span className="small flex items-start gap-2 text-muted-foreground"><Icon name="circle-alert" size={14} className="mt-0.5 shrink-0" /><span><code>localhost</code> stays reachable without a token on this machine, so you can never lock yourself out.</span></span>
      <ConfirmModal
        open={asking}
        title="Rotate the access token?"
        message="Every signed-in browser is signed out at once and needs the new token."
        action="Rotate & sign out all"
        onCancel={() => setAsking(false)}
        onConfirm={() => { setAsking(false); void onRotate(); }}
      />
    </div>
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
    <div className="flex min-w-0 flex-col gap-3 py-3">
      <div className="grid gap-3 md:grid-cols-2">
        {field('Team domain', 'teamDomain', true)}
        {field('Audience tag(s)', 'audience', true, 'Comma-separated, one per Access application.')}
      </div>
      {field('Allowed emails', 'emails', false)}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" icon="shield" disabled={domain === '' || test.state === 'busy'} onClick={run}>Test certs</Button>
        {test.state === 'busy' && <span role="status" className="inline-flex items-center gap-1.5 text-xs text-info"><Spinner size={14} />Fetching certs…</span>}
        {test.state === 'done' && test.ok && (
          <span role="status" className="inline-flex items-center gap-1.5 text-xs text-foreground">
            <StatusIcon tone="completed" size={14} />
            Verified · {test.keyCount ?? 0} public signing {test.keyCount === 1 ? 'key' : 'keys'} found
          </span>
        )}
      </div>
      {test.state === 'done' && !test.ok && (
        <div role="alert"><Callout tone="destructive" icon="x" title="Couldn't read signing keys" description={<><code>{test.url}</code> {test.error ?? 'did not answer'}. Check the team domain spelling.</>} /></div>
      )}
      <span className="small text-muted-foreground">Relay only reads Cloudflare&apos;s public <code>/cdn-cgi/access/certs</code> URL — no Cloudflare API key is needed.</span>
    </div>
  );
}

type Hooks = RpcOutput<'global.host.access'>;
type ConnectedRow = NonNullable<Hooks['connectedWebhooks']>['repos'][number];
const CONNECTED_PAGE = 20;

/** The server applies a new Public URL about 1 s after saving it, so the saved reply still shows the hooks as they were. */
const SETTLE_MS = 2_000;

/** The webhook health shown: a fresher read than `access` once a re-check or the waiting poll answered, until `access` itself is replaced. */
function useLiveWebhooks(access: Access): readonly [Webhooks, (output: Hooks) => void, boolean, () => void] {
  const socket = useTransport();
  const [fresh, setFresh] = useState<{ readonly base: Access; readonly webhooks: Webhooks } | null>(null);
  // Each new `access` (a save, a reload) starts a fresh 30 s budget.
  const [tries, setTries] = useState<{ readonly base: Access; readonly n: number }>({ base: access, n: 0 });
  const attempt = tries.base === access ? tries.n : 0;
  const setAttempt = useCallback((next: (n: number) => number) => setTries((t) => ({ base: access, n: next(t.base === access ? t.n : 0) })), [access]);
  // The Public URL whose reconciled hooks have been read; a newly saved one is read again once the server has applied it.
  const [settledUrl, setSettledUrl] = useState(access.publicUrl);
  const webhooks = fresh?.base === access ? fresh.webhooks : access.webhooks;
  const apply = useCallback((output: Hooks) => setFresh({ base: access, webhooks: output.access.webhooks }), [access]);
  const waiting = isWebhookWaiting(webhooks);
  const delay = waiting ? nextRecheckDelay(attempt) : null;
  const latest = useRef(apply);
  latest.current = apply;
  const settling = access.publicUrl !== null && access.publicUrl !== settledUrl;
  useEffect(() => {
    if (access.publicUrl === null) { setSettledUrl(null); return undefined; }
    if (!settling) return undefined;
    // One read after the server's debounce; if hooks are now connecting the waiting poll takes over, otherwise it stops quietly.
    const timer = setTimeout(() => {
      socket.call('global.host.access', { op: 'get' }).then((output) => latest.current(output), () => undefined).finally(() => setSettledUrl(access.publicUrl));
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [access.publicUrl, settling, socket]);
  useEffect(() => {
    if (!waiting) { if (attempt !== 0) setAttempt(() => 0); return undefined; }
    if (delay === null) return undefined;
    // Bounded by nextRecheckDelay: one read every 2 s, stopping after 30 s; the timer dies with the group.
    const timer = setTimeout(() => {
      socket.call('global.host.access', { op: 'get' }).then((output) => latest.current(output), () => undefined).finally(() => setAttempt((n) => n + 1));
    }, delay);
    return () => clearTimeout(timer);
  }, [waiting, delay, attempt, setAttempt, socket]);
  return [webhooks, apply, waiting && delay === null, () => setAttempt(() => 0)];
}

/** One calm group for instant alerts: the public address, the webhook URL with its warning right underneath, and counts instead of a repository wall. */
function InstantAlertsGroup({ access, form, onChange }: { readonly access: Access; readonly form: Form; readonly onChange: (patch: Partial<Form>) => void }) {
  const socket = useTransport();
  const [webhooks, apply, stalled, restart] = useLiveWebhooks(access);
  const [checking, setChecking] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const typed = publicUrlCheck(form.publicUrl).value;
  const url = webhooks.url ?? (typed === null ? null : githubWebhookUrl(typed));
  const copy = (text: string) => {
    setFailure(null);
    if (navigator.clipboard === undefined) { setFailure('Copy failed: No clipboard outside a secure context'); return; }
    navigator.clipboard.writeText(text).then(() => setCopied(text), (cause: unknown) => setFailure(`Copy failed: ${messageOf(cause)}`));
  };
  const recheck = () => {
    setChecking(true);
    setFailure(null);
    socket.call('global.host.access', { op: 'recheckWebhooks' }).then(
      (output) => { apply(output); restart(); },
      (cause: unknown) => setFailure(`Check failed: ${messageOf(cause)}`),
    ).finally(() => setChecking(false));
  };
  const copiedUrl = url !== null && copied === url;
  const { problems } = splitAttention(webhooks.attention);
  return (
    <FlatGroup label="Instant pull request alerts" className="pt-0 first:pt-0 max-md:-mx-4">
      <div className={HAIRLINE_ROWS}>
        <PublicUrlField form={form} onChange={onChange} />
        <div className="flex min-w-0 flex-col gap-2 py-3">
          <span className="label">Webhook URL</span>
          <div className="flex flex-wrap items-center gap-2">
            <code aria-label="Webhook URL" className="min-w-0 break-all rounded-md border border-field-edge bg-composer px-2.5 py-1 text-xs tabular-nums">{url ?? 'https://<your public URL>/api/webhooks/github'}</code>
            <Button size="sm" icon={copiedUrl ? 'check' : 'copy'} disabled={url === null} onClick={() => url !== null && copy(url)}>{copiedUrl ? 'Copied' : 'Copy'}</Button>
          </div>
          <WebhookWarning webhooks={webhooks} stalled={stalled} checking={checking} copied={copied} onRecheck={recheck} onCopy={copy} />
          {failure !== null && <span role="alert" className="small text-destructive">{failure}</span>}
          <WebhookSummary webhooks={webhooks} problems={problems.length} checking={checking} onRecheck={recheck} />
        </div>
        {problems.length > 0 && <AttentionRows rows={problems} busy={checking} onRetry={recheck} />}
        {webhooks.verifiedCount > 0 && <ConnectedRepos />}
      </div>
    </FlatGroup>
  );
}

function PublicUrlField({ form, onChange }: { readonly form: Form; readonly onChange: (patch: Partial<Form>) => void }) {
  const inputId = useId();
  const { problem } = publicUrlCheck(form.publicUrl);
  const suggested = suggestPublicUrl(window.location);
  return (
    <div className="flex min-w-0 flex-col gap-2 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={inputId} className="label">Public URL</label>
        {suggested !== null && form.publicUrl.trim() !== suggested && <Button size="sm" variant="ghost" onClick={() => onChange({ publicUrl: suggested })}>Use {suggested}</Button>}
      </div>
      <Input id={inputId} aria-label="Public URL" code invalid={problem !== null} placeholder="https://relay.example.com" className="w-full md:w-96" value={form.publicUrl} onChange={(event) => onChange({ publicUrl: event.target.value })} />
      {problem === null
        ? <span className="small text-muted-foreground">The https address GitHub can reach this Relay on, such as a Cloudflare Tunnel. Just the origin, no path.</span>
        : <span role="alert" className="small flex items-start gap-1.5 text-destructive"><Icon name="circle-alert" size={14} className="mt-0.5 shrink-0" />{problem}</span>}
    </div>
  );
}

/** Waiting wording: shimmering while re-checks run, then calm advice once the 30 s budget is spent. */
const WAITING_COPY = {
  live: { title: 'Waiting for GitHub…', description: undefined },
  stalled: { title: 'GitHub hasn’t reached Relay yet', description: 'No test message arrived. Check that your tunnel is running and points at this Relay. Alerts still arrive through background checks meanwhile.' },
} as const;

interface WarningProps {
  readonly webhooks: Webhooks;
  readonly stalled: boolean;
  readonly checking: boolean;
  readonly copied: string | null;
  readonly onRecheck: () => void;
  readonly onCopy: (text: string) => void;
}

/**
 * The one warning directly under the Webhook URL, wording from the contract: no address yet, blocked by sign-in, still
 * waiting, or — when nothing is connected at all — what stops every repository. Once some repositories are connected, the
 * summary counts and attention rows say the rest, so no headline warning repeats them.
 */
function noticeOf(webhooks: Webhooks, problems: Webhooks['attention'], blocked: boolean, waiting: boolean) {
  if (webhooks.state === 'no_public_url' || blocked) return githubWebhookNotice({ state: webhooks.state, problem: blocked ? 'delivery_blocked' : null });
  if (waiting) return githubWebhookNotice({ state: 'registered', problem: null });
  const first = problems[0];
  if (webhooks.verifiedCount > 0 || first === undefined) return null;
  const problem = GITHUB_WEBHOOK_PROBLEMS.find((known) => known === first.problem) ?? null;
  return githubWebhookNotice({ state: first.state, problem });
}

function WebhookWarning({ webhooks, stalled, checking, copied, onRecheck, onCopy }: WarningProps) {
  const { problems } = splitAttention(webhooks.attention);
  const blocked = problems.some((row) => row.problem === 'delivery_blocked');
  const waiting = isWebhookWaiting(webhooks);
  const notice = noticeOf(webhooks, problems, blocked, waiting);
  if (notice === null) return null;
  const look = lookOf(webhooks.state === 'no_public_url', blocked, waiting, stalled);
  return (
    <div role={notice.tone === 'destructive' ? 'alert' : 'status'}>
      <Callout
        tone={notice.tone}
        icon={look.icon}
        title={look.title ?? notice.title}
        description={look.description ?? notice.description}
        actions={look.actions === 'none' ? undefined : <WarningActions blocked={look.actions === 'blocked'} path={webhooks.bypassPath} checking={checking} copied={copied} onRecheck={onRecheck} onCopy={onCopy} />}
      >
        {look.shimmer ? <Skeleton className="mt-1 h-1 w-full" /> : null}
      </Callout>
    </div>
  );
}

/** Icon, wording override and buttons for a warning: blocked by sign-in, still waiting, or the 30 s wait spent. */
function lookOf(unset: boolean, blocked: boolean, waiting: boolean, stalled: boolean) {
  if (unset) return { icon: 'triangle-alert', title: undefined, description: undefined, actions: 'none', shimmer: false } as const;
  if (blocked) return { icon: 'shield', title: undefined, description: undefined, actions: 'blocked', shimmer: false } as const;
  if (!waiting) return { icon: 'triangle-alert', title: undefined, description: undefined, actions: 'recheck', shimmer: false } as const;
  return { icon: 'clock', ...WAITING_COPY[stalled ? 'stalled' : 'live'], actions: stalled ? 'recheck' : 'none', shimmer: !stalled } as const;
}

interface ActionsProps { readonly blocked: boolean; readonly path: string; readonly checking: boolean; readonly copied: string | null; readonly onRecheck: () => void; readonly onCopy: (text: string) => void }

function WarningActions({ blocked, path, checking, copied, onRecheck, onCopy }: ActionsProps) {
  return (
    <>
      <Button size="sm" icon="rotate-cw" loading={checking} onClick={onRecheck}>Check again</Button>
      {blocked && <Button size="sm" variant="ghost" icon="copy" onClick={() => onCopy(path)}>{copied === path ? 'Copied' : 'Copy path'}</Button>}
    </>
  );
}

/** Exact counts instead of a repository wall: "N connected · M need attention". */
function WebhookSummary({ webhooks, problems, checking, onRecheck }: { readonly webhooks: Webhooks; readonly problems: number; readonly checking: boolean; readonly onRecheck: () => void }) {
  // With nothing connected the warning above already says what is wrong and offers Check again.
  if (webhooks.verifiedCount === 0) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
      <StatusIcon tone="completed" size={14} /><span>{webhooks.verifiedCount} connected</span>
      {problems > 0 && <><span aria-hidden="true">·</span><Icon name="triangle-alert" size={14} className="text-warning" /><span>{problems} need attention</span><Button size="sm" variant="ghost" icon="rotate-cw" loading={checking} onClick={onRecheck}>Check again</Button></>}
    </div>
  );
}

function AttentionRows({ rows, busy, onRetry }: { readonly rows: Webhooks['attention']; readonly busy: boolean; readonly onRetry: () => void }) {
  return (
    <div className="py-1">
      <FlatList aria-label="Repositories needing attention">
        {rows.map((row) => (
          <FlatListRow key={row.repo}>
            {/* At touch width the action drops under the name instead of squeezing it. */}
            <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 py-2 md:grid-cols-[auto_minmax(0,1fr)_auto] md:px-3">
              <Icon name="triangle-alert" size={14} className="shrink-0 text-warning" />
              <div className="flex min-w-0 flex-col">
                <code className="text-xs break-all">{row.repo}</code>
                <span className="small text-muted-foreground">{row.detail ?? (row.lastResponseCode === null ? 'Alerts still arrive through background checks.' : `GitHub's last delivery got ${row.lastResponseCode}.`)}</span>
              </div>
              <Button size="sm" className="col-start-2 justify-self-start md:col-start-3" loading={busy} onClick={onRetry}>{row.problem?.startsWith('delivery_') ? 'Check again' : 'Try again'}</Button>
            </div>
          </FlatListRow>
        ))}
      </FlatList>
    </div>
  );
}

function ConnectedRepoRow({ row }: { readonly row: ConnectedRow }) {
  return (
    <FlatListRow>
      <div className="flex min-w-0 items-center gap-3 py-2 md:px-3">
        <StatusIcon tone="completed" size={14} />
        <div className="flex min-w-0 flex-1 flex-col">
          <code className="text-xs break-all">{row.repo}</code>
          <span className="small text-muted-foreground">{row.sharedProjects} {row.sharedProjects === 1 ? 'project' : 'projects'} · {row.lastDeliveryAt === null ? 'no deliveries yet' : `last delivery ${new Date(row.lastDeliveryAt).toLocaleString()}`}</span>
        </div>
      </div>
    </FlatListRow>
  );
}

function ConnectedFooter({ shown, total, onMore }: { readonly shown: number; readonly total: number; readonly onMore: () => void }) {
  return (
    <>
      {shown === 0 && <span className="small text-muted-foreground">No connected repository matches.</span>}
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
        <span>Showing {shown} of {total}</span>
        {shown < total && <Button size="sm" variant="ghost" onClick={onMore}>Show {Math.min(CONNECTED_PAGE, total - shown)} more</Button>}
      </div>
    </>
  );
}

/** Healthy repositories load only once this is opened, one searchable page at a time, so a host with hundreds never draws them all. */
function ConnectedRepos() {
  const socket = useTransport();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<{ readonly query: string; readonly total: number; readonly repos: readonly ConnectedRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const load = useCallback((text: string, offset: number) => {
    const id = ++seq.current;
    setError(null);
    socket.call('global.host.access', { op: 'connectedWebhooks', query: text, offset, limit: CONNECTED_PAGE }).then(
      ({ connectedWebhooks }) => {
        if (id !== seq.current || connectedWebhooks === undefined) return;
        setPage((previous) => ({ query: text, total: connectedWebhooks.total, repos: offset === 0 || previous === null ? connectedWebhooks.repos : [...previous.repos, ...connectedWebhooks.repos] }));
      },
      (cause: unknown) => { if (id === seq.current) setError(messageOf(cause)); },
    );
  }, [socket]);
  useEffect(() => {
    if (open) load(query.trim(), 0);
    return () => { seq.current += 1; };
  }, [open, query, load]);
  const shown = page?.repos ?? [];
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="py-2">
      <CollapsibleTrigger className="flex min-h-8 items-center gap-2 rounded-md text-sm text-muted-foreground hover:text-foreground">
        <Icon name="chevron-down" size={14} className={cn('transition-transform duration-150', !open && '-rotate-90')} />
        {open ? 'Hide' : 'Show'} connected repositories
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-2 pt-2">
        <Input icon="search" aria-label="Filter connected repositories" placeholder="Filter repositories" className="w-full md:w-80" value={query} onChange={(event) => setQuery(event.target.value)} />
        {error !== null && <span role="alert" className="small text-destructive">{error}</span>}
        {page === null && error === null && <Skeleton className="h-8 w-full" />}
        <FlatList aria-label="Connected repositories">{shown.map((row) => <ConnectedRepoRow key={row.repo} row={row} />)}</FlatList>
        {page !== null && <ConnectedFooter shown={shown.length} total={page.total} onMore={() => load(page.query, shown.length)} />}
      </CollapsibleContent>
    </Collapsible>
  );
}
