import { Button, IconButton } from '../Button';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Feedback, useFeedback } from '../feedback';
import { ActionBar, PageTitle } from '../inside';
import { About, BarActions, Chip, Disclosure, Panel, SegControl, Select } from '../kit';
import { Markdown } from '../Markdown';
import type { AgentEdit, AgentSource, Team, TeamAgent } from '../../../src/shared/contracts/team';
import type { Bridge } from '../bridge';
import { useWantModels } from '../views';
import { Icon } from '../ui';
import { modelName, SOURCE_LABEL, useTeam } from './TeamTab';

const list = (text: string | undefined) => (text ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="k-field-name">{label}</span>
      {children}
      {hint ? <span className="hint">{hint}</span> : null}
    </label>
  );
}

/** The settings an agent file holds, as the editor names them. */
export const SETTING_LABEL: Record<string, string> = {
  description: 'What it is for',
  icon: 'Icon',
  default: 'New chats start with this agent',
  agent: 'AI tool',
  model: 'Model',
  effort: 'How hard it thinks',
  access: 'What it may do',
  fallbacks: 'If its usage runs out',
  'native-subagents': "May use its AI tool's own helpers",
  handoffs: 'May give work to',
  'max-rounds': 'Tries for a build, check and review',
  knowledge: 'Knowledge topics',
};
/** What an agent may do: Relay's own three levels, the same for every AI tool. */
export const ACCESS_CHOICES = [
  { id: 'read-only', label: 'Read only: looks, runs commands and reports back; cannot change files' },
  { id: 'auto', label: 'Auto: changes files without asking' },
  { id: 'asks', label: 'Asks: each change is a card for you to allow' },
];

/** A yes/no setting; leaves the file empty when it matches the default. */
export function YesNo({ value, fallback, onChange }: { value: string | undefined; fallback: boolean; inherited?: string; onChange(value: string): void }) {
  const shown = value === undefined || value === '' ? String(fallback) : /^(true|yes|on)$/i.test(value) ? 'true' : 'false';
  return (
    <Select
      value={shown}
      onChange={(picked) => onChange(picked !== String(fallback) ? picked : '')}
      options={[{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }]}
    />
  );
}

/** The icons an agent can have: a fixed set, so it is a choice and not something to spell. */
export const ICONS = ['person', 'compass', 'layers', 'code', 'git-pull-request', 'beaker', 'search', 'shield', 'layout', 'file-text', 'eye', 'book', 'bug', 'checklist', 'database', 'server', 'globe', 'graph', 'lightbulb', 'paintcan', 'tools', 'rocket', 'terminal', 'telescope', 'pencil', 'megaphone', 'law', 'lock', 'cloud', 'device-mobile', 'symbol-color', 'organization', 'zap', 'heart', 'star-full', 'robot'];

const OTHER = '\u0000other';

/**
 * A choice from a known list; the first choice leaves it to the tool. A value that is
 * not in the list is kept and shown, and "Something else…" opens a box to type one.
 */
export function Choice({ value, options, empty, label, free = true, onChange }: { value: string | undefined; options: { id: string; label: string }[]; empty: string; label: string; free?: boolean; onChange(value: string): void }) {
  const [typing, setTyping] = useState(false);
  const current = value ?? '';
  // (an agent file may name a model by its id or by the name the tool shows)
  const match = options.find((option) => option.id === current) ?? options.find((option) => option.id.toLowerCase() === current.toLowerCase() || option.label.toLowerCase() === current.toLowerCase());
  const known = current === '' || !!match;
  return (
    <span className="field-row">
      <Select
        label={label}
        value={typing ? OTHER : (match?.id ?? current)}
        onChange={(picked) => {
          setTyping(picked === OTHER);
          if (picked !== OTHER) {
            onChange(picked);
          }
        }}
        options={[
          { value: '', label: empty },
          ...options.map((option) => ({ value: option.id, label: option.label })),
          ...(!known ? [{ value: current, label: current }] : []),
          ...(free ? [{ value: OTHER, label: 'Something else…' }] : []),
        ]}
      />
      {typing ? <input type="text" autoFocus value={current} placeholder="Type it as the tool names it" aria-label={`${label}, typed`} onChange={(event) => onChange(event.target.value)} /> : null}
    </span>
  );
}

