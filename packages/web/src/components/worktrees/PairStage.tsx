import type { RenderedSurface, SessionId } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useLocation } from '../../layouts/nav';
import { useRightRailSlot } from '../../layouts/header-slot';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { PreviewPane } from '../preview/PreviewPane';
import { SegmentedControl } from '../relay/SegmentedControl';
import { ResizableSidePane } from '../relay/Templates';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { ChangedFilesList } from '../diff/ChangedFilesList';
import { useFullFiles, type Diff, type DiffFileData } from '../diff/diff-state';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Skeleton } from '../relay/Extras';
import { EmptyState } from '../relay/Panel';
import { Icon } from '../relay/Icon';
import type { Workspace } from './worktree-state';

/** The workspace's live diff: read when opened and again whenever `signal` changes (the chat moved), never while a read is in flight. */
export function useWorkspaceDiff(projectId: string, sessionId: SessionId, signal: string, enabled: boolean) {
  const socket = useTransport();
  const [state, setState] = useState<{ diff: Diff | null; error: RenderedSurface | null }>({ diff: null, error: null });
  const reading = useRef(false);
  const again = useRef(false);
  const read = useCallback(async () => {
    if (reading.current) { again.current = true; return; }
    reading.current = true;
    try {
      const answer = await socket.call('git.workspace', { op: 'diff', sessionId }, projectId);
      if (answer.op === 'diff') setState({ diff: answer.diff, error: null });
    } catch (failure) {
      setState((now) => ({ ...now, error: describeSurface(failure) }));
    }
    reading.current = false;
    if (again.current) { again.current = false; void read(); }
  }, [socket, projectId, sessionId]);
  useEffect(() => { if (enabled) void read(); }, [read, signal, enabled]);
  const load = useCallback(async (path: string, startLine?: number): Promise<DiffFileData> => {
    const answer = await socket.call('git.workspace', { op: 'diff', sessionId, path, ...(startLine === undefined ? {} : { startLine }) }, projectId);
    const file = answer.op === 'diff' ? answer.diff.files[0] : undefined;
    if (file === undefined) throw new Error('The file is no longer in the diff.');
    return file;
  }, [socket, projectId, sessionId]);
  return { ...state, retry: read, load };
}

type WorkspaceDiff = ReturnType<typeof useWorkspaceDiff>;

/** What the note over the changes says, by where the prototype stands. */
const DIFF_NOTE: Readonly<Record<Workspace['state'], string>> = {
  working: 'Updating as the agent works.', handed_to_lead: 'Locked while Lead inspects it.', handed_off: 'Sent for review', discarded: '',
};

function PairFiles({ diff, load }: { readonly diff: Diff; readonly load: WorkspaceDiff['load'] }) {
  const full = useFullFiles(diff);
  return <ChangedFilesList files={full.files} review={{ full, load }} />;
}

/** What changed since main, updating as the agent works; a handed-off workspace shows what was sent. */
function PairDiff({ changes, state }: { readonly changes: WorkspaceDiff; readonly state: Workspace['state'] }) {
  const { diff, error, retry, load } = changes;
  if (diff === null) {
    return error === null ? (
      <div role="status" aria-label="Loading changes" aria-busy="true" className="flex flex-col gap-2 p-4">
        {['w-1/2', 'w-3/5', 'w-1/3'].map((width) => <Skeleton key={width} className={`shimmer h-4 ${width}`} />)}
      </div>
    ) : (
      <OwnerSurface variant="inline" prefix="Couldn’t read the changes" surface={error} onRetry={retry} />
    );
  }
  if (diff.files.length === 0) return <EmptyState size="panel" icon="file-pen" title="No changes yet" description="Edits show up here as the agent makes them." />;
  return (
    <div className="flex min-w-0 flex-col gap-2 p-3">
      <p role="status" className="small text-muted-foreground">{DIFF_NOTE[state]}</p>
      {error !== null && <OwnerSurface variant="inline" prefix="Couldn’t read the changes" surface={error} onRetry={retry} />}
      <PairFiles diff={diff} load={load} />
    </div>
  );
}

