import { EFFORTS, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { CircleCheck } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { DEFAULT_ROUTE, useProviders } from '../components/lead-chat-state';
import { ModelPicker, type LeadRoute } from '../components/ModelPicker';
import { Failure, Panel, Saving, useDraft, useRemote, waiting } from '../components/SettingsPanel';
import { SettingRow, ThemeControls } from '../components/ThemeControls';
import type { ThemePreference } from '../components/theme-preference';
import { useLocation } from '../layouts/nav';
import { optimistic } from '../transport/rpc';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Badge, type BadgeVariant } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { Checkbox } from '../ui/checkbox';
import { cn } from '../ui/cn';
import { Input } from '../ui/input';
import { Modal } from '../ui/modal';
import { Progress } from '../ui/progress';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Slider } from '../ui/slider';
import { Switch } from '../ui/switch';
import { Textarea } from '../ui/textarea';
import { messageOf } from '../transport/error';

type Settings = RpcOutput<'global.settings.get'>['settings'];
type Changes = RpcInput<'global.settings.set'>['changes'];
type ServerStatus = RpcOutput<'global.server.status'>;
type ServerAction = RpcInput<'global.server.act'>['action'];
type EventKey = keyof NonNullable<Settings['notifyEvents']>;
type Section = 'general' | 'server';

/** Every event in `notifyEvents`, in its order; the `Record` keeps the list complete. */
const EVENT_LABELS: Readonly<Record<EventKey, string>> = {
  questions: 'Questions for you', failures: 'Failures', usageLimit: 'Usage limit reached', releaseReady: 'Release ready', milestoneReleased: 'Milestone released',
  sliceCompleted: 'Slice completed', updateAvailable: 'Update available', previewFailed: 'Preview failed', leadReplied: 'Lead replied',
};
/** The actions that ask first: what the dialog says and the button that goes ahead. */
const CONFIRM: Readonly<Record<Exclude<ServerAction, 'backup'>, { readonly title: string; readonly body: string; readonly go: string; readonly destructive: boolean }>> = {
  update: { title: 'Apply update?', body: 'Relay takes a backup, installs the update and restarts. A failed health check rolls it back.', go: 'Apply update', destructive: false },
  dockerPrune: { title: 'Prune Docker?', body: 'Stopped containers, unused images and build cache are removed to free disk.', go: 'Prune', destructive: false },
  restart: { title: 'Restart server?', body: 'Relay goes offline for a moment; running work resumes after the restart.', go: 'Restart server', destructive: true },
};
/** What each action says once the server took it, and what it is called when it failed. */
const OUTCOME: Readonly<Record<ServerAction, { readonly done: string; readonly name: string }>> = {
  backup: { done: 'Backup taken', name: 'Backup' }, dockerPrune: { done: 'Docker pruned', name: 'Prune' }, restart: { done: 'Restarting…', name: 'Restart' }, update: { done: 'Updating…', name: 'Update' },
};

const clampPercent = (value: number): number => Math.min(100, Math.max(1, Math.round(Number.isFinite(value) ? value : 1)));

/**
 * Relay's host-wide settings for the Settings rail's General (theme, Lead, notifications, global house rules) and Server
 * & Updates (status, updates, upkeep) sections. The section is the location's, unless a caller names one.
 */
export function SystemSettings({ themePreference, section }: { readonly themePreference: ThemePreference; readonly section?: Section }) {
  const location = useLocation();
  const shown: Section = section ?? (location.kind === 'settings' && location.section === 'server' ? 'server' : 'general');
  const settings = useSettings();
  return (
    <div className="flex w-full flex-col gap-4 px-3 py-4 md:p-6">
      <h1 className="sr-only">System settings</h1>
      {settings.loadError !== null && <p role="alert" className="text-sm text-destructive">Settings could not be read: {settings.loadError}</p>}
      {shown === 'general' ? <General themePreference={themePreference} settings={settings} /> : <Server settings={settings} />}
    </div>
  );
}