/** A fallback as the file writes it: `Tool/model`, or `Tool/` for that tool's own choice. */
export const parseFallback = (entry: string, own: string, runners: string[]) => {
  const runner = runners.find((candidate) => entry.startsWith(`${candidate}/`));
  return runner ? { runner, model: entry.slice(runner.length + 1) } : { runner: own, model: entry };
};

/** What to run on instead when usage runs out: an ordered list of tool and model, each a choice. */
export function Fallbacks({ value, own, team, onChange }: { value: string; own: string; team: Team; onChange(value: string): void }) {
  const rows = list(value).map((entry) => parseFallback(entry, own, team.runners));
  const write = (next: { runner: string; model: string }[]) => onChange(next.map((row) => `${row.runner}/${row.model}`).join(', '));
  const set = (index: number, change: Partial<{ runner: string; model: string }>) => write(rows.map((row, at) => (at === index ? { ...row, ...change } : row)));
  return (
    <div className="fallbacks">
      {rows.map((row, index) => (
        <div key={index} className="fallback-row">
          <span className="node-round">{index + 1}</span>
          <Select label={`Fallback ${index + 1}: AI tool`} value={row.runner} onChange={(runner) => set(index, { runner, model: '' })} options={[...(!team.runners.includes(row.runner) ? [{ value: row.runner, label: `${row.runner} (not set up)` }] : []), ...team.runners.map((runner) => ({ value: runner, label: runner }))]} />
          <Choice label={`Fallback ${index + 1}: model`} value={row.model} options={team.catalog[row.runner]?.models ?? []} empty="The tool's own choice" onChange={(model) => set(index, { model })} />
          <IconButton icon="close" label={`Remove fallback ${index + 1}`} title="Remove this fallback" onClick={() => write(rows.filter((_, at) => at !== index))} />
        </div>
      ))}
      <Button disabled={!team.runners.length} onClick={() => write([...rows, { runner: team.runners.find((runner) => runner !== own) ?? own, model: '' }])}>
        <Icon name="add" /> Add a fallback
      </Button>
    </div>
  );
}

/** An agent's default tier: one of the global model tiers, a model of its own ("Custom pin"), or neither (''): the step decides. */
export type TierChoice = 'fast' | 'standard' | 'deep' | 'custom' | '';
export const TIER_CHOICES: { value: Exclude<TierChoice, ''>; label: string }[] = [
  { value: 'fast', label: 'Fast' },
  { value: 'standard', label: 'Standard' },
  { value: 'deep', label: 'Deep' },
  { value: 'custom', label: 'Custom pin' },
];
const TIER_WORDS = ['fast', 'standard', 'deep'] as const;
const tierWordOf = (value: string | undefined): (typeof TIER_WORDS)[number] | null => {
  const word = (value ?? '').trim().toLowerCase();
  return (TIER_WORDS as readonly string[]).includes(word) ? (word as (typeof TIER_WORDS)[number]) : null;
};

/**
 * Whether Relay keeps an agent on its own model and fallbacks over the model tiers, by the runtime's one rule
 * (`pinned` in src/plan/runtimeDeps.ts), as far as where the agent comes from tells it: an agent of your own (or a new
 * one) always is; a built-in as Relay ships it never is; a built-in you changed is only when its AI tool, model, effort
 * or fallbacks differ from what Relay ships, which the form cannot see (undefined).
 */
export function routePinned(source: AgentSource | null | undefined): boolean | undefined {
  return !source || source === 'yours' ? true : source === 'builtin' ? false : undefined;
}

/** Which default tier the form shows: the file's tier, else Custom pin once it was picked or while Relay keeps the agent on its own route. */
export function tierChoiceOf(values: Record<string, string>, customPicked: boolean, pinned: boolean | undefined): TierChoice {
  return tierWordOf(values.tier) ?? (customPicked || pinned === true ? 'custom' : '');
}

/** What the Default tier hint says, true for where the agent comes from. */
export function tierHintOf(pinned: boolean | undefined): string {
  const tiers = 'Fast, Standard and Deep run on the model tiers in Settings.';
  return pinned === true
    ? `${tiers} With none of them, an agent of your own runs on its own model and fallbacks (Custom pin).`
    : pinned === false
      ? `${tiers} With none chosen, each step picks its tier. Custom pin keeps it on the model and fallbacks below once they differ from what Relay ships.`
      : `${tiers} With none chosen, each step picks its tier, unless its AI tool, model, effort or fallbacks differ from what Relay ships: then it runs on those (Custom pin).`;
}

