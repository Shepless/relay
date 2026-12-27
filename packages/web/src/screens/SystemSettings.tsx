import {
  EFFORTS, INBOX_PRIORITIES, INBOX_TYPES, type InboxAlertKey, type InboxPriority, type RpcInput, type RpcOutput,
} from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { DEFAULT_ROUTE, useProviders } from '../components/lead-chat-state';
import { HostAccessPanel } from '../components/HostAccessPanel';
import { UpdatesAndServicePanel } from '../components/UpdatesAndServicePanel';
import { Workers } from '../components/Workers';
import { CpuSparkline, Donut, pushSample } from '../components/HostTelemetryCharts';
import { ModelPicker, type LeadRoute } from '../components/ModelPicker';
import { Button, IconButton } from '../components/relay/Button';
import { Skeleton } from '../components/relay/Extras';
import { Input, Progress, Select, Switch, Textarea } from '../components/relay/Form';
import { Icon, type IconName } from '../components/relay/Icon';
import { EmptyState, FlatGroup, SettingRow } from '../components/relay/Panel';
import { StatusIcon, type StatusTone } from '../components/relay/Status';
import { useDraft, useRemote } from '../components/SettingsPanel';
import { ThemeControls } from '../components/ThemeControls';
import type { ThemePreference } from '../components/theme-preference';
import { SettingsModalChrome } from '../layouts/SettingsModal';
import { SETTINGS_TABS, useLocation } from '../layouts/nav';
import { optimistic } from '../transport/rpc';
import { useLastReady, useRetryView, useTransport, useView } from '../transport/react';
import { cn } from '../ui/cn';
import { ConfirmModal } from '../ui/modal';
import { Slider } from '../ui/slider';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { messageOf } from '../transport/error';

type Settings = RpcOutput<'global.settings.get'>['settings'];
type Changes = RpcInput<'global.settings.set'>['changes'];
type ServerStatus = RpcOutput<'global.server.status'>;
type ServerAction = RpcInput<'global.server.act'>['action'];
type Section = 'general' | 'server';

type AlertType = keyof typeof INBOX_TYPES;
/** Each Inbox type's row: its glyph and what it is about. */
const ALERTS: Readonly<Record<AlertType, { readonly icon: IconName; readonly hint: string }>> = {
  question: { icon: 'message-circle-question', hint: 'Lead needs an answer from you' },
  approval: { icon: 'square-check', hint: 'A design or plan is waiting for your yes' },
  release: { icon: 'rocket', hint: 'A release is waiting for your go-ahead' },
  held_build: { icon: 'triangle-alert', hint: 'A build got stuck and stopped trying' },
  failed_run: { icon: 'circle-alert', hint: 'Research or a scheduled job stopped early' },
  preview_down: { icon: 'monitor-off', hint: 'Your preview stopped working' },
  sign_in: { icon: 'key-round', hint: 'A subscription needs you to sign in again' },
  reminder: { icon: 'pin', hint: 'Lead got back to you on something' },
  ready_to_cut: { icon: 'tag', hint: 'Finished work you can put in a release' },
  report: { icon: 'file-text', hint: 'There is a new report to read' },
  check_health: { icon: 'first-aid', hint: 'Checks are slow, or fail at random' },
  reply: { icon: 'message-square', hint: 'Lead replied in a chat you left' },
  host_update: { icon: 'download', hint: 'A new version of Relay is available' },
  high_load: { icon: 'cpu', hint: 'This computer has been busy for a while' },
  milestone_done: { icon: 'flag', hint: 'Every part of a milestone is finished' },
  quick_task: { icon: 'zap', hint: 'A quick task is finished' },
  shipped: { icon: 'package-check', hint: 'A release is out' },
};
/** Each priority's heading, and the dot that marks it by shape as well as colour. Only High rings until the owner says otherwise. */
const TIERS: Readonly<Record<InboxPriority, { readonly label: string; readonly hint: string; readonly dot: string; readonly on: boolean }>> = {
  high: { label: 'High', hint: 'You’re blocked, something broke, or Lead has what you asked for.', dot: 'bg-warning', on: true },
  normal: { label: 'Normal', hint: 'Worth a look today, but nothing is stuck.', dot: 'border-[1.5px] border-muted-foreground', on: false },
  low: { label: 'Low', hint: 'Good news you can catch up on later.', dot: 'border-[1.5px] border-dotted border-muted-foreground', on: false },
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
    <EmptyState
      tone="error"
      size="panel"
      icon="circle-alert"
      title="Couldn't read settings"
      description={message}
      action={<Button size="sm" icon="refresh-cw" onClick={onRetry}>Retry</Button>}
    />
  );
}

