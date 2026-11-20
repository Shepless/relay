import { useEffect, useRef, useState } from 'react';
import type { TopicEdit } from '../../../src/shared/contracts/knowledge';
import { useQuery } from '../query';
import type { Bridge } from '../bridge';
import { Choice, Field, YesNo } from '../team/AgentEditor';
import { Icon, RelayMark } from '../ui';

type Settings = TopicEdit['settings'];
const REVIEW = [
  { id: '30d', label: 'Every 30 days' },
  { id: '90d', label: 'Every 90 days' },
  { id: '6m', label: 'Every 6 months' },
  { id: '12m', label: 'Every year' },
];
const EFFORT = ['low', 'medium', 'high'].map((id) => ({ id, label: id }));
const tokens = (count: number) => (count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count));

/** The form itself, drawn from the topic and what is typed so far; it holds no file knowledge of its own. */
export function TopicForm({ topic, settings, onChange, onOpenFile, onAddFile, onOpenAgent }: { topic: TopicEdit; settings: Settings; onChange(next: Settings): void; onOpenFile(rel: string): void; onAddFile(): void; onOpenAgent(name: string): void }) {
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => onChange({ ...settings, [key]: value });
  const toggle = (agent: string) => set('reviewers', settings.reviewers.includes(agent) ? settings.reviewers.filter((name) => name !== agent) : [...settings.reviewers, agent]);
  return (
    <>
      <section className="form-section">
        <h2>What it is</h2>
        <Field label="Name">
          <input type="text" value={settings.title} onChange={(event) => set('title', event.target.value)} />
        </Field>
        <Field label="What it covers" hint="One line. Agents read this to decide whether the topic applies to their task.">
          <input type="text" value={settings.description} placeholder="For example: how card payments are taken and refunded" onChange={(event) => set('description', event.target.value)} />
        </Field>
      </section>

      <section className="form-section">
        <h2>When agents are given it</h2>
        <div className="field">
          <span className="field-label">Parts of the project it covers</span>
          <div className="path-rows">
            {settings.covers.map((covered, index) => (
              <div key={index} className="fallback-row">
                <Icon name="folder" />
                <input type="text" aria-label={`Path ${index + 1}`} value={covered} placeholder="src/payments" onChange={(event) => set('covers', settings.covers.map((old, at) => (at === index ? event.target.value : old)))} />
                <button type="button" className="icon-btn" title="Remove this path" aria-label={`Remove path ${index + 1}`} onClick={() => set('covers', settings.covers.filter((_, at) => at !== index))}>
                  <Icon name="close" />
                </button>
              </div>
            ))}
            <button type="button" className="btn sm" onClick={() => set('covers', [...settings.covers, ''])}>
              <Icon name="add" /> Add a path
            </button>
          </div>
          <span className="hint">Folders or files, from the project's top folder. An agent whose task names a file under one of these starts with this topic. With none, the topic is only given when a task or an agent names it.</span>
        </div>
        <Field label="Give its essentials to every agent" hint="For the few things everyone must know, such as how the project is laid out. Keep such a topic short.">
          <YesNo value={String(settings.everyone)} fallback={false} inherited={undefined} onChange={(value) => set('everyone', value === 'true')} />
        </Field>
        <div className="field">
          <span className="field-label">Agents that have it as their own</span>
          {topic.owners.length ? (
            <div className="tags">
              {topic.owners.map((owner) => (
                <button type="button" key={owner} className="tag link-tag" title={`Open ${owner}`} onClick={() => onOpenAgent(owner)}>
                  {owner}
                </button>
              ))}
            </div>
          ) : (
            <span className="hint">None.</span>
          )}
          <span className="hint">An agent that has a topic as its own starts every task with it. Set this on the agent, under "What it knows".</span>
        </div>
      </section>

      <section className="form-section">
        <h2>Keeping it right</h2>
        <Field label="Confirm it is still correct" hint="When the time is up, Relay researches the topic again by itself.">
          <Choice label="Confirm it is still correct" value={settings.reviewEvery} options={REVIEW} empty="Only when something it points to changes" onChange={(value) => set('reviewEvery', value)} />
        </Field>
        <div className="field">
          <span className="field-label">Who must review changes to what it covers</span>
          <div className="checks">
            {[...new Set([...topic.agents, ...settings.reviewers])].map((agent) => (
              <label key={agent} className="check">
                <input type="checkbox" checked={settings.reviewers.includes(agent)} onChange={() => toggle(agent)} />
                {agent}
                {topic.agents.includes(agent) ? '' : ' (not found)'}
              </label>
            ))}
          </div>
          <span className="hint">When a build changes files under the paths above, these agents are added as reviewers whether or not they were asked for. Leave empty for none.</span>
        </div>
        <Field label="Least effort for work that touches it" hint="For parts where a quick answer is not good enough.">
          <Choice label="Least effort" value={settings.minEffort} options={EFFORT} empty="No minimum" free={false} onChange={(value) => set('minEffort', value)} />
        </Field>
      </section>

      <section className="form-section">
        <h2>Its files</h2>
        <span className="hint">This is the knowledge itself. Each file opens in the editor, to be written like any other file; Relay keeps the topic's contents page up to date.</span>
        {topic.files.length ? (
          topic.files.map((file) => (
            <button type="button" key={file.rel} className="topic-file" title="Open this file" onClick={() => onOpenFile(file.rel)}>
              <Icon name="file" />
              <span className="file-ref">{file.rel}</span>
              <span className="topic-file-heading">{file.heading}</span>
              <span className="node-time">about {tokens(file.tokens)} tokens</span>
            </button>
          ))
        ) : (
          <span className="hint">No files yet.</span>
        )}
        <button type="button" className="btn sm" onClick={onAddFile}>
          <Icon name="new-file" /> Add a file
        </button>
      </section>
    </>
  );
}