/** A card of rows. A section that is its page's only one keeps its title for screen readers alone: the rail already says it. */
function Section({ title, titled = true, children }: { readonly title: string; readonly titled?: boolean; readonly children: ReactNode }) {
  return (
    <Card role="region" aria-label={title} className={cn('gap-0 overflow-hidden py-0', !titled && '[&>:nth-child(2)]:border-t-0')}>
      <h2 className={titled ? 'px-3.5 py-3.5 text-sm font-semibold sm:px-5' : 'sr-only'}>{title}</h2>
      {children}
    </Card>
  );
}

/** A grey bar where a control will be once its value is read. */
const Skeleton = () => <div className="h-6 w-32 animate-pulse rounded bg-muted" />;

interface SettingsState {
  readonly settings: Settings | null;
  readonly loadError: string | null;
  /** Each field whose last save failed, and why; its row says so. */
  readonly failures: Readonly<Partial<Record<keyof Changes, string | undefined>>>;
  /** Settles once the save is confirmed or rolled back (never rejects: a failure shows on its row). */
  readonly save: (changes: Changes) => Promise<void>;
}

/**
 * Relay's settings, read once; a save shows at once. Each field keeps its own count of saves: only its latest save
 * may roll it back or report a failure, and a rollback restores what the server last confirmed for that field.
 */
function useSettings(): SettingsState {
  const socket = useTransport();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [failures, setFailures] = useState<SettingsState['failures']>({});
  /** What the server is known to hold: its answer to `get`, then each field's newest confirmed save. */
  const confirmed = useRef<Settings | null>(null);
  const chosenSeq = useRef<Partial<Record<keyof Changes, number>>>({});
  const confirmedSeq = useRef<Partial<Record<keyof Changes, number>>>({});
  useEffect(() => {
    let live = true;
    const loaded = (answer: Settings) => live && setSettings((confirmed.current = answer));
    socket.call('global.settings.get', {}).then((answer) => loaded(answer.settings), (error: unknown) => live && setLoadError(messageOf(error)));
    return () => void (live = false);
  }, [socket]);
  const save = useCallback(
    (changes: Changes) => {
      const field = Object.keys(changes)[0] as keyof Changes;
      const seq = (chosenSeq.current[field] ?? 0) + 1;
      chosenSeq.current[field] = seq;
      const latest = () => chosenSeq.current[field] === seq;
      setFailures((current) => ({ ...current, [field]: undefined }));
      return optimistic({
        apply: () => setSettings((current) => current && { ...current, ...changes }),
        rollback: () => latest() && setSettings((current) => current && confirmed.current && { ...current, [field]: confirmed.current[field] }),
        commit: () => socket.call('global.settings.set', { changes }),
      }).then(() => {
        if (seq <= (confirmedSeq.current[field] ?? 0) || confirmed.current === null) return;
        [confirmedSeq.current[field], confirmed.current] = [seq, { ...confirmed.current, ...changes }];
      }, (error: unknown) => void (latest() && setFailures((current) => ({ ...current, [field]: `Not saved: ${messageOf(error)}` }))));
    },
    [socket],
  );
  return { settings, loadError, failures, save };
}

const errorFor = (state: SettingsState, field: keyof Changes) => state.failures[field] ?? null;

function General({ themePreference, settings: state }: { readonly themePreference: ThemePreference; readonly settings: SettingsState }) {
  const socket = useTransport();
  const { providers, onOpenChange } = useProviders(socket);
  const slot = state.settings?.leadDefault;
  const route: LeadRoute = slot == null ? DEFAULT_ROUTE : { runner: slot.runner, model: slot.model, effort: slot.effort ?? DEFAULT_ROUTE.effort };
  const chooseLead = (next: LeadRoute) => {
    // an effort picked before any model is not a route yet: nothing is saved until a model is chosen
    if (next.runner === '' || next.model === '') return;
    const effort = EFFORTS.find((each) => each === next.effort);
    state.save({ leadDefault: { runner: next.runner, model: next.model, ...(effort === undefined ? {} : { effort }) } });
  };
  const watermark = state.settings?.spillWatermarkPercent;
  return (
    <>
      <Section title="Appearance">
        <ThemeControls preference={themePreference} />
      </Section>
      <Section title="Lead">
        <SettingRow label="Default model" error={errorFor(state, 'leadDefault')}>
          {state.settings === null ? <Skeleton /> : <ModelPicker providers={providers} route={route} onChange={chooseLead} onOpenChange={onOpenChange} />}
        </SettingRow>
        <SettingRow label="Spill watermark" hint="Usage percent at which work moves to another subscription" error={errorFor(state, 'spillWatermarkPercent')}>
          {watermark === undefined ? <Skeleton /> : <Watermark saved={watermark} onCommit={(percent) => state.save({ spillWatermarkPercent: percent })} />}
        </SettingRow>
      </Section>
      <Notifications settings={state} />
      <GlobalHouseRules />
    </>
  );
}

