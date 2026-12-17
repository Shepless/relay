import { EFFORTS, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { DEFAULT_ROUTE, useProviders } from '../components/lead-chat-state';
import { HostAccessPanel } from '../components/HostAccessPanel';
import { UpdatesAndServicePanel } from '../components/UpdatesAndServicePanel';
import { CpuSparkline, Donut, pushSample } from '../components/HostTelemetryCharts';
import { ModelPicker, type LeadRoute } from '../components/ModelPicker';
import { Badge } from '../components/relay/Badge';
import { Button, IconButton } from '../components/relay/Button';
import { Callout, Skeleton, Stat, StatGrid } from '../components/relay/Extras';
import { Checkbox, Input, Select, Switch, Textarea } from '../components/relay/Form';
import { Icon } from '../components/relay/Icon';
import { EmptyState, Panel, PanelRow, SettingRow } from '../components/relay/Panel';
import { StatusBadge, type StatusTone } from '../components/relay/Status';
import { useDraft, useRemote } from '../components/SettingsPanel';
import { ThemeControls } from '../components/ThemeControls';
import type { ThemePreference } from '../components/theme-preference';
import { SettingsModalChrome } from '../layouts/SettingsModal';
import { SETTINGS_TABS, useLocation } from '../layouts/nav';
import { optimistic } from '../transport/rpc';
import { useLastReady, useTransport, useView } from '../transport/react';
import { cn } from '../ui/cn';
import { Button as SolidButton } from '../ui/button';
import { Modal } from '../ui/modal';
import { Slider } from '../ui/slider';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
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
const CONFIRM: Readonly<Record<Exclude<ServerAction, 'backup' | 'checkUpdates'>, { readonly title: string; readonly body: string; readonly go: string; readonly destructive: boolean }>> = {
  update: { title: 'Apply update?', body: 'Relay takes a backup, installs the update and restarts. A failed health check rolls it back.', go: 'Apply update', destructive: false },
  dockerPrune: { title: 'Prune Docker?', body: 'Stopped containers, unused images and build cache are removed to free disk.', go: 'Prune', destructive: false },
  restart: { title: 'Restart server?', body: 'Relay goes offline for a moment; running work resumes after the restart.', go: 'Restart server', destructive: true },
};
/** What each action says once the server took it, and what it is called when it failed. */
const OUTCOME: Readonly<Record<ServerAction, { readonly done: string; readonly name: string }>> = {
  backup: { done: 'Backup taken', name: 'Backup' }, checkUpdates: { done: 'Checked for updates', name: 'Check for updates' }, dockerPrune: { done: 'Docker pruned', name: 'Prune' }, restart: { done: 'Restarting…', name: 'Restart' }, update: { done: 'Updating…', name: 'Update' },
};

const clampPercent = (value: number): number => Math.min(100, Math.max(1, Math.round(Number.isFinite(value) ? value : 1)));

/** The tab to show: the caller's, else the overlay's, else the section's first; a name the section does not have is its first. */
function activeTab(section: Section, named: string | null | undefined): string {
  const tabs = SETTINGS_TABS[section];
  return tabs.find((each) => each === named) ?? tabs[0] ?? '';
}

/** The General tabs whose controls save the moment they change; the others save by their own action, so `Saved` would mislead there. */
const AUTO_SAVED_TABS: ReadonlySet<string> = new Set(['lead', 'notifications']);

/**
 * Relay's host-wide settings for the Settings modal's General (theme, Lead, notifications, global house rules) and Server
 * & Updates (host, access, updates, resources, upkeep) sections: the screen shows the one tab the location names. The
 * settings are read here, above the tabs, so switching tabs never reads them again.
 */
export function SystemSettings({ themePreference, section, tab }: { readonly themePreference: ThemePreference; readonly section?: Section; readonly tab?: string | undefined }) {
  const location = useLocation();
  const shown: Section = section ?? (location.settings?.section === 'server' ? 'server' : 'general');
  const settings = useSettings();
  const current = activeTab(shown, tab ?? location.settings?.tab);
  return (
    <>
      <SettingsModalChrome header={shown === 'general' && AUTO_SAVED_TABS.has(current) ? <SavedStatus settings={settings} /> : undefined} />
      {settings.loadError !== null && <SettingsLoadError message={settings.loadError} onRetry={settings.retry} />}
      {shown === 'general' ? <General tab={current} themePreference={themePreference} settings={settings} /> : <Server tab={current} settings={settings} />}
    </>
  );
}

/** Whether every save so far stuck, said live in the modal's header once the settings are read; a phone's header has no room for it. */
function SavedStatus({ settings }: { readonly settings: SettingsState }) {
  if (settings.settings === null) return null;
  const unsaved = Object.values(settings.failures).some((failure) => failure !== undefined);
  return (
    <span className={cn('hidden items-center gap-1.5 text-xs md:inline-flex', unsaved ? 'text-destructive' : 'text-muted-foreground')}>
      <Icon name={unsaved ? 'circle-alert' : 'check'} size={14} className={unsaved ? undefined : 'text-success'} />
      {unsaved ? 'Not saved' : 'Saved'}
    </span>
  );
}

function SettingsLoadError({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <div role="alert">
      <Callout tone="destructive" icon="circle-alert" title="Couldn't read settings" description={message} actions={<Button size="sm" icon="refresh-cw" onClick={onRetry}>Retry</Button>} />
    </div>
  );
}

/** A row's description: why its last save failed, else its hint. */
const described = (hint: string | undefined, error: string | null): ReactNode => (error === null ? hint : <span role="alert" className="text-destructive">{error}</span>);

/** A grey bar where a control will be once its value is read. */
const Pending = () => <Skeleton className="h-6 w-32" />;

/** A panel's rows as grey bars while what they show is read. */
const Reading = () => (
  <PanelRow>
    <div aria-busy="true" className="flex w-full flex-col gap-3">
      <Skeleton className="h-6 w-full" />
      <Skeleton className="h-6 w-2/3" />
    </div>
  </PanelRow>
);

interface SettingsState {
  readonly settings: Settings | null;
  readonly loadError: string | null;
  /** Each field whose last save failed, and why; its row says so. */
  readonly failures: Readonly<Partial<Record<keyof Changes, string | undefined>>>;
  /** Settles once the save is confirmed or rolled back (never rejects: a failure shows on its row). */
  readonly save: (changes: Changes) => Promise<void>;
  /** Reads the settings again after a failed read. */
  readonly retry: () => void;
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
  const [attempt, setAttempt] = useState(0);
  /** What the server is known to hold: its answer to `get`, then each field's newest confirmed save. */
  const confirmed = useRef<Settings | null>(null);
  const chosenSeq = useRef<Partial<Record<keyof Changes, number>>>({});
  const confirmedSeq = useRef<Partial<Record<keyof Changes, number>>>({});
  useEffect(() => {
    let live = true;
    const loaded = (answer: Settings) => live && setSettings((confirmed.current = answer));
    socket.call('global.settings.get', {}).then((answer) => loaded(answer.settings), (error: unknown) => live && setLoadError(messageOf(error)));
    return () => void (live = false);
  }, [socket, attempt]);
  const retry = useCallback(() => {
    setLoadError(null);
    setAttempt((count) => count + 1);
  }, []);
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
  return { settings, loadError, failures, save, retry };
}

const errorFor = (state: SettingsState, field: keyof Changes) => state.failures[field] ?? null;

/** The one General tab shown. The tabs mount only while shown, so the Lead model list and the browser's push state are asked for only when read. */
function General({ tab, themePreference, settings }: { readonly tab: string; readonly themePreference: ThemePreference; readonly settings: SettingsState }) {
  if (tab === 'lead') return <LeadPanel state={settings} />;
  if (tab === 'notifications') return <Notifications settings={settings} />;
  if (tab === 'rules') return <GlobalHouseRules />;
  return <AppearancePanel themePreference={themePreference} settings={settings} />;
}

/** The theme controls, as grey bars until the settings are read (a failed read leaves the controls, which work without them). */
function AppearancePanel({ themePreference, settings }: { readonly themePreference: ThemePreference; readonly settings: SettingsState }) {
  const reading = settings.settings === null && settings.loadError === null;
  return (
    <Panel title="Appearance">
      {reading ? (
        <Reading />
      ) : <ThemeControls preference={themePreference} />}
    </Panel>
  );
}

function LeadPanel({ state }: { readonly state: SettingsState }) {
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
    <Panel title="Lead">
      <SettingRow
        label="Default model"
        description={described(undefined, errorFor(state, 'leadDefault'))}
        control={state.settings === null ? <Pending /> : <ModelPicker providers={providers} route={route} onChange={chooseLead} onOpenChange={onOpenChange} />}
      />
      <SettingRow
        label="Spill watermark"
        description={described('Usage percent at which work moves to another subscription', errorFor(state, 'spillWatermarkPercent'))}
        control={watermark === undefined ? <Pending /> : <Watermark saved={watermark} onCommit={(percent) => state.save({ spillWatermarkPercent: percent })} />}
      />
    </Panel>
  );
}