interface StageProps {
  readonly showChat: boolean;
  readonly state: Workspace['state'];
  readonly files: number | null;
  readonly changes: WorkspaceDiff;
  readonly chat: (visible: boolean) => ReactNode;
}

function watchViewport(update: () => void) {
  window.addEventListener('resize', update);
  return () => window.removeEventListener('resize', update);
}

type Pane = 'chat' | 'diff' | 'preview';

function useSelectedPane(phone: boolean, showChat: boolean) {
  const [pane, setPane] = useState<Pane>('chat');
  const { params, settings } = useLocation();
  if (phone && pane !== 'chat' && (showChat || (!settings && params.has('at')))) setPane('chat');
  const selected = !phone && pane === 'chat' ? 'preview' : pane;
  return [selected, setPane] as const;
}

export function PairStage({ showChat, state, files, changes, chat }: StageProps) {
  const phone = useMediaQuery(BELOW_MD);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const [selected, setPane] = useSelectedPane(phone, showChat);
  const items = [
    { value: 'chat', label: <><Icon name="message-square" />Chat</> },
    { value: 'preview', label: <><Icon name="eye" />Preview</> },
    { value: 'diff', label: <><Icon name="file-diff" />Diff</>, count: files ?? '' },
  ];
  const tabs = <SegmentedControl aria-label="Show" size={phone ? 'touch' : 'slim'} block
    items={phone ? items : items.slice(1)} value={selected} onValueChange={(value) => setPane(value as Pane)} />;
  const stage = <StageContent selected={selected} changes={changes} state={state} toolbar={toolbar} />;
  if (phone) return (
    <>
      <div className="shrink-0 border-b border-hairline px-3 py-2">{tabs}</div>
      {chat(selected === 'chat')}
      {selected !== 'chat' && stage}
    </>
  );
  return <DesktopStage tabs={tabs} setToolbar={setToolbar} showChat={showChat} chat={chat}>{stage}</DesktopStage>;
}

function StageContent({ selected, changes, state, toolbar }: Omit<StageProps, 'chat' | 'files' | 'showChat'> & {
  readonly selected: Pane;
  readonly toolbar: HTMLElement | null;
}) {
  if (selected === 'diff') return <div className="min-h-0 min-w-0 flex-1 overflow-y-auto"><PairDiff changes={changes} state={state} /></div>;
  if (state === 'handed_off') return <EmptyState size="panel" icon="eye" title="This preview has closed" description="This prototype was handed off." />;
  if (!changes.diff && changes.error) return <OwnerSurface variant="inline" surface={changes.error} onRetry={changes.retry} />;
  return <PreviewPane toolbar={toolbar} />;
}

function DesktopStage({ chat, showChat, tabs, setToolbar, children }: {
  readonly chat: StageProps['chat'];
  /** Something was drafted for the agent, so the chat has to be on screen. */
  readonly showChat: boolean;
  readonly tabs: ReactNode;
  readonly setToolbar: (element: HTMLDivElement | null) => void;
  readonly children: ReactNode;
}) {
  const slot = useRightRailSlot();
  const [expanded, setExpanded] = useState(false);
  if (expanded && showChat) setExpanded(false);
  const width = useSyncExternalStore(watchViewport, () => window.innerWidth);
  // Reserve room for the chat header after the navigation rail takes its share.
  const available = slot?.parentElement?.clientWidth || width;
  const maxWidth = Math.max(340, Math.min(Math.floor(width * 0.8), available - 320));
  const rail = (
    <ResizableSidePane storageKey="relay.workspace.width" minWidth={340} maxWidth={maxWidth} defaultWidth={width * 0.4375}
      ariaLabel="Changes and preview" collapseLabel="Collapse panel" expandLabel="Show panel"
      expanded={expanded} onToggleExpand={() => setExpanded(!expanded)}
      header={<div className="@container flex w-full items-center gap-1"><div className="min-w-0 flex-1 [&_button]:gap-1 [&_button]:px-0.5">{tabs}</div><div ref={setToolbar} /></div>}>
      {children}
    </ResizableSidePane>
  );
  return <div className="flex min-h-0 flex-1">{chat(!expanded)}{slot ? createPortal(rail, slot) : rail}</div>;
}