/** What picking a default tier writes: the tier's word, or nothing (`tier` cleared, as "none") for Custom pin. */
export function tierValueOf(choice: TierChoice): string {
  return choice === 'fast' || choice === 'standard' || choice === 'deep' ? choice : '';
}

/** The form itself, drawn from the team and the agent's own fields; it holds no file knowledge of its own. */
export function AgentForm({ team, isNew, name, values, instructions, source, onName, onValue, onInstructions }: { team: Team; isNew: boolean; name: string; values: Record<string, string>; instructions: string; /** Where the agent comes from (none: a new one), which decides whether Relay keeps it on its own route. */ source?: AgentSource | null; onName(name: string): void; onValue(key: string, value: string): void; onInstructions(text: string): void }) {
  const runner = values.agent || '';
  const catalog = team.catalog[runner] ?? { models: [], efforts: [], modes: [] };
  const named = (ids: string[]) => ids.map((id) => ({ id, label: id }));
  const ticks = (key: string, all: { name: string; label: string; icon?: string; title?: string }[]) => {
    const chosen = new Set(list(values[key]));
    const toggle = (item: string) => {
      const next = new Set(chosen);
      if (!next.delete(item)) {
        next.add(item);
      }
      onValue(key, [...next].join(', '));
    };
    // (a name the file holds that is no longer in the list stays visible, so it can be unticked)
    const extra: typeof all = [...chosen].filter((item) => !all.some((entry) => entry.name === item)).map((item) => ({ name: item, label: `${item} (not found)` }));
    return (
      <div className="checks">
        {[...all, ...extra].map((item) => (
          <label key={item.name} className="check" title={item.title ?? ''}>
            <input type="checkbox" checked={chosen.has(item.name)} onChange={() => toggle(item.name)} />
            {item.icon ? <Icon name={item.icon} /> : null} {item.label}
          </label>
        ))}
      </div>
    );
  };
  const everyone = team.topics.filter((topic) => topic.everyone);
  const own = team.topics.filter((topic) => !topic.everyone);
  const [customPicked, setCustomPicked] = useState(false);
  const pinnedRoute = routePinned(isNew ? null : source);
  const tierChoice = tierChoiceOf(values, customPicked, pinnedRoute);
  // (the agent's own model and fallbacks are open when it runs on them, or may: decided once, when the form opens, then
  // only by the owner (opening it, or picking Custom pin), so the fields never move while they are being typed in)
  const [unfolded, setUnfolded] = useState(() => tierChoice === 'custom' || (pinnedRoute === undefined && Boolean((values.model ?? '').trim() || (values.fallbacks ?? '').trim())));
  const pinFields = (
    <>
      <Field label="Model" hint={catalog.models.length ? undefined : 'Relay has not been able to ask this tool for its models yet. See Subscriptions.'}>
        <Choice label="Model" value={values.model} options={catalog.models} empty="The tool's own choice" onChange={(value) => onValue('model', value)} />
      </Field>
      <div className="field">
        <span className="k-field-name">If its usage runs out, use instead</span>
        <Fallbacks value={values.fallbacks ?? ''} own={runner} team={team} onChange={(value) => onValue('fallbacks', value)} />
        <span className="hint">Tried in this order. With none, it waits for its usage to start again.</span>
      </div>
    </>
  );
  return (
    <>
      <Panel title="Who it is" open>
        <div className="form-body">
        <Field label="Name">
          <input type="text" value={name} disabled={!isNew} onChange={(event) => onName(event.target.value)} />
        </Field>
        <Field label="What it is for" hint="One line. Other agents read this to decide who to give work to.">
          <input type="text" value={values.description ?? ''} placeholder="For example: writes and fixes code" onChange={(event) => onValue('description', event.target.value)} />
        </Field>
        <Field label="Icon">
          <span className="field-row">
            <span className="agent-face" aria-hidden="true">
              <Icon name={values.icon || 'person'} />
            </span>
            <Choice label="Icon" value={values.icon} options={named(ICONS)} empty="person" free={false} onChange={(value) => onValue('icon', value)} />
          </span>
        </Field>
        <Field label="New chats start with this agent">
          <YesNo value={values.default} fallback={false} onChange={(value) => onValue('default', value)} />
        </Field>
        </div>
      </Panel>

      <Panel title="What it runs on" open>
        <div className="form-body">
        {/* (while the model is folded away, that its models could not be read is said here, where the tool is chosen) */}
        <Field label="AI tool" hint={!unfolded && !catalog.models.length ? 'One of your subscriptions. Relay has not been able to ask this tool for its models yet. See Subscriptions.' : 'One of your subscriptions.'}>
          <Select
            label="AI tool"
            value={values.agent ?? ''}
            onChange={(picked) => onValue('agent', picked)}
            options={[{ value: '', label: 'Choose…' }, ...(values.agent && !team.runners.includes(values.agent) ? [{ value: values.agent, label: `${values.agent} (not set up)` }] : []), ...team.runners.map((entry) => ({ value: entry, label: entry }))]}
          />
        </Field>
        <div className="field">
          <span className="k-field-name">Default tier</span>
          <SegControl<TierChoice>
            label="Default tier"
            full
            value={tierChoice}
            options={TIER_CHOICES}
            onChange={(picked) => {
              setCustomPicked(picked === 'custom');
              if (picked === 'custom') {
                setUnfolded(true);
              }
              onValue('tier', tierValueOf(picked));
            }}
          />
          <span className="hint">{tierHintOf(pinnedRoute)}</span>
        </div>
        <Disclosure label="Model and fallbacks" open={unfolded} onToggle={setUnfolded}>
          {pinFields}
        </Disclosure>
        <Field label="How hard it thinks">
          <Choice label="How hard it thinks" value={values.effort} options={named(catalog.efforts)} empty="The tool's own choice" onChange={(value) => onValue('effort', value)} />
        </Field>
        <Field label="May use its AI tool's own helpers" hint="Some tools can start helpers of their own. No keeps it to this team.">
          <YesNo value={values['native-subagents']} fallback={true} onChange={(value) => onValue('native-subagents', value)} />
        </Field>
        </div>
      </Panel>

      <Panel title="Its place in the team" open>
        <div className="form-body">
        <div className="field">
          <span className="k-field-name">May give work to</span>
          {ticks(
            'handoffs',
            team.agents.filter((other) => other.name !== name).map((other) => ({ name: other.name, label: other.name, icon: other.icon ?? 'person', title: other.description ?? '' })),
          )}
          <span className="hint">Nobody ticked means it does the work itself.</span>
        </div>
        <Field label="Tries for a build, check and review" hint="How many times work it starts may be built, tested and reviewed before it stops and asks you.">
          <Choice label="Tries" value={values['max-rounds']} options={named(['1', '2', '3', '4', '5', '6', '8', '10'])} empty="3 (the usual)" free={false} onChange={(value) => onValue('max-rounds', value)} />
        </Field>
        <Field label="What it may do" hint="Read only suits reviewers and researchers. Relay enforces this itself, the same way on every AI tool, and checks after every reply that a read-only agent changed nothing.">
          <Choice label="What it may do" value={values.access} options={ACCESS_CHOICES} empty="Relay's usual (Auto, unless you set Relay to ask)" free={false} onChange={(value) => onValue('access', value)} />
        </Field>
        </div>
      </Panel>

      <Panel title="What it knows" open>
        <div className="form-body">
        <div className="field">
          <span className="k-field-name">Knowledge topics it is given</span>
          {own.length || list(values.knowledge).length ? ticks('knowledge', own.map((topic) => ({ name: topic.name, label: topic.name, title: topic.title }))) : <span className="hint">This project has no knowledge topics of its own yet.</span>}
          {everyone.length ? <span className="hint">Every agent is given anyway: {everyone.map((topic) => topic.name).join(', ')}.</span> : null}
        </div>
        </div>
      </Panel>

      <Panel title="Its instructions" open>
        <div className="form-body">
        <textarea className="instructions" rows={18} value={instructions} placeholder="How this agent should work, in plain words." aria-label="Instructions" onChange={(event) => onInstructions(event.target.value)} />
        </div>
      </Panel>
    </>
  );
}

