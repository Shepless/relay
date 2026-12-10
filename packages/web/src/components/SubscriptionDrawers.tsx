import { isValidRunnerId, launchConfigProblems, type LaunchConfig, type RegistryAgent, type RpcInput, type RpcOutput, type Subscription } from '@relay-v3/contract';
import { Plus, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import { useTransport } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Textarea } from '../ui/textarea';
import { ProviderLogo } from './ProviderLogo';

type Change = RpcInput<'global.subscriptions.change'>;
type Catalog = RpcOutput<'global.subscriptions.registry'>;

/** The generic provider: any ACP tool that is not a built-in runner. */
const ACP = 'acp';
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** One subscription change, sent once: what is under way, and why the last one failed. `onDone` follows a change that went through. */
function useChange(onDone: () => void) {
  const socket = useTransport();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = (change: Change) => {
    setPending(true);
    setError(null);
    socket.call('global.subscriptions.change', change).then(onDone, (failure: unknown) => {
      setError(messageOf(failure));
      setPending(false);
    });
  };
  return { send, pending, error };
}

/** Adds a tool from a built-in preset, the ACP Registry, or a command of the owner's own. */
export function AddSubscriptionDrawer({ taken, onDone }: { readonly taken: ReadonlySet<string>; readonly onDone: () => void }) {
  const [tab, setTab] = useState<'presets' | 'registry' | 'custom'>('presets');
  const change = useChange(onDone);
  const tabs = [['presets', 'Presets'], ['registry', 'ACP Registry'], ['custom', 'Custom command']] as const;
  return (
    <div className="flex flex-col gap-3">
      <div role="tablist" aria-label="Add from" className="grid grid-cols-3 gap-1 rounded-md bg-muted/60 p-1">
        {tabs.map(([id, label]) => (
          <Button key={id} role="tab" aria-selected={tab === id} size="sm" variant={tab === id ? 'secondary' : 'ghost'} className="h-auto min-h-8 min-w-0 px-1 py-1.5 text-xs leading-tight whitespace-normal" onClick={() => setTab(id)}>
            {label}
          </Button>
        ))}
      </div>
      {change.error !== null && <p role="alert" className="break-words text-xs text-destructive">{change.error}</p>}
      {tab === 'custom' ? <LaunchForm submitLabel="Add subscription" pending={change.pending} taken={taken} onSubmit={(form) => change.send({ op: 'add', providerKey: ACP, ...form })} /> : <CatalogList tab={tab} taken={taken} change={change} />}
    </div>
  );
}

/** Reads the presets and Registry once; Refresh asks the Registry again. */
function useCatalog() {
  const socket = useTransport();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const read = useCallback(
    (refresh: boolean) => {
      setError(null);
      socket.call('global.subscriptions.registry', refresh ? { refresh } : {}).then(setCatalog, (failure: unknown) => setError(messageOf(failure)));
    },
    [socket],
  );
  useEffect(() => read(false), [read]);
  return { catalog, error, refresh: () => read(true) };
}

interface CatalogEntry {
  readonly key: string;
  readonly title: string;
  /** Whose logo it shows: a preset's provider, or the generic ACP glyph. */
  readonly provider: string;
  readonly description: string;
  readonly tag: string | null;
  readonly change: Change | null;
}

const presetEntries = (catalog: Catalog): CatalogEntry[] =>
  catalog.presets.map((preset) => ({
    key: preset.id,
    title: preset.label,
    provider: preset.providerKey,
    description: preset.description,
    tag: preset.installed ? 'Installed' : 'Not installed',
    change: { op: 'add', label: preset.label, providerKey: preset.providerKey, launch: preset.launch },
  }));

const agentChange = (agent: RegistryAgent, taken: ReadonlySet<string>): Change | null => {
  if (agent.launch === null) return null;
  const id = isValidRunnerId(agent.id) && !taken.has(agent.id) ? { id: agent.id } : {};
  return { op: 'add', ...id, label: agent.name, providerKey: ACP, launch: agent.launch };
};

