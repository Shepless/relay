import { Button } from '../Button';
import { Select } from '../kit';
import { useEffect, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { Feedback } from '../feedback';
import type { AgentInfo } from '../../../src/shared/contracts/runtimeApi';
import type { Bridge } from '../bridge';
import { useWantModels } from '../views';
import { useRecall } from './recall';
import { Icon, RelayMark } from '../ui';
import { AttachedFiles, AttachButton, useAttachments } from './useAttachments';
import type { TeamAgent } from '../../../src/shared/contracts/team';
import { TIER_LABEL } from '../team/TeamTab';
import type { Helping } from './model';

export const NO_HELP: Helping = { workers: [], work: undefined, job: undefined };
/** How many replies a chat draws at first, and how many more each "Show earlier" adds. */
export const SHOWN = 150;
/** The latest `count` replies of a chat, in order. */
export const latest = <T,>(blocks: T[], count: number): T[] => (blocks.length > count ? blocks.slice(blocks.length - count) : blocks);
/** The new-chat screen itself, drawn from what it is given: say what you want, pick who starts, go. (Chats already open are in the Chats list.) */
export function StartForm(props: {
  agents: AgentInfo[];
  /** Each agent's tier, from the team (`TeamAgent.tier`): what an agent runs on is said as its tier. */
  tiers?: Record<string, TeamAgent['tier']>;
  folders: { name: string; path: string }[];
  agent: string;
  folder: string;
  text: string;
  /** For a plain chat with an AI tool: what that tool offers, and what was picked ('' is the tool's usual). */
  offers?: { models: { id: string; label: string }[]; efforts: string[] };
  model?: string;
  effort?: string;
  onModel?(model: string): void;
  onEffort?(effort: string): void;
  starting: boolean;
  problem: string | undefined;
  onAgent(name: string): void;
  onFolder(path: string): void;
  onText(text: string): void;
  onStart(): void;
  /** Up and Down in the box go back through what was said before: true when the key was taken. */
  onRecall?(event: KeyboardEvent<HTMLTextAreaElement>): boolean;
  /** Files and pictures attached to the first message: what is attached, the button, and the box as somewhere to drop them. */
  attach?: { chips: ReactNode; onPick(): void; dragging: boolean; handlers: Record<string, (event: DragEvent<HTMLElement>) => void>; onPaste?(event: ClipboardEvent<HTMLTextAreaElement>): void; attachedAny?: boolean; busy?: boolean };
}) {
  const chosen = props.agents.find((candidate) => candidate.name === props.agent);
  const tierOf = (name: string) => {
    const tier = props.tiers?.[name];
    return tier ? `${TIER_LABEL[tier]} tier` : '';
  };
  const ready = !!props.agent && !!props.folder && !props.starting;
  return (
    <div className="start">
      <header className="start-hero">
        <RelayMark />
        <h1>What do you want to do?</h1>
      </header>
      {!props.folders.length ? <div className="problem">Open a folder first: a chat works in a folder.</div> : null}
      <div className={`k-compose${props.attach?.dragging ? ' dragging' : ''}`} {...(props.attach?.handlers ?? {})}>
        {props.attach?.dragging ? <div className="composer-drop">Drop to attach</div> : null}
        {props.attach?.chips}
        <textarea
          rows={8}
          autoFocus
          value={props.text}
          placeholder={chosen?.isDefault ? `Describe the work. ${chosen.name} plans it and brings in the right agents.` : chosen ? `Tell ${chosen.name} what you need.` : 'Describe the work.'}
          aria-label="What you want to do"
          onChange={(event) => props.onText(event.target.value)}
          onPaste={props.attach?.onPaste}
          onKeyDown={(event) => {
            if (props.onRecall?.(event)) {
              return;
            }
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && ready && !props.attach?.busy) {
              event.preventDefault();
              props.onStart();
            }
          }}
        />
        <div className="start-bar">
          {props.attach ? <AttachButton onPick={props.attach.onPick} /> : null}
          {props.folders.length > 1 ? (
            <Select value={props.folder} label="Folder to work in" title="Folder to work in" onChange={props.onFolder} options={props.folders.map((candidate) => ({ value: candidate.path, label: candidate.name }))} />
          ) : null}
          {chosen?.plain ? (
            <>
              <Select value={props.model ?? ''} label="Model" title="Model" onChange={(value) => props.onModel?.(value)} options={[{ value: '', label: 'Its usual model' }, ...(props.offers?.models ?? []).map((model) => ({ value: model.id, label: model.label }))]} />
              <Select value={props.effort ?? ''} label="How hard it thinks" title="How hard it thinks" onChange={(value) => props.onEffort?.(value)} options={[{ value: '', label: 'Its usual effort' }, ...(props.offers?.efforts ?? []).map((effort) => ({ value: effort, label: effort }))]} />
            </>
          ) : (
            <span className="hint">{chosen ? `Starts with ${chosen.name}${tierOf(chosen.name) ? `, on the ${tierOf(chosen.name)}` : ''}` : ''}</span>
          )}
          <span className="spacer" />
          <Button variant="primary" size="lg" disabled={!ready || !!props.attach?.busy} onClick={props.onStart}>
            {props.starting ? 'Starting…' : props.text.trim() || props.attach?.attachedAny ? 'Start' : 'Start without a message'}
          </Button>
        </div>
      </div>
      <Feedback said={props.problem ? { text: props.problem, bad: true } : undefined} />
      {(
        [
          ['Start with an agent', props.agents.filter((candidate) => !candidate.plain)],
          ['Or chat with an AI tool directly', props.agents.filter((candidate) => candidate.plain)],
        ] as const
      ).map(([title, group]) =>
        group.length ? (
          <section key={title}>
            <h2>{title}</h2>
            <div className="start-agents" role="radiogroup" aria-label={title}>
              {group.map((candidate) => (
                <button type="button" key={candidate.name} role="radio" aria-checked={candidate.name === props.agent} className={`start-agent${candidate.name === props.agent ? ' selected' : ''}${candidate.plain ? ' plain' : ''}`} onClick={() => props.onAgent(candidate.name)}>
                  <span className="agent-face" aria-hidden="true">
                    <Icon name={candidate.icon ?? (candidate.plain ? 'plug' : 'person')} />
                  </span>
                  <span className="start-agent-text">
                    <span className="node-agent">{candidate.name}</span>
                    {candidate.description ? <span className="start-agent-desc">{candidate.description}</span> : null}
                    {tierOf(candidate.name) ? <span className="start-agent-on">{tierOf(candidate.name)}</span> : null}
                  </span>
                </button>
              ))}
            </div>
          </section>
        ) : null,
      )}
    </div>
  );
}