const yes = (value: string | undefined, fallback: boolean) => (value === undefined || value === '' ? fallback : /^(true|yes|on)$/i.test(value));
/** What an agent may do, in a sentence (the levels are ACCESS_CHOICES). */
const ACCESS_SAID: Record<string, string> = { 'read-only': 'read only: it cannot change files', auto: 'changes files without asking', asks: 'asks you before each change' };

/**
 * What an agent's settings mean, in a few plain sentences: only what is set beyond the usual (the owner, 2026-11-29),
 * so no icon, no "no helpers", no 3 tries, no Relay's usual permissions, no knowledge of its own and nothing every
 * agent is given. Every setting, the usual ones too, is in Edit.
 */
export function agentSentences(team: Team, values: Record<string, string>): string[] {
  const of = (key: string) => (values[key] ?? '').trim();
  const runner = of('agent');
  const model = of('model');
  const fallbacks = list(of('fallbacks')).map((entry) => parseFallback(entry, runner, team.runners));
  const rounds = of('max-rounds');
  const topics = list(of('knowledge')).map((topic) => team.topics.find((known) => known.name === topic)?.title ?? topic);
  const handoffs = list(of('handoffs'));
  return [
    (runner ? `Runs on ${team.runners.includes(runner) ? runner : `${runner} (not set up)`}` : 'No AI tool chosen') + (model ? ` · ${modelName(team.catalog, runner, model)}` : '') + (of('effort') ? `, thinking at ${of('effort')}` : ''),
    tierWordOf(of('tier')) ? `uses the ${TIER_CHOICES.find((choice) => choice.value === tierWordOf(of('tier')))?.label} tier` : '',
    fallbacks.length ? `if its usage runs out: ${fallbacks.map((entry) => `${entry.runner} · ${entry.model ? modelName(team.catalog, entry.runner, entry.model) : "the tool's own choice"}`).join(', then ')}` : '',
    yes(of('default'), false) ? 'starts new chats' : '',
    yes(of('native-subagents'), true) ? "may use its AI tool's own helpers" : '',
    handoffs.length ? `may give work to ${handoffs.join(', ')}` : '',
    rounds && rounds !== '3' ? `${rounds} tries for a build, check and review` : '',
    ACCESS_SAID[of('access')] ?? '',
    topics.length ? `is given ${topics.join(', ')}` : '',
  ].filter(Boolean);
}