const registryEntries = (catalog: Catalog, taken: ReadonlySet<string>): CatalogEntry[] =>
  catalog.registry.map((agent) => ({
    key: agent.id,
    title: agent.name,
    provider: ACP,
    description: agent.description,
    tag: agent.version === null ? null : `v${agent.version}`,
    change: agentChange(agent, taken),
  }));

function CatalogList({ tab, taken, change }: { readonly tab: 'presets' | 'registry'; readonly taken: ReadonlySet<string>; readonly change: ReturnType<typeof useChange> }) {
  const { catalog, error, refresh } = useCatalog();
  const [filter, setFilter] = useState('');
  const entries = useMemo(() => {
    if (catalog === null) return null;
    const all = tab === 'presets' ? presetEntries(catalog) : registryEntries(catalog, taken);
    // the search box shows only on the Registry tab, so its words never hide presets
    const words = tab === 'registry' ? filter.trim().toLowerCase() : '';
    return words === '' ? all : all.filter((entry) => `${entry.title} ${entry.description}`.toLowerCase().includes(words));
  }, [catalog, tab, taken, filter]);
  if (error !== null) return <CatalogError message={error} onRetry={refresh} />;
  if (entries === null) return <p className="text-sm text-muted-foreground">Reading what can be added…</p>;
  return (
    <div className="flex flex-col gap-2">
      {tab === 'registry' && (
        <div className="flex gap-2">
          <Input aria-label="Search the Registry" placeholder="Search" value={filter} onChange={(event) => setFilter(event.target.value)} />
          <Button size="icon" variant="outline" aria-label="Refresh the Registry" onClick={refresh}>
            <RefreshCw />
          </Button>
        </div>
      )}
      {entries.length === 0 && <p className="text-sm text-muted-foreground">{tab === 'presets' ? 'No presets' : 'No agents found'}</p>}
      <ul className="flex flex-col gap-2">
        {entries.map((entry) => (
          <CatalogRow key={entry.key} entry={entry} pending={change.pending} onAdd={change.send} />
        ))}
      </ul>
    </div>
  );
}

