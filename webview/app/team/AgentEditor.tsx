import { Button } from '../Button';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Feedback, useFeedback } from '../feedback';
import { ActionBar, PageTitle } from '../inside';
import { About, BarActions, Chip, Disclosure, SegControl, Select } from '../kit';
import { Markdown } from '../Markdown';
import type { AgentEdit, AgentSource, Team, TeamAgent } from '../../../src/shared/contracts/team';
import type { Bridge } from '../bridge';
import { Icon } from '../ui';
import { SOURCE_LABEL, TIER_LABEL, useTeam } from './TeamTab';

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
  tier: 'Tier',
  effort: 'How hard it thinks',
  access: 'What it may do',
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

/** An agent's tier: one of the three global model tiers (Model tiers in Global Settings decide what each runs on). */
export type TierChoice = 'fast' | 'standard' | 'deep';
export const TIER_CHOICES: { value: TierChoice; label: string }[] = (['fast', 'standard', 'deep'] as const).map((value) => ({ value, label: TIER_LABEL[value] }));
const tierWordOf = (value: string | undefined): TierChoice | null => {
  const word = (value ?? '').trim().toLowerCase();
  return TIER_CHOICES.some((choice) => choice.value === word) ? (word as TierChoice) : null;
};

/** Which tier the form shows pressed: the file's own tier, else the tier the team view resolved for the agent, else none (''). */
export function tierChoiceOf(values: Record<string, string>, resolved: TierChoice | null | undefined): TierChoice | '' {
  return tierWordOf(values.tier) ?? resolved ?? '';
}

/** How hard an agent may think: the tier's own effort (nothing written), or one of these. */
export const EFFORTS = ['low', 'medium', 'high'];

/** Keys an agent file may still hold that no longer decide anything (the tiers alone decide where it runs): never shown, never sent. */
const DEAD_KEYS = ['agent', 'model', 'fallbacks'];
/** What the form edits of an agent file: everything it holds but the dead keys. */
export function formValuesOf(own: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(own).filter(([key]) => !DEAD_KEYS.includes(key)));
}

/**
 * The form itself (Approach B): flat hairline rows, a label column of 220px beside its control (one column on a phone).
 * What most edits touch shows: name, what it is for, its tier, how hard it thinks and its instructions. The rest sits
 * behind a closed **More details**; what it holds is kept and saved whether it is open or not. It holds no file knowledge.
 */