/** A knowledge topic's page: what it is, when agents get it, how it is kept right, and its files. */
export function TopicEditor({ bridge, topicName }: { bridge: Bridge; topicName: string }) {
  const [settings, setSettings] = useState<Settings | undefined>();
  const [note, setNote] = useState<{ text: string; bad: boolean } | undefined>();
  // (read again when knowledge or the team changes; a topic no longer there says so)
  const read = useQuery(bridge, async () => {
    const answer = await bridge.host('host.knowledge.read', { name: topicName });
    return answer.ok && answer.value.topic ? { topic: answer.value.topic } : { topic: undefined };
  }, { topics: ['knowledge', 'team'], key: [topicName] }).value;
  const topic = read?.topic;
  // (removed from here, or no longer there)
  const [removed, setGone] = useState(false);
  const gone = removed || (!!read && !topic);
  // What the user is typing is not replaced when the files change underneath: only until they type
  const typed = useRef(false);
  useEffect(() => {
    const mark = () => {
      typed.current = true;
    };
    window.addEventListener('input', mark);
    return () => window.removeEventListener('input', mark);
  }, []);
  useEffect(() => {
    if (topic && (!typed.current || !settings)) {
      setSettings(topic.settings);
    }
  }, [topic]);

  if (gone) {
    return <p className="empty">This topic is no longer there. You can close this tab.</p>;
  }
  if (!topic || !settings) {
    return <p className="empty">Loading…</p>;
  }
  const said = (problem: string | null | undefined, done: string) => setNote(problem ? { text: problem, bad: true } : { text: done, bad: false });
  const refresh = (kind: 'quick' | 'deep') => void bridge.host('host.knowledge.refresh', { name: topicName, kind }).then((answer) => said(answer.ok ? answer.value.problem : 'It could not be started.', kind === 'quick' ? 'A quick check has started. It shows on the Dashboard.' : 'Deep research has started. It shows on the Dashboard.'));
  const busy = topic.upkeep.state === 'running';
  return (
    <div className="agent-editor">
      <header className="run-head">
        <h1>{settings.title || topic.name}</h1>
        <span className="agent-source">{topic.scope === 'shared' ? 'Shared by all your projects' : 'This project'}</span>
        {busy ? (
          <span className="pill tone-working">
            <RelayMark /> {topic.upkeep.kind === 'deep' ? 'Being researched' : 'Being checked'}
          </span>
        ) : topic.upkeep.state === 'waiting' ? (
          <span className="pill tone-idle" title={topic.upkeep.why}>
            {topic.upkeep.kind === 'deep' ? 'Waiting for deep research' : 'Quick check waiting'}
          </span>
        ) : null}
      </header>
      {note ? (
        <div className={note.bad ? 'problem' : 'saved'} role="status">
          {note.text}
        </div>
      ) : null}
      <TopicForm
        topic={topic}
        settings={settings}
        onChange={setSettings}
        onOpenFile={(rel) => void bridge.host('host.knowledge.openFile', { name: topicName, rel })}
        onAddFile={() => void bridge.host('host.knowledge.addFile', { name: topicName })}
        onOpenAgent={(name) => void bridge.host('host.openAgent', { name, scope: 'shared' })}
      />
      <footer className="editor-actions">
        <button type="button" className="btn primary" onClick={() => void bridge.host('host.knowledge.save', { name: topicName, settings }).then((answer) => said(answer.ok ? answer.value.problem : 'It could not be saved.', 'Saved.'))}>
          Save
        </button>
        {topic.scope === 'project' ? (
          <>
            <button type="button" className="btn" disabled={busy} title="An agent confirms or corrects what is flagged, on a fast model. A few minutes." onClick={() => refresh('quick')}>
              <Icon name="zap" /> Quick check
            </button>
            <button type="button" className="btn" disabled={busy} title="An agent reads the code this topic covers and rewrites the topic properly, on a strong model. Takes longer and uses more of your allowance." onClick={() => refresh('deep')}>
              <Icon name="telescope" /> Research in depth
            </button>
          </>
        ) : null}
        <span className="spacer" />
        <button type="button" className="btn" onClick={() => void bridge.host('host.knowledge.remove', { name: topicName }).then((answer) => answer.ok && answer.value.removed && setGone(true))}>
          <Icon name="trash" /> Delete this topic
        </button>
      </footer>
    </div>
  );
}
