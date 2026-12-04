import { Button, IconButton } from '../Button';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Feedback, useFeedback } from '../feedback';
import { ActionBar, InsideRelay, PageTitle } from '../inside';
import { About, BarActions, Disclosure, FilterChip, Panel } from '../kit';
import { Markdown, linksIn } from '../Markdown';
import type { TopicEdit, TopicLink } from '../../../src/shared/contracts/knowledge';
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
 * What a topic's settings mean, in a few plain sentences: only what is set beyond the usual (the owner, 2026-11-29);
 * every setting, the usual ones too, is in Edit.
 */
export function topicSentences(topic: TopicEdit, settings: Settings, used?: number): string[] {
  const covers = settings.covers.filter(Boolean);
  return [
    covers.length ? `Given for work on ${covers.join(', ')}` : 'Given when a task or an agent names it',
    settings.everyone ? 'its essentials go to every agent' : '',
    topic.owners.length ? `${topic.owners.join(' and ')} ${topic.owners.length === 1 ? 'has' : 'have'} it as their own` : '',
    `checked again ${REVIEW.find((choice) => choice.id === settings.reviewEvery)?.label.toLowerCase() ?? 'when something it points to changes'}`,
    settings.reviewers.length ? `${settings.reviewers.join(' and ')} must review changes to what it covers` : '',
    settings.minEffort ? `work that touches it is done at ${settings.minEffort} effort or more` : '',
    used !== undefined ? `used ${used} time${used === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
}

/** Where one of the file's links goes, as the page acts on it. */
export interface TopicLinkActions {
  /** Shows another file of the topic in this one's place. */
  show(rel: string): void;
  /** Opens a file of the project in Relay's viewer, to read. */
  openPath(path: string): void;
  /** Opens an address in the browser. */
  openWeb(url: string): void;
}

/** What a click on a link does, and which links are only words, from where the host says each goes (`resolveTopicLinks`). */
export function linkActions(links: readonly TopicLink[], act: TopicLinkActions): { plain: Map<string, 'missing' | 'text'>; follow(href: string): void } {
  const byHref = new Map(links.map((link) => [link.href, link]));
  return {
    plain: new Map(links.filter((link) => link.to === 'missing' || link.to === 'none').map((link) => [link.href, link.to === 'missing' ? ('missing' as const) : ('text' as const)])),
    // (a link not looked up yet does nothing: the page never goes anywhere by itself)
    follow: (href) => {
      const link = byHref.get(href);
      if (link?.to === 'topic' && link.rel) {
        act.show(link.rel);
      } else if (link?.to === 'file' && link.path) {
        act.openPath(link.path);
      } else if (link?.to === 'web') {
        act.openWeb(href);
      }
    },
  };
}

/** A topic's file as it reads: its text, without its front matter, as a page. Its links work (see `linkActions`). */
export function TopicText({ text, links, act }: { text: string; links: readonly TopicLink[]; act: TopicLinkActions }) {
  const acts = useRef(act);
  acts.current = act;
  // (the same map and the same function until the links are looked up again: the text is not drawn again for nothing)
  const { plain, follow } = useMemo(() => linkActions(links, { show: (rel) => acts.current.show(rel), openPath: (path) => acts.current.openPath(path), openWeb: (url) => acts.current.openWeb(url) }), [links]);
  return (
    <div className="topic-text" style={{ minWidth: 0, maxWidth: '100%', overflowX: 'hidden', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
      <Markdown text={text} onLink={follow} plainLinks={plain} />
    </div>
  );
}

/** One of a topic's files, read from the host with where its links go. */
function TopicFile({ bridge, topic, rel, path, act }: { bridge: Bridge; topic: string; rel: string; path: string; act: TopicLinkActions }) {
  const [read, setRead] = useState<{ path: string; text: string | null; links: TopicLink[] } | undefined>();
  useEffect(() => {
    let current = true;
    void bridge.host('host.viewer.read', { file: path }).then(async (answer) => {
      const text = answer.ok && answer.value.text !== null ? answer.value.text.replace(/^---\n[\s\S]*?\n---\n/, '') : null;
      if (!current) {
        return;
      }
      // (shown at once; its links work a moment later, when the host has said where each goes)
      setRead({ path, text, links: [] });
      const hrefs = text ? linksIn(text) : [];
      const found = hrefs.length ? await bridge.host('host.knowledge.links', { name: topic, rel, hrefs: hrefs.slice(0, 500) }) : undefined;
      if (current && found?.ok) {
        setRead({ path, text, links: found.value.links });
      }
    });
    return () => {
      current = false;
    };
  }, [bridge, topic, rel, path]);
  if (!read || read.path !== path) {
    return <p className="k-hint">Reading it…</p>;
  }
  return read.text === null ? <p className="k-hint">This file could not be read here.</p> : <TopicText text={read.text} links={read.links} act={act} />;
}

/**
 * A topic, read (Approach B · Spatial Focus): what agents are told comes first as readable markdown prose,
 * with wrapping file pills (`FilterChip`) for multi-file topics and topic metadata tucked behind a closed
 * "More details" disclosure. Edit turns the page into the form.
 */
export function TopicRead({ bridge, topic, settings, used, onOpenFile, onOpenPath, outOfDateNote }: { bridge?: Bridge; topic: TopicEdit; settings: Settings; used?: number; onOpenFile(rel: string): void; /** Opens a file of the project a link points at, in Relay's viewer. */ onOpenPath?(path: string): void; /** Optional plain-words explanation when the topic is out of date. */ outOfDateNote?: string }) {
  const [shown, setShown] = useState<string | undefined>();
  const file = topic.files.find((one) => one.rel === shown) ?? topic.files[0];
  const many = topic.files.length > 1;
  const act: TopicLinkActions = { show: setShown, openPath: (path) => onOpenPath?.(path), openWeb: (url) => void bridge?.host('host.openExternal', { url }) };
  const reviewLabel = REVIEW.find((choice) => choice.id === settings.reviewEvery)?.label ?? 'When referenced files change';
  return (
    <div className="k-stack" style={{ minWidth: 0, maxWidth: '100%' }}>
      {outOfDateNote ? (
        <div className="k-box k-box-needs" style={{ minWidth: 0 }}>
          <span>{outOfDateNote}</span>
        </div>
      ) : null}
      {topic.files.length ? (
        <>
          {many ? (
            <nav aria-label="Its files" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, minWidth: 0 }}>
              {topic.files.map((one) => (
                <FilterChip key={one.rel} active={one.rel === file?.rel} onClick={() => setShown(one.rel)}>
                  {one.label ?? one.rel}
                </FilterChip>
              ))}
            </nav>
          ) : null}
          {file ? (
            <div className="k-fpage" style={{ minWidth: 0, maxWidth: '100%', overflowX: 'hidden', overflowWrap: 'anywhere' }}>
              <div className="k-line topic-file-line" style={{ flexWrap: 'wrap', gap: 8, minWidth: 0 }}>
                <span className="k-hint" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {file.rel} · about {tokens(file.tokens)} tokens
                </span>
                <Button onClick={() => onOpenFile(file.rel)}>
                  Open in the viewer
                </Button>
              </div>
              {bridge && file.path ? (
                <div style={{ minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                  <TopicFile bridge={bridge} topic={topic.name} rel={file.rel} path={file.path} act={act} />
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <p className="k-hint">No files yet. Edit adds one.</p>
      )}
      <Disclosure label="More details">
        <dl className="k-kv">
          <dt>Covers</dt>
          <dd>{settings.covers.filter(Boolean).length ? settings.covers.filter(Boolean).join(', ') : 'When a task or agent names it'}</dd>
          <dt>Audience</dt>
          <dd>{settings.everyone ? 'Essentials given to every agent' : topic.owners.length ? `${topic.owners.join(', ')} (owner)` : 'Given on demand'}</dd>
          <dt>Review</dt>
          <dd>
            {reviewLabel}
            {settings.reviewers.length ? ` · reviewers: ${settings.reviewers.join(', ')}` : ''}
          </dd>
          {used !== undefined ? (
            <>
              <dt>Used</dt>
              <dd>
                {used} time{used === 1 ? '' : 's'}
              </dd>
            </>
          ) : null}
        </dl>
        <p className="topic-says" style={{ marginTop: 6 }}>
          {topicSentences(topic, settings, used).join(' · ')}.
        </p>
      </Disclosure>
    </div>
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
export function TopicEditor({ bridge, topicName, start = 'edit', standing, used }: { bridge: Bridge; topicName: string; /** How it opens: read, or as the form. */ start?: 'read' | 'edit'; /** Where it stands (up to date, or what is out of date), said once, beside its name. */ standing?: { word: string; tone: 'done' | 'needs' }; /** How many times agents were given it. */ used?: number }) {
  const [editing, setEditing] = useState(start === 'edit');
  const [settings, setSettings] = useState<Settings | undefined>();
  const inside = useContext(InsideRelay);
  const feedback = useFeedback();
  const [narrow, setNarrow] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 900 : false));
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const update = () => setNarrow(window.innerWidth < 900);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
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
    return <p className="empty">This topic is no longer there.</p>;
  }
  if (!topic || !settings) {
    return <p className="empty">Loading…</p>;
  }
  const refresh = (kind: 'quick' | 'deep') => void bridge.host('host.knowledge.refresh', { name: topicName, kind }).then((answer) => feedback.tell(answer, kind === 'quick' ? 'An agent is checking it now.' : 'An agent is researching it in depth now.', 'It could not be started.'));
  const busy = topic.upkeep.state === 'running';
  // A file of the topic opens in the middle of Relay, with Back to this page; in a tab of its own only where there is no Relay around it
  const openFile = (rel: string) => {
    const file = topic.files.find((candidate) => candidate.rel === rel);
    return inside?.openFile && file?.path ? inside.openFile(file.path) : void bridge.host('host.knowledge.openFile', { name: topicName, rel });
  };
  const standingBadge = standing?.word.split(/: | · /)[0];
  const standingDetail = standing?.tone === 'needs' && standing.word.includes(': ') ? standing.word.slice(standing.word.indexOf(': ') + 2) : undefined;
  const statusChip = busy ? (
    <span className="k-chip k-chip-work">
      <span className="k-spin" aria-hidden="true" />
      {topic.upkeep.kind === 'deep' ? 'Being researched' : 'Being checked'}
    </span>
  ) : topic.upkeep.state === 'waiting' ? (
    <span className="k-chip" title={topic.upkeep.why}>
      {topic.upkeep.off ? 'Deep research is off' : topic.upkeep.kind === 'deep' ? 'Waiting for deep research' : 'Check waiting'}
    </span>
  ) : standing && standingBadge ? (
    <span className={`k-chip k-chip-${standing.tone}`} title={standing.word}>
      {standingBadge}
    </span>
  ) : undefined;
  return (
    <div className="agent-editor" style={{ minWidth: 0, maxWidth: '100%' }}>
      {/* (its name and where it stands, once, in the bar: the owner, 2026-11-29) */}
      <PageTitle after={narrow || editing ? undefined : statusChip}>
        {settings.title || topic.name}
      </PageTitle>
      <About chip={narrow && !editing ? statusChip : undefined} where={topic.scope === 'shared' ? 'Shared by all your projects' : undefined}>{settings.description || undefined}</About>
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
        <TopicRead
          bridge={bridge}
          topic={topic}
          settings={settings}
          used={used}
          outOfDateNote={standingDetail}
          onOpenFile={openFile}
          onOpenPath={(file) => (inside?.openFile ? inside.openFile(file) : void bridge.host('host.openFile', { path: file }))}
        />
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
    topic.scope === 'project' ? { label: 'Check it now', rare: narrow, icon: 'zap', disabled: busy, title: 'An agent compares it with the code as it is now and fixes what is out of date, on a fast model. A few minutes.', run: () => refresh('quick') } : null,
                  { label: narrow ? 'Edit' : 'Edit this topic', primary: true, run: () => setEditing(true) },
    topic.scope === 'project' ? { label: 'Research in depth', rare: true, disabled: busy, title: 'An agent reads the code this topic covers and rewrites the topic properly, on a strong model. Takes longer and uses more of your allowance.', run: () => refresh('deep') } : null,
                ]
          }
        />
      </ActionBar>
    </div>
  );
}
