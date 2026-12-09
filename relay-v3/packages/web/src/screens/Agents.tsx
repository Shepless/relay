import type { RpcInput, RpcOutput } from '@relay-v3/contract';
import { Bot, CheckCheck, ChevronLeft, Code, Compass, Layers, Palette, PenLine, Plus, Search, Shield, type LucideIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AgentEditor, ConfirmModal, NewAgentModal, type AgentDraft, type NewAgent } from '../components/AgentEditor';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Separator } from '../ui/separator';

/**
 * Agents (`#/agents`): the host's global agents, model-free. A list of built-in then custom agents beside one agent's
 * editor (on a phone the two take turns). Edits are a draft until Save; leaving a draft with changes asks first.
 */

type Summary = RpcOutput<'global.agents.list'>['agents'][number];
/** The agent being edited: what is saved (null for a new agent nothing has saved yet) and the draft over it. */
type Edit = { readonly saved: AgentDraft | null; readonly draft: AgentDraft };
/** What waits on the owner's confirmation. */
type Pending = { readonly kind: 'switch'; readonly name: string } | { readonly kind: 'back' | 'new' | 'delete' | 'reset' } | null;
/** A save, delete or reset on its way, and the agent it is for. */
type Busy = { readonly name: string; readonly kind: 'save' | 'delete' | 'reset' } | null;

const AGENTS = { name: 'agents' } as const;
const NO_PACKS: readonly string[] = [];
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The built-in agents in the order the list shows them, each with its icon. */
const BUILT_IN_ICONS: ReadonlyMap<string, LucideIcon> = new Map([
  ['Lead', Compass], ['Architect', Layers], ['Coder', Code], ['Reviewer', CheckCheck],
  ['Researcher', Search], ['UIDesigner', Palette], ['Security', Shield], ['Writer', PenLine],
]);
const BUILT_IN_ORDER = [...BUILT_IN_ICONS.keys()];
const rank = (name: string): number => (BUILT_IN_ORDER.includes(name) ? BUILT_IN_ORDER.indexOf(name) : BUILT_IN_ORDER.length);
const byName = (a: Summary, b: Summary): number => a.name.localeCompare(b.name);

/** Built-ins in their fixed order (any others after, A→Z), then customs A→Z, with a new unsaved agent among them. */
function orderAgents(listed: readonly Summary[], fresh: AgentDraft | null) {
  const all = fresh === null || listed.some((agent) => agent.name === fresh.name) ? listed : [...listed, fresh];
  const builtIns = all.filter((agent) => !agent.custom).sort((a, b) => rank(a.name) - rank(b.name) || byName(a, b));
  const customs = all.filter((agent) => agent.custom).sort(byName);
  return { builtIns, customs };
}

/** The same members in any order: a pack list is a set. */
const sameList = (a: readonly string[], b: readonly string[]): boolean => {
  const members = new Set(b);
  return a.length === b.length && a.every((each) => members.has(each));
};
const sameAgent = (a: AgentDraft, b: AgentDraft): boolean =>
  a.role === b.role && a.instructions === b.instructions && sameList(a.knowledgePacks, b.knowledgePacks);

const changeOf = ({ name, role, instructions, knowledgePacks }: AgentDraft) => ({ op: 'save' as const, name, role: role.trim(), instructions, knowledgePacks });

/** Which agent the screen shows: the chosen one, else the first listed; and its edit, once read, with whether it changed. */
function derive(listed: readonly Summary[] | null, edit: Edit | null, selected: string | null) {
  const fresh = edit !== null && edit.saved === null ? edit.draft : null;
  const ordered = orderAgents(listed ?? [], fresh);
  const first = ordered.builtIns[0] ?? ordered.customs[0];
  const current = selected ?? first?.name ?? null;
  const shown = edit !== null && edit.draft.name === current ? edit : null;
  return { ...ordered, fresh, current, shown, dirty: shown !== null && isDirty(shown) };
}
const isDirty = ({ saved, draft }: Edit): boolean => saved === null || !sameAgent(saved, draft);

/**
 * The screen's state and every action on it. The shown agent is read whenever it changes, and again whenever the
 * `agents` view is patched by a change made elsewhere (its saved copy refreshed, and its draft too unless edited).
 * Reads are numbered so only the newest one lands; a save, reset or delete answers only the agent it was for, and the
 * patch its own change causes is not read twice.
 */
