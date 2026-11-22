import { Button, IconButton } from '../Button';
import { useEffect, useState, type ReactNode } from 'react';
import { Feedback, useFeedback } from '../feedback';
import { ActionBar, PageTitle } from '../inside';
import { About, BarActions, Facts, Panel } from '../kit';
import { Markdown } from '../Markdown';
import type { AgentEdit, EditScope, Team } from '../../../src/shared/contracts/team';
import type { Bridge } from '../bridge';
import { Icon } from '../ui';
import { SOURCE_LABEL, useTeam } from './TeamTab';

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
export function ChangeSummary({ changes, onReset }: { changes: ReturnType<typeof projectChanges>; onReset(key: string): void }) {
  if (!changes.length) {
    return (
      <div className="change-summary none">
        <Icon name="info" />
        <span>This project changes nothing about this agent yet. It works exactly like the shared agent. Change any setting below to make it different here.</span>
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
          <IconButton icon="discard" label={`Take back the change to ${change.label}`} title={`Take this change back: use the shared agent's ${change.label.toLowerCase()}`} onClick={() => onReset(change.key)} />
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
    <select value={shown} onChange={(event) => onChange(layered || event.target.value !== String(fallback) ? event.target.value : '')}>
      {layered ? <option value="">Same as the shared agent ({/^(true|yes|on)$/i.test(inherited) ? 'yes' : 'no'})</option> : null}
      <option value="true">Yes</option>
      <option value="false">No</option>
    </select>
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
      <select
        aria-label={label}
        value={typing ? OTHER : (match?.id ?? current)}
        onChange={(event) => {
          setTyping(event.target.value === OTHER);
          if (event.target.value !== OTHER) {
            onChange(event.target.value);
          }
        }}
      >
        <option value="">{inherited !== undefined ? `Same as the shared agent (${inherited || empty})` : empty}</option>
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
        {!known ? <option value={current}>{current}</option> : null}
        {free ? <option value={OTHER}>Something else…</option> : null}
      </select>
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
          <select aria-label={`Fallback ${index + 1}: AI tool`} value={row.runner} onChange={(event) => set(index, { runner: event.target.value, model: '' })}>
            {!team.runners.includes(row.runner) ? <option value={row.runner}>{row.runner} (not set up)</option> : null}
            {team.runners.map((runner) => (
              <option key={runner} value={runner}>
                {runner}
              </option>
            ))}
          </select>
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
          <select value={values.agent ?? ''} onChange={(event) => onValue('agent', event.target.value)}>
            {layered ? <option value="">Same as the shared agent ({inherited.agent})</option> : <option value="">Choose…</option>}
            {values.agent && !team.runners.includes(values.agent) ? <option value={values.agent}>{values.agent} (not set up)</option> : null}
            {team.runners.map((entry) => (
              <option key={entry} value={entry}>
                {entry}
              </option>
            ))}
          </select>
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

/**
 * An agent, read: the same five panels as the form, in the same order, with what each setting is and nothing to
 * change. It is what the agent's page shows until Edit is pressed; Edit turns the same page into the form.
 */
export function AgentRead({ edit, team, name, values, instructions }: { edit: AgentEdit | undefined; team: Team; name: string; values: Record<string, string>; instructions: string }) {
  const inherited = edit?.inherited ?? {};
  const layered = edit?.scope === 'project_change';
  // (what holds: this file's own setting, else the shared agent's underneath it)
  const of = (key: string) => (values[key] ?? '').trim() || (inherited[key] ?? '').trim();
  const changed = (key: string) => layered && (values[key] ?? '').trim() !== '';
  // A setting's name, marked where this project changes it
  const row = (key: string, label: string, value: ReactNode): [string, ReactNode] => [
    label,
    changed(key) ? (
      <>
        {value} <span className="k-chip k-chip-accent">Changed for this project</span>
      </>
    ) : (
      value
    ),
  ];
  const quiet = (text: string) => <span className="k-hint">{text}</span>;
  const runner = of('agent');
  const catalog = team.catalog[runner] ?? { models: [], efforts: [], modes: [] };
  const model = of('model');
  const fallbacks = list(of('fallbacks')).map((entry) => parseFallback(entry, runner, team.runners));
  // (a project adds to who the shared agent may give work to, and to what it knows: both lists hold)
  const both = (key: string) => [...new Set([...list(inherited[key]), ...list(values[key])])];
  const everyone = team.topics.filter((topic) => topic.everyone).map((topic) => topic.name);
  const access = ACCESS_CHOICES.find((choice) => choice.id === of('access'))?.label;
  return (
    <>
      <Panel title="Who it is" open>
        <div className="form-body">
          <Facts
            rows={[
              ['Name', name],
              row('description', 'What it is for', of('description') || quiet('Not said')),
              row('icon', 'Icon', <><Icon name={of('icon') || 'person'} /> {of('icon') || 'person'}</>),
              row('default', 'New chats start with this agent', yes(of('default'), false) ? 'Yes' : 'No'),
            ]}
          />
        </div>
      </Panel>
      <Panel title="What it runs on" open>
        <div className="form-body">
          <Facts
            rows={[
              row('agent', 'AI tool', runner ? (team.runners.includes(runner) ? runner : `${runner} (not set up)`) : quiet('Not chosen')),
              row('model', 'Model', model ? (catalog.models.find((option) => option.id === model || option.label === model)?.label ?? model) : quiet("The tool's own choice")),
              row('effort', 'How hard it thinks', of('effort') || quiet("The tool's own choice")),
              row(
                'fallbacks',
                'If its usage runs out, use instead',
                fallbacks.length ? (
                  <ol className="agent-read-list">
                    {fallbacks.map((entry, index) => (
                      <li key={index}>
                        {entry.runner} · {entry.model || "the tool's own choice"}
                      </li>
                    ))}
                  </ol>
                ) : (
                  quiet('Nothing: it waits for its usage to start again')
                ),
              ),
              row('native-subagents', "May use its AI tool's own helpers", yes(of('native-subagents'), true) ? 'Yes' : 'No'),
            ]}
          />
        </div>
      </Panel>
      <Panel title="Its place in the team" open>
        <div className="form-body">
          <Facts
            rows={[
              row('handoffs', 'May give work to', both('handoffs').length ? both('handoffs').join(', ') : quiet('Nobody: it does the work itself')),
              row('max-rounds', 'Tries for a build, check and review', of('max-rounds') || quiet('3 (the usual)')),
              row('access', 'What it may do', access ?? quiet("Relay's usual: as its own setting says")),
            ]}
          />
        </div>
      </Panel>
      <Panel title="What it knows" open>
        <div className="form-body">
          <Facts
            rows={[
              row('knowledge', 'Knowledge topics it is given', both('knowledge').length ? both('knowledge').join(', ') : quiet('None of its own')),
              ['Every agent is given', everyone.length ? everyone.join(', ') : quiet('Nothing')],
            ]}
          />
        </div>
      </Panel>
      <Panel title="Its instructions" open>
        <div className="form-body">
          {layered && edit?.baseInstructions ? (
            <details className="base-instructions">
              <summary>The shared agent's instructions (these come first)</summary>
              <Markdown text={edit.baseInstructions} />
            </details>
          ) : null}
          {layered && instructions.trim() ? <span className="k-chip k-chip-accent">Added for this project</span> : null}
          {instructions.trim() ? <Markdown text={instructions} /> : <p className="k-hint">{layered ? 'This project adds nothing to the shared instructions.' : 'It has no instructions of its own.'}</p>}
        </div>
      </Panel>
    </>
  );
}

/**
 * An agent's page. It opens read (see AgentRead); Edit turns the same page into the form, and Save or Cancel turn it
 * back. A new agent starts as the form. Saving writes the file; nothing else is kept.
 */
export function AgentEditor({ bridge, agentName, scope: startScope, start = 'edit', onMap }: { bridge: Bridge; agentName: string | undefined; scope: EditScope | undefined; /** How it opens: read, or as the form. */ start?: 'read' | 'edit'; /** Shows it on the team map. */ onMap?(): void }) {
  const team = useTeam(bridge);
  const [isNew, setIsNew] = useState(!agentName);
  const [editing, setEditing] = useState(start === 'edit' || !agentName);
  const [name, setName] = useState(agentName ?? '');
  const [scope, setScope] = useState<EditScope>(startScope ?? 'shared');
  const [edit, setEdit] = useState<AgentEdit | undefined>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [instructions, setInstructions] = useState('');
  const feedback = useFeedback();
  const [confirm, setConfirm] = useState<'reset' | 'remove' | undefined>();
  const [version, setVersion] = useState(0);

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
  }, [bridge, isNew, scope, version]);

  if (!team) {
    return <p className="empty">Loading…</p>;
  }
  const said = (answer: Parameters<typeof feedback.tell>[0], done: string) => {
    setConfirm(undefined);
    return feedback.tell(answer, done, 'Relay could not do that.');
  };
  const save = async () => {
    const answer = await bridge.host('host.team.save', { name: name.trim(), scope, values, instructions, isNew });
    if (said(answer, 'Saved. New chats use it; chats that are already open keep what they started with.')) {
      setName(name.trim());
      setIsNew(false);
      setVersion((n) => n + 1);
      // (saved: it is read again, as it now is)
      setEditing(false);
    }
  };
  const go = (next: EditScope) => {
    feedback.clear();
    setConfirm(undefined);
    setScope(next);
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

  const reset = () => void bridge.host('host.team.reset', { name }).then((answer) => said(answer, `${name} is back to its default.`) && setVersion((n) => n + 1));
  const remove = () =>
    void bridge.host('host.team.remove', { name, scope }).then((answer) => {
      if (said(answer, scope === 'project_change' ? "This project's changes were removed." : `${name} was deleted. You can close this tab.`)) {
        if (scope === 'project_change') {
          setVersion((n) => n + 1);
        } else {
          setEdit(undefined);
        }
      }
    });

  return (
    <div className="agent-editor">
      {/* (its name is in the page bar; where it comes from and which file is being changed open the page) */}
      <PageTitle>{isNew ? 'New agent' : name}</PageTitle>
      {!isNew && edit?.source ? <About chip={<span className="k-chip k-chip-lg k-chip-accent">{SOURCE_LABEL[edit.source]}</span>} /> : null}
      {isNew ? (
        <label className="k-field k-field-inline">
          <span className="k-field-name">Where it lives</span>
          <select className="k-input" value={scope} onChange={(event) => setScope(event.target.value as EditScope)}>
            <option value="shared">In every project</option>
            {team.hasProject ? <option value="project">This project only</option> : null}
          </select>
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
            <Button variant="danger" onClick={() => (confirm === 'reset' ? reset() : remove())}>
              {confirm === 'reset' ? 'Yes, reset' : `Yes, ${scope === 'project_change' ? 'remove them' : 'delete it'}`}
            </Button>
            <Button onClick={() => setConfirm(undefined)}>{confirm === 'reset' ? 'Keep my changes' : 'Cancel'}</Button>
          </div>
        </section>
      ) : null}
      {scope === 'project_change' && edit && editing ? <ChangeSummary changes={changes} onReset={(key) => (key === 'instructions' ? setInstructions('') : setValues((old) => ({ ...old, [key]: '' })))} /> : null}
      {scope === 'project_change' && edit && changed && editing ? <p className="hint">Not saved yet. Press Save to keep these changes.</p> : null}
      {scope === 'shared' && edit?.hasProjectChange ? <p className="hint">This project also changes this agent. See "{SCOPE_TITLE.project_change}".</p> : null}
      <Feedback said={feedback.said} />

      {!editing && edit ? <AgentRead edit={edit} team={team} name={name} values={values} instructions={instructions} /> : isNew || edit ? <AgentForm edit={edit} team={team} isNew={isNew} name={name} values={values} instructions={instructions} onName={setName} onValue={(key, value) => setValues((old) => ({ ...old, [key]: value }))} onInstructions={setInstructions} /> : null}

      <ActionBar>
        <BarActions
          actions={
            editing
              ? [
                  !isNew && edit?.exists ? { label: 'Edit the file', icon: 'edit', rare: true, run: () => void bridge.host('host.team.openFile', { name, scope }) } : null,
                  // (back to reading, with nothing kept; a new agent has nothing to go back to)
                  !isNew && edit ? { label: 'Cancel', run: cancel } : null,
                  { label: 'Save', primary: true, disabled: !name.trim() || (!isNew && !edit), run: () => void save() },
                  edit?.canReset && scope === 'shared' ? { label: 'Reset to default', rare: true, run: () => setConfirm('reset') } : null,
                  removable ? { label: scope === 'project_change' ? "Remove this project's changes" : 'Delete this agent', danger: true, run: () => setConfirm('remove') } : null,
                ]
              : [onMap ? { label: 'Show on the team map', run: onMap } : null, { label: 'Edit this agent', primary: true, disabled: !edit, run: () => setEditing(true) }]
          }
        />
      </ActionBar>
    </div>
  );
}