/**
 * An agent, read (the owner, 2026-11-29): its settings as a few sentences, only what is set beyond the usual, then
 * its instructions as they read. Edit turns the page into the form, which has every setting.
 */
export function AgentRead({ team, values, instructions }: { team: Team; values: Record<string, string>; instructions: string }) {
  return (
    <>
      <p className="agent-says">{agentSentences(team, values).join(' · ')}.</p>
      <div className="agent-text">{instructions.trim() ? <Markdown text={instructions} /> : <p className="k-hint">It has no instructions of its own.</p>}</div>
    </>
  );
}

const ACCESS_TO_TEAM: Record<string, TeamAgent['access']> = { 'read-only': 'read', auto: 'auto', asks: 'ask' };
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((entry, index) => entry === b[index]);
const sortAgents = (agents: TeamAgent[]) =>
  [...agents].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || Number(b.handoffs.length > 0) - Number(a.handoffs.length > 0) || a.name.localeCompare(b.name));

function buildTeamAgent(name: string, values: Record<string, string>, existing: TeamAgent | undefined): TeamAgent {
  const value = (key: string) => (values[key] ?? '').trim();
  const access = ACCESS_TO_TEAM[value('access')] ?? null;
  const builtin = existing?.source === 'builtin' || existing?.source === 'builtin_changed';
  const source: AgentSource = builtin ? 'builtin_changed' : 'yours';
  return {
    name,
    description: value('description') || null,
    icon: value('icon') || null,
    runsOn: value('agent'),
    model: value('model') || null,
    effort: value('effort') || null,
    mode: existing?.mode ?? null,
    fallbacks: list(value('fallbacks')),
    tier: tierWordOf(value('tier')),
    handoffs: list(value('handoffs')).filter((entry) => entry !== name),
    knowledge: list(value('knowledge')),
    maxRounds: Math.max(1, Number.parseInt(value('max-rounds'), 10) || 3),
    readOnly: access === 'read',
    access,
    isDefault: yes(value('default'), false),
    nativeSubagents: yes(value('native-subagents'), true),
    source,
    canReset: builtin || (existing?.canReset ?? false),
    checks: existing?.checks ?? [],
  };
}

