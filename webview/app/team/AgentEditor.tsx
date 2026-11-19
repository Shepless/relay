import { useEffect, useState, type ReactNode } from 'react';
import type { AgentEdit, EditScope, Team } from '../../../src/shared/contracts/team';
import type { Bridge } from '../bridge';
import { Icon } from '../ui';
import { SOURCE_LABEL, useTeam } from './TeamTab';

const list = (text: string | undefined) => (text ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
const SCOPE_TITLE: Record<EditScope, string> = { shared: 'In every project', project_change: 'Changes for this project only', project: 'This project only' };

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint ? <span className="hint">{hint}</span> : null}
    </label>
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

/** The form itself, drawn from an edit and the team; it holds no file knowledge of its own. */
export function AgentForm({ edit, team, isNew, name, values, instructions, onName, onValue, onInstructions }: { edit: AgentEdit | undefined; team: Team; isNew: boolean; name: string; values: Record<string, string>; instructions: string; onName(name: string): void; onValue(key: string, value: string): void; onInstructions(text: string): void }) {
  const inherited = edit?.inherited ?? {};
  const layered = edit?.scope === 'project_change';
  const text = (key: string, placeholder: string) => <input type="text" value={values[key] ?? ''} placeholder={inherited[key] ?? placeholder} onChange={(event) => onValue(key, event.target.value)} />;
  const given = new Set(list(inherited.handoffs));
  const chosen = new Set(list(values.handoffs));
  const toggle = (other: string) => {
    const next = new Set(chosen);
    if (!next.delete(other)) {
      next.add(other);
    }
    onValue('handoffs', [...next].join(', '));
  };
  return (
    <>
      <section className="form-section">
        <h2>Who it is</h2>
        <Field label="Name">
          <input type="text" value={name} disabled={!isNew} onChange={(event) => onName(event.target.value)} />
        </Field>
        <Field label="What it is for" hint="One line. Other agents read this to decide who to give work to.">
          {text('description', 'For example: writes and fixes code')}
        </Field>
        <Field label="Icon" hint="The name of a VS Code icon, such as code, eye or compass.">
          <span className="field-row">
            <Icon name={values.icon || inherited.icon || 'person'} />
            {text('icon', 'person')}
          </span>
        </Field>
        <Field label="New chats start with this agent">
          <YesNo value={values.default} fallback={false} inherited={layered ? inherited.default : undefined} onChange={(value) => onValue('default', value)} />
        </Field>
      </section>

      <section className="form-section">
        <h2>What it runs on</h2>
        <Field label="AI tool">
          <select value={values.agent ?? ''} onChange={(event) => onValue('agent', event.target.value)}>
            {layered ? <option value="">Same as the shared agent ({inherited.agent})</option> : <option value="">Choose…</option>}
            {team.runners.map((runner) => (
              <option key={runner} value={runner}>
                {runner}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Model" hint="As the AI tool names it. Leave empty for the tool's own choice.">
          {text('model', "the tool's own choice")}
        </Field>
        <Field label="How hard it thinks" hint="The tool's effort setting, such as low, medium or high.">
          {text('effort', "the tool's own choice")}
        </Field>
        <Field label="Mode" hint="The tool's own mode, such as auto or plan.">
          {text('mode', 'auto, when the tool offers it')}
        </Field>
        <Field label="If its usage runs out, use instead" hint="In order, separated by commas. A model on the same tool, or Tool/model for another tool: Antigravity/gemini-4-argon.">
          {text('fallbacks', 'nothing: it waits')}
        </Field>
        <Field label="May use its AI tool's own helpers" hint="Some tools can start helpers of their own. No keeps it to this team.">
          <YesNo value={values['native-subagents']} fallback={true} inherited={layered ? inherited['native-subagents'] : undefined} onChange={(value) => onValue('native-subagents', value)} />
        </Field>
      </section>

      <section className="form-section">
        <h2>Its place in the team</h2>
        <div className="field">
          <span className="field-label">May give work to</span>
          <div className="checks">
            {team.agents
              .filter((other) => other.name !== name)
              .map((other) => (
                <label key={other.name} className="check" title={other.description ?? ''}>
                  <input type="checkbox" checked={given.has(other.name) || chosen.has(other.name)} disabled={given.has(other.name)} onChange={() => toggle(other.name)} />
                  <Icon name={other.icon ?? 'person'} /> {other.name}
                </label>
              ))}
          </div>
          <span className="hint">{layered ? 'A project can add to who the shared agent may give work to, not take away.' : "Agents of this project only are added by themselves. Nobody ticked means it does the work itself."}</span>
        </div>
        <Field label="Follow-ups to the same agent in one go" hint="How many times it may send work back to one agent before it has to stop and report. Also how many tries a build, check and review gets.">
          {text('max-rounds', '3')}
        </Field>
        <Field label="Can look, cannot change" hint="For reviewers and researchers. Relay checks after every reply that nothing was changed.">
          <YesNo value={values['read-only']} fallback={false} inherited={layered ? inherited['read-only'] : undefined} onChange={(value) => onValue('read-only', value)} />
        </Field>
      </section>

      <section className="form-section">
        <h2>What it knows</h2>
        <Field label="Knowledge topics it is given" hint={layered ? 'Added to the shared agent\'s topics. Names of folders in .relay/knowledge, separated by commas.' : 'Names of folders in .relay/knowledge, separated by commas. Topics for everyone are given anyway.'}>
          {text('knowledge', 'none of its own')}
        </Field>
      </section>

      <section className="form-section">
        <h2>Its instructions</h2>
        {layered && edit?.baseInstructions ? (
          <details className="base-instructions">
            <summary>The shared agent's instructions (these come first)</summary>
            <pre>{edit.baseInstructions}</pre>
          </details>
        ) : null}
        <textarea className="instructions" rows={18} value={instructions} placeholder={layered ? 'Anything to add for this project. It is told this after the shared instructions.' : 'How this agent should work, in plain words.'} aria-label="Instructions" onChange={(event) => onInstructions(event.target.value)} />
      </section>
    </>
  );
}

/** The agent editor: one agent's file in one place, as a form. Saving writes the file; nothing else is kept. */
export function AgentEditor({ bridge, agentName, scope: startScope }: { bridge: Bridge; agentName: string | undefined; scope: EditScope | undefined }) {
  const team = useTeam(bridge);
  const [isNew, setIsNew] = useState(!agentName);
  const [name, setName] = useState(agentName ?? '');
  const [scope, setScope] = useState<EditScope>(startScope ?? 'shared');
  const [edit, setEdit] = useState<AgentEdit | undefined>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [instructions, setInstructions] = useState('');
  const [note, setNote] = useState<{ text: string; bad: boolean } | undefined>();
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
        setNote({ text: (answer.ok && answer.value.problem) || 'This agent could not be read.', bad: true });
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
  const said = (answer: { ok: boolean; value?: { problem: string | null } }, done: string) => {
    const problem = answer.ok ? answer.value?.problem : 'Relay could not do that.';
    setNote(problem ? { text: problem, bad: true } : { text: done, bad: false });
    setConfirm(undefined);
    return !problem;
  };
  const save = async () => {
    const answer = await bridge.host('host.team.save', { name: name.trim(), scope, values, instructions, isNew });
    if (said(answer, 'Saved. New chats use it; chats that are already open keep what they started with.')) {
      setName(name.trim());
      setIsNew(false);
      setVersion((n) => n + 1);
    }
  };
  const go = (next: EditScope) => {
    setNote(undefined);
    setConfirm(undefined);
    setScope(next);
  };
  const removable = !isNew && edit?.exists && (scope !== 'shared' || edit.source === 'yours');

  return (
    <div className="agent-editor">
      <header className="run-head">
        <h1>{isNew ? 'New agent' : name}</h1>
        {!isNew && edit?.source ? <span className={`agent-source source-${edit.source}`}>{SOURCE_LABEL[edit.source]}</span> : null}
      </header>
      {isNew ? (
        <div className="scope-bar">
          <span>Where it lives:</span>
          <select value={scope} onChange={(event) => setScope(event.target.value as EditScope)}>
            <option value="shared">In every project</option>
            {team.hasProject ? <option value="project">This project only</option> : null}
          </select>
        </div>
      ) : scope !== 'project' ? (
        <div className="scope-bar" role="tablist" aria-label="Which file you are changing">
          <button type="button" role="tab" aria-selected={scope === 'shared'} className={`ck-tab${scope === 'shared' ? ' active' : ''}`} onClick={() => go('shared')}>
            {SCOPE_TITLE.shared}
          </button>
          {team.hasProject ? (
            <button type="button" role="tab" aria-selected={scope === 'project_change'} className={`ck-tab${scope === 'project_change' ? ' active' : ''}`} onClick={() => go('project_change')}>
              {SCOPE_TITLE.project_change}
              {edit?.hasProjectChange ? <span className="ck-badge">on</span> : null}
            </button>
          ) : null}
        </div>
      ) : null}
      {scope === 'project_change' ? <p className="hint">Only what you fill in here changes; everything left empty stays as the shared agent has it. The shared agent itself is not touched.</p> : null}
      {scope === 'shared' && edit?.hasProjectChange ? <p className="hint">This project also changes this agent. See "{SCOPE_TITLE.project_change}".</p> : null}
      {note ? (
        <div className={note.bad ? 'problem' : 'saved'} role="status">
          {note.text}
        </div>
      ) : null}

      {isNew || edit ? <AgentForm edit={edit} team={team} isNew={isNew} name={name} values={values} instructions={instructions} onName={setName} onValue={(key, value) => setValues((old) => ({ ...old, [key]: value }))} onInstructions={setInstructions} /> : null}

      <footer className="editor-actions">
        <button type="button" className="btn primary" disabled={!name.trim() || (!isNew && !edit)} onClick={() => void save()}>
          Save
        </button>
        {!isNew && edit?.exists ? (
          <button type="button" className="btn" onClick={() => void bridge.host('host.team.openFile', { name, scope })}>
            <Icon name="go-to-file" /> Open the file
          </button>
        ) : null}
        <span className="spacer" />
        {edit?.canReset && scope === 'shared' ? (
          confirm === 'reset' ? (
            <>
              <span className="hint">This throws away your changes to {name}.</span>
              <button type="button" className="btn danger" onClick={() => void bridge.host('host.team.reset', { name }).then((answer) => said(answer, `${name} is back to its default.`) && setVersion((n) => n + 1))}>
                Yes, reset
              </button>
              <button type="button" className="btn" onClick={() => setConfirm(undefined)}>
                Keep my changes
              </button>
            </>
          ) : (
            <button type="button" className="btn" onClick={() => setConfirm('reset')}>
              <Icon name="discard" /> Reset to default
            </button>
          )
        ) : null}
        {removable ? (
          confirm === 'remove' ? (
            <>
              <span className="hint">{scope === 'project_change' ? `This removes this project's changes to ${name}.` : `This deletes ${name}.`}</span>
              <button
                type="button"
                className="btn danger"
                onClick={() =>
                  void bridge.host('host.team.remove', { name, scope }).then((answer) => {
                    if (said(answer, scope === 'project_change' ? "This project's changes were removed." : `${name} was deleted. You can close this tab.`)) {
                      if (scope === 'project_change') {
                        setVersion((n) => n + 1);
                      } else {
                        setEdit(undefined);
                      }
                    }
                  })
                }
              >
                Yes, {scope === 'project_change' ? 'remove them' : 'delete it'}
              </button>
              <button type="button" className="btn" onClick={() => setConfirm(undefined)}>
                Cancel
              </button>
            </>
          ) : (
            <button type="button" className="btn" onClick={() => setConfirm('remove')}>
              <Icon name="trash" /> {scope === 'project_change' ? "Remove this project's changes" : 'Delete this agent'}
            </button>
          )
        ) : null}
      </footer>
    </div>
  );
}