/** The host-wide house rules every project's agents follow, saved explicitly and shown only once the server confirmed them. */
function GlobalHouseRules() {
  const socket = useTransport();
  const rules = useRemote(() => socket.call('global.rules', { op: 'get' }));
  const [content, setContent] = useDraft(rules.value?.content ?? '');
  return (
    <Panel title="Global house rules" actions={<Button size="sm" variant="primary" loading={rules.busy} disabled={rules.value === null || content === rules.value.content} onClick={() => void rules.run(() => socket.call('global.rules', { op: 'set', content }))}>Save</Button>}>
      <PanelRow top>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <p className="text-xs text-muted-foreground">Followed by every project&apos;s agents, on top of each project&apos;s own rules.</p>
          {rules.value === null ? (rules.busy && <Pending />) : (
            <Textarea code aria-label="Global house rules" rows={9} className="field-sizing-fixed resize-y text-xs md:text-xs" value={content} onChange={(event) => setContent(event.currentTarget.value)} />
          )}
        </div>
      </PanelRow>
      {rules.error !== null && <PanelRow><p role="alert" className="small text-destructive">{rules.error}</p></PanelRow>}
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
    <div className="flex w-full items-center gap-3 md:w-64">
      <Slider aria-label="Spill watermark" min={1} max={100} value={draft} onValueChange={setDraft} onPointerUp={commit} onKeyUp={commit} onBlur={commit} />
      <div className="flex shrink-0 items-center gap-1">
        <Input
          code
          align="right"
          aria-label="Spill watermark percent"
          inputMode="numeric"
          className="w-16"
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
    <Panel title="Notifications">
      <SettingRow
        label="Push notifications"
        description={described(undefined, errorFor(state, 'notify'))}
        control={state.settings === null ? <Pending /> : <Switch aria-label="Push notifications" checked={notify} onCheckedChange={(on) => state.save({ notify: on })} />}
      />
      <SettingRow label="This browser" control={<BrowserPush />} />
      <PanelRow top>
        <div className={cn('grid w-full gap-x-4 gap-y-1 md:grid-cols-2', !notify && 'opacity-50')}>
          {(Object.entries(EVENT_LABELS) as [EventKey, string][]).map(([key, label]) => (
            <Checkbox key={key} disabled={!notify} checked={events[key] ?? false} onCheckedChange={(on) => state.save({ notifyEvents: { ...events, [key]: on } })}>
              {label}
            </Checkbox>
          ))}
          {eventsError !== null && <p role="alert" className="text-sm text-destructive md:col-span-2">{eventsError}</p>}
        </div>
      </PanelRow>
    </Panel>
  );
}

