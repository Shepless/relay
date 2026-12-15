import { isValidRunnerId, launchConfigProblems, type LaunchConfig, type RegistryAgent, type RpcInput, type RpcOutput, type Subscription, type ToolBridge } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { Badge } from './relay/Badge';
import { BrandIcon } from './relay/BrandIcon';
import { brandOfProvider } from './relay/brands';
import { Button, IconButton } from './relay/Button';
import { Field, Input, Textarea } from './relay/Form';
import { Column, Row, Text } from './relay/Layout';
import { SegmentedControl } from './relay/SegmentedControl';
import { Sheet } from './relay/Templates';

type Change = RpcInput<'global.subscriptions.change'>;
type Catalog = RpcOutput<'global.subscriptions.registry'>;

/** The generic provider: any ACP tool that is not a built-in runner. */
const ACP = 'acp';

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

type AddTab = 'presets' | 'registry' | 'custom';
const ADD_TABS: readonly { readonly value: AddTab; readonly label: string }[] = [
  { value: 'presets', label: 'Presets' },
  { value: 'registry', label: 'ACP Registry' },
  { value: 'custom', label: 'Custom command' },
];
const CUSTOM_FORM = 'subscription-launch-form';

/** Adds a tool from a built-in preset, the ACP Registry, or a command of the owner's own. Only the custom command has a form to submit, so only it has an Add button in the footer. */
export function AddSubscriptionSheet({ taken, onClose }: { readonly taken: ReadonlySet<string>; readonly onClose: () => void }) {
  const [tab, setTab] = useState<AddTab>('presets');
  const change = useChange(onClose);
  const form = useLaunchForm(undefined, taken);
  const custom = tab === 'custom';
  return (
    <Sheet
      open
      kind="form"
      title="Add subscription"
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          {custom && (
            <Button variant="primary" type="submit" form={CUSTOM_FORM} disabled={change.pending || form.problems.length > 0}>
              Add subscription
            </Button>
          )}
        </>
      }
    >
      <Column gap={4} className="px-4 py-4 md:px-6">
        <Text variant="small" muted as="p">From a preset, the ACP Registry, or a command of your own.</Text>
        <SegmentedControl aria-label="Add from" items={ADD_TABS} value={tab} onValueChange={(next) => setTab(next as AddTab)} />
        {change.error !== null && <div role="alert"><Text variant="small" as="p" className="break-words text-destructive">{change.error}</Text></div>}
        {custom ? <LaunchFields form={form} formId={CUSTOM_FORM} showId onSubmit={() => change.send({ op: 'add', providerKey: ACP, ...form.value })} /> : <CatalogList tab={tab} taken={taken} change={change} />}
      </Column>
    </Sheet>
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
  if (entries === null) return <Text variant="small" muted as="p">Reading what can be added…</Text>;
  return (
    <Column gap={2}>
      {tab === 'registry' && (
        <Row>
          <Input className="flex-1" aria-label="Search the Registry" placeholder="Search" value={filter} onChange={(event) => setFilter(event.target.value)} />
          <IconButton icon="refresh-cw" label="Refresh the Registry" variant="outline" onClick={refresh} />
        </Row>
      )}
      {entries.length === 0 && <Text variant="small" muted as="p">{tab === 'presets' ? 'No presets' : 'No agents found'}</Text>}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {entries.map((entry) => (
          <CatalogRow key={entry.key} entry={entry} pending={change.pending} onAdd={change.send} />
        ))}
      </ul>
    </Column>
  );
}

function CatalogError({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <div role="alert">
      <Row wrap className="small text-destructive">
        <span className="min-w-0 flex-1 break-words">{message}</span>
        <Button size="sm" onClick={onRetry}>Try again</Button>
      </Row>
    </div>
  );
}

function CatalogRow({ entry, pending, onAdd }: { readonly entry: CatalogEntry; readonly pending: boolean; readonly onAdd: (change: Change) => void }) {
  const { change } = entry;
  return (
    <li className="flex min-w-0 flex-col gap-1 rounded-md border border-border p-3">
      <Row gap={2}>
        <BrandIcon name={brandOfProvider(entry.provider)} />
        <Text variant="label" truncate className="flex-1">{entry.title}</Text>
        {entry.tag !== null && <Badge variant="outline">{entry.tag}</Badge>}
      </Row>
      {entry.description !== '' && <Text variant="small" muted className="break-words">{entry.description}</Text>}
      {change === null ? (
        <Text variant="small" muted>Relay cannot start this agent</Text>
      ) : (
        <Button size="sm" className="self-start" icon="plus" disabled={pending} aria-label={`Add ${entry.title}`} onClick={() => onAdd(change)}>Add</Button>
      )}
    </li>
  );
}

const EDIT_FORM = 'subscription-edit-form';

const TOOL_BRIDGE_ITEMS: readonly { readonly value: ToolBridge; readonly label: string }[] = [
  { value: 'mcp', label: 'MCP (default)' },
  { value: 'cli', label: 'CLI bridge (no MCP)' },
];