/** A row's description: why its last save failed, else its hint. */
const described = (hint: string | undefined, error: string | null): ReactNode => (error === null ? hint : <span role="alert" className="text-destructive">{error}</span>);

/** A grey bar where a control will be once its value is read. */
const Pending = () => <Skeleton className="h-6 w-32" />;

/** Calm status glyph + plain word with no pill frame. */
function CalmStatus({ tone, label }: { readonly tone: StatusTone | 'unavailable'; readonly label: string }) {
  if (tone === 'unavailable') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground">
        <Icon name="circle-dashed" size={14} />
        {label}
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap text-foreground">
      <StatusIcon tone={tone} size={14} />
      {label}
    </span>
  );
}

/** Inset the hairline past the leading icon when present. */
function FlatSettingRow({ icon, label, description, control, inline, className }: {
  readonly icon?: IconName;
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly control: ReactNode;
  /** A switch stays beside its label on a phone too; other controls drop under it. */
  readonly inline?: boolean;
  readonly className?: string;
}) {
  return (
    <div
      className={cn(
        'relative flex min-h-12 min-w-0 gap-2 py-3 md:flex-row md:items-center md:gap-3 md:py-2',
        inline ? 'items-center gap-3' : 'flex-col',
        'before:pointer-events-none before:absolute before:top-0 before:right-0 before:h-px before:bg-hairline first:before:hidden',
        icon ? 'before:left-8' : 'before:left-0',
        className,
      )}
    >
      {icon ? (
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <span className="flex w-5 shrink-0 justify-center text-muted-foreground"><Icon name={icon} size={16} /></span>
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="label">{label}</span>
            {description ? <span className="small text-muted-foreground">{description}</span> : null}
          </div>
        </div>
      ) : (
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="label">{label}</span>
          {description ? <span className="small text-muted-foreground">{description}</span> : null}
        </div>
      )}
      <div className={cn('flex min-w-0 items-center gap-2 md:shrink-0', icon && !inline && 'max-md:pl-8', inline && 'shrink-0')}>{control}</div>
    </div>
  );
}

/** Layout-stable shimmer rows while a flat settings group is being read. */
const Reading = ({ rows = 2 }: { readonly rows?: number }) => (
  <div aria-busy="true" className="flex w-full flex-col divide-y divide-hairline">
    {Array.from({ length: rows }, (_, index) => (
      <div key={index} className="flex min-h-12 items-center gap-3 py-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <Skeleton className={index % 2 === 0 ? 'h-3 w-2/5' : 'h-3 w-1/3'} />
          <Skeleton className={index % 2 === 0 ? 'h-2.5 w-2/3' : 'h-2.5 w-1/2'} />
        </div>
        <Skeleton className="h-7 w-20" />
      </div>
    ))}
  </div>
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
  // Theme preferences still work if the settings read failed.
  if (settings.settings === null && settings.loadError === null) return <Reading />;
  return <ThemeControls preference={themePreference} />;
}

/** The model settings, in the order shown; an override that can be cleared names what applies while it is unset. */
const DEFAULT_MODEL = { field: 'leadDefault', label: 'Default model', hint: 'Lead chat, and any model below you haven’t chosen' } as const;
const ARCHITECTURE_MODELS = [
  { field: 'architectureModel', label: 'Quick architecture review', unset: 'Same as Default model', hint: 'Fast updates after changes' },
  { field: 'architectureDeepModel', label: 'Deep audit architect', unset: 'Same as Quick architecture review', hint: 'Draws the System Map, checks how the parts fit together and sums up the findings' },
  { field: 'architectureReaderModel', label: 'Deep audit code readers', unset: 'Same as Deep audit architect', hint: 'Read every code folder in parallel for 100% coverage. A strong mid-tier model speeds up large projects.' },
] as const;