/** The host-wide house rules every project's agents follow, saved explicitly and shown only once the server confirmed them. */
function GlobalHouseRules() {
  const socket = useTransport();
  const rules = useRemote(() => socket.call('global.rules', { op: 'get' }));
  const [content, setContent] = useDraft(rules.value?.content ?? '');
  return (
    <Panel
      title="Global house rules"
      description="Followed by every project's agents, on top of each project's own rules."
      aside={<Saving dirty={rules.value !== null && content !== rules.value.content} busy={rules.busy} onSave={() => void rules.run(() => socket.call('global.rules', { op: 'set', content }))} />}
    >
      <div className="border-t px-3.5 py-3 sm:px-5">
        {rules.value === null ? waiting(rules) : (
          <Textarea aria-label="Global house rules" rows={9} className="field-sizing-fixed resize-y font-mono text-xs md:text-xs" value={content} onChange={(event) => setContent(event.currentTarget.value)} />
        )}
      </div>
      <Failure text={rules.error} />
    </Panel>
  );
}

/** A slider and a percent field kept in step; the value is saved when the owner lets go, leaves the field or presses Enter. */
function Watermark({ saved, onCommit }: { readonly saved: number; readonly onCommit: (percent: number) => void }) {
  const [draft, setDraft] = useState(saved);
  const [shown, setShown] = useState(saved);
  // a save or its rollback moves the field too, without remounting it (which would take its focus)
  if (shown !== saved) {
    setShown(saved);
    setDraft(saved);
  }
  const commit = () => {
    const percent = clampPercent(draft);
    setDraft(percent);
    if (percent !== saved) onCommit(percent);
  };
  return (
    <div className="flex w-full items-center gap-3 sm:w-64">
      <Slider aria-label="Spill watermark" min={1} max={100} value={draft} onValueChange={setDraft} onPointerUp={commit} onKeyUp={commit} onBlur={commit} />
      <div className="flex shrink-0 items-center gap-1">
        <Input
          aria-label="Spill watermark percent"
          inputMode="numeric"
          className="h-8 w-16 text-right font-mono tabular-nums"
          value={String(draft)}
          onChange={(event) => setDraft(Number(event.currentTarget.value.replace(/\D/g, '')))}
          onBlur={commit}
          onKeyDown={(event) => event.key === 'Enter' && commit()}
        />
        <span className="text-sm text-muted-foreground">%</span>
      </div>
    </div>
  );
}

function Notifications({ settings: state }: { readonly settings: SettingsState }) {
  const notify = state.settings?.notify ?? false;
  const events = state.settings?.notifyEvents ?? {};
  const eventsError = errorFor(state, 'notifyEvents');
  return (
    <Section title="Notifications">
      <SettingRow label="Push notifications" error={errorFor(state, 'notify')}>
        {state.settings === null ? <Skeleton /> : <Switch aria-label="Push notifications" checked={notify} onCheckedChange={(on) => state.save({ notify: on })} />}
      </SettingRow>
      <SettingRow label="This browser">
        <BrowserPush />
      </SettingRow>
      <div className={cn('grid gap-x-4 gap-y-3 border-t px-3.5 py-3 sm:grid-cols-2 sm:px-5', !notify && 'opacity-50')}>
        {(Object.entries(EVENT_LABELS) as [EventKey, string][]).map(([key, label]) => (
          <label key={key} className="flex items-center gap-2 text-sm">
            <Checkbox disabled={!notify} checked={events[key] ?? false} onCheckedChange={(on) => state.save({ notifyEvents: { ...events, [key]: on } })} />
            {label}
          </label>
        ))}
        {eventsError !== null && <p role="alert" className="text-sm text-destructive sm:col-span-2">{eventsError}</p>}
      </div>
    </Section>
  );
}