/** How a tool's agents reach Relay's tools. Not a `Field`: that wraps its control in a <label>, which would forward a click on the hint to the first segment. */
function ToolBridgeControl({ value, onChange }: { readonly value: ToolBridge; readonly onChange: (next: ToolBridge) => void }) {
  return (
    <Column gap={2}>
      <Text variant="small" muted>Tool bridge</Text>
      <SegmentedControl aria-label="Tool bridge" items={TOOL_BRIDGE_ITEMS} value={value} onValueChange={(next) => onChange(next as ToolBridge)} />
      <Text variant="small" muted as="p">For tools or organisations that disable MCP: agents reach Relay through a relay-tool command instead.</Text>
    </Column>
  );
}

/** Edits a subscription's name, how its tool starts and how its agents reach Relay's tools. */
export function EditSubscriptionSheet({ subscription, onClose }: { readonly subscription: Subscription; readonly onClose: () => void }) {
  const change = useChange(onClose);
  const form = useLaunchForm({ label: subscription.label, launch: subscription.launch }, undefined);
  const [toolBridge, setToolBridge] = useState<ToolBridge>(subscription.toolBridge ?? 'mcp');
  return (
    <Sheet
      open
      kind="form"
      title={`Edit ${subscription.label}`}
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form={EDIT_FORM} disabled={change.pending || form.problems.length > 0}>Save</Button>
        </>
      }
    >
      <Column gap={4} className="px-4 py-4 md:px-6">
        <Row gap={2}>
          <BrandIcon name={brandOfProvider(subscription.providerKey)} size={20} />
          <Text variant="small" muted truncate>{subscription.id} · its name and how its tool starts</Text>
        </Row>
        {change.error !== null && <div role="alert"><Text variant="small" as="p" className="break-words text-destructive">{change.error}</Text></div>}
        <LaunchFields form={form} formId={EDIT_FORM} onSubmit={() => change.send({ op: 'edit', id: subscription.id, label: form.value.label, launch: form.value.launch, toolBridge })} />
        <ToolBridgeControl value={toolBridge} onChange={setToolBridge} />
      </Column>
    </Sheet>
  );
}

interface LaunchFormValue {
  readonly id?: string;
  readonly label: string;
  readonly launch: LaunchConfig;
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

/**
 * A name and a launch command (program, one argument per line, one `KEY=value` per line), checked as Relay will check it.
 * A hook, so a sheet's footer can hold the submit button and know when it must wait. `taken` is given only when adding, which also asks for an id.
 */
function useLaunchForm(initial: { readonly label: string; readonly launch: LaunchConfig } | undefined, taken: ReadonlySet<string> | undefined) {
  const [id, setId] = useState('');
  const [label, setLabel] = useState(initial?.label ?? '');
  const [command, setCommand] = useState(initial?.launch.command ?? '');
  const [args, setArgs] = useState(initial?.launch.args.join('\n') ?? '');
  const [env, setEnv] = useState(initial === undefined ? '' : envText(initial.launch.env));
  const launch: LaunchConfig = { command: command.trim(), args: lines(args), env: envOf(env) };
  const problems = [...(label.trim() === '' ? ['needs a name'] : []), ...[idProblem(id, taken)].filter((problem) => problem !== null), ...launchConfigProblems(launch)];
  const value: LaunchFormValue = { ...(id === '' ? {} : { id }), label: label.trim(), launch };
  return { id, label, command, args, env, setId, setLabel, setCommand, setArgs, setEnv, problems, value };
}

interface LaunchFieldsProps {
  readonly form: ReturnType<typeof useLaunchForm>;
  /** The `form` attribute the sheet footer's submit button names. */
  readonly formId: string;
  /** Asks for an optional id too, as adding does. */
  readonly showId?: boolean;
  readonly onSubmit: () => void;
}

function LaunchFields({ form, formId, showId = false, onSubmit }: LaunchFieldsProps) {
  return (
    <form
      id={formId}
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (form.problems.length === 0) onSubmit();
      }}
    >
      <Field label="Name">
        <Input value={form.label} onChange={(event) => form.setLabel(event.target.value)} />
      </Field>
      {showId && (
        <Field label="Id (optional)">
          <Input value={form.id} placeholder="opencode" onChange={(event) => form.setId(event.target.value.trim())} />
        </Field>
      )}
      <Field label="Command">
        <Input code value={form.command} placeholder="npx" onChange={(event) => form.setCommand(event.target.value)} />
      </Field>
      <Field label="Arguments, one per line">
        <Textarea code value={form.args} onChange={(event) => form.setArgs(event.target.value)} />
      </Field>
      <Field label="Environment, KEY=value per line">
        <Textarea code value={form.env} onChange={(event) => form.setEnv(event.target.value)} />
      </Field>
      {form.problems.length > 0 && <Text variant="small" muted as="p" className="break-words">{form.problems.join('; ')}</Text>}
    </form>
  );
}