export function AgentForm({ team, isNew, name, values, instructions, onName, onValue, onInstructions, detailsOpen = false }: { team: Team; isNew: boolean; name: string; values: Record<string, string>; instructions: string; onName(name: string): void; onValue(key: string, value: string): void; onInstructions(text: string): void; /** More details starts open (it starts closed). */ detailsOpen?: boolean }) {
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
  const tierChoice = tierChoiceOf(values, isNew ? null : team.agents.find((agent) => agent.name === name)?.tier);
  return (
    <div className="ag-form">
      <Field label="Name">
        <input type="text" value={name} disabled={!isNew} onChange={(event) => onName(event.target.value)} />
      </Field>
      <Field label="What it is for" hint="One line. Other agents read this to decide who to give work to.">
        <input type="text" value={values.description ?? ''} placeholder="For example: writes and fixes code" onChange={(event) => onValue('description', event.target.value)} />
      </Field>
      <div className="field">
        <span className="k-field-name">Tier</span>
        <SegControl<TierChoice | ''> label="Tier" full value={tierChoice} options={TIER_CHOICES} onChange={(picked) => onValue('tier', picked)} />
        <span className="hint">What each tier runs on is set once for every agent, in Global Settings under Model tiers.</span>
      </div>
      <Field label="How hard it thinks">
        <Choice label="How hard it thinks" value={values.effort} options={named(EFFORTS)} empty="Its tier's effort" free={false} onChange={(value) => onValue('effort', value)} />
      </Field>
      <div className="field">
        <span className="k-field-name">Instructions</span>
        <textarea className="instructions" rows={14} value={instructions} placeholder="How this agent should work, in plain words." aria-label="Instructions" onChange={(event) => onInstructions(event.target.value)} />
        <span className="hint">What this agent is and how it works.</span>
      </div>

      <div className="ag-more">
        <Disclosure label="More details" defaultOpen={detailsOpen}>
          <div className="ag-more-body">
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
            <Field label="May use its AI tool's own helpers" hint="Some tools can start helpers of their own. No keeps it to this team.">
              <YesNo value={values['native-subagents']} fallback={true} onChange={(value) => onValue('native-subagents', value)} />
            </Field>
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
            <div className="field">
              <span className="k-field-name">Knowledge topics it is given</span>
              {own.length || list(values.knowledge).length ? ticks('knowledge', own.map((topic) => ({ name: topic.name, label: topic.name, title: topic.title }))) : <span className="hint">This project has no knowledge topics of its own yet.</span>}
              {everyone.length ? <span className="hint">Every agent is given anyway: {everyone.map((topic) => topic.name).join(', ')}.</span> : null}
            </div>
          </div>
        </Disclosure>
      </div>
    </div>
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
export function agentSentences(team: Team, values: Record<string, string>, name?: string): string[] {
  const of = (key: string) => (values[key] ?? '').trim();
  const tier = tierChoiceOf(values, team.agents.find((agent) => agent.name === name)?.tier);
  const rounds = of('max-rounds');
  const topics = list(of('knowledge')).map((topic) => team.topics.find((known) => known.name === topic)?.title ?? topic);
  const handoffs = list(of('handoffs'));
  const effort = of('effort');
  return [
    tier ? `Runs on the ${TIER_LABEL[tier]} tier${effort ? `, thinking at ${effort}` : ''}` : effort ? `Thinks at ${effort}` : '',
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
export function AgentRead({ team, name, values, instructions }: { team: Team; name?: string; values: Record<string, string>; instructions: string }) {
  const said = agentSentences(team, values, name);
  return (
    <>
      {said.length ? <p className="agent-says">{said.join(' · ')}.</p> : null}
      <div className="agent-text">{instructions.trim() ? <Markdown text={instructions} /> : <p className="k-hint">It has no instructions of its own.</p>}</div>
    </>
  );
}

const ACCESS_TO_TEAM: Record<string, TeamAgent['access']> = { 'read-only': 'read', auto: 'auto', asks: 'ask' };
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
    effort: value('effort') || null,
    mode: existing?.mode ?? null,
    // (a placeholder shown until the real team arrives: the server's `defaultTierOf` stays the one rule)
    tier: tierWordOf(value('tier')) ?? existing?.tier ?? 'standard',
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

/**
 * Whether the real team shows a save: its tier is compared only when the form picked one, never against
 * the placeholder (with none picked, the server's `defaultTierOf` decides).
 */
export const saveShown = (trimmed: string, expected: TeamAgent | undefined, picked: TierChoice | null) => (real: Team) => {
  const actual = real.agents.find((candidate) => candidate.name === trimmed);
  if (!actual || !expected) {
    return false;
  }
  return (
    actual.effort === expected.effort &&
    actual.description === expected.description &&
    actual.icon === expected.icon &&
    actual.isDefault === expected.isDefault &&
    actual.access === expected.access &&
    actual.maxRounds === expected.maxRounds &&
    actual.nativeSubagents === expected.nativeSubagents &&
    (!picked || actual.tier === picked)
  );
};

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
        setValues(formValuesOf(answer.value.edit.own));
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
  const save = async () => {
    if (busyRef.current || !ready) {
      return;
    }
    const trimmed = name.trim();
    busyRef.current = true;
    setBusy(true);
    let ok = false;
    const expectedAgent = applySaveToTeam(team, { name: trimmed, values }).agents.find((candidate) => candidate.name === trimmed);
    const layer = bridge.layer?.('team', (current: Team) => applySaveToTeam(current, { name: trimmed, values }), saveShown(trimmed, expectedAgent, tierWordOf(values.tier)));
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
    setValues(formValuesOf(edit?.own ?? {}));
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

      {!editing && edit ? <AgentRead team={team} name={name} values={values} instructions={instructions} /> : isNew || edit ? <AgentForm team={team} isNew={isNew} name={name} values={values} instructions={instructions} onName={setName} onValue={(key, value) => setValues((old) => ({ ...old, [key]: value }))} onInstructions={setInstructions} /> : null}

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