type PushState = { readonly kind: 'checking' | 'unavailable' | 'blocked' | 'off' } | { readonly kind: 'on'; readonly subscription: PushSubscription };

/** One of the server's `/api/push/*` routes: a GET without a body, else a JSON POST. */
async function pushApi<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(`/api/push/${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error((await response.text()) || response.statusText);
  return (await response.json()) as T;
}

/** The VAPID key the server sends (base64url) as the bytes `pushManager.subscribe` takes. */
const keyBytes = (base64url: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(base64url.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));

/** The page's service worker registration, or null where this browser cannot take push messages. */
async function pushRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator) || typeof PushManager === 'undefined' || typeof Notification === 'undefined') return null;
  return (await navigator.serviceWorker.getRegistration()) ?? null;
}

/** This browser's Web Push subscription: its badge, Subscribe or Unsubscribe, and Send test while subscribed. */
function BrowserPush() {
  const [state, setState] = useState<PushState>({ kind: 'checking' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      const registration = await pushRegistration();
      const subscription = await registration?.pushManager.getSubscription();
      const next: PushState = registration === null ? { kind: 'unavailable' } : Notification.permission === 'denied' ? { kind: 'blocked' } : subscription ? { kind: 'on', subscription } : { kind: 'off' };
      if (live) setState(next);
    })().catch((failure: unknown) => {
      if (!live) return;
      setState({ kind: 'unavailable' });
      setError(messageOf(failure));
    });
    return () => void (live = false);
  }, []);
  const run = (work: () => Promise<PushState | null>) => {
    setBusy(true);
    setError(null);
    work()
      .then((next) => next !== null && setState(next), (failure: unknown) => setError(messageOf(failure)))
      .finally(() => setBusy(false));
  };
  const subscribe = () =>
    run(async () => {
      const registration = await pushRegistration();
      if (registration === null) return { kind: 'unavailable' };
      const permission = await Notification.requestPermission();
      // a dismissed prompt ('default') leaves Subscribe offered, so the owner can ask again
      if (permission !== 'granted') return { kind: permission === 'denied' ? 'blocked' : 'off' };
      const { publicKey } = await pushApi<{ publicKey: string }>('key');
      const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
      const { endpoint, keys } = subscription.toJSON();
      try {
        await pushApi('subscribe', { endpoint, keys });
      } catch (failure) {
        // the server never saved it: drop the browser's too, so a reload does not show "Subscribed" for nothing
        await subscription.unsubscribe().catch(() => undefined);
        throw failure;
      }
      return { kind: 'on', subscription };
    });
  const unsubscribe = (subscription: PushSubscription) =>
    run(async () => {
      await pushApi('unsubscribe', { endpoint: subscription.endpoint });
      await subscription.unsubscribe();
      return { kind: 'off' };
    });
  return (
    <div className="flex flex-wrap items-center gap-2">
      {state.kind === 'checking' && <Skeleton />}
      {state.kind === 'unavailable' && <Badge variant="outline">Not available in this browser</Badge>}
      {state.kind === 'blocked' && <Badge variant="warning">Blocked in browser</Badge>}
      {state.kind === 'off' && (
        <>
          <Badge variant="outline">Not subscribed</Badge>
          <Button size="sm" disabled={busy} onClick={subscribe}>Subscribe</Button>
        </>
      )}
      {state.kind === 'on' && (
        <>
          <Badge variant="success">Subscribed</Badge>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => unsubscribe(state.subscription)}>Unsubscribe</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => pushApi('test', {}).then(() => null))}>Send test</Button>
        </>
      )}
      {error !== null && (
        <p role="alert" className="basis-full text-sm text-destructive">{error}</p>
      )}
    </div>
  );
}

function uptime(ms: number): string {
  const [days, hours, minutes] = [Math.floor(ms / 86_400_000), Math.floor(ms / 3_600_000) % 24, Math.floor(ms / 60_000) % 60];
  return days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

const gb = (bytes: number): string => (bytes / 1e9).toFixed(1);
/** A share of a whole as a percent; nothing of nothing is 0. */
const share = (part: number, whole: number): number => (whole > 0 ? (part / whole) * 100 : 0);

/** The `server` view's reading; the last one stays while the view re-syncs, and only a view that never answered reads as unreachable. */
function useServerStatus(): ServerStatus | 'loading' | 'unreachable' {
  const view = useView({ name: 'server' });
  return useLastReady(view) ?? (view.status === 'error' ? 'unreachable' : 'loading');
}

/** The server's version, uptime, engines and live load (its `server` view), its update, and upkeep through `relay-updater`; risky actions ask first. */
function Server({ settings }: { readonly settings: SettingsState }) {
  const socket = useTransport();
  const status = useServerStatus();
  const [confirming, setConfirming] = useState<keyof typeof CONFIRM | null>(null);
  const [busy, setBusy] = useState<ServerAction | null>(null);
  const [outcome, setOutcome] = useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  const act = (action: ServerAction) => {
    setConfirming(null);
    setBusy(action);
    setOutcome(null);
    socket
      .call('global.server.act', { action })
      .then(
        () => setOutcome({ ok: true, text: OUTCOME[action].done }),
        (error: unknown) => setOutcome({ ok: false, text: `${OUTCOME[action].name} failed: ${messageOf(error)}` }),
      )
      .finally(() => setBusy(null));
  };
  const known = typeof status === 'object' ? status : null;
  const idle = known !== null && busy === null;
  return (
    <Section title="Server" titled={false}>
      <StatusStrip status={status} />
      {known !== null && <Load status={known} />}
      {known !== null && <GovernorPanel governor={known.governor} settings={settings} />}
      {known?.mediaTools !== undefined && <MediaToolsRow mediaTools={known.mediaTools} />}
      <UpdateConnectionRow settings={settings} />
      {known !== null && <UpdateRow version={known.updateAvailable} disabled={!idle} onApply={() => setConfirming('update')} />}
      <div className="flex flex-wrap gap-2 border-t px-3.5 py-3 sm:px-5">
        <Button size="sm" variant="outline" disabled={!idle} onClick={() => act('backup')}>{busy === 'backup' ? 'Taking backup…' : 'Take backup'}</Button>
        <Button size="sm" variant="outline" disabled={!idle} onClick={() => setConfirming('dockerPrune')}>Prune Docker</Button>
        <Button size="sm" variant="destructive" disabled={!idle} onClick={() => setConfirming('restart')}>Restart server</Button>
        {outcome !== null && (
          <p role={outcome.ok ? 'status' : 'alert'} aria-live="polite" className={cn('basis-full text-sm', outcome.ok ? 'text-muted-foreground' : 'text-destructive')}>
            {outcome.text}
          </p>
        )}
      </div>
      <Confirm action={confirming} onCancel={() => setConfirming(null)} onConfirm={act} />
    </Section>
  );
}

/** Version, uptime and engines in three equal cells; a grey bar while asked, a dash when the server could not say. */
function StatusStrip({ status }: { readonly status: ServerStatus | 'loading' | 'unreachable' }) {
  const known = typeof status === 'object' ? status : null;
  const engines = known?.engines && `${known.engines.active} of ${known.engines.total}`;
  const cells = [['Version', known?.version], ['Uptime', known && uptime(known.uptimeMs)], ['Active engines', engines]];
  return (
    <dl className="grid grid-cols-3 border-t">
      {cells.map(([label, value]) => (
        <div key={label} className="min-w-0 border-l px-3.5 py-3 first:border-l-0 sm:px-5">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="truncate font-mono text-sm tabular-nums">{status === 'loading' ? <Skeleton /> : (value ?? '—')}</dd>
        </div>
      ))}
    </dl>
  );
}

/** CPU, memory and free disk, each as its value, a bar of how much is in use and a detail line; a server too old to say has none. */
function Load({ status: { cpu, memory, disk, diskFreeBytes } }: { readonly status: ServerStatus }) {
  const meters: readonly MeterProps[] = [
    ...(cpu ? [{ label: 'CPU usage', value: `${Math.round(cpu.percent)}%`, used: cpu.percent, detail: `${cpu.cores} cores · load ${cpu.load1m.toFixed(2)}` }] : []),
    ...(memory ? [{ label: 'Memory usage', value: `${gb(memory.usedBytes)} / ${gb(memory.totalBytes)} GB`, used: share(memory.usedBytes, memory.totalBytes), detail: `Relay ${Math.round(memory.rssBytes / 1e6)} MB` }] : []),
    disk
      ? { label: 'Free disk', value: `${gb(disk.freeBytes)} GB`, used: share(disk.usedBytes, disk.totalBytes), detail: `${gb(disk.usedBytes)} of ${gb(disk.totalBytes)} GB used` }
      : { label: 'Free disk', value: `${gb(diskFreeBytes)} GB` },
  ];
  return (
    <div className="grid divide-y border-t sm:auto-cols-fr sm:grid-flow-col sm:divide-x sm:divide-y-0">
      {meters.map((meter) => <Meter key={meter.label} {...meter} />)}
    </div>
  );
}

interface MeterProps {
  readonly label: string;
  readonly value: string;
  /** Percent in use: amber from 75, red from 90. */
  readonly used?: number;
  readonly detail?: string;
}

function Meter({ label, value, used, detail }: MeterProps) {
  const tone = used === undefined || used < 75 ? 'default' : used < 90 ? 'warning' : 'destructive';
  return (
    <div role="group" aria-label={label} className="flex min-w-0 flex-col gap-1.5 px-3.5 py-3 sm:px-5">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="truncate font-mono text-sm tabular-nums">{value}</span>
      {used !== undefined && <Progress aria-label={`${label} bar`} value={used} tone={tone} />}
      {detail !== undefined && <span className="truncate text-xs text-muted-foreground">{detail}</span>}
    </div>
  );
}

type Governor = NonNullable<ServerStatus['governor']>;

/** Each pressure level's badge: calm while there is headroom, louder as the host is pressed. */
const PRESSURE: Readonly<Record<Governor['pressure'], { readonly label: string; readonly variant: BadgeVariant }>> = {
  normal: { label: 'Normal', variant: 'success' },
  elevated: { label: 'Elevated', variant: 'info' },
  saturated: { label: 'Saturated', variant: 'warning' },
  critical: { label: 'Critical', variant: 'destructive' },
};

const minutes = (ms: number): string => (ms < 60_000 ? `${Math.round(ms / 1_000)}s` : `${Math.round(ms / 60_000)}m`);

/** How the cores are split, as one line: the slot size and agent pool only when the server says them. */
function partitionLine(governor: Governor): string {
  const slots = `${governor.testSlots} test slots${governor.coresPerTestSlot === undefined ? '' : ` × ${governor.coresPerTestSlot} cores`}`;
  const pool = governor.agentPoolCores === undefined ? [] : [`${governor.agentPoolCores} agent pool cores`];
  return [`${governor.usableCores} usable cores`, `${governor.reservedCores} reserved`, slots, ...pool].join(' · ');
}

type GovernorField = 'governorReservedCores' | 'governorTestSlots' | 'governorCoresPerTest';
/** Each partition override's row; `least` is the smallest value the server takes. */
const GOVERNOR_FIELDS: readonly { readonly field: GovernorField; readonly label: string; readonly hint: string; readonly least: number }[] = [
  { field: 'governorReservedCores', label: 'Reserved cores', hint: 'Kept back for Relay itself, never given to a job', least: 0 },
  { field: 'governorTestSlots', label: 'Test slots', hint: 'Test runs at once, each on its own cores', least: 1 },
  { field: 'governorCoresPerTest', label: 'Cores per test', hint: 'Cores pinned to each test slot', least: 1 },
];
/** The most cores a setting may name, as the contract bounds it. */
const MAX_CORES = 1024;

/**
 * The resource governor: its pressure, how it splits the cores, each lease kind's active and waiting against its cap,
 * and each project's load over the last hour, then the partition overrides (empty is Auto: sized from the host).
 * A save re-partitions the live governor, and the `server` view carries the result. A server too old to say shows none.
 */
function GovernorPanel({ governor, settings: state }: { readonly governor: Governor | undefined; readonly settings: SettingsState }) {
  if (governor === undefined) return null;
  const pressure = PRESSURE[governor.pressure];
  return (
    <>
      <div role="group" aria-label="Resource governor" className="flex flex-col gap-3 border-t px-3.5 py-3 sm:px-5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">Pressure</span>
          <Badge variant={pressure.variant}>{pressure.label}</Badge>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {partitionLine(governor)}
          </span>
        </div>
        <ul aria-label="Leases" className="flex flex-wrap gap-2">
          {governor.leases.map((lease) => (
            <li key={lease.kind} className="rounded-md border px-2.5 py-1.5 font-mono text-xs tabular-nums">
              <span className="text-muted-foreground">{lease.kind}</span> {`${lease.active}/${lease.cap} active · ${lease.waiting} waiting`}
            </li>
          ))}
        </ul>
        {governor.projects.length > 0 && <ProjectLoad projects={governor.projects} />}
      </div>
      {GOVERNOR_FIELDS.map(({ field, label, hint, least }) => (
        <SettingRow key={field} label={label} hint={hint} error={errorFor(state, field)}>
          {state.settings === null ? <Skeleton /> : <CoreCount label={label} least={least} saved={state.settings[field] ?? null} onCommit={(value) => void state.save({ [field]: value })} />}
        </SettingRow>
      ))}
    </>
  );
}

/** A whole-number field (empty is Auto) saved when the owner leaves it or presses Enter, and Auto to clear it. */
function CoreCount({ label, least, saved, onCommit }: { readonly label: string; readonly least: number; readonly saved: number | null; readonly onCommit: (value: number | null) => void }) {
  const text = saved === null ? '' : String(saved);
  const [draft, setDraft] = useState(text);
  const [shown, setShown] = useState(text);
  // a save or its rollback moves the field too, without remounting it (which would take its focus)
  if (shown !== text) {
    setShown(text);
    setDraft(text);
  }
  const commit = () => {
    const value = draft === '' ? null : Math.min(MAX_CORES, Math.max(least, Number(draft)));
    setDraft(value === null ? '' : String(value));
    if (value !== saved) onCommit(value);
  };
  return (
    <div className="flex shrink-0 items-center gap-2">
      <Input
        aria-label={label}
        inputMode="numeric"
        placeholder="Auto"
        className="h-8 w-20 text-right font-mono tabular-nums"
        value={draft}
        onChange={(event) => setDraft(event.currentTarget.value.replace(/\D/g, ''))}
        onBlur={commit}
        onKeyDown={(event) => event.key === 'Enter' && commit()}
      />
      <Button size="sm" variant="outline" aria-label={`Reset ${label} to Auto`} disabled={saved === null} onClick={() => onCommit(null)}>Auto</Button>
    </div>
  );
}

function ProjectLoad({ projects }: { readonly projects: Governor['projects'] }) {
  const head = ['Project', 'Active', 'Waiting', 'Held 1h', 'Waited 1h', 'Timeouts 1h'];
  return (
    <div className="overflow-x-auto">
      <table aria-label="Project load" className="w-full border-collapse text-left text-xs">
        <thead>
          <tr className="text-muted-foreground">{head.map((cell) => <th key={cell} scope="col" className="py-1.5 pr-3 font-medium whitespace-nowrap">{cell}</th>)}</tr>
        </thead>
        <tbody className="font-mono tabular-nums">
          {projects.map((project) => (
            <tr key={project.projectId} className="border-t">
              {[project.projectId, project.activeLeases, project.waitingLeases, minutes(project.heldMs1h), minutes(project.waitMs1h), project.waitTimeouts1h].map((cell, index) => (
                <td key={head[index]} className="py-1.5 pr-3 whitespace-nowrap">{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function MediaToolsRow({ mediaTools }: { readonly mediaTools: NonNullable<ServerStatus['mediaTools']> }) {
  const videoReady = mediaTools.ffmpeg && mediaTools.ffprobe;
  const videoPartial = mediaTools.ffmpeg !== mediaTools.ffprobe;
  const videoDetail = videoReady
    ? 'ffmpeg & ffprobe'
    : videoPartial
      ? `missing ${mediaTools.ffmpeg ? 'ffprobe' : 'ffmpeg'}`
      : 'install ffmpeg & ffprobe';
  return (
    <div role="group" aria-label="Media inspection" className="grid divide-y border-t sm:grid-cols-2 sm:divide-x sm:divide-y-0">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3.5 py-3 sm:px-5">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">Video keyframes</p>
          <p className="truncate font-mono text-xs text-muted-foreground">{videoDetail}</p>
        </div>
        <Badge variant={videoReady ? 'success' : videoPartial ? 'warning' : 'outline'}>
          {videoReady ? 'Ready' : videoPartial ? 'Partial' : 'Unavailable'}
        </Badge>
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3.5 py-3 sm:px-5">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">Audio transcripts</p>
          <p className="truncate font-mono text-xs text-muted-foreground">
            {mediaTools.transcriber === null ? 'install whisper or whisper-cli' : mediaTools.transcriber}
          </p>
        </div>
        <Badge variant={mediaTools.transcriber !== null ? 'success' : 'outline'}>
          {mediaTools.transcriber !== null ? 'Ready' : 'Unavailable'}
        </Badge>
      </div>
    </div>
  );
}

/** The Select's stand-in for a null `updateConnectionId`: Radix gives an empty value to the placeholder. */
const ANONYMOUS = 'none';

/** Which registry connection Relay checks for and pulls its own updates with; none pulls anonymously. */
function UpdateConnectionRow({ settings: state }: { readonly settings: SettingsState }) {
  const registries = useLastReady(useView({ name: 'integrations' }))?.connections.filter((connection) => connection.integrationKey === 'docker-registry') ?? null;
  const saved = state.settings?.updateConnectionId ?? null;
  // a saved connection since removed stays shown as such, so the owner sees why updates fail
  const removed = saved !== null && registries !== null && !registries.some((connection) => connection.id === saved);
  return (
    <SettingRow label="Update registry connection" hint="Where Relay checks for and pulls its own updates." error={errorFor(state, 'updateConnectionId')}>
      {state.settings === null || registries === null ? <Skeleton /> : (
        <Select value={saved ?? ANONYMOUS} onValueChange={(value) => state.save({ updateConnectionId: value === ANONYMOUS ? null : value })}>
          <SelectTrigger aria-label="Update registry connection" className="max-w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANONYMOUS}>None (anonymous / local registry)</SelectItem>
            {registries.map((connection) => <SelectItem key={connection.id} value={connection.id}>{connection.label}</SelectItem>)}
            {removed && <SelectItem value={saved} disabled>Removed connection</SelectItem>}
          </SelectContent>
        </Select>
      )}
    </SettingRow>
  );
}

function UpdateRow({ version, disabled, onApply }: { readonly version: string | null; readonly disabled: boolean; readonly onApply: () => void }) {
  return version === null ? (
    <p className="flex items-center gap-2 border-t px-3.5 py-3 text-sm sm:px-5">
      <CircleCheck className="size-4 text-success" aria-hidden /> Up to date
    </p>
  ) : (
    <div className="flex flex-wrap items-center gap-3 border-t bg-primary/8 px-3.5 py-3 shadow-[inset_2px_0_0_var(--primary)] sm:px-5">
      <span className="min-w-[200px] flex-1 text-sm font-medium">Update available · {version}</span>
      <Button size="sm" disabled={disabled} onClick={onApply}>Apply update</Button>
    </div>
  );
}

/** The question before a risky action: Cancel (focused first) or go ahead. */
function Confirm({ action, onCancel, onConfirm }: { readonly action: keyof typeof CONFIRM | null; readonly onCancel: () => void; readonly onConfirm: (action: keyof typeof CONFIRM) => void }) {
  const asked = action === null ? null : CONFIRM[action];
  return (
    <Modal size="dialog" open={asked !== null} onOpenChange={(open) => !open && onCancel()} title={asked?.title ?? ''} description={asked?.body ?? ''}>
      <p className="px-4 py-3 text-sm">{asked?.body}</p>
      <div className="flex justify-end gap-2 border-t px-4 py-3">
        <Button size="sm" variant="outline" autoFocus onClick={onCancel}>Cancel</Button>
        <Button size="sm" variant={asked?.destructive === true ? 'destructive' : 'default'} onClick={() => action !== null && onConfirm(action)}>{asked?.go}</Button>
      </div>
    </Modal>
  );
}