function ModelRow({ state, providers, onOpenChange, setting }: {
  readonly state: SettingsState;
  readonly providers: ReturnType<typeof useProviders>['providers'];
  readonly onOpenChange: (open: boolean) => void;
  readonly setting: typeof DEFAULT_MODEL | (typeof ARCHITECTURE_MODELS)[number];
}) {
  const { field, label } = setting;
  const unset = 'unset' in setting ? setting.unset : undefined;
  const slot = state.settings?.[field];
  const route: LeadRoute = slot == null ? DEFAULT_ROUTE : { runner: slot.runner, model: slot.model, effort: slot.effort ?? DEFAULT_ROUTE.effort };
  const choose = (next: LeadRoute) => {
    // an effort picked before any model is not a route yet: nothing is saved until a model is chosen
    if (next.runner === '' || next.model === '') return;
    const effort = EFFORTS.find((each) => each === next.effort);
    // the picker has no speed control: the saved one stays with its own model only
    const speed = next.runner === slot?.runner && next.model === slot.model ? slot.speed : undefined;
    state.save({ [field]: { runner: next.runner, model: next.model, ...(effort === undefined ? {} : { effort }), ...(speed === undefined ? {} : { speed }) } });
  };
  return (
    <FlatSettingRow
      label={label}
      description={described(setting.hint, errorFor(state, field))}
      control={state.settings === null ? <Pending /> : (
        <>
          <ModelPicker providers={providers} route={route} onChange={choose} onOpenChange={onOpenChange} {...(unset === undefined ? {} : { placeholder: unset })} />
          {unset !== undefined && <IconButton icon="rotate-ccw" label={`Reset ${label} to ${unset}`} disabled={slot == null} onClick={() => state.save({ [field]: null })} />}
        </>
      )}
    />
  );
}

function LeadPanel({ state }: { readonly state: SettingsState }) {
  const socket = useTransport();
  const { providers, onOpenChange } = useProviders(socket);
  const watermark = state.settings?.spillWatermarkPercent;
  const row = (setting: Parameters<typeof ModelRow>[0]['setting']) => <ModelRow key={setting.field} state={state} providers={providers} onOpenChange={onOpenChange} setting={setting} />;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <FlatGroup label="Defaults" className="pt-0 first:pt-0 max-md:-mx-4">
        <div className="flex min-w-0 flex-col px-4 md:px-0">
          {row(DEFAULT_MODEL)}
          <FlatSettingRow
            label="Spill watermark"
            description={described('Usage percent at which work moves to another subscription', errorFor(state, 'spillWatermarkPercent'))}
            control={watermark === undefined ? <Pending /> : <Watermark saved={watermark} onCommit={(percent) => state.save({ spillWatermarkPercent: percent })} />}
          />
        </div>
      </FlatGroup>
      <FlatGroup label="Architecture" className="max-md:-mx-4">
        <div className="flex min-w-0 flex-col px-4 md:px-0">{ARCHITECTURE_MODELS.map(row)}</div>
      </FlatGroup>
    </div>
  );
}