/** Applies a saved global agent edit onto the cached `team` view so AgentList updates immediately. */
export function applySaveToTeam(team: Team, opts: { name: string; values: Record<string, string> }): Team {
  const existing = team.agents.find((candidate) => candidate.name === opts.name);
  const updated = buildTeamAgent(opts.name, opts.values, existing);
  const agents = sortAgents(existing ? team.agents.map((candidate) => (candidate.name === opts.name ? updated : candidate)) : [...team.agents, updated]);
  return { ...team, agents };
}

/** Applies a global agent removal onto the cached `team` view immediately. */
export function applyRemoveFromTeam(team: Team, opts: { name: string }): Team {
  return { ...team, agents: team.agents.filter((candidate) => candidate.name !== opts.name) };
}

/**
 * A global agent's page. It opens read (see AgentRead); Edit turns the same page into the form, and Save or Cancel turn it
 * back. A new agent starts as the form. Saving writes the global file (`~/.relay/agents`); nothing else is kept.
 */
export function AgentEditor({ bridge, agentName, start = 'edit', onChat }: { bridge: Bridge; agentName: string | undefined; scope?: string; /** How it opens: read, or as the form. */ start?: 'read' | 'edit'; /** "Chat with it", beside Edit while it is read: a chat with this agent alone. */ onChat?(name: string): void }) {
  const team = useTeam(bridge);
  // (an agent's AI tool and model are picked here: the models are read if the last reading is old)
  useWantModels(bridge);
  const [isNew, setIsNew] = useState(!agentName);
  const [editing, setEditing] = useState(start === 'edit' || !agentName);
  const [name, setName] = useState(agentName ?? '');
  const [edit, setEdit] = useState<AgentEdit | undefined>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [instructions, setInstructions] = useState('');
  const feedback = useFeedback();
  const [confirm, setConfirm] = useState<'reset' | 'remove' | undefined>();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (isNew) {
      return;
    }
    let current = true;
    void bridge.host('host.team.read', { name, scope: 'shared' }).then((answer) => {
      if (!current) {
        return;
      }
      if (answer.ok && answer.value.edit) {
        setEdit(answer.value.edit);
        setValues(answer.value.edit.own);
        setInstructions(answer.value.edit.instructions);
      } else {
        setEdit(undefined);
        feedback.fail((answer.ok && answer.value.problem) || 'This agent could not be read.');
      }
    });
    return () => {
      current = false;
    };
    // (the name is fixed once the agent exists)
  }, [bridge, isNew, version]);

  useEffect(() => {
    if (isNew || editing) {
      return;
    }
    return bridge.on?.('team', () => setVersion((n) => n + 1));
  }, [bridge, isNew, editing]);

  if (!team) {
    return <p className="empty">Loading…</p>;
  }
  const said = (answer: Parameters<typeof feedback.tell>[0], done: string) => {
    setConfirm(undefined);
    return feedback.tell(answer, done, 'Relay could not do that.');
  };
  const ready = isNew || !!edit;
  const saveShown = (trimmed: string, expected: TeamAgent | undefined) => (real: Team) => {
    const actual = real.agents.find((candidate) => candidate.name === trimmed);
    if (!actual || !expected) {
      return false;
    }
    return (
      actual.runsOn === expected.runsOn &&
      actual.model === expected.model &&
      actual.effort === expected.effort &&
      actual.description === expected.description &&
      actual.icon === expected.icon &&
      actual.isDefault === expected.isDefault &&
      actual.access === expected.access &&
      actual.maxRounds === expected.maxRounds &&
      actual.nativeSubagents === expected.nativeSubagents &&
      (actual.tier ?? null) === (expected.tier ?? null) &&
      sameList(actual.fallbacks, expected.fallbacks)
    );
  };
  const save = async () => {
    if (busyRef.current || !ready) {
      return;
    }
    const trimmed = name.trim();
    busyRef.current = true;
    setBusy(true);
    let ok = false;
    const expectedAgent = applySaveToTeam(team, { name: trimmed, values }).agents.find((candidate) => candidate.name === trimmed);
    const layer = bridge.layer?.('team', (current: Team) => applySaveToTeam(current, { name: trimmed, values }), saveShown(trimmed, expectedAgent));
    try {
      const answer = await bridge.host('host.team.save', { name: trimmed, scope: 'shared', values, instructions, isNew });
      ok = said(answer, 'Saved. New chats use it; chats that are already open keep what they started with.');
      if (ok) {
        setName(trimmed);
        setIsNew(false);
        setVersion((n) => n + 1);
        // (saved: it is read again, as it now is)
        setEditing(false);
      }
    } catch {
      feedback.fail('Relay could not do that.');
    } finally {
      layer?.settle(ok);
      busyRef.current = false;
      setBusy(false);
    }
  };
  // Cancel: what was typed is dropped, and the page shows what the file holds
  const cancel = () => {
    setValues(edit?.own ?? {});
    setInstructions(edit?.instructions ?? '');
    setConfirm(undefined);
    feedback.clear();
    setEditing(false);
  };
  const removable = !isNew && edit?.exists && edit.source === 'yours';
  const description = (values.description ?? '').trim();

  const reset = async () => {
    if (busyRef.current || isNew || !edit) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const answer = await bridge.host('host.team.reset', { name });
      if (said(answer, `${name} is back to its default.`)) {
        setVersion((n) => n + 1);
      }
    } catch {
      feedback.fail('Relay could not do that.');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const remove = async () => {
    if (busyRef.current || isNew || !edit) {
      return;
    }
    const trimmed = name.trim();
    busyRef.current = true;
    setBusy(true);
    let ok = false;
    const layer = bridge.layer?.(
      'team',
      (current: Team) => applyRemoveFromTeam(current, { name: trimmed }),
      (real: Team) => !real.agents.some((candidate) => candidate.name === trimmed),
    );
    try {
      const answer = await bridge.host('host.team.remove', { name: trimmed, scope: 'shared' });
      ok = said(answer, `${name} was deleted.`);
      if (ok) {
        setEdit(undefined);
      }
    } catch {
      feedback.fail('Relay could not do that.');
    } finally {
      layer?.settle(ok);
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="agent-editor">
      {/* (its name once, in the page bar, with where it comes from beside it; what it is for leads the page: the owner, 2026-11-29) */}
      <PageTitle after={!isNew && edit?.source ? <Chip tone="accent">{SOURCE_LABEL[edit.source]}</Chip> : undefined}>{isNew ? 'New agent' : name}</PageTitle>
      {!isNew && description ? <About>{description}</About> : null}
      {/* (what cannot be undone is asked once, here, before it is done) */}
      {confirm ? (
        <section className="k-box k-box-tight k-box-bad">
          <p>{confirm === 'reset' ? `This throws away your changes to ${name}.` : `This deletes ${name}.`}</p>
          <div className="k-line">
            <Button variant="danger" disabled={busy} onClick={() => void (confirm === 'reset' ? reset() : remove())}>
              {confirm === 'reset' ? 'Yes, reset' : 'Yes, delete it'}
            </Button>
            <Button disabled={busy} onClick={() => setConfirm(undefined)}>
              {confirm === 'reset' ? 'Keep my changes' : 'Cancel'}
            </Button>
          </div>
        </section>
      ) : null}
      <Feedback said={feedback.said} />

      {!editing && edit ? <AgentRead team={team} values={values} instructions={instructions} /> : isNew || edit ? <AgentForm team={team} isNew={isNew} name={name} values={values} instructions={instructions} source={edit?.source} onName={setName} onValue={(key, value) => setValues((old) => ({ ...old, [key]: value }))} onInstructions={setInstructions} /> : null}

      <ActionBar>
        <BarActions
          actions={
            editing
              ? [
                  !isNew && edit?.exists ? { label: 'Edit the file', icon: 'edit', rare: true, run: () => void bridge.host('host.team.openFile', { name, scope: 'shared' }) } : null,
                  // (back to reading, with nothing kept; a new agent has nothing to go back to)
                  !isNew && edit ? { label: 'Cancel', run: cancel } : null,
                  { label: 'Save', primary: true, disabled: busy || !name.trim() || !ready, run: () => void save() },
                  edit?.canReset ? { label: 'Reset to default', rare: true, disabled: busy, run: () => setConfirm('reset') } : null,
                  removable ? { label: 'Delete this agent', danger: true, disabled: busy, run: () => setConfirm('remove') } : null,
                ]
              : [
                  onChat ? { label: 'Chat with it', icon: 'comment', title: `Starts a chat with ${name} alone. It is kept under Earlier chats.`, run: () => onChat(name) } : null,
                  {
                    label: 'Edit this agent',
                    primary: true,
                    disabled: !ready,
                    run: () => setEditing(true),
                  },
                ]
          }
        />
      </ActionBar>
    </div>
  );
}