function useAgents() {
  const socket = useTransport();
  const listed = useLastReady(useView(AGENTS))?.agents ?? null;
  const [selected, setSelected] = useState<string | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  /** Bumped to read the shown agent afresh: after a read failed, or a patch came while none had landed. */
  const [attempt, setAttempt] = useState(0);
  const view = useMemo(() => derive(listed, edit, selected), [listed, edit, selected]);
  const { fresh, current, shown, dirty } = view;
  const loaded = shown !== null;
  /** The agent shown now, for answers that arrive after the owner may have moved on. */
  const latest = useRef(current);
  latest.current = current;
  /** The number of the newest `global.agents.read`: an older one's answer is dropped. */
  const readSeq = useRef(0);
  /** The agent a save, reset or delete is on its way for, and whether an `agents` patch came meanwhile. */
  const mutating = useRef<{ readonly name: string; sawPatch: boolean } | null>(null);
  /** The agent list last seen, so only a new patch counts as one. */
  const seen = useRef(listed);

  /** Reads agent `name` as saved; its draft is replaced too when `take` says so of the edit then (or there is none). */
  const reread = (name: string, take: (now: Edit) => boolean, keepError = false): Promise<void> => {
    const seq = ++readSeq.current;
    const landed = () => readSeq.current === seq && latest.current === name;
    return socket.call('global.agents.read', { name }).then(
      (agent) => {
        if (!landed()) return;
        setEdit((now) => (now !== null && now.draft.name === name ? { saved: agent, draft: take(now) ? agent : now.draft } : { saved: agent, draft: agent }));
        if (!keepError) setError(null);
      },
      (failure: unknown) => {
        if (landed() && !keepError) setError(messageOf(failure));
      },
    );
  };

  /** The shown agent while the list carried it: once the list drops it (deleted elsewhere), the screen falls back to the first. */
  const listedAs = useRef<string | null>(null);
  useEffect(() => {
    const there = current !== null && listed !== null && listed.some((agent) => agent.name === current);
    if (!there && listed !== null && listedAs.current === current) {
      setSelected(null);
      setEdit(null);
    }
    listedAs.current = there ? current : null;
  }, [listed, current]);

  useEffect(() => {
    if (current === null || loaded) return;
    // `reread` is remade each render: the agent is read again only when it, its loading or `attempt` change.
    void reread(current, () => true);
  }, [socket, current, loaded, attempt]);

  // Runs after every render, acting only on a list it has not seen: a patch, never a re-render.
  useEffect(() => {
    if (listed === null || seen.current === listed) return;
    const first = seen.current === null;
    seen.current = listed;
    if (first || current === null || fresh !== null || !listed.some((agent) => agent.name === current)) return;
    if (mutating.current?.name === current) return void (mutating.current.sawPatch = true);
    if (shown === null) setAttempt((count) => count + 1); // nothing landed yet: read afresh, past the read in flight
    else void reread(current, (now) => !isDirty(now));
  });

  const begin = (name: string, kind: NonNullable<Busy>['kind']) => {
    setBusy({ name, kind });
    setError(null);
    mutating.current = { name, sawPatch: false };
  };
  const finish = (name: string) => {
    setBusy((now) => (now?.name === name ? null : now));
    if (mutating.current?.name === name) mutating.current = null;
  };
  /** A change to agent `name` failed: said only while it is shown, and a patch from elsewhere meanwhile is still read. */
  const failed = (name: string) => (failure: unknown) => {
    if (latest.current !== name) return;
    setError(messageOf(failure));
    if (mutating.current?.name === name && mutating.current.sawPatch) void reread(name, (now) => !isDirty(now), true);
  };
  /** Sends `change` for agent `name`, then, while it is still shown, reads it back (its draft taken when `take` says). */
  const change = (name: string, kind: 'save' | 'reset', input: RpcInput<'global.agents.change'>, take: (now: Edit) => boolean) => {
    begin(name, kind);
    socket
      .call('global.agents.change', input)
      .then(() => (latest.current === name ? reread(name, take) : undefined))
      .catch(failed(name))
      .finally(() => finish(name));
  };

  const go = (name: string) => {
    if (name !== current) setEdit(null);
    setSelected(name);
    setOpen(true);
    setError(null);
    setAttempt((count) => count + 1);
  };
  /** Drops the draft; a new agent nothing has saved goes with it. */
  const discard = () => {
    setEdit(null);
    setError(null);
    if (fresh !== null) setSelected(null);
  };
  const remove = (agent: Edit) => {
    if (agent.saved === null) return void (discard(), setOpen(false));
    const { name } = agent.draft;
    begin(name, 'delete');
    socket
      .call('global.agents.change', { op: 'remove', name })
      .then(() => {
        if (latest.current !== name) return;
        setEdit(null);
        setSelected(null);
        setOpen(false);
      }, failed(name))
      .finally(() => finish(name));
  };
  const reset = (agent: Edit) => {
    const { name } = agent.draft;
    if (busy === null) change(name, 'reset', { op: 'reset', name }, () => true);
  };
  const after: Readonly<Record<Exclude<NonNullable<Pending>['kind'], 'delete' | 'reset'>, (pending: NonNullable<Pending>) => void>> = {
    switch: (pending) => pending.kind === 'switch' && go(pending.name),
    back: () => setOpen(false),
    new: () => setCreating(true),
  };
  return {
    ...view, loading: listed === null, open, pending, creating, error, setCreating,
    busy: busy !== null && busy.name === current ? busy.kind : null,
    retry: () => (setError(null), setAttempt((count) => count + 1)),
    select: (name: string) => (dirty && name !== current ? setPending({ kind: 'switch', name }) : go(name)),
    back: () => (dirty ? setPending({ kind: 'back' }) : setOpen(false)),
    startNew: () => (dirty ? setPending({ kind: 'new' }) : setCreating(true)),
    askDelete: () => setPending({ kind: 'delete' }),
    askReset: () => setPending({ kind: 'reset' }),
    cancel: () => setPending(null),
    change: (draft: AgentDraft) => setEdit((now) => (now === null ? now : { saved: now.saved, draft })),
    create: (agent: NewAgent) => {
      ++readSeq.current;
      setCreating(false);
      setEdit({ saved: null, draft: { ...agent, instructions: '', tools: [], knowledgePacks: [], custom: true } });
      setSelected(agent.name);
      setOpen(true);
      setError(null);
    },
    save: () => {
      if (shown === null || busy !== null) return;
      const sent = shown.draft;
      change(sent.name, 'save', changeOf(sent), (now) => now.draft === sent);
    },
    confirm: () => {
      setPending(null);
      if (pending === null || shown === null) return;
      if (pending.kind === 'delete') return remove(shown);
      if (pending.kind === 'reset') return reset(shown);
      discard();
      after[pending.kind](pending);
    },
  };
}