type PushState = { readonly kind: 'checking' | 'unavailable' | 'blocked' | 'off' } | { readonly kind: 'on'; readonly subscription: PushSubscription };

/** One of the server's `/api/push/*` routes: a GET without a body, else a JSON POST. */
async function pushApi<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(`/api/push/${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error((await response.text()) || response.statusText);
  return (await response.json()) as T;
}

/** `/api/push/key`'s answer: the VAPID public key, and whether its contact is on localhost (refused by Apple's push service). */
interface PushKey {
  readonly publicKey: string;
  readonly subjectWarning?: boolean;
}

/** The VAPID key the server sends (base64url) as the bytes `pushManager.subscribe` takes. */
const keyBytes = (base64url: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(base64url.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));

/** How long a fresh registration may take to activate before this browser is called unavailable. */
const READY_TIMEOUT_MS = 5_000;

/** The page's service worker registration (`/sw.js` is registered when none is), or null where this browser cannot take push messages. */
async function pushRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator) || typeof PushManager === 'undefined' || typeof Notification === 'undefined') return null;
  const existing = await navigator.serviceWorker.getRegistration();
  if (existing !== undefined) return existing;
  await navigator.serviceWorker.register('/sw.js');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => void (timer = setTimeout(() => resolve(null), READY_TIMEOUT_MS)));
  try {
    return await Promise.race([navigator.serviceWorker.ready, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** This browser's Web Push subscription: its badge, Subscribe or Unsubscribe, and Send test while subscribed. */
function BrowserPush() {
  const [state, setState] = useState<PushState>({ kind: 'checking' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [subjectWarning, setSubjectWarning] = useState(false);
  useEffect(() => {
    let live = true;
    void (async () => {
      const registration = await pushRegistration();
      const subscription = await registration?.pushManager.getSubscription();
      const next: PushState = registration === null ? { kind: 'unavailable' } : Notification.permission === 'denied' ? { kind: 'blocked' } : subscription ? { kind: 'on', subscription } : { kind: 'off' };
      if (live) setState(next);
      // the warning shows before any Subscribe and after a reload while subscribed; a key that cannot be read here is
      // left to Subscribe, which needs it and says why it failed
      if (registration === null) return;
      const key = await pushApi<PushKey>('key').catch(() => null);
      if (live && key !== null) setSubjectWarning(key.subjectWarning === true);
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
      const { publicKey, subjectWarning } = await pushApi<PushKey>('key');
      setSubjectWarning(subjectWarning === true);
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
    <div role="group" aria-label="This browser" className="flex flex-wrap items-center gap-2">
      {state.kind === 'checking' && <Pending />}
      {state.kind === 'unavailable' && <Badge variant="outline">Not available in this browser</Badge>}
      {state.kind === 'blocked' && <StatusBadge tone="needs_user">Blocked in browser</StatusBadge>}
      {state.kind === 'off' && (
        <>
          <Badge variant="outline">Not subscribed</Badge>
          <Button size="sm" variant="primary" disabled={busy} onClick={subscribe}>Subscribe</Button>
        </>
      )}
      {state.kind === 'on' && (
        <>
          <StatusBadge tone="completed">Subscribed</StatusBadge>
          <Button size="sm" disabled={busy} onClick={() => unsubscribe(state.subscription)}>Unsubscribe</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => pushApi('test', {}).then(() => null))}>Send test</Button>
        </>
      )}
      {error !== null && (
        <p role="alert" className="basis-full text-sm text-destructive">{error}</p>
      )}
      {subjectWarning && (
        <div className="basis-full">
          <Callout tone="attention" icon="triangle-alert" title="Apple push may be refused" description="This host's VAPID contact is on localhost, which Apple's push service rejects. Set RELAY_VAPID_SUBJECT to a mailto: or https: address you own." />
        </div>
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

const isUpdateAction = (action: ServerAction | null): action is 'checkUpdates' | 'update' => action === 'checkUpdates' || action === 'update';

interface ActionOutcome {
  readonly action: ServerAction;
  readonly ok: boolean;
  readonly text: string;
}

interface ServerActions {
  readonly confirming: keyof typeof CONFIRM | null;
  readonly setConfirming: (action: keyof typeof CONFIRM | null) => void;
  /** The action in flight, if any. */
  readonly busy: ServerAction | null;
  /** What the last action came to, said in the panel whose button asked for it: the Updates panel's own, or Upkeep's. */
  readonly updateOutcome: ActionOutcome | null;
  readonly upkeepOutcome: ActionOutcome | null;
  /** The in-flight action when it is the Updates panel's. */
  readonly updateBusy: 'checkUpdates' | 'update' | null;
  readonly act: (action: ServerAction) => void;
}

/** The server's upkeep calls, one at a time. Read above the tabs, so a backup or a question survives a tab switch. */
function useServerActions(): ServerActions {
  const socket = useTransport();
  const [confirming, setConfirming] = useState<keyof typeof CONFIRM | null>(null);
  const [busy, setBusy] = useState<ServerAction | null>(null);
  const [outcome, setOutcome] = useState<ActionOutcome | null>(null);
  const act = (action: ServerAction) => {
    setConfirming(null);
    setBusy(action);
    setOutcome(null);
    socket
      .call('global.server.act', { action })
      .then(
        () => setOutcome({ action, ok: true, text: OUTCOME[action].done }),
        (error: unknown) => setOutcome({ action, ok: false, text: `${OUTCOME[action].name} failed: ${messageOf(error)}` }),
      )
      .finally(() => setBusy(null));
  };
  const updateOutcome = outcome !== null && isUpdateAction(outcome.action) ? outcome : null;
  return { confirming, setConfirming, busy, updateOutcome, upkeepOutcome: updateOutcome === null ? outcome : null, updateBusy: isUpdateAction(busy) ? busy : null, act };
}

/** The server's version, uptime, engines and live load (its `server` view), its update, and upkeep through `relay-docker`; risky actions ask first. */
function Server({ tab, settings }: { readonly tab: string; readonly settings: SettingsState }) {
  const status = useServerStatus();
  const { confirming, setConfirming, busy, updateOutcome, upkeepOutcome, updateBusy, act } = useServerActions();
  const known = typeof status === 'object' ? status : null;
  const idle = known !== null && busy === null;
  return (
    <>
      {tab === 'host' && (status === 'unreachable' ? <HostUnreachable /> : <HostPanel status={status} />)}
      {tab === 'access' && <HostAccessPanel />}
      {tab === 'updates' && (
        <UpdatesAndServicePanel status={known} busy={updateBusy} disabled={!idle} onCheck={() => act('checkUpdates')} onUpdate={() => setConfirming('update')} outcome={updateOutcome} registry={<UpdateConnectionRow settings={settings} />} />
      )}
      {tab === 'resources' && <Resources status={status} settings={settings} />}
      {tab === 'upkeep' && <UpkeepPanel idle={idle} busy={busy} outcome={upkeepOutcome} onBackup={() => act('backup')} onAsk={setConfirming} />}
      <Confirm action={confirming} onCancel={() => setConfirming(null)} onConfirm={act} />
    </>
  );
}

function HostUnreachable() {
  return (
    <div role="alert">
      <Callout tone="destructive" icon="circle-alert" title="Host status unavailable" description="Could not read live status from the server." />
    </div>
  );
}

/** The governor and the media tools as the server reports them; grey bars while the status is asked, an alert if it never answered. */
function Resources({ status, settings }: { readonly status: ServerStatus | 'loading' | 'unreachable'; readonly settings: SettingsState }) {
  if (status === 'unreachable') return <HostUnreachable />;
  if (status === 'loading') return <Panel title="Resources"><Reading /></Panel>;
  const { governor, mediaTools } = status;
  if (governor === undefined && mediaTools === undefined) return <EmptyState size="panel" icon="server" description="Resource telemetry is not reported by this server." />;
  return (
    <>
      {governor !== undefined && <GovernorPanel governor={governor} settings={settings} />}
      {mediaTools !== undefined && <MediaToolsPanel mediaTools={mediaTools} />}
    </>
  );
}

/** Backup, Docker clean-up and restart; the buttons stack at full width, 44 high, on a phone. */
function UpkeepPanel({ idle, busy, outcome, onBackup, onAsk }: {
  readonly idle: boolean; readonly busy: ServerAction | null; readonly outcome: { readonly ok: boolean; readonly text: string } | null;
  readonly onBackup: () => void; readonly onAsk: (action: keyof typeof CONFIRM) => void;
}) {
  const phone = useMediaQuery(BELOW_MD);
  const size = phone ? 'touch' : 'sm';
  return (
    <Panel title="Upkeep">
      <SettingRow label="Backup" description="A snapshot of Relay's data" control={<Button size={size} block={phone} loading={busy === 'backup'} disabled={!idle} onClick={onBackup}>{busy === 'backup' ? 'Taking backup…' : 'Take backup'}</Button>} />
      <SettingRow label="Docker" description="Frees disk from unused containers, images and build cache" control={<Button size={size} block={phone} disabled={!idle} onClick={() => onAsk('dockerPrune')}>Prune Docker</Button>} />
      <SettingRow label="Restart" description="Relay goes offline for a moment" control={<Button size={size} block={phone} variant="danger" disabled={!idle} onClick={() => onAsk('restart')}>Restart server</Button>} />
      {outcome !== null && (
        <PanelRow>
          <p role={outcome.ok ? 'status' : 'alert'} aria-live="polite" className={cn('text-sm', outcome.ok ? 'text-muted-foreground' : 'text-destructive')}>
            {outcome.text}
          </p>
        </PanelRow>
      )}
    </Panel>
  );
}

/** Version, uptime and engines, then CPU, memory and disk; a grey bar while asked, a dash when the server could not say. */
function HostPanel({ status }: { readonly status: ServerStatus | 'loading' }) {
  const known = typeof status === 'object' ? status : null;
  const engines = known?.engines && `${known.engines.active} of ${known.engines.total}`;
  const cells = [['Version', known?.version], ['Uptime', known && uptime(known.uptimeMs)], ['Active engines', engines]] as const;
  return (
    <Panel title="Host">
      <StatGrid cols={3}>
        {cells.map(([label, value]) => <Stat key={label} label={label} value={status === 'loading' ? <Skeleton className="h-5 w-16" /> : (value ?? '—')} />)}
      </StatGrid>
      {known !== null && <Load status={known} />}
    </Panel>
  );
}

/** CPU, memory and free disk, each as its value, a chart of the load and a detail line; a server too old to say has none. */
function Load({ status: { cpu, memory, disk, diskFreeBytes } }: { readonly status: ServerStatus }) {
  const [cpuSamples, setCpuSamples] = useState<readonly number[]>([]);
  // `cpu` is a fresh object per server view update, so equal readings still extend the line.
  useEffect(() => {
    if (cpu) setCpuSamples((samples) => pushSample(samples, cpu.percent));
  }, [cpu]);
  const meters: readonly MeterProps[] = [
    ...(cpu ? [{ label: 'CPU usage', value: `${Math.round(cpu.percent)}%`, chart: <CpuSparkline samples={cpuSamples} />, detail: `${cpu.cores} cores · load ${cpu.load1m.toFixed(2)}` }] : []),
    ...(memory ? [{ label: 'Memory usage', value: `${gb(memory.usedBytes)} / ${gb(memory.totalBytes)} GB`, chart: <Donut label="Memory usage" used={share(memory.usedBytes, memory.totalBytes)} series={2} />, detail: `Relay ${Math.round(memory.rssBytes / 1e6)} MB` }] : []),
    disk
      ? { label: 'Free disk', value: `${gb(disk.freeBytes)} GB`, chart: <Donut label="Disk" used={share(disk.usedBytes, disk.totalBytes)} series={3} />, detail: `${gb(disk.usedBytes)} of ${gb(disk.totalBytes)} GB used` }
      : { label: 'Free disk', value: `${gb(diskFreeBytes)} GB` },
  ];
  return (
    <StatGrid cols={3}>
      {meters.map((meter) => <Meter key={meter.label} {...meter} />)}
    </StatGrid>
  );
}

interface MeterProps {
  readonly label: string;
  readonly value: string;
  readonly chart?: ReactNode;
  readonly detail?: string;
}

function Meter({ label, value, chart, detail }: MeterProps) {
  return (
    <div role="group" aria-label={label}>
      <Stat label={label} value={value} meter={chart} sub={detail} />
    </div>
  );
}

type Governor = NonNullable<ServerStatus['governor']>;

/** Each pressure level's badge: calm while there is headroom, louder as the host is pressed. */
const PRESSURE: Readonly<Record<Governor['pressure'], { readonly label: string; readonly tone: StatusTone }>> = {
  normal: { label: 'Normal', tone: 'completed' },
  elevated: { label: 'Elevated', tone: 'building' },
  saturated: { label: 'Saturated', tone: 'needs_user' },
  critical: { label: 'Critical', tone: 'failed' },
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
 * A save re-partitions the live governor, and the `server` view carries the result.
 */
function GovernorPanel({ governor, settings: state }: { readonly governor: Governor; readonly settings: SettingsState }) {
  const pressure = PRESSURE[governor.pressure];
  return (
    <Panel title="Resource governor" actions={<StatusBadge tone={pressure.tone}>{pressure.label}</StatusBadge>}>
      <PanelRow top>
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <span className="caption text-muted-foreground">{partitionLine(governor)}</span>
          <ul aria-label="Leases" className="flex flex-wrap gap-2">
            {governor.leases.map((lease) => (
              <li key={lease.kind} className="caption rounded-md border px-2.5 py-1.5">
                <span className="text-muted-foreground">{lease.kind}</span> {`${lease.active}/${lease.cap} active · ${lease.waiting} waiting`}
              </li>
            ))}
          </ul>
          {governor.projects.length > 0 && <ProjectLoad projects={governor.projects} />}
        </div>
      </PanelRow>
      {GOVERNOR_FIELDS.map(({ field, label, hint, least }) => (
        <SettingRow
          key={field}
          label={label}
          description={described(hint, errorFor(state, field))}
          control={state.settings === null ? <Pending /> : <CoreCount label={label} least={least} saved={state.settings[field] ?? null} onCommit={(value) => void state.save({ [field]: value })} />}
        />
      ))}
    </Panel>
  );
}

/** A whole-number field (empty is Auto) saved when the owner leaves it or presses Enter, and a ghost reset to clear it. */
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
    <div className="flex w-full items-center gap-2 md:w-auto">
      <Input
        code
        align="right"
        aria-label={label}
        inputMode="numeric"
        placeholder="Auto"
        className="min-w-0 flex-1 md:w-20 md:flex-none"
        value={draft}
        onChange={(event) => setDraft(event.currentTarget.value.replace(/\D/g, ''))}
        onBlur={commit}
        onKeyDown={(event) => event.key === 'Enter' && commit()}
      />
      <IconButton icon="rotate-ccw" label={`Reset ${label} to Auto`} disabled={saved === null} onClick={() => onCommit(null)} />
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
        <tbody className="tabular-nums">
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

function MediaToolsPanel({ mediaTools }: { readonly mediaTools: NonNullable<ServerStatus['mediaTools']> }) {
  const videoReady = mediaTools.ffmpeg && mediaTools.ffprobe;
  const videoPartial = mediaTools.ffmpeg !== mediaTools.ffprobe;
  const videoDetail = videoReady
    ? 'ffmpeg & ffprobe'
    : videoPartial
      ? `missing ${mediaTools.ffmpeg ? 'ffprobe' : 'ffmpeg'}`
      : 'install ffmpeg & ffprobe';
  const transcribing = mediaTools.transcriber !== null;
  return (
    <Panel title="Media tools">
      <SettingRow
        label="Video keyframes"
        description={<span className="font-mono">{videoDetail}</span>}
        control={videoReady ? <StatusBadge tone="completed">Ready</StatusBadge> : videoPartial ? <StatusBadge tone="needs_user">Partial</StatusBadge> : <Badge variant="outline">Unavailable</Badge>}
      />
      <SettingRow
        label="Audio transcripts"
        description={<span className="font-mono">{transcribing ? mediaTools.transcriber : 'install whisper or whisper-cli'}</span>}
        control={transcribing ? <StatusBadge tone="completed">Ready</StatusBadge> : <Badge variant="outline">Unavailable</Badge>}
      />
    </Panel>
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
  const options = [
    { value: ANONYMOUS, label: 'None (anonymous / default registry)' },
    ...(registries ?? []).map((connection) => ({ value: connection.id, label: connection.label })),
    ...(removed ? [{ value: saved, label: 'Removed connection' }] : []),
  ];
  return (
    <SettingRow
      label="Update registry connection"
      description={described('Where Relay checks for and pulls its own updates.', errorFor(state, 'updateConnectionId'))}
      control={state.settings === null || registries === null ? <Pending /> : (
        <Select
          aria-label="Update registry connection"
          value={saved ?? ANONYMOUS}
          options={options}
          className="w-full md:w-64"
          onValueChange={(value) => state.save({ updateConnectionId: value === ANONYMOUS ? null : value })}
        />
      )}
    />
  );
}

/** The question before a risky action: Cancel (focused first) or go ahead; only the restart's confirm is solid red. */
function Confirm({ action, onCancel, onConfirm }: { readonly action: keyof typeof CONFIRM | null; readonly onCancel: () => void; readonly onConfirm: (action: keyof typeof CONFIRM) => void }) {
  const asked = action === null ? null : CONFIRM[action];
  return (
    <Modal size="dialog" open={asked !== null} onOpenChange={(open) => !open && onCancel()} title={asked?.title ?? ''} description={asked?.body ?? ''}>
      <p className="px-4 py-3 text-sm">{asked?.body}</p>
      <div className="flex justify-end gap-2 border-t px-4 py-3">
        <Button autoFocus onClick={onCancel}>Cancel</Button>
        <SolidButton size="md" variant={asked?.destructive === true ? 'destructive' : 'primary'} onClick={() => action !== null && onConfirm(action)}>{asked?.go}</SolidButton>
      </div>
    </Modal>
  );
}