/** A new chat: say what you want and who starts; the chat opens with that as its first message. */
export function Start({ bridge, projectId, onStarted }: { bridge: Bridge; projectId?: string; onStarted(sessionId: string): void }) {
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [folders, setFolders] = useState<{ name: string; path: string }[]>([]);
  const [agent, setAgent] = useState('');
  const [folder, setFolder] = useState('');
  const [text, setText] = useState('');
  const [catalog, setCatalog] = useState<Record<string, { models: { id: string; label: string }[]; efforts: string[] }>>({});
  const [tiers, setTiers] = useState<Record<string, TeamAgent['tier']>>({});
  const [model, setModel] = useState('');
  // (a plain chat's model and effort are picked here: the models are read if the last reading is old)
  useWantModels(bridge, agents.find((candidate) => candidate.name === agent)?.plain === true);
  const [effort, setEffort] = useState('');
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [images, setImages] = useState<{ mimeType: string; data: string }[]>([]);
  const attached = useAttachments(bridge, setImages, images.length, projectId);

  useEffect(() => {
    let active = true;
    const readAgents = () =>
      void bridge.request('agents.list', {}).then((answer) => {
        if (active && answer.ok) {
          // The one new chats start with first
          setAgents([...answer.value].sort((a, b) => Number(b.isDefault ?? false) - Number(a.isDefault ?? false)));
          setAgent((current) => current || (answer.value.find((candidate) => candidate.isDefault) ?? answer.value[0])?.name || '');
        }
      });
    readAgents();
    void bridge.host('host.folders', {}).then((answer) => {
      if (active && answer.ok) {
        setFolders(answer.value.folders);
        setFolder((current) => current || answer.value.folders[0]?.path || '');
      }
    });
    // (what each AI tool offers, for a plain chat's model and effort; and each agent's tier, for what it runs on)
    const offers = () =>
      void bridge.host('host.team.get', {}).then((answer) => {
        if (active && answer.ok) {
          setCatalog(answer.value.catalog);
          setTiers(Object.fromEntries(answer.value.agents.map((one) => [one.name, one.tier ?? null])));
        }
      });
    offers();
    const offTeam = bridge.on('team', readAgents);
    const offOffers = bridge.on(['team', 'subs'], offers);
    return () => {
      active = false;
      offTeam();
      offOffers();
    };
  }, [bridge]);

  const recall = useRecall(bridge, text, setText);
  const start = async () => {
    setStarting(true);
    recall.sent(text);
    setProblem(undefined);
    const plain = agents.find((candidate) => candidate.name === agent)?.plain === true;
    const wants = { agentName: agent, cwd: folder, ...(plain && model ? { model } : {}), ...(plain && effort ? { effort } : {}) };
    // With a first message: the chat opens at once with the message in it, and its agent starts behind it (the
    // message goes when it is live; a start that fails is said on the message). Without one there is nothing to
    // show yet: the chat opens when its agent has started, and a start that fails is said here.
    const first = text.trim() || images.length || attached.files.length;
    const answer = first
      ? await bridge.request('session.start', { ...wants, text: text.trim(), images: images.length ? images : undefined, files: attached.files.length ? attached.files : undefined })
      : await bridge.request('session.open', wants);
    setStarting(false);
    if (!answer.ok) {
      setProblem(answer.error.issues[0] || 'The agent could not be started.');
      return;
    }
    onStarted(answer.value.id);
  };

  return (
    <StartForm
      agents={agents}
      tiers={tiers}
      folders={folders}
      agent={agent}
      folder={folder}
      text={text}
      starting={starting}
      problem={problem}
      offers={catalog[agent]}
      model={model}
      effort={effort}
      onModel={setModel}
      onEffort={setEffort}
      onAgent={(name) => {
        // (another tool offers other models)
        setAgent(name);
        setModel('');
        setEffort('');
      }}
      onFolder={setFolder}
      attach={{
        chips: (
          <>
            {images.length ? (
              <div className="composer-images">
                {images.map((image, index) => (
                  <button type="button" key={index} className="composer-image" title="Remove this image" onClick={() => setImages(images.filter((_, other) => other !== index))}>
                    <img alt="Attached image" src={`data:${image.mimeType};base64,${image.data}`} />
                  </button>
                ))}
              </div>
            ) : null}
            <AttachedFiles attached={attached} />
          </>
        ),
        onPick: attached.pick,
        onPaste: attached.onPaste,
        attachedAny: images.length + attached.files.length > 0,
        busy: attached.busy,
        dragging: attached.dragging,
        handlers: attached.dragHandlers as unknown as Record<string, (event: DragEvent<HTMLElement>) => void>,
      }}
      onText={(next) => (recall.typed(), setText(next))}
      onRecall={recall.onKey}
      onStart={() => void start()}
    />
  );
}
