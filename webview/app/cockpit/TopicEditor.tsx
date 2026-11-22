import { Button, IconButton } from '../Button';
import { useContext, useEffect, useRef, useState } from 'react';
import { Feedback, useFeedback } from '../feedback';
import { ActionBar, InsideRelay, PageTitle } from '../inside';
import { About, BarActions, Facts, Panel } from '../kit';
import type { TopicEdit } from '../../../src/shared/contracts/knowledge';
import { useQuery } from '../query';
import type { Bridge } from '../bridge';
import { Choice, Field, YesNo } from '../team/AgentEditor';
import { Icon } from '../ui';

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
/** The files of a topic: the knowledge itself. Each opens to be read (and written, like any other file). */
function TopicFiles({ topic, onOpenFile }: { topic: TopicEdit; onOpenFile(rel: string): void }) {
  return topic.files.length ? (
    <>
      {topic.files.map((file) => (
        <button type="button" key={file.rel} className="topic-file" title="Open this file" onClick={() => onOpenFile(file.rel)}>
          <Icon name="file" />
          <span className="file-ref">{file.rel}</span>
          <span className="topic-file-heading">{file.heading}</span>
          <span className="node-time">about {tokens(file.tokens)} tokens</span>
        </button>
      ))}
    </>
  ) : (
    <span className="hint">No files yet.</span>
  );
}

/**
 * A topic, read: the same four panels as the form, in the same order, with what each setting is and nothing to
 * change. It is what the topic's page shows until Edit is pressed; Edit turns the same page into the form.
 */
export function TopicRead({ topic, settings, onOpenFile, onOpenAgent }: { topic: TopicEdit; settings: Settings; onOpenFile(rel: string): void; onOpenAgent(name: string): void }) {
  const quiet = (text: string) => <span className="k-hint">{text}</span>;
  return (
    <>
      <Panel title="What it is" open>
        <div className="form-body">
          <Facts rows={[['Name', settings.title || topic.name], ['What it covers', settings.description || quiet('Not said')]]} />
        </div>
      </Panel>
      <Panel title="When agents are given it" open>
        <div className="form-body">
          <Facts
            rows={[
              ['Parts of the project it covers', settings.covers.filter(Boolean).length ? settings.covers.filter(Boolean).map((covered) => <div key={covered}><code className="k-code">{covered}</code></div>) : quiet('None: it is given only when a task or an agent names it')],
              ['Give its essentials to every agent', settings.everyone ? 'Yes' : 'No'],
              [
                'Agents that have it as their own',
                topic.owners.length ? (
                  <span className="tags">
                    {topic.owners.map((owner) => (
                      <button type="button" key={owner} className="k-chip k-chip-go" title={`Open ${owner}`} onClick={() => onOpenAgent(owner)}>
                        {owner}
                      </button>
                    ))}
                  </span>
                ) : (
                  quiet('None')
                ),
              ],
            ]}
          />
        </div>
      </Panel>
      <Panel title="Keeping it right" open>
        <div className="form-body">
          <Facts
            rows={[
              ['Confirm it is still correct', REVIEW.find((choice) => choice.id === settings.reviewEvery)?.label ?? (settings.reviewEvery || quiet('Only when something it points to changes'))],
              ['Who must review changes to what it covers', settings.reviewers.length ? settings.reviewers.join(', ') : quiet('Nobody extra')],
              ['Least effort for work that touches it', settings.minEffort || quiet('No minimum')],
            ]}
          />
        </div>
      </Panel>
      <Panel title="Its files" open>
        <div className="form-body">
          <TopicFiles topic={topic} onOpenFile={onOpenFile} />
        </div>
      </Panel>
    </>
  );
}