/** The host-wide house rules every project's agents follow, saved explicitly and shown only once the server confirmed them. */
function GlobalHouseRules() {
  const socket = useTransport();
  const rules = useRemote(() => socket.call('global.rules', { op: 'get' }));
  const [content, setContent] = useDraft(rules.value?.content ?? '');
  const dirty = rules.value !== null && content !== rules.value.content;
  return (
    <section aria-label="Global house rules" className="flex min-w-0 flex-col gap-2.5 pt-1">
      <p className="text-xs text-muted-foreground">Followed by every project&apos;s agents, on top of each project&apos;s own rules.</p>
      {rules.value === null ? (rules.busy && <Pending />) : (
        <Textarea
          code
          aria-label="Global house rules"
          rows={9}
          className="field-sizing-fixed min-h-48 resize-y rounded-md border-field-edge bg-composer px-3.5 py-3 leading-5 max-md:text-[16px] md:text-xs pointer-coarse:text-[16px]"
          value={content}
          onChange={(event) => setContent(event.currentTarget.value)}
        />
      )}
      {rules.error !== null && <p role="alert" className="small text-destructive">{rules.error}</p>}
      <div className="flex items-center justify-end gap-2 pt-0.5">
        {rules.value !== null && (
          <span className="caption mr-auto text-muted-foreground tabular-nums">
            {dirty ? `Edited · ${content.length.toLocaleString('en-US')} characters` : `${content.length.toLocaleString('en-US')} characters`}
          </span>
        )}
        <Button
          size="sm"
          variant="primary"
          loading={rules.busy}
          disabled={!dirty}
          onClick={() => void rules.run(() => socket.call('global.rules', { op: 'set', content }))}
        >
          Save
        </Button>
      </div>
    </section>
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
  const eventsError = errorFor(state, 'notifyEvents');
  return (
    <>
      <p className="small text-muted-foreground">Choose what buzzes your phone and computer. Everything still lands in your Inbox, whatever you pick here.</p>
      <FlatGroup label="Delivery" className="max-md:-mx-4">
        <div className="flex min-w-0 flex-col px-4 md:px-0">
          <FlatSettingRow
            inline
            label="Send alerts"
            description={described('To every phone and computer you’ve added', errorFor(state, 'notify'))}
            control={state.settings === null ? <Pending /> : <Switch aria-label="Send alerts" checked={notify} onCheckedChange={(on) => state.save({ notify: on })} />}
          />
          <FlatSettingRow label="This browser" control={<BrowserPush />} />
        </div>
      </FlatGroup>
      {eventsError !== null && <p role="alert" className="text-sm text-destructive">{eventsError}</p>}
      {state.settings === null ? (state.loadError === null && <Reading rows={4} />) : (
        <>
          {INBOX_PRIORITIES.map((priority) => <AlertTier key={priority} priority={priority} state={state} />)}
          <p className="small text-muted-foreground">Each group remembers your own picks when you switch it off and on again.</p>
        </>
      )}
    </>
  );
}

/** Where this browser keeps what a group had on when its switch turned it off. */
const picksKey = (priority: InboxPriority): string => `relay.alert-picks.${priority}`;

/**
 * One priority's alerts: a switch for each type, under one for them all, which is on while any of them is. Turning the
 * group back on restores what it had, or all of it where nothing was kept.
 */
function AlertTier({ priority, state }: { readonly priority: InboxPriority; readonly state: SettingsState }) {
  const tier = TIERS[priority];
  const notify = state.settings?.notify ?? false;
  const events = state.settings?.notifyEvents ?? {};
  const types = (Object.keys(INBOX_TYPES) as AlertType[]).filter((type) => INBOX_TYPES[type].priority === priority);
  const keys = types.map((type) => INBOX_TYPES[type].alertKey);
  const on = keys.filter((key) => events[key] ?? tier.on);
  const save = (changes: Partial<Record<InboxAlertKey, boolean>>) => void state.save({ notifyEvents: { ...events, ...changes } });
  const setAll = (checked: boolean) => {
    if (!checked) localStorage.setItem(picksKey(priority), on.join());
    const kept = (localStorage.getItem(picksKey(priority)) ?? '').split(',');
    const restores = keys.some((key) => kept.includes(key));
    save(Object.fromEntries(keys.map((key) => [key, checked && (!restores || kept.includes(key))])));
  };
  return (
    <section aria-label={tier.label} className="flex min-w-0 shrink-0 flex-col pt-2">
      <div className="flex min-h-11 items-center gap-3 pb-1">
        <span aria-hidden="true" className={cn('mx-1.5 size-2 shrink-0 rounded-full', tier.dot)} />
        <div className="min-w-0 flex-1">
          <h3 className="label">
            {tier.label}
            <span className="ml-2 text-xs font-normal text-muted-foreground tabular-nums">{on.length} of {keys.length} on</span>
          </h3>
          <p className="small text-muted-foreground">{tier.hint}</p>
        </div>
        <Switch aria-label={`All ${tier.label} alerts`} disabled={!notify} checked={on.length > 0} onCheckedChange={setAll} />
      </div>
      <div className="grid w-full border-b border-hairline md:grid-cols-2 md:gap-x-8">
        {types.map((type) => {
          const { alertKey, badge } = INBOX_TYPES[type];
          return (
            <FlatSettingRow
              key={type}
              inline
              className="border-t border-hairline before:hidden"
              icon={ALERTS[type].icon}
              label={badge}
              description={ALERTS[type].hint}
              control={<Switch aria-label={badge} disabled={!notify} checked={events[alertKey] ?? tier.on} onCheckedChange={(checked) => save({ [alertKey]: checked })} />}
            />
          );
        })}
      </div>
    </section>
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
      {state.kind === 'unavailable' && <CalmStatus tone="unavailable" label="Not available in this browser" />}
      {state.kind === 'blocked' && <CalmStatus tone="needs_user" label="Blocked in browser" />}
      {state.kind === 'off' && (
        <>
          <CalmStatus tone="unavailable" label="Not subscribed" />
          <Button size="sm" variant="primary" disabled={busy} onClick={subscribe}>Subscribe</Button>
        </>
      )}
      {state.kind === 'on' && (
        <>
          <CalmStatus tone="completed" label="Subscribed" />
          <Button size="sm" disabled={busy} onClick={() => unsubscribe(state.subscription)}>Unsubscribe</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => pushApi('test', {}).then(() => null))}>Send test</Button>
        </>
      )}
      {error !== null && (
        <p role="alert" className="basis-full text-sm text-destructive">{error}</p>
      )}
      {subjectWarning && (
        <div role="note" className="mt-1 flex basis-full items-start gap-2.5 rounded-md bg-warning/10 px-3 py-2.5 text-xs leading-[18px]">
          <Icon name="triangle-alert" size={14} className="mt-0.5 shrink-0 text-warning" />
          <div className="min-w-0">
            <p className="font-medium text-foreground">Apple push may be refused</p>
            <p className="text-muted-foreground">This host&apos;s VAPID contact is on localhost, which Apple&apos;s push service rejects. Set <code className="rounded bg-secondary px-1 font-mono text-xs">RELAY_VAPID_SUBJECT</code> to a mailto: or https: address you own.</p>
          </div>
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

const SERVER_VIEW = { name: 'server' } as const;

/** The `server` view's reading; the last one stays while the view re-syncs, and only a view that never answered reads as unreachable. */
function useServerStatus(): { readonly status: ServerStatus | 'loading' | 'unreachable'; readonly retry: () => void } {
  const view = useView(SERVER_VIEW);
  const retry = useRetryView(SERVER_VIEW);
  const status = useLastReady(view) ?? (view.status === 'error' ? 'unreachable' : 'loading');
  return { status, retry };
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
  const { status, retry } = useServerStatus();
  const { confirming, setConfirming, busy, updateOutcome, upkeepOutcome, updateBusy, act } = useServerActions();
  const known = typeof status === 'object' ? status : null;
  const idle = known !== null && busy === null;
  return (
    <>
      {tab === 'host' && (
        <div className="flex min-w-0 flex-col gap-5">
          {status === 'unreachable' ? <HostUnreachable onRetry={retry} /> : <HostPanel status={status} />}
          <Workers />
        </div>
      )}
      {tab === 'access' && <HostAccessPanel />}
      {tab === 'updates' && (
        <UpdatesAndServicePanel status={known} busy={updateBusy} disabled={!idle} onCheck={() => act('checkUpdates')} onUpdate={() => setConfirming('update')} outcome={updateOutcome} registry={<UpdateConnectionRow settings={settings} />} />
      )}
      {tab === 'resources' && <Resources status={status} settings={settings} onRetry={retry} />}
      {tab === 'upkeep' && <UpkeepPanel idle={idle} busy={busy} outcome={upkeepOutcome} onBackup={() => act('backup')} onAsk={setConfirming} />}
      <Confirm action={confirming} onCancel={() => setConfirming(null)} onConfirm={act} />
    </>
  );
}

function HostUnreachable({ onRetry }: { readonly onRetry: () => void }) {
  return (
    <EmptyState
      tone="error"
      size="page"
      icon="circle-alert"
      title="Host status unavailable"
      description="Could not read live status from the server."
      action={<Button size="sm" icon="refresh-cw" onClick={onRetry}>Retry</Button>}
    />
  );
}

/** The governor and the media tools as the server reports them; grey bars while the status is asked, an alert if it never answered. */
function Resources({ status, settings, onRetry }: { readonly status: ServerStatus | 'loading' | 'unreachable'; readonly settings: SettingsState; readonly onRetry: () => void }) {
  if (status === 'unreachable') return <HostUnreachable onRetry={onRetry} />;
  if (status === 'loading') return <Reading rows={3} />;
  const { governor, mediaTools } = status;
  if (governor === undefined && mediaTools === undefined) return <EmptyState size="panel" icon="server" description="Resource telemetry is not reported by this server." />;
  return (
    <>
      {governor !== undefined && <GovernorPanel governor={governor} settings={settings} />}
      {mediaTools !== undefined && <MediaToolsPanel mediaTools={mediaTools} />}
    </>
  );
}

/** Backup, Docker clean-up and restart; the buttons stack at full width on a phone. */
function UpkeepPanel({ idle, busy, outcome, onBackup, onAsk }: {
  readonly idle: boolean; readonly busy: ServerAction | null; readonly outcome: { readonly ok: boolean; readonly text: string } | null;
  readonly onBackup: () => void; readonly onAsk: (action: keyof typeof CONFIRM) => void;
}) {
  const phone = useMediaQuery(BELOW_MD);
  return (
    <section aria-label="Upkeep" className="flex min-w-0 flex-col">
      <FlatSettingRow icon="archive" label="Backup" description="A snapshot of Relay's data" control={<Button size="sm" block={phone} loading={busy === 'backup'} disabled={!idle} onClick={onBackup}>{busy === 'backup' ? 'Taking backup…' : 'Take backup'}</Button>} />
      <FlatSettingRow icon="package" label="Docker" description="Frees disk from unused containers, images and build cache" control={<Button size="sm" block={phone} disabled={!idle} onClick={() => onAsk('dockerPrune')}>Prune Docker</Button>} />
      <FlatSettingRow icon="rotate-cw" label="Restart" description="Relay goes offline for a moment" control={<Button size="sm" block={phone} variant="danger" disabled={!idle} onClick={() => onAsk('restart')}>Restart server</Button>} />
      {outcome !== null && (
        <div className="border-t border-hairline py-2.5">
          <p role={outcome.ok ? 'status' : 'alert'} aria-live="polite" className={cn('text-sm', outcome.ok ? 'text-muted-foreground' : 'text-destructive')}>
            {outcome.text}
          </p>
        </div>
      )}
    </section>
  );
}

/** Version, uptime and engines in a 3-cell KPI strip, then 3 telemetry cards (CPU, memory, disk). */
function HostPanel({ status }: { readonly status: ServerStatus | 'loading' }) {
  const known = typeof status === 'object' ? status : null;
  const engines = known?.engines && `${known.engines.active} of ${known.engines.total}`;
  const cells = [['Version', known?.version], ['Uptime', known && uptime(known.uptimeMs)], ['Active engines', engines]] as const;
  return (
    <section aria-label="Host" className="flex min-w-0 flex-col gap-3">
      <div role="group" aria-label="Host summary" className="grid shrink-0 grid-cols-3 divide-x divide-hairline rounded-lg border border-edge bg-card tabular-nums">
        {cells.map(([label, value]) => (
          <div key={label} className="flex min-w-0 flex-col gap-0.5 px-3 py-2.5 md:px-4 md:py-3">
            <span className="caption text-muted-foreground">{label}</span>
            {status === 'loading' ? (
              <Skeleton className="mt-1 h-5 w-16" />
            ) : (
              <span className="truncate text-[17px] leading-6 font-semibold tracking-[-0.02em] text-foreground md:text-[20px] md:leading-7">
                {value ?? '—'}
              </span>
            )}
          </div>
        ))}
      </div>
      {known === null ? <LoadSkeleton /> : <Load status={known} />}
    </section>
  );
}

function LoadSkeleton() {
  return (
    <div aria-busy="true" className="grid grid-cols-1 gap-3 md:grid-cols-3">
      {[0, 1, 2].map((index) => (
        <div key={index} className="flex min-w-0 items-center gap-3 rounded-lg border border-edge bg-card px-3.5 py-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Skeleton className="h-2.5 w-2/5" />
            <Skeleton className="h-5 w-1/2" />
            <Skeleton className="h-2.5 w-3/4" />
          </div>
          <Skeleton className={index === 0 ? 'h-9 w-24' : 'size-12 rounded-full'} />
        </div>
      ))}
    </div>
  );
}

/** CPU, memory and free disk, each in a `--card` telemetry card with its chart and detail line. */
function Load({ status: { cpu, memory, disk, diskFreeBytes } }: { readonly status: ServerStatus }) {
  const [cpuSamples, setCpuSamples] = useState<readonly number[]>([]);
  // `cpu` is a fresh object per server view update, so equal readings still extend the line.
  useEffect(() => {
    if (cpu) setCpuSamples((samples) => pushSample(samples, cpu.percent));
  }, [cpu]);
  const meters: readonly MeterProps[] = [
    ...(cpu ? [{ label: 'CPU usage', value: `${Math.round(cpu.percent)}%`, chart: <div className="w-24 shrink-0"><CpuSparkline samples={cpuSamples} /></div>, detail: `${cpu.cores} cores · load ${cpu.load1m.toFixed(2)}` }] : []),
    ...(memory ? [{ label: 'Memory usage', value: `${gb(memory.usedBytes)} / ${gb(memory.totalBytes)} GB`, chart: <Donut label="Memory usage" used={share(memory.usedBytes, memory.totalBytes)} series={2} />, detail: `Relay ${Math.round(memory.rssBytes / 1e6)} MB` }] : []),
    disk
      ? { label: 'Free disk', value: `${gb(disk.freeBytes)} GB`, chart: <Donut label="Disk" used={share(disk.usedBytes, disk.totalBytes)} series={3} />, detail: `${gb(disk.usedBytes)} of ${gb(disk.totalBytes)} GB used` }
      : { label: 'Free disk', value: `${gb(diskFreeBytes)} GB` },
  ];
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-3 tabular-nums">
      {meters.map((meter) => <Meter key={meter.label} {...meter} />)}
    </div>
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
    <div role="group" aria-label={label} className="flex min-w-0 items-center gap-3 rounded-lg border border-edge bg-card px-3.5 py-3">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="caption text-muted-foreground">{label}</span>
        <span className="truncate text-[20px] leading-7 font-semibold tracking-[-0.02em] text-foreground">{value}</span>
        {detail && <span className="caption truncate text-muted-foreground">{detail}</span>}
      </div>
      {chart}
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

type GovernorField = 'governorReservedCores' | 'governorTestSlots' | 'governorCoresPerTest' | 'governorMaxParallelSlices';
/** Each partition override's row; `least` is the smallest value the server takes. */
const GOVERNOR_FIELDS: readonly { readonly field: GovernorField; readonly label: string; readonly hint: string; readonly least: number }[] = [
  { field: 'governorReservedCores', label: 'Reserved cores', hint: 'Kept back for Relay itself, never given to a job', least: 0 },
  { field: 'governorTestSlots', label: 'Test slots', hint: 'Test runs at once, each on its own cores', least: 1 },
  { field: 'governorCoresPerTest', label: 'Cores per test', hint: 'Cores pinned to each test slot', least: 1 },
  { field: 'governorMaxParallelSlices', label: 'Max parallel slices (per project)', hint: 'Slices built at once in one project; higher values speed up wide milestones but increase rebase checks on shared files.', least: 1 },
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
    <FlatGroup label="Resource governor" className="pt-0 first:pt-0 max-md:-mx-4" actions={<CalmStatus tone={pressure.tone} label={pressure.label} />}>
      <div className="flex min-w-0 flex-col px-4 md:px-0">
        <p className="caption -mt-0.5 mb-2 text-muted-foreground tabular-nums">{partitionLine(governor)}</p>
        {governor.leases.length > 0 && (
          <div role="list" aria-label="Leases" className="flex min-w-0 flex-col divide-y divide-hairline">
            {governor.leases.map((lease) => {
              const ratio = lease.cap > 0 ? Math.min(100, (lease.active / lease.cap) * 100) : 0;
              const congested = lease.waiting > 0 && lease.active >= lease.cap;
              return (
                <div key={lease.kind} role="listitem" className="grid min-h-9 grid-cols-[4rem_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 py-2 md:grid-cols-[4rem_minmax(0,1fr)_auto]">
                  <span className="font-mono text-xs text-muted-foreground">{lease.kind}</span>
                  <Progress value={ratio} tone={congested ? 'warning' : 'neutral'} aria-label={`${lease.kind} leases`} className="bg-track" />
                  <span className="caption col-start-2 text-muted-foreground tabular-nums md:col-start-auto">
                    {`${lease.active}/${lease.cap} active · `}
                    <span className={lease.waiting > 0 ? 'text-warning' : undefined}>{`${lease.waiting} waiting`}</span>
                  </span>
                </div>
              );
            })}
          </div>
        )}
        {governor.projects.length > 0 && <ProjectLoad projects={governor.projects} />}
        <div className="mt-3 flex min-w-0 flex-col">
          <h3 className="flex h-8 shrink-0 items-center gap-2">
            <span className="relay-overline text-muted-foreground">Partition</span>
            <span className="caption text-muted-foreground">· empty is Auto, sized from the host</span>
          </h3>
          {GOVERNOR_FIELDS.map(({ field, label, hint, least }) => (
            <FlatSettingRow
              key={field}
              label={label}
              description={described(hint, errorFor(state, field))}
              control={state.settings === null ? <Pending /> : (
                <CoreCount label={label} least={least} {...(field === 'governorMaxParallelSlices' ? parallelBounds(governor) : {})} saved={state.settings[field] ?? null} onCommit={(value) => void state.save({ [field]: value })} />
              )}
            />
          ))}
        </div>
      </div>
    </FlatGroup>
  );
}

/** The parallel limit's field is bounded by the host's agent cap, and names the host's own figure while empty. */
function parallelBounds({ agentCap, autoMaxParallelSlices }: Governor): { readonly most?: number; readonly placeholder?: string } {
  return {
    ...(agentCap === undefined ? {} : { most: agentCap }),
    ...(autoMaxParallelSlices === undefined ? {} : { placeholder: `Auto (${autoMaxParallelSlices})` }),
  };
}

/** A whole-number field (empty is Auto) saved when the owner leaves it or presses Enter, and a ghost reset to clear it. */
function CoreCount({ label, least, most = MAX_CORES, placeholder = 'Auto', saved, onCommit }: {
  readonly label: string; readonly least: number; readonly most?: number; readonly placeholder?: string; readonly saved: number | null; readonly onCommit: (value: number | null) => void;
}) {
  const text = saved === null ? '' : String(saved);
  const [draft, setDraft] = useState(text);
  const [shown, setShown] = useState(text);
  // a save or its rollback moves the field too, without remounting it (which would take its focus)
  if (shown !== text) {
    setShown(text);
    setDraft(text);
  }
  const commit = () => {
    // an untouched field is not saved, even where a lowered bound no longer reaches what it holds
    if (draft === text) return;
    const value = draft === '' ? null : Math.min(most, Math.max(least, Number(draft)));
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
        placeholder={placeholder}
        className="min-w-0 flex-1 md:w-24 md:flex-none"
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
  return (
    <div className="mt-3 flex min-w-0 flex-col">
      <h3 className="flex h-8 shrink-0 items-center gap-2">
        <span className="relay-overline text-muted-foreground">Project load · last hour</span>
        <span className="text-xs font-medium text-muted-foreground tabular-nums">{projects.length}</span>
      </h3>
      <div role="list" aria-label="Project load" className="flex min-w-0 flex-col divide-y divide-hairline tabular-nums">
        {projects.map((project) => (
          <div key={project.projectId} role="listitem" className="flex min-h-11 min-w-0 flex-col items-start justify-center gap-1 py-2 md:flex-row md:items-center md:justify-between md:gap-3">
            <span className="font-mono text-xs font-medium text-foreground">{project.projectId}</span>
            <div className="flex flex-wrap items-center gap-x-3.5 gap-y-0.5 text-xs text-muted-foreground">
              <span><span className="text-foreground">{project.activeLeases}</span> active</span>
              <span><span className="text-foreground">{project.waitingLeases}</span> waiting</span>
              <span>held <span className="text-foreground">{minutes(project.heldMs1h)}</span></span>
              <span>waited <span className="text-foreground">{minutes(project.waitMs1h)}</span></span>
              <span className={project.waitTimeouts1h > 0 ? 'text-warning' : undefined}>
                <span className={project.waitTimeouts1h > 0 ? undefined : 'text-foreground'}>{project.waitTimeouts1h}</span> {project.waitTimeouts1h === 1 ? 'timeout' : 'timeouts'}
              </span>
            </div>
          </div>
        ))}
      </div>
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
    <FlatGroup label="Media tools" className="max-md:-mx-4">
      <div className="flex min-w-0 flex-col px-4 md:px-0">
        <FlatSettingRow
          icon="film"
          label="Video keyframes"
          description={<span className="font-mono">{videoDetail}</span>}
          control={videoReady ? <CalmStatus tone="completed" label="Ready" /> : videoPartial ? <CalmStatus tone="needs_user" label="Partial" /> : <CalmStatus tone="unavailable" label="Unavailable" />}
        />
        <FlatSettingRow
          icon="music"
          label="Audio transcripts"
          description={<span className="font-mono">{transcribing ? mediaTools.transcriber : 'install whisper or whisper-cli'}</span>}
          control={transcribing ? <CalmStatus tone="completed" label="Ready" /> : <CalmStatus tone="unavailable" label="Unavailable" />}
        />
      </div>
    </FlatGroup>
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
    <ConfirmModal
      open={asked !== null}
      title={asked?.title ?? ''}
      message={asked?.body ?? ''}
      action={asked?.go ?? ''}
      destructive={asked?.destructive ?? true}
      onCancel={onCancel}
      onConfirm={() => action !== null && onConfirm(action)}
    />
  );
}
