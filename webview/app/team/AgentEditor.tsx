import { Button, IconButton } from '../Button';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Feedback, problemOf, useFeedback } from '../feedback';
import { ActionBar, PageTitle } from '../inside';
import { About, BarActions, Chip, Panel, Select } from '../kit';
import { Markdown } from '../Markdown';
import type { AgentEdit, AgentSource, EditScope, Team, TeamAgent } from '../../../src/shared/contracts/team';
import type { Bridge } from '../bridge';
import { useWantModels } from '../views';
import { Icon } from '../ui';
import { modelName, scopeOf, SOURCE_LABEL, useTeam } from './TeamTab';

const list = (text: string | undefined) => (text ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
const SCOPE_TITLE: Record<EditScope, string> = { shared: 'In every project', project_change: 'Changes for this project only', project: 'This project only' };

/** What a project's file changes about one setting: what the shared agent has, and a way back to it. */
export interface Change {
  shared: string;
  onReset(): void;
}

/** Said under a setting this project changes, so it stands out from the ones it leaves alone. */
function ChangedLine({ change }: { change: Change }) {
  return (
    <span className="changed-line">
      <span className="k-chip k-chip-accent">Changed for this project</span>
      <span className="hint">The shared agent has: {change.shared || 'nothing set'}</span>
      <Button variant="link" onClick={(event) => {
          event.preventDefault();
          change.onReset();
        }}>
        Use the shared agent's
      </Button>
    </span>
  );
}

export function Field({ label, hint, change, children }: { label: string; hint?: string; change?: Change; children: ReactNode }) {
  return (
    <label className={`field${change ? ' changed' : ''}`}>
      <span className="k-field-name">{label}</span>
      {children}
      {change ? <ChangedLine change={change} /> : null}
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
const YES_NO = new Set(['default', 'native-subagents']);
/** What an agent may do: Relay's own three levels, the same for every AI tool. */
export const ACCESS_CHOICES = [
  { id: 'read-only', label: 'Read only: looks, runs commands and reports back; cannot change files' },
  { id: 'auto', label: 'Auto: changes files without asking' },
  { id: 'asks', label: 'Asks: each change is a card for you to allow' },
];
const shown = (key: string, value: string | undefined) => (YES_NO.has(key) && value ? (/^(true|yes|on)$/i.test(value) ? 'yes' : 'no') : (value ?? ''));

/** What a project's file changes, as a list: each setting it sets, from what to what. */
export function projectChanges(values: Record<string, string>, inherited: Record<string, string>, instructions: string): { key: string; label: string; from: string; to: string }[] {
  return [
    ...Object.keys(SETTING_LABEL)
      .filter((key) => (values[key] ?? '').trim() !== '')
      .map((key) => ({ key, label: SETTING_LABEL[key], from: shown(key, inherited[key]), to: shown(key, values[key]) })),
    ...(instructions.trim() ? [{ key: 'instructions', label: 'Instructions', from: '', to: 'extra instructions added' }] : []),
  ];
}

/** The summary at the top of a project's changes: everything it changes at a glance, each with a way to take it back. */
export function ChangeSummary({ changes, onReset, onPromote, onClear, busy = false }: { changes: ReturnType<typeof projectChanges>; onReset?(key: string): void; onPromote?(): void; onClear?(): void; busy?: boolean }) {
  if (!changes.length) {
    return (
      <div className="change-summary none">
        <Icon name="info" />
        <span>This project changes nothing about this agent yet. It works exactly like the shared agent. Change any setting below to make it different here.</span>
        {onClear ? (
          <Button variant="quiet" disabled={busy} onClick={onClear}>
            Clear project override
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div className="change-summary">
      <div className="change-summary-head">
        <Icon name="diff" />
        <b>
          This project changes {changes.length} {changes.length === 1 ? 'thing' : 'things'} about this agent
        </b>
        <span className="spacer" />
        {onPromote ? (
          <Button variant="quiet" disabled={busy} onClick={onPromote}>
            Promote to shared
          </Button>
        ) : null}
        {onClear ? (
          <Button variant="quiet" disabled={busy} onClick={onClear}>
            Clear project override
          </Button>
        ) : null}
      </div>
      {changes.map((change) => (
        <div key={change.key} className="change-row">
          <span className="change-what">{change.label}</span>
          <span className="change-values">
            {change.key === 'instructions' ? (
              change.to
            ) : change.key === 'handoffs' || change.key === 'knowledge' ? (
              <>added: {change.to}</>
            ) : (
              <>
                <s>{change.from || 'not set'}</s> → <b>{change.to}</b>
              </>
            )}
          </span>
          {onReset ? <IconButton icon="discard" label={`Take back the change to ${change.label}`} title={`Take this change back: use the shared agent's ${change.label.toLowerCase()}`} onClick={() => onReset(change.key)} /> : null}
        </div>
      ))}
    </div>
  );
}

/** A yes/no setting. Where a file underneath already decides it, "same as underneath" is the first choice. */
export function YesNo({ value, fallback, inherited, onChange }: { value: string | undefined; fallback: boolean; inherited: string | undefined; onChange(value: string): void }) {
  const layered = inherited !== undefined;
  const shown = value === undefined || value === '' ? (layered ? '' : String(fallback)) : /^(true|yes|on)$/i.test(value) ? 'true' : 'false';
  return (
    <Select
      value={shown}
      onChange={(picked) => onChange(layered || picked !== String(fallback) ? picked : '')}
      options={[...(layered ? [{ value: '', label: `Same as the shared agent (${/^(true|yes|on)$/i.test(inherited) ? 'yes' : 'no'})` }] : []), { value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }]}
    />
  );
}

/** The icons an agent can have: a fixed set, so it is a choice and not something to spell. */
export const ICONS = ['person', 'compass', 'layers', 'code', 'git-pull-request', 'beaker', 'search', 'shield', 'layout', 'file-text', 'eye', 'book', 'bug', 'checklist', 'database', 'server', 'globe', 'graph', 'lightbulb', 'paintcan', 'tools', 'rocket', 'terminal', 'telescope', 'pencil', 'megaphone', 'law', 'lock', 'cloud', 'device-mobile', 'symbol-color', 'organization', 'zap', 'heart', 'star-full', 'robot'];

const OTHER = '\u0000other';

/**
 * A choice from a known list. Where a file underneath already decides it, "same as the shared
 * agent" is the first choice; otherwise the first choice is leaving it to the tool. A value that is
 * not in the list is kept and shown, and "Something else…" opens a box to type one.
 */
export function Choice({ value, options, inherited, empty, label, free = true, onChange }: { value: string | undefined; options: { id: string; label: string }[]; inherited?: string; empty: string; label: string; free?: boolean; onChange(value: string): void }) {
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
          { value: '', label: inherited !== undefined ? `Same as the shared agent (${inherited || empty})` : empty },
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

/** The form itself, drawn from an edit and the team; it holds no file knowledge of its own. */
export function AgentForm({ edit, team, isNew, name, values, instructions, onName, onValue, onInstructions }: { edit: AgentEdit | undefined; team: Team; isNew: boolean; name: string; values: Record<string, string>; instructions: string; onName(name: string): void; onValue(key: string, value: string): void; onInstructions(text: string): void }) {
  const inherited = edit?.inherited ?? {};
  const layered = edit?.scope === 'project_change';
  const under = (key: string) => (layered ? (inherited[key] ?? '') : undefined);
  /** Set for a setting this project's file changes. */
  const changeOf = (key: string): Change | undefined => (layered && (values[key] ?? '').trim() !== '' ? { shared: shown(key, inherited[key]), onReset: () => onValue(key, '') } : undefined);
  const runner = values.agent || inherited.agent || '';
  const catalog = team.catalog[runner] ?? { models: [], efforts: [], modes: [] };
  const named = (ids: string[]) => ids.map((id) => ({ id, label: id }));
  const ticks = (key: string, all: { name: string; label: string; icon?: string; title?: string }[]) => {
    const given = new Set(list(inherited[key]));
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
            <input type="checkbox" checked={given.has(item.name) || chosen.has(item.name)} disabled={given.has(item.name)} onChange={() => toggle(item.name)} />
            {item.icon ? <Icon name={item.icon} /> : null} {item.label}
          </label>
        ))}
      </div>
    );
  };
  const everyone = team.topics.filter((topic) => topic.everyone);
  const own = team.topics.filter((topic) => !topic.everyone);
  return (
    <>
      <Panel title="Who it is" open>
        <div className="form-body">
        <Field label="Name">
          <input type="text" value={name} disabled={!isNew} onChange={(event) => onName(event.target.value)} />
        </Field>
        <Field label="What it is for" change={changeOf('description')} hint="One line. Other agents read this to decide who to give work to.">
          <input type="text" value={values.description ?? ''} placeholder={inherited.description ?? 'For example: writes and fixes code'} onChange={(event) => onValue('description', event.target.value)} />
        </Field>
        <Field label="Icon" change={changeOf('icon')}>
          <span className="field-row">
            <span className="agent-face" aria-hidden="true">
              <Icon name={values.icon || inherited.icon || 'person'} />
            </span>
            <Choice label="Icon" value={values.icon} options={named(ICONS)} inherited={under('icon')} empty="person" free={false} onChange={(value) => onValue('icon', value)} />
          </span>
        </Field>
        <Field label="New chats start with this agent" change={changeOf('default')}>
          <YesNo value={values.default} fallback={false} inherited={layered ? inherited.default : undefined} onChange={(value) => onValue('default', value)} />
        </Field>
        </div>
      </Panel>

      <Panel title="What it runs on" open>
        <div className="form-body">
        <Field label="AI tool" change={changeOf('agent')} hint="One of your subscriptions.">
          <Select
            label="AI tool"
            value={values.agent ?? ''}
            onChange={(picked) => onValue('agent', picked)}
            options={[{ value: '', label: layered ? `Same as the shared agent (${inherited.agent})` : 'Choose…' }, ...(values.agent && !team.runners.includes(values.agent) ? [{ value: values.agent, label: `${values.agent} (not set up)` }] : []), ...team.runners.map((entry) => ({ value: entry, label: entry }))]}
          />
        </Field>
        <Field label="Model" change={changeOf('model')} hint={catalog.models.length ? undefined : 'Relay has not been able to ask this tool for its models yet. See Subscriptions.'}>
          <Choice label="Model" value={values.model} options={catalog.models} inherited={under('model')} empty="The tool's own choice" onChange={(value) => onValue('model', value)} />
        </Field>
        <Field label="How hard it thinks" change={changeOf('effort')}>
          <Choice label="How hard it thinks" value={values.effort} options={named(catalog.efforts)} inherited={under('effort')} empty="The tool's own choice" onChange={(value) => onValue('effort', value)} />
        </Field>
        <div className={`field${changeOf('fallbacks') ? ' changed' : ''}`}>
          <span className="k-field-name">If its usage runs out, use instead</span>
          {changeOf('fallbacks') ? <ChangedLine change={changeOf('fallbacks') as Change} /> : null}
          <Fallbacks value={values.fallbacks ?? ''} own={runner} team={team} onChange={(value) => onValue('fallbacks', value)} />
          <span className="hint">{layered && inherited.fallbacks && !values.fallbacks ? `Same as the shared agent: ${inherited.fallbacks}. Adding one here replaces that list.` : 'Tried in this order. With none, it waits for its usage to start again.'}</span>
        </div>
        <Field label="May use its AI tool's own helpers" change={changeOf('native-subagents')} hint="Some tools can start helpers of their own. No keeps it to this team.">
          <YesNo value={values['native-subagents']} fallback={true} inherited={layered ? inherited['native-subagents'] : undefined} onChange={(value) => onValue('native-subagents', value)} />
        </Field>
        </div>
      </Panel>

      <Panel title="Its place in the team" open>
        <div className="form-body">
        <div className={`field${changeOf('handoffs') ? ' changed' : ''}`}>
          <span className="k-field-name">May give work to</span>
          {changeOf('handoffs') ? <ChangedLine change={changeOf('handoffs') as Change} /> : null}
          {ticks(
            'handoffs',
            team.agents.filter((other) => other.name !== name).map((other) => ({ name: other.name, label: other.name, icon: other.icon ?? 'person', title: other.description ?? '' })),
          )}
          <span className="hint">{layered ? 'A project can add to who the shared agent may give work to, not take away.' : 'Agents of this project only are added by themselves. Nobody ticked means it does the work itself.'}</span>
        </div>
        <Field label="Tries for a build, check and review" change={changeOf('max-rounds')} hint="How many times work it starts may be built, tested and reviewed before it stops and asks you.">
          <Choice label="Tries" value={values['max-rounds']} options={named(['1', '2', '3', '4', '5', '6', '8', '10'])} inherited={under('max-rounds')} empty="3 (the usual)" free={false} onChange={(value) => onValue('max-rounds', value)} />
        </Field>
        <Field label="What it may do" change={changeOf('access')} hint="Read only suits reviewers and researchers. Relay enforces this itself, the same way on every AI tool, and checks after every reply that a read-only agent changed nothing.">
          <Choice label="What it may do" value={values.access} options={ACCESS_CHOICES} inherited={layered ? (ACCESS_CHOICES.find((choice) => choice.id === inherited.access)?.label.split(':')[0] ?? "Relay's usual") : undefined} empty="Relay's usual (Auto, unless you set Relay to ask)" free={false} onChange={(value) => onValue('access', value)} />
        </Field>
        </div>
      </Panel>

      <Panel title="What it knows" open>
        <div className="form-body">
        <div className={`field${changeOf('knowledge') ? ' changed' : ''}`}>
          <span className="k-field-name">Knowledge topics it is given</span>
          {changeOf('knowledge') ? <ChangedLine change={changeOf('knowledge') as Change} /> : null}
          {own.length || list(values.knowledge).length ? ticks('knowledge', own.map((topic) => ({ name: topic.name, label: topic.name, title: topic.title }))) : <span className="hint">This project has no knowledge topics of its own yet.</span>}
          {everyone.length ? <span className="hint">Every agent is given anyway: {everyone.map((topic) => topic.name).join(', ')}.</span> : null}
        </div>
        </div>
      </Panel>

      <Panel title="Its instructions" open>
        <div className="form-body">
        {layered && edit?.baseInstructions ? (
          <details className="base-instructions">
            <summary>The shared agent's instructions (these come first)</summary>
            <pre>{edit.baseInstructions}</pre>
          </details>
        ) : null}
        {layered && instructions.trim() ? (
          <span className="changed-line">
            <span className="k-chip k-chip-accent">Added for this project</span>
            <span className="hint">The agent is told this after the shared instructions.</span>
          </span>
        ) : null}
        <textarea className={`instructions${layered && instructions.trim() ? ' changed' : ''}`} rows={layered ? 8 : 18} value={instructions} placeholder={layered ? 'Anything to add for this project. It is told this after the shared instructions.' : 'How this agent should work, in plain words.'} aria-label="Instructions" onChange={(event) => onInstructions(event.target.value)} />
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
 * agent is given. Every setting, the usual ones too, is in Edit. A setting this project changes says so.
 */
export function agentSentences(edit: AgentEdit | undefined, team: Team, values: Record<string, string>): string[] {
  const inherited = edit?.inherited ?? {};
  const layered = edit?.scope === 'project_change';
  // (what holds: this file's own setting, else the shared agent's underneath it)
  const of = (key: string) => (values[key] ?? '').trim() || (inherited[key] ?? '').trim();
  const here = (key: string, said: string) => (said && layered && (values[key] ?? '').trim() !== '' ? `${said} (for this project)` : said);
  // (a project adds to who the shared agent may give work to, and to what it knows: both lists hold)
  const both = (key: string) => [...new Set([...list(inherited[key]), ...list(values[key])])];
  const runner = of('agent');
  const model = of('model');
  const fallbacks = list(of('fallbacks')).map((entry) => parseFallback(entry, runner, team.runners));
  const rounds = of('max-rounds');
  const topics = both('knowledge').map((topic) => team.topics.find((known) => known.name === topic)?.title ?? topic);
  return [
    here('agent', runner ? `Runs on ${team.runners.includes(runner) ? runner : `${runner} (not set up)`}` : 'No AI tool chosen') + here('model', model ? ` · ${modelName(team.catalog, runner, model)}` : '') + here('effort', of('effort') ? `, thinking at ${of('effort')}` : ''),
    here('fallbacks', fallbacks.length ? `if its usage runs out: ${fallbacks.map((entry) => `${entry.runner} · ${entry.model ? modelName(team.catalog, entry.runner, entry.model) : "the tool's own choice"}`).join(', then ')}` : ''),
    here('default', yes(of('default'), false) ? 'starts new chats' : ''),
    here('native-subagents', yes(of('native-subagents'), true) ? "may use its AI tool's own helpers" : ''),
    here('handoffs', both('handoffs').length ? `may give work to ${both('handoffs').join(', ')}` : ''),
    here('max-rounds', rounds && rounds !== '3' ? `${rounds} tries for a build, check and review` : ''),
    here('access', ACCESS_SAID[of('access')] ?? ''),
    here('knowledge', topics.length ? `is given ${topics.join(', ')}` : ''),
  ].filter(Boolean);
}

/**
 * An agent, read (the owner, 2026-11-29): its settings as a few sentences, only what is set beyond the usual, then
 * its instructions as they read. Edit turns the page into the form, which has every setting.
 */
export function AgentRead({ edit, team, values, instructions }: { edit: AgentEdit | undefined; team: Team; values: Record<string, string>; instructions: string }) {
  const layered = edit?.scope === 'project_change';
  return (
    <>
      <p className="agent-says">{agentSentences(edit, team, values).join(' · ')}.</p>
      <div className="agent-text">
        {layered && edit?.baseInstructions ? <Markdown text={edit.baseInstructions} /> : null}
        {layered && instructions.trim() ? <Chip tone="accent">Added for this project</Chip> : null}
        {instructions.trim() ? <Markdown text={instructions} /> : <p className="k-hint">{layered ? 'This project adds nothing to these instructions.' : 'It has no instructions of its own.'}</p>}
      </div>
    </>
  );
}

/** Picks the effective scope to open an agent on unless a scope was explicitly requested. */
export function effectiveScopeFor(startScope: EditScope | undefined, source: AgentSource | null | undefined, hasProjectChange = false): EditScope {
  if (startScope) {
    return startScope;
  }
  if (source === 'project') {
    return 'project';
  }
  if (hasProjectChange || source === 'project_change') {
    return 'project_change';
  }
  return source ? scopeOf(source) : 'shared';
}

/** Merges a project-level override on top of shared settings and instructions so it can be promoted to shared. */
export function mergeOverrideIntoShared(sharedValues: Record<string, string>, sharedInstructions: string, overrideValues: Record<string, string>, overrideInstructions: string): { values: Record<string, string>; instructions: string } {
  const values: Record<string, string> = {};
  for (const key of Object.keys(SETTING_LABEL)) {
    if (key === 'handoffs' || key === 'knowledge') {
      const combined = [...new Set([...list(sharedValues[key]), ...list(overrideValues[key])])];
      if (combined.length) {
        values[key] = combined.join(', ');
      }
    } else {
      const next = (overrideValues[key] ?? '').trim() || (sharedValues[key] ?? '').trim();
      if (next) {
        values[key] = next;
      }
    }
  }
  return {
    values,
    instructions: [sharedInstructions.trim(), overrideInstructions.trim()].filter(Boolean).join('\n\n'),
  };
}

const ACCESS_TO_TEAM: Record<string, TeamAgent['access']> = { 'read-only': 'read', auto: 'auto', asks: 'ask' };
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((entry, index) => entry === b[index]);
const sortAgents = (agents: TeamAgent[]) =>
  [...agents].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || Number(b.handoffs.length > 0) - Number(a.handoffs.length > 0) || a.name.localeCompare(b.name));

function buildTeamAgent(name: string, scope: EditScope, values: Record<string, string>, inherited: Record<string, string>, existing: TeamAgent | undefined, projectExperts: readonly string[]): TeamAgent {
  const layered = scope === 'project_change';
  const effective = (key: string) => (values[key] ?? '').trim() || (layered ? (inherited[key] ?? '').trim() : '');
  const access = ACCESS_TO_TEAM[effective('access')] ?? null;
  const baseHandoffs = layered ? [...new Set([...list(inherited.handoffs), ...list(values.handoffs)])].filter((entry) => entry !== name) : list(values.handoffs).filter((entry) => entry !== name);
  const handoffs = baseHandoffs.length && projectExperts.length ? [...new Set([...baseHandoffs, ...projectExperts.filter((entry) => entry !== name)])] : baseHandoffs;
  const knowledge = layered ? [...new Set([...list(inherited.knowledge), ...list(values.knowledge)])] : list(values.knowledge);
  const source: AgentSource =
    scope === 'project'
      ? 'project'
      : scope === 'project_change'
        ? 'project_change'
        : existing?.source === 'builtin' || existing?.source === 'builtin_changed'
          ? 'builtin_changed'
          : (existing?.source && existing.source !== 'project_change' ? existing.source : 'yours');
  return {
    name,
    description: effective('description') || null,
    icon: effective('icon') || null,
    runsOn: effective('agent'),
    model: effective('model') || null,
    effort: effective('effort') || null,
    mode: existing?.mode ?? null,
    fallbacks: list(effective('fallbacks')),
    handoffs,
    knowledge,
    maxRounds: Math.max(1, Number.parseInt(effective('max-rounds'), 10) || 3),
    readOnly: access === 'read',
    access,
    isDefault: yes(effective('default'), false),
    nativeSubagents: yes(effective('native-subagents'), true),
    source,
    canReset: existing?.canReset ?? false,
    checks: existing?.checks ?? [],
  };
}

/** Applies a saved agent edit onto the cached `team` view so AgentList updates immediately. */
export function applySaveToTeam(team: Team, opts: { name: string; scope: EditScope; values: Record<string, string>; instructions?: string; edit?: AgentEdit }): Team {
  // (a shared save while a project override exists leaves the project's effective settings shadowed until cleared)
  if (opts.scope === 'shared' && opts.edit?.hasProjectChange) {
    return team;
  }
  const existing = team.agents.find((candidate) => candidate.name === opts.name);
  const inherited = opts.edit?.inherited ?? {};
  const projectExperts = team.agents.filter((candidate) => candidate.source === 'project' && candidate.name !== opts.name).map((candidate) => candidate.name);
  const updated = buildTeamAgent(opts.name, opts.scope, opts.values, inherited, existing, projectExperts);
  const agents = sortAgents(existing ? team.agents.map((candidate) => (candidate.name === opts.name ? updated : candidate)) : [...team.agents, updated]);
  return { ...team, agents };
}

/** Applies an agent removal or project-override clear onto the cached `team` view immediately. */
export function applyRemoveFromTeam(team: Team, opts: { name: string; scope: EditScope; edit?: AgentEdit }): Team {
  if (opts.scope === 'project_change') {
    const existing = team.agents.find((candidate) => candidate.name === opts.name);
    if (!existing || !opts.edit) {
      return team;
    }
    const baseValues = opts.edit.scope === 'shared' ? opts.edit.own : opts.edit.inherited;
    const projectExperts = team.agents.filter((candidate) => candidate.source === 'project' && candidate.name !== opts.name).map((candidate) => candidate.name);
    const canReset = opts.edit.scope === 'shared' ? opts.edit.canReset : existing.canReset;
    const revertedSource: AgentSource =
      opts.edit.scope === 'shared'
        ? canReset
          ? 'builtin_changed'
          : opts.edit.source && opts.edit.source !== 'project_change'
            ? opts.edit.source
            : existing.source === 'yours'
              ? 'yours'
              : 'builtin'
        : canReset
          ? 'builtin_changed'
          : existing.source === 'yours'
            ? 'yours'
            : 'builtin';
    const reverted: TeamAgent = {
      ...buildTeamAgent(opts.name, 'shared', baseValues, {}, existing, projectExperts),
      source: revertedSource,
      canReset,
    };
    return { ...team, agents: sortAgents(team.agents.map((candidate) => (candidate.name === opts.name ? reverted : candidate))) };
  }
  return { ...team, agents: team.agents.filter((candidate) => candidate.name !== opts.name) };
}

/** Banner shown on the Shared tab when a project-level override shadows shared edits. */
export function SharedOverrideBanner({ onEditOverride, onPromote, onClear, busy = false }: { onEditOverride(): void; onPromote(): void; onClear(): void; busy?: boolean }) {
  return (
    <section className="k-box k-box-tight k-box-needs" role="status">
      <div className="k-line">
        <Chip tone="needs">Project override active</Chip>
        <span>This project overrides this agent in "{SCOPE_TITLE.project_change}". Edits here are shadowed in this project.</span>
      </div>
      <div className="k-line">
        <Button variant="primary" disabled={busy} onClick={onEditOverride}>
          Edit project override
        </Button>
        <Button disabled={busy} onClick={onPromote}>
          Promote to shared
        </Button>
        <Button disabled={busy} onClick={onClear}>
          Clear project override
        </Button>
      </div>
    </section>
  );
}

/**
 * An agent's page. It opens read (see AgentRead); Edit turns the same page into the form, and Save or Cancel turn it
 * back. A new agent starts as the form. Saving writes the file; nothing else is kept.
 */
export function AgentEditor({ bridge, agentName, scope: startScope, start = 'edit', onChat }: { bridge: Bridge; agentName: string | undefined; scope: EditScope | undefined; /** How it opens: read, or as the form. */ start?: 'read' | 'edit'; /** "Chat with it", beside Edit while it is read: a chat with this agent alone. */ onChat?(name: string): void }) {
  const team = useTeam(bridge);
  // (an agent's AI tool and model are picked here: the models are read if the last reading is old)
  useWantModels(bridge);
  const [isNew, setIsNew] = useState(!agentName);
  const [editing, setEditing] = useState(start === 'edit' || !agentName);
  const [name, setName] = useState(agentName ?? '');
  const initialListed = agentName ? team?.agents.find((candidate) => candidate.name === agentName) : undefined;
  const [scope, setScope] = useState<EditScope>(() => (agentName ? effectiveScopeFor(startScope, initialListed?.source) : (startScope ?? 'shared')));
  const pickedScope = useRef(Boolean(startScope));
  const [edit, setEdit] = useState<AgentEdit | undefined>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [instructions, setInstructions] = useState('');
  const feedback = useFeedback();
  const [confirm, setConfirm] = useState<'reset' | 'remove' | undefined>();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (isNew || pickedScope.current || !team) {
      return;
    }
    const listed = team.agents.find((candidate) => candidate.name === name);
    if (listed) {
      const next = effectiveScopeFor(undefined, listed.source);
      if (next !== scope) {
        setEdit(undefined);
        setValues({});
        setInstructions('');
        setScope(next);
      }
    }
  }, [isNew, team, name, scope]);

  useEffect(() => {
    if (isNew) {
      return;
    }
    let current = true;
    void bridge.host('host.team.read', { name, scope }).then((answer) => {
      if (!current) {
        return;
      }
      if (answer.ok && answer.value.edit) {
        const nextEdit = answer.value.edit;
        if (!pickedScope.current) {
          pickedScope.current = true;
          const nextScope = effectiveScopeFor(undefined, nextEdit.source, nextEdit.hasProjectChange);
          if (nextScope !== scope) {
            setEdit(undefined);
            setValues({});
            setInstructions('');
            setScope(nextScope);
            return;
          }
        }
        setEdit(nextEdit);
        setValues(nextEdit.own);
        setInstructions(nextEdit.instructions);
      } else {
        setEdit(undefined);
        feedback.fail((answer.ok && answer.value.problem) || 'This agent could not be read.');
      }
    });
    return () => {
      current = false;
    };
    // (the name is fixed once the agent exists)
  }, [bridge, isNew, scope, version]);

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
  const scopeReady = isNew || (!!edit && edit.scope === scope);
  const saveShown = (trimmed: string, savedScope: EditScope, expected: TeamAgent | undefined) => (real: Team) => {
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
      sameList(actual.fallbacks, expected.fallbacks) &&
      (savedScope !== 'project_change' || actual.source === 'project_change')
    );
  };
  const save = async () => {
    if (busyRef.current || !scopeReady) {
      return;
    }
    const trimmed = name.trim();
    pickedScope.current = true;
    busyRef.current = true;
    setBusy(true);
    let ok = false;
    const shouldLayer = !(scope === 'shared' && edit?.hasProjectChange);
    const expectedAgent = shouldLayer ? applySaveToTeam(team, { name: trimmed, scope, values, instructions, edit }).agents.find((candidate) => candidate.name === trimmed) : undefined;
    const layer = shouldLayer ? bridge.layer?.('team', (current: Team) => applySaveToTeam(current, { name: trimmed, scope, values, instructions, edit }), saveShown(trimmed, scope, expectedAgent)) : undefined;
    try {
      const answer = await bridge.host('host.team.save', { name: trimmed, scope, values, instructions, isNew });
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
  const go = (next: EditScope) => {
    if (busyRef.current) {
      return;
    }
    pickedScope.current = true;
    feedback.clear();
    setConfirm(undefined);
    if (next !== scope) {
      setEdit(undefined);
      setValues({});
      setInstructions('');
      setScope(next);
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
  const changes = scope === 'project_change' && edit ? projectChanges(values, edit.inherited, instructions) : [];
  // (what is on screen differs from what the file holds)
  const changed = !!edit && (instructions !== edit.instructions || Object.keys(SETTING_LABEL).some((key) => (values[key] ?? '') !== (edit.own[key] ?? '')));
  const removable = !isNew && edit?.exists && (scope !== 'shared' || edit.source === 'yours');
  // (what it is for, as it holds: this file's own, else the shared agent's)
  const of = (key: string) => (values[key] ?? '').trim() || (edit?.inherited[key] ?? '').trim();

  const clearProjectOverride = async () => {
    if (busyRef.current || isNew || !edit || edit.scope !== scope) {
      return;
    }
    const trimmed = name.trim();
    pickedScope.current = true;
    busyRef.current = true;
    setBusy(true);
    let ok = false;
    const layer = bridge.layer?.(
      'team',
      (current: Team) => applyRemoveFromTeam(current, { name: trimmed, scope: 'project_change', edit }),
      (real: Team) => real.agents.find((candidate) => candidate.name === trimmed)?.source !== 'project_change',
    );
    try {
      const answer = await bridge.host('host.team.remove', { name: trimmed, scope: 'project_change' });
      ok = said(answer, "This project's override was cleared.");
      if (ok) {
        setEdit(undefined);
        setValues({});
        setInstructions('');
        setScope('shared');
        setEditing(false);
        setVersion((n) => n + 1);
      }
    } catch {
      feedback.fail('Relay could not do that.');
    } finally {
      layer?.settle(ok);
      busyRef.current = false;
      setBusy(false);
    }
  };

  const promoteToShared = async () => {
    if (busyRef.current || isNew || !edit || edit.scope !== scope) {
      return;
    }
    const trimmed = name.trim();
    pickedScope.current = true;
    busyRef.current = true;
    setBusy(true);
    let ok = false;
    let layer: { settle(kept: boolean): void } | undefined;
    try {
      let sharedValues = edit.inherited;
      let sharedInstructions = edit.baseInstructions;
      let overrideValues = values;
      let overrideInstructions = instructions;
      if (scope === 'shared') {
        const over = await bridge.host('host.team.read', { name: trimmed, scope: 'project_change' });
        const readProblem = problemOf(over, "Relay could not read this project's changes.");
        if (!over.ok || !over.value.edit || readProblem) {
          feedback.fail(readProblem || "Relay could not read this project's changes.");
          return;
        }
        sharedValues = values;
        sharedInstructions = instructions;
        overrideValues = over.value.edit.own;
        overrideInstructions = over.value.edit.instructions;
      }
      const merged = mergeOverrideIntoShared(sharedValues, sharedInstructions, overrideValues, overrideInstructions);
      const sharedEdit = { ...edit, scope: 'shared' as const, hasProjectChange: false };
      const expectedAgent = applySaveToTeam(team, { name: trimmed, scope: 'shared', values: merged.values, instructions: merged.instructions, edit: sharedEdit }).agents.find((candidate) => candidate.name === trimmed);
      layer = bridge.layer?.(
        'team',
        (current: Team) => applySaveToTeam(current, { name: trimmed, scope: 'shared', values: merged.values, instructions: merged.instructions, edit: sharedEdit }),
        (real: Team) => {
          const actual = real.agents.find((candidate) => candidate.name === trimmed);
          return !!actual && actual.source !== 'project_change' && saveShown(trimmed, 'shared', expectedAgent)(real);
        },
      );
      const saved = await bridge.host('host.team.save', { name: trimmed, scope: 'shared', values: merged.values, instructions: merged.instructions, isNew: false });
      const saveProblem = problemOf(saved, 'Relay could not save the shared agent.');
      if (saveProblem) {
        feedback.fail(saveProblem);
        return;
      }
      if (edit.hasProjectChange) {
        const removed = await bridge.host('host.team.remove', { name: trimmed, scope: 'project_change' });
        const removeProblem = problemOf(removed, "Relay could not clear this project's override.");
        if (removeProblem) {
          feedback.fail(removeProblem);
          setVersion((n) => n + 1);
          return;
        }
      }
      ok = true;
      setConfirm(undefined);
      feedback.done('Promoted to shared for every project.');
      setEdit(undefined);
      setValues({});
      setInstructions('');
      setScope('shared');
      setEditing(false);
      setVersion((n) => n + 1);
    } catch {
      feedback.fail('Relay could not do that.');
    } finally {
      layer?.settle(ok);
      busyRef.current = false;
      setBusy(false);
    }
  };

  const reset = async () => {
    if (busyRef.current || isNew || !edit || edit.scope !== scope) {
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
    if (busyRef.current || isNew || !edit || edit.scope !== scope) {
      return;
    }
    const trimmed = name.trim();
    busyRef.current = true;
    setBusy(true);
    let ok = false;
    const layer = bridge.layer?.(
      'team',
      (current: Team) => applyRemoveFromTeam(current, { name: trimmed, scope, edit }),
      scope === 'project_change'
        ? (real: Team) => real.agents.find((candidate) => candidate.name === trimmed)?.source !== 'project_change'
        : (real: Team) => !real.agents.some((candidate) => candidate.name === trimmed),
    );
    try {
      const answer = await bridge.host('host.team.remove', { name: trimmed, scope });
      ok = said(answer, scope === 'project_change' ? "This project's changes were removed." : `${name} was deleted.`);
      if (ok) {
        if (scope === 'project_change') {
          pickedScope.current = true;
          setEdit(undefined);
          setValues({});
          setInstructions('');
          setScope('shared');
          setEditing(false);
          setVersion((n) => n + 1);
        } else {
          setEdit(undefined);
        }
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
      {!isNew && of('description') ? <About>{of('description')}</About> : null}
      {isNew ? (
        <label className="k-field k-field-inline">
          <span className="k-field-name">Where it lives</span>
          <Select label="Where it lives" value={scope} onChange={(picked) => setScope(picked as EditScope)} options={[{ value: 'shared', label: 'In every project' }, ...(team.hasProject ? [{ value: 'project', label: 'This project only' }] : [])]} />
        </label>
      ) : scope !== 'project' ? (
        <div className="k-tabs" role="tablist" aria-label="Which file you are changing">
          <button type="button" role="tab" aria-selected={scope === 'shared'} className="k-tab" onClick={() => go('shared')}>
            {SCOPE_TITLE.shared}
          </button>
          {team.hasProject ? (
            <button type="button" role="tab" aria-selected={scope === 'project_change'} className="k-tab" onClick={() => go('project_change')}>
              {SCOPE_TITLE.project_change}
              {scope === 'project_change' && edit ? changes.length ? <span className="k-tab-n">{changes.length}</span> : null : edit?.hasProjectChange ? <span className="k-tab-n">on</span> : null}
            </button>
          ) : null}
        </div>
      ) : null}
      {/* (what cannot be undone is asked once, here, before it is done) */}
      {confirm ? (
        <section className="k-box k-box-tight k-box-bad">
          <p>{confirm === 'reset' ? `This throws away your changes to ${name}.` : scope === 'project_change' ? `This removes this project's changes to ${name}.` : `This deletes ${name}.`}</p>
          <div className="k-line">
            <Button variant="danger" disabled={busy} onClick={() => void (confirm === 'reset' ? reset() : remove())}>
              {confirm === 'reset' ? 'Yes, reset' : `Yes, ${scope === 'project_change' ? 'remove them' : 'delete it'}`}
            </Button>
            <Button disabled={busy} onClick={() => setConfirm(undefined)}>
              {confirm === 'reset' ? 'Keep my changes' : 'Cancel'}
            </Button>
          </div>
        </section>
      ) : null}
      {scope === 'project_change' && edit && edit.scope === 'project_change' && (editing || edit.hasProjectChange || changes.length > 0) ? (
        <ChangeSummary
          changes={changes}
          busy={busy}
          onReset={editing ? (key) => (key === 'instructions' ? setInstructions('') : setValues((old) => ({ ...old, [key]: '' }))) : undefined}
          onPromote={edit.hasProjectChange || changes.length > 0 ? () => void promoteToShared() : undefined}
          onClear={edit.hasProjectChange ? () => void clearProjectOverride() : undefined}
        />
      ) : null}
      {scope === 'project_change' && edit && changed && editing ? <p className="hint">Not saved yet. Press Save to keep these changes.</p> : null}
      {scope === 'shared' && edit?.scope === 'shared' && edit.hasProjectChange ? <SharedOverrideBanner busy={busy} onEditOverride={() => go('project_change')} onPromote={() => void promoteToShared()} onClear={() => void clearProjectOverride()} /> : null}
      <Feedback said={feedback.said} />

      {!editing && edit ? <AgentRead edit={edit} team={team} values={values} instructions={instructions} /> : isNew || edit ? <AgentForm edit={edit} team={team} isNew={isNew} name={name} values={values} instructions={instructions} onName={setName} onValue={(key, value) => setValues((old) => ({ ...old, [key]: value }))} onInstructions={setInstructions} /> : null}

      <ActionBar>
        <BarActions
          actions={
            editing
              ? [
                  !isNew && edit?.exists ? { label: 'Edit the file', icon: 'edit', rare: true, run: () => void bridge.host('host.team.openFile', { name, scope }) } : null,
                  // (back to reading, with nothing kept; a new agent has nothing to go back to)
                  !isNew && edit ? { label: 'Cancel', run: cancel } : null,
                  { label: 'Save', primary: true, disabled: busy || !name.trim() || !scopeReady, run: () => void save() },
                  edit?.canReset && scope === 'shared' ? { label: 'Reset to default', rare: true, disabled: busy, run: () => setConfirm('reset') } : null,
                  removable ? { label: scope === 'project_change' ? "Remove this project's changes" : 'Delete this agent', danger: true, disabled: busy, run: () => setConfirm('remove') } : null,
                ]
              : [
                  onChat ? { label: 'Chat with it', icon: 'comment', title: `Starts a chat with ${name} alone. It is kept under Earlier chats.`, run: () => onChat(name) } : null,
                  {
                    label: 'Edit this agent',
                    primary: true,
                    disabled: !scopeReady,
                    run: () => {
                      pickedScope.current = true;
                      setEditing(true);
                    },
                  },
                ]
          }
        />
      </ActionBar>
    </div>
  );
}