export function TopicForm({ topic, settings, onChange, onOpenFile, onAddFile, onOpenAgent }: { topic: TopicEdit; settings: Settings; onChange(next: Settings): void; onOpenFile(rel: string): void; onAddFile(): void; onOpenAgent(name: string): void }) {
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => onChange({ ...settings, [key]: value });
  const toggle = (agent: string) => set('reviewers', settings.reviewers.includes(agent) ? settings.reviewers.filter((name) => name !== agent) : [...settings.reviewers, agent]);
  return (
    <>
      <Panel title="What it is" open>
        <div className="form-body">
        <Field label="Name">
          <input type="text" value={settings.title} onChange={(event) => set('title', event.target.value)} />
        </Field>
        <Field label="What it covers" hint="One line. Agents read this to decide whether the topic applies to their task.">
          <input type="text" value={settings.description} placeholder="For example: how card payments are taken and refunded" onChange={(event) => set('description', event.target.value)} />
        </Field>
        </div>
      </Panel>

      <Panel title="When agents are given it" open>
        <div className="form-body">
        <div className="field">
          <span className="k-field-name">Parts of the project it covers</span>
          <div className="path-rows">
            {settings.covers.map((covered, index) => (
              <div key={index} className="fallback-row">
                <Icon name="folder" />
                <input type="text" aria-label={`Path ${index + 1}`} value={covered} placeholder="src/payments" onChange={(event) => set('covers', settings.covers.map((old, at) => (at === index ? event.target.value : old)))} />
                <IconButton icon="close" label={`Remove path ${index + 1}`} title="Remove this path" onClick={() => set('covers', settings.covers.filter((_, at) => at !== index))} />
              </div>
            ))}
            <Button onClick={() => set('covers', [...settings.covers, ''])}>
              <Icon name="add" /> Add a path
            </Button>
          </div>
          <span className="hint">Folders or files, from the project's top folder. An agent whose task names a file under one of these starts with this topic. With none, the topic is only given when a task or an agent names it.</span>
        </div>
        <Field label="Give its essentials to every agent" hint="For the few things everyone must know, such as how the project is laid out. Keep such a topic short.">
          <YesNo value={String(settings.everyone)} fallback={false} inherited={undefined} onChange={(value) => set('everyone', value === 'true')} />
        </Field>
        <div className="field">
          <span className="k-field-name">Agents that have it as their own</span>
          {topic.owners.length ? (
            <div className="tags">
              {topic.owners.map((owner) => (
                <button type="button" key={owner} className="k-chip k-chip-go" title={`Open ${owner}`} onClick={() => onOpenAgent(owner)}>
                  {owner}
                </button>
              ))}
            </div>
          ) : (
            <span className="hint">None.</span>
          )}
          <span className="hint">An agent that has a topic as its own starts every task with it. Set this on the agent, under "What it knows".</span>
        </div>
        </div>
      </Panel>

      <Panel title="Keeping it right" open>
        <div className="form-body">
        <Field label="Confirm it is still correct" hint="When the time is up, Relay researches the topic again by itself.">
          <Choice label="Confirm it is still correct" value={settings.reviewEvery} options={REVIEW} empty="Only when something it points to changes" onChange={(value) => set('reviewEvery', value)} />
        </Field>
        <div className="field">
          <span className="k-field-name">Who must review changes to what it covers</span>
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
        </div>
      </Panel>

      <Panel title="Its files" open>
        <div className="form-body">
        <span className="hint">This is the knowledge itself. Each file opens here, in the middle of Relay, with Back to this page; Relay keeps the topic's contents page up to date.</span>
        <TopicFiles topic={topic} onOpenFile={onOpenFile} />
        <Button onClick={onAddFile}>
          <Icon name="new-file" /> Add a file
        </Button>
        </div>
      </Panel>
    </>
  );
}

/**
 * A knowledge topic's page: what it is, when agents get it, how it is kept right, and its files. It opens read
 * (see TopicRead); Edit turns the same page into the form, and Save or Cancel turn it back.
 */