/** The confirmation's wording for what waits on it. */
const confirmCopy = (pending: Pending, name: string) => {
  if (pending?.kind === 'delete') return { title: 'Delete agent?', message: `${name} will be deleted. This cannot be undone.`, action: 'Delete' };
  if (pending?.kind === 'reset') {
    return { title: 'Reset agent?', message: `${name}'s role, knowledge packs and instructions go back to Relay's default. Any unsaved changes are lost.`, action: 'Reset' };
  }
  return { title: 'Discard changes?', message: `Your unsaved changes to ${name} will be lost.`, action: 'Discard' };
};

export function Agents({ projectId }: { readonly projectId: string | null }) {
  const [packs, setPacks] = useState<readonly string[]>(NO_PACKS);
  const agents = useAgents();
  const { builtIns, customs, current, shown, open, pending } = agents;
  const empty = !agents.loading && current === null;
  return (
    <div className="flex h-full min-h-0 w-full min-w-0">
      {projectId !== null && <ProjectPacks key={projectId} projectId={projectId} onChange={setPacks} />}
      {empty ? (
        <NoAgents onNew={agents.startNew} />
      ) : (
        <>
          <div className={cn('min-h-0 w-full shrink-0 flex-col gap-2 overflow-y-auto p-2 md:flex md:w-[248px] md:border-r', open ? 'hidden' : 'flex')}>
            <Button variant="outline" size="sm" className="w-full" onClick={agents.startNew}>
              <Plus /> New agent
            </Button>
            <AgentList builtIns={builtIns} customs={customs} loading={agents.loading} current={current} dirty={agents.dirty} onSelect={agents.select} />
          </div>
          <div className={cn('min-h-0 min-w-0 flex-1 flex-col md:flex', open ? 'flex' : 'hidden')}>
            {shown === null ? (
              <EditorFallback error={agents.error} onBack={agents.back} onRetry={agents.retry} />
            ) : (
              <AgentEditor
                draft={shown.draft}
                isNew={shown.saved === null}
                dirty={agents.dirty}
                busy={agents.busy}
                error={agents.error}
                packs={packs}
                onChange={agents.change}
                onSave={agents.save}
                onDelete={agents.askDelete}
                onReset={agents.askReset}
                onBack={agents.back}
              />
            )}
          </div>
        </>
      )}
      <NewAgentModal open={agents.creating} onOpenChange={agents.setCreating} taken={[...builtIns, ...customs].map((agent) => agent.name)} onCreate={agents.create} />
      <ConfirmModal open={pending !== null} {...confirmCopy(pending, current ?? '')} onConfirm={agents.confirm} onCancel={agents.cancel} />
    </div>
  );
}