function CatalogError({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
      <span className="min-w-0 flex-1 break-words">{message}</span>
      <Button size="sm" variant="outline" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

function CatalogRow({ entry, pending, onAdd }: { readonly entry: CatalogEntry; readonly pending: boolean; readonly onAdd: (change: Change) => void }) {
  const { change } = entry;
  return (
    <li className="flex min-w-0 flex-col gap-1 rounded-md border p-3">
      <span className="flex min-w-0 items-center gap-2">
        <ProviderLogo provider={entry.provider} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{entry.title}</span>
        {entry.tag !== null && <Badge variant="outline">{entry.tag}</Badge>}
      </span>
      {entry.description !== '' && <span className="break-words text-xs text-muted-foreground">{entry.description}</span>}
      {change === null ? (
        <span className="text-xs text-muted-foreground">Relay cannot start this agent</span>
      ) : (
        <Button size="sm" className="self-start" disabled={pending} aria-label={`Add ${entry.title}`} onClick={() => onAdd(change)}>
          <Plus /> Add
        </Button>
      )}
    </li>
  );
}

/** Edits a subscription's name and how its tool starts. */
export function SubscriptionEditorDrawer({ subscription, onDone }: { readonly subscription: Subscription; readonly onDone: () => void }) {
  const change = useChange(onDone);
  return (
    <div className="flex flex-col gap-3">
      <p className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <ProviderLogo provider={subscription.providerKey} className="size-5" />
        <span className="min-w-0 truncate">{subscription.id}</span>
      </p>
      {change.error !== null && <p role="alert" className="break-words text-xs text-destructive">{change.error}</p>}
      <LaunchForm
        submitLabel="Save"
        pending={change.pending}
        initial={{ label: subscription.label, launch: subscription.launch }}
        onSubmit={({ label, launch }) => change.send({ op: 'edit', id: subscription.id, label, launch })}
      />
    </div>
  );
}

interface LaunchFormValue {
  readonly id?: string;
  readonly label: string;
  readonly launch: LaunchConfig;
}

interface LaunchFormProps {
  readonly submitLabel: string;
  readonly pending: boolean;
  readonly initial?: { readonly label: string; readonly launch: LaunchConfig };
  /** The ids already in use; given only when adding, which also asks for an id. */
  readonly taken?: ReadonlySet<string>;
  readonly onSubmit: (value: LaunchFormValue) => void;
}

const lines = (text: string): string[] => text.split('\n').map((line) => line.trim()).filter((line) => line !== '');
const envOf = (text: string): Record<string, string> =>
  Object.fromEntries(
    lines(text).map((line) => {
      const at = line.indexOf('=');
      return at < 0 ? [line, ''] : [line.slice(0, at), line.slice(at + 1)];
    }),
  );
const envText = (env: Readonly<Record<string, string>>): string => Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n');

/** Why the id typed cannot be used, or null: it is optional, so an empty one is fine. */
function idProblem(id: string, taken: ReadonlySet<string> | undefined): string | null {
  if (id === '' || taken === undefined) return null;
  if (!isValidRunnerId(id)) return 'id uses lowercase letters, digits, - or _';
  return taken.has(id) ? `a subscription ${id} already exists` : null;
}

/** A name and a launch command (program, one argument per line, one `KEY=value` per line), checked as Relay will check it. */
function LaunchForm({ submitLabel, pending, initial, taken, onSubmit }: LaunchFormProps) {
  const [id, setId] = useState('');
  const [label, setLabel] = useState(initial?.label ?? '');
  const [command, setCommand] = useState(initial?.launch.command ?? '');
  const [args, setArgs] = useState(initial?.launch.args.join('\n') ?? '');
  const [env, setEnv] = useState(initial === undefined ? '' : envText(initial.launch.env));
  const launch: LaunchConfig = { command: command.trim(), args: lines(args), env: envOf(env) };
  const problems = [...(label.trim() === '' ? ['needs a name'] : []), ...[idProblem(id, taken)].filter((problem) => problem !== null), ...launchConfigProblems(launch)];
  const submit = () => onSubmit({ ...(id === '' ? {} : { id }), label: label.trim(), launch });
  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}>
      <Labelled text="Name">
        <Input value={label} onChange={(event) => setLabel(event.target.value)} />
      </Labelled>
      {taken !== undefined && (
        <Labelled text="Id (optional)">
          <Input value={id} placeholder="opencode" onChange={(event) => setId(event.target.value.trim())} />
        </Labelled>
      )}
      <Labelled text="Command">
        <Input value={command} placeholder="npx" onChange={(event) => setCommand(event.target.value)} />
      </Labelled>
      <Labelled text="Arguments, one per line">
        <Textarea value={args} onChange={(event) => setArgs(event.target.value)} />
      </Labelled>
      <Labelled text="Environment, KEY=value per line">
        <Textarea value={env} onChange={(event) => setEnv(event.target.value)} />
      </Labelled>
      {problems.length > 0 && <p className="break-words text-xs text-muted-foreground">{problems.join('; ')}</p>}
      <Button type="submit" className="self-start" disabled={pending || problems.length > 0}>
        {submitLabel}
      </Button>
    </form>
  );
}

function Labelled({ text, children }: { readonly text: string; readonly children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
      {text}
      {children}
    </label>
  );
}

/** A one-line text box drawn as the kit's Textarea is; 16 px on phones so iOS does not zoom on focus. */
function Input({ className, ...props }: ComponentProps<'input'>) {
  return (
    <input
      className={cn(
        'h-9 w-full min-w-0 rounded-md border border-input bg-input/30 px-3 text-[16px] text-foreground shadow-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 md:text-sm',
        className,
      )}
      {...props}
    />
  );
}