export function TopicEditor({ bridge, topicName, start = 'edit', standing }: { bridge: Bridge; topicName: string; /** How it opens: read, or as the form. */ start?: 'read' | 'edit'; /** Where it stands (up to date, or what is out of date), said under its name. */ standing?: string }) {
  const [editing, setEditing] = useState(start === 'edit');
  const [settings, setSettings] = useState<Settings | undefined>();
  const inside = useContext(InsideRelay);
  const feedback = useFeedback();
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
    // (while it is only read, what is shown is always what the files hold)
    if (topic && (!editing || !typed.current || !settings)) {
      setSettings(topic.settings);
    }
  }, [topic, editing]);

  if (gone) {
    return <p className="empty">This topic is no longer there. You can close this tab.</p>;
  }
  if (!topic || !settings) {
    return <p className="empty">Loading…</p>;
  }
  const refresh = (kind: 'quick' | 'deep') => void bridge.host('host.knowledge.refresh', { name: topicName, kind }).then((answer) => feedback.tell(answer, kind === 'quick' ? 'A quick check has started. It shows on the Dashboard.' : 'Deep research has started. It shows on the Dashboard.', 'It could not be started.'));
  const busy = topic.upkeep.state === 'running';
  // A file of the topic opens in the middle of Relay, with Back to this page; in a tab of its own only where there is no Relay around it
  const openFile = (rel: string) => {
    const file = topic.files.find((candidate) => candidate.rel === rel);
    return inside?.openFile && file?.path ? inside.openFile(file.path) : void bridge.host('host.knowledge.openFile', { name: topicName, rel });
  };
  return (
    <div className="agent-editor">
      <PageTitle>{settings.title || topic.name}</PageTitle>
      <About
        chip={
          busy ? (
            <span className="k-chip k-chip-lg tone-working">
              <span className="k-spin" aria-hidden="true" />
              {topic.upkeep.kind === 'deep' ? 'Being researched' : 'Being checked'}
            </span>
          ) : topic.upkeep.state === 'waiting' ? (
            <span className="k-chip k-chip-lg tone-idle" title={topic.upkeep.why}>
              {topic.upkeep.kind === 'deep' ? 'Waiting for deep research' : 'Quick check waiting'}
            </span>
          ) : undefined
        }
        where={topic.scope === 'shared' ? 'Shared by all your projects' : 'This project'}
      >
        {standing}
      </About>
      <Feedback said={feedback.said} />
      {editing ? (
        <TopicForm
          topic={topic}
          settings={settings}
          onChange={setSettings}
          onOpenFile={openFile}
          onAddFile={() => void bridge.host('host.knowledge.addFile', { name: topicName }).then((answer) => feedback.tell(answer))}
          onOpenAgent={(name) => (inside?.openAgent ? inside.openAgent(name) : void bridge.host('host.openAgent', { name, scope: 'shared' }))}
        />
      ) : (
        <TopicRead topic={topic} settings={settings} onOpenFile={openFile} onOpenAgent={(name) => (inside?.openAgent ? inside.openAgent(name) : void bridge.host('host.openAgent', { name, scope: 'shared' }))} />
      )}
      <ActionBar>
        <BarActions
          actions={
            editing
              ? [
                  // (back to reading, with nothing kept)
                  { label: 'Cancel', run: () => (typed.current = false, setSettings(topic.settings), feedback.clear(), setEditing(false)) },
    { label: 'Save', primary: true, run: () => void bridge.host('host.knowledge.save', { name: topicName, settings }).then((answer) => feedback.tell(answer, 'Saved.', 'It could not be saved.') && (typed.current = false, setEditing(false))) },
    { label: 'Delete this topic', danger: true, run: () => void bridge.host('host.knowledge.remove', { name: topicName }).then((answer) => answer.ok && answer.value.removed && setGone(true)) },
                ]
              : [
    topic.scope === 'project' ? { label: 'Quick check', icon: 'zap', disabled: busy, title: 'An agent confirms or corrects what is flagged, on a fast model. A few minutes.', run: () => refresh('quick') } : null,
                  { label: 'Edit this topic', primary: true, run: () => setEditing(true) },
    topic.scope === 'project' ? { label: 'Research in depth', rare: true, disabled: busy, title: 'An agent reads the code this topic covers and rewrites the topic properly, on a strong model. Takes longer and uses more of your allowance.', run: () => refresh('deep') } : null,
                ]
          }
        />
      </ActionBar>
    </div>
  );
}