interface AgentListProps {
  readonly builtIns: readonly Summary[];
  readonly customs: readonly Summary[];
  readonly loading: boolean;
  readonly current: string | null;
  readonly dirty: boolean;
  readonly onSelect: (name: string) => void;
}

/** Built-in agents, a hairline, then custom agents; the shown one is selected, with a dot when it has unsaved changes. */
function AgentList({ builtIns, customs, loading, current, dirty, onSelect }: AgentListProps) {
  if (loading) return <p className="px-2 py-1 text-sm text-muted-foreground">Loading agents…</p>;
  const row = (agent: Summary) => {
    const selected = agent.name === current;
    return <AgentRow key={agent.name} agent={agent} selected={selected} dirty={dirty && selected} onSelect={() => onSelect(agent.name)} />;
  };
  return (
    <div role="listbox" aria-label="Agents" className="flex flex-col gap-0.5">
      {builtIns.map(row)}
      {builtIns.length > 0 && customs.length > 0 && <Separator className="my-1.5" />}
      {customs.map(row)}
    </div>
  );
}

interface AgentRowProps {
  readonly agent: Summary;
  readonly selected: boolean;
  readonly dirty: boolean;
  readonly onSelect: () => void;
}

/** One agent in the list: its icon, name, and a cue only when it is custom. */
function AgentRow({ agent, selected, dirty, onSelect }: AgentRowProps) {
  const Icon = BUILT_IN_ICONS.get(agent.name) ?? Bot;
  const cue = agent.custom ? 'Custom' : null;
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={onSelect}
      className={cn(
        'flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50',
        selected && 'bg-primary/14 hover:bg-primary/14',
      )}
    >
      <span className={cn('flex size-7 shrink-0 items-center justify-center rounded-md bg-muted', selected ? 'text-primary' : 'text-muted-foreground')}>
        <Icon className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm">{agent.name}</span>
        {cue !== null && <span className="text-[11px] text-muted-foreground">{cue}</span>}
      </span>
      {dirty && <span aria-label="Unsaved changes" className="size-1.5 shrink-0 rounded-full bg-warning" />}
    </button>
  );
}

/** The whole screen when the host has no agents at all: what is missing and the one way to add one. */
function NoAgents({ onNew }: { readonly onNew: () => void }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <Bot className="size-8 text-muted-foreground" />
      <p className="text-sm text-muted-foreground">No agents yet</p>
      <Button variant="outline" size="sm" onClick={onNew}>
        <Plus /> New agent
      </Button>
    </div>
  );
}

/** The editor pane while the list or the shown agent is being read, or when reading it failed. */
function EditorFallback({ error, onBack, onRetry }: { readonly error: string | null; readonly onBack: () => void; readonly onRetry: () => void }) {
  return (
    <div className="flex items-center gap-2 p-3 md:p-4">
      <Button variant="ghost" size="icon" aria-label="All agents" className="size-8 md:hidden" onClick={onBack}>
        <ChevronLeft />
      </Button>
      {error === null ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          <p role="alert" className="min-w-0 text-sm break-words text-destructive">{error}</p>
          <Button variant="outline" size="sm" onClick={onRetry}>Retry</Button>
        </>
      )}
    </div>
  );
}

/** Reports the knowledge packs the chosen project has, from its `knowledge` view, as pack names. */
function ProjectPacks({ projectId, onChange }: { readonly projectId: string; readonly onChange: (packs: readonly string[]) => void }) {
  const knowledge = useLastReady(useView({ name: 'knowledge', projectId }));
  const names = useMemo(() => knowledge?.packs.map((pack) => pack.pack) ?? NO_PACKS, [knowledge]);
  useEffect(() => onChange(names), [onChange, names]);
  useEffect(() => () => onChange(NO_PACKS), [onChange]);
  return null;
}
