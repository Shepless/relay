import { parseSurfaceDetails, renderSurface } from '@relay-v3/contract';
import { OwnerSurface } from './relay/OwnerSurface';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';
import { RelayLoader } from '../ui/relay-logo';
import { TerminalOutput } from './ansi';
import { activityOf, toolSummary, wakeOf, workSummary, type ActivityItem, type WakeMessage, type WakeTone, type WorkItem } from './chat-exchanges';
import { chatSurface } from './InlineCard';
import { Icon, Spinner, type IconName } from './relay/Icon';
import { StatusDot, type StatusTone } from './relay/Status';

/** Reads the full output of a tool call whose output the transcript cut short (`chat.itemBlob`), by its item id. */
export type LoadOutput = (itemId: number) => Promise<string>;
type ToolCallItem = Extract<WorkItem, { kind: 'tool_call' }>;

/** Each ACP tool kind's icon; a kind not listed is a wrench. */
const TOOL_ICONS: Readonly<Record<string, IconName>> = {
  read: 'file-text',
  edit: 'file-pen',
  delete: 'trash-2',
  move: 'arrow-right-left',
  search: 'search',
  execute: 'square-terminal',
  think: 'brain',
  fetch: 'globe',
};

const toolIcon = (toolKind: string | null): IconName => (toolKind !== null && Object.hasOwn(TOOL_ICONS, toolKind) ? (TOOL_ICONS[toolKind] ?? 'wrench') : 'wrench');

const ROW = 'flex max-w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-muted-foreground outline-none hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary touch-row';

/** A row that opens to its detail; `open` given makes it controlled. */
function Expandable({
  icon,
  title,
  children,
  open: given,
  onToggle,
}: {
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly children: ReactNode;
  readonly open?: boolean;
  readonly onToggle?: (open: boolean) => void;
}) {
  const [own, setOwn] = useState(false);
  const open = given ?? own;
  const toggle = () => (onToggle ?? setOwn)(!open);
  return (
    <div className="caption min-w-0">
      <button type="button" aria-expanded={open} onClick={toggle} className={ROW}>
        <Icon name="chevron-right" size={14} className={cn('transition-transform', open && 'rotate-90')} />
        {icon}
        {title}
      </button>
      {open && <div className="mt-1 ml-[1.4rem] border-l pl-3">{children}</div>}
    </div>
  );
}

const DETAIL = 'code overflow-x-auto rounded-md border bg-muted px-3 py-2 whitespace-pre-wrap text-muted-foreground';

export function ThinkingRow({ text }: { readonly text: string }) {
  return (
    <Expandable icon={<Icon name="brain" size={14} />} title="Thinking">
      <p className="small whitespace-pre-wrap text-muted-foreground">{text}</p>
    </Expandable>
  );
}

/** A tool call written into a reply as a fence: its name and summary, opening to what it returned. */
export function ToolDetailRow({ name, summary, detail, streaming }: { readonly name: string; readonly summary: string; readonly detail: string; readonly streaming?: boolean | undefined }) {
  return (
    <Expandable
      icon={<Icon name="wrench" size={14} />}
      title={
        <>
          <span className="code">{name}</span>
          {summary !== '' && <span className="truncate">{summary}</span>}
        </>
      }
    >
      <TerminalOutput text={detail} className={DETAIL} streaming={streaming} />
    </Expandable>
  );
}

/**
 * A run of Lead's work (thinking, tool calls, edits) as one block: open while it is being done, so the owner watches
 * it live, and folded to one summary line once the turn has answered. A click opens or folds it for good.
 */
export function WorkGroup({ items, live, loadOutput }: { readonly items: readonly WorkItem[]; readonly live: boolean; readonly loadOutput: LoadOutput }) {
  const [pinned, setPinned] = useState<boolean | null>(null);
  const open = pinned ?? live;
  return (
    <Expandable
      open={open}
      onToggle={setPinned}
      icon={live ? <RelayLoader className="size-3.5" /> : <Icon name="circle-check" size={14} />}
      title={<span className="truncate">{live ? 'Working…' : workSummary(items)}</span>}
    >
      <div className="flex flex-col gap-0.5">
        {items.map((item) => (
          <WorkRow key={item.id} item={item} loadOutput={loadOutput} />
        ))}
      </div>
    </Expandable>
  );
}

function WorkRow({ item, loadOutput }: { readonly item: WorkItem; readonly loadOutput: LoadOutput }) {
  if (item.kind === 'reasoning') return <ThinkingRow text={item.text} />;
  if (item.kind === 'edits') {
    return (
      <Expandable icon={<Icon name="file-pen" size={14} />} title={`Edited ${item.files.length} ${item.files.length === 1 ? 'file' : 'files'}`}>
        <ul className="code flex flex-col gap-0.5">
          {item.files.map((file) => (
            <li key={file.path} className="flex min-w-0 gap-2">
              <span className="min-w-0 flex-1 truncate">{file.path}</span>
              {file.added !== null && <span className="text-success">+{file.added}</span>}
              {file.removed !== null && <span className="text-destructive">−{file.removed}</span>}
            </li>
          ))}
        </ul>
      </Expandable>
    );
  }
  return (
    <Expandable
      icon={<Icon name={toolIcon(item.toolKind)} size={14} />}
      title={
        <>
          <span className="truncate">{toolSummary(item)}</span>
          <ToolState state={item.state} />
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-1">
        <p className="code break-all text-muted-foreground">{item.title}</p>
        {item.outputTruncated === true ? (
          <FullOutput item={item} loadOutput={loadOutput} />
        ) : (
          typeof item.output === 'string' && <TerminalOutput text={item.output} className={DETAIL} streaming={isRunning(item.state)} />
        )}
      </div>
    </Expandable>
  );
}

type Loaded = { readonly text: string } | { readonly failed: true } | null;

/**
 * A cut-short tool output, drawn only once its row is opened: the preview the transcript carried shows at once, and the
 * full text is read then (one `chat.itemBlob` call per opening, and again if a running call writes a newer blob) and
 * drawn in its place.
 */
function FullOutput({ item, loadOutput }: { readonly item: ToolCallItem; readonly loadOutput: LoadOutput }) {
  const [loaded, setLoaded] = useState<Loaded>(null);
  useEffect(() => {
    let current = true;
    setLoaded((prev) => (prev !== null && 'failed' in prev ? null : prev));
    loadOutput(item.id).then(
      (text) => current && setLoaded({ text }),
      () => current && setLoaded({ failed: true }),
    );
    return () => void (current = false);
  }, [item.id, item.outputBlobHash, loadOutput]);
  const text = loaded !== null && 'text' in loaded ? loaded.text : (item.output ?? '');
  return (
    <>
      {text !== '' && <TerminalOutput text={text} className={DETAIL} streaming={isRunning(item.state)} />}
      {loaded === null && (
        <p role="status" className="caption flex items-center gap-1.5 text-muted-foreground">
          <Spinner size={12} />
          Loading the full output
        </p>
      )}
      {loaded !== null && 'failed' in loaded && <p className="caption text-destructive">The full output could not be loaded.</p>}
    </>
  );
}

/** Whether a tool call is still going, so its output is still arriving. */
const isRunning = (state: string): boolean => state === 'pending' || state === 'running' || state === 'in_progress';

function ToolState({ state }: { readonly state: string }) {
  if (isRunning(state)) return <span role="img" aria-label="Running" className="inline-flex"><Spinner size={12} /></span>;
  if (state === 'failed' || state === 'error') return <span role="img" aria-label="Failed" className="inline-flex text-destructive"><Icon name="x" size={12} /></span>;
  return null;
}

export const TurnRetry = createContext<{ id: number; retry: () => void } | null>(null);

export function TurnFailure({ text, onRetry }: { text: string; onRetry: (() => unknown) | undefined }) {
  const { sentence, details, highlights } = parseSurfaceDetails(text);
  // Persisted notices contain the registry sentence, without the original cause field.
  const auth = renderSurface({ code: 'chat.turn_failed', params: { cause: 'auth' } });
  const busy = renderSurface({ code: 'problem.chat_busy' });
  const compact = renderSurface({ code: 'problem.chat_compact_failed' });
  const surface = [auth, busy, compact].find(candidate => sentence.startsWith(candidate.title) && sentence.includes(candidate.body))
    ?? renderSurface({ code: 'chat.turn_failed' });
  return <OwnerSurface variant="inline" surface={{ ...surface, highlights, details: details ?? (sentence.startsWith(surface.title) ? null : sentence) }}
    onRetry={onRetry} />;
}

/** Something that happened in the chat: mail that woke Lead reads as an envelope strip, anything else as a quiet divider. */
export function ActivityDivider({ item }: { readonly item: ActivityItem }) {
  const retry = useContext(TurnRetry);
  if (item.kind === 'notice' && item.noticeKind === 'error') {
    const { turnId } = item;
    return <TurnFailure text={item.text} onRetry={retry?.id === turnId ? retry.retry : undefined} />;
  }
  const wake = wakeOf(item);
  return wake === null ? <NoticeDivider item={item} /> : <WakeStrip messages={wake} at={item.at} />;
}

/**
 * A quiet activity divider: a hairline with one plain line of what happened (a notice, a message Relay sent) and, when
 * it says more than that, its Details one click away. Never a raw command in a capsule.
 */
function NoticeDivider({ item }: { readonly item: ActivityItem }) {
  const { summary, details } = activityOf(item);
  return (
    <Collapsible data-activity className={`${chatSurface} caption flex flex-col gap-1 px-3 py-1.5 text-muted-foreground`}>
      <div className="flex items-center gap-3">
        <Icon name="message-square" />
        <span className="min-w-0 flex-1 truncate">{summary}</span>
        {details !== null && <CollapsibleTrigger className="shrink-0 rounded-sm px-1 hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary touch-target">Details</CollapsibleTrigger>}
      </div>
      {details !== null && (
        <CollapsibleContent>
          <TerminalOutput text={details} className={cn(DETAIL, 'mx-auto w-full max-w-2xl')} />
        </CollapsibleContent>
      )}
    </Collapsible>
  );
}

const WAKE_TONE: Readonly<Record<WakeTone, StatusTone>> = { completed: 'completed', held: 'held', failed: 'failed', info: 'queued' };
/** Most pressing first: a batch's strip shows its worst news, and counts its tones in this order. */
const BY_SEVERITY: readonly WakeTone[] = ['failed', 'held', 'completed', 'info'];

/** A batch in one line: who wrote, and how many notes went each way (`2 completed · 1 held`). */
function batchSummary(messages: readonly WakeMessage[]): string {
  const senders = [...new Set(messages.map((message) => message.sender))].join(', ');
  const counts = BY_SEVERITY.flatMap((tone) => {
    const count = messages.filter((message) => message.tone === tone).length;
    if (count === 0) return [];
    return [tone === 'info' ? `${count} ${count === 1 ? 'message' : 'messages'}` : `${count} ${tone}`];
  });
  return `${senders} · ${counts.join(' · ')}`;
}

const clock = (at: number): string => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

function WakeStrip({ messages, at }: { readonly messages: readonly WakeMessage[]; readonly at: number }) {
  const [first] = messages;
  if (first === undefined) return null;
  const many = messages.length > 1;
  const worst = BY_SEVERITY.find((tone) => messages.some((message) => message.tone === tone)) ?? 'info';
  return (
    <Collapsible data-activity data-wake className="caption min-w-0 border-y border-edge tabular-nums">
      <CollapsibleTrigger className="group flex h-8 w-full touch-row items-center gap-2 px-1 text-left text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">
        <span className="relative shrink-0">
          <Icon name="mail" />
          <StatusDot tone={WAKE_TONE[worst]} className="absolute -top-0.5 -right-0.5 ring-1 ring-background" />
        </span>
        <strong className="max-w-32 truncate font-semibold text-foreground">{many ? `${messages.length} new` : first.sender}</strong>
        <span className={cn('min-w-0 flex-1 truncate text-muted-foreground', !many && 'group-data-[state=open]:invisible')}>{many ? batchSummary(messages) : first.headline}</span>
        <time dateTime={new Date(at).toISOString()} className="shrink-0 tabular-nums">
          {clock(at)}
        </time>
        <Icon name="chevron-right" size={16} className="transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none" />
      </CollapsibleTrigger>
      <CollapsibleContent className="mr-1 ml-7 border-t border-dashed border-edge">
        <ul className="divide-y divide-edge">
          {messages.map((message, index) => (
            <WakePreview key={index} message={message} batch={many} />
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

function WakePreview({ message, batch }: { readonly message: WakeMessage; readonly batch: boolean }) {
  return (
    <li className="space-y-1 py-2 [overflow-wrap:anywhere]">
      <p className="flex items-baseline gap-2">
        {batch && (
          <>
            <StatusDot tone={WAKE_TONE[message.tone]} />
            <strong className="max-w-32 font-semibold">{message.sender}</strong>
          </>
        )}
        <span className="min-w-0">{message.headline}</span>
      </p>
      {message.body !== '' && <p className="leading-relaxed whitespace-pre-wrap text-muted-foreground">{message.body}</p>}
    </li>
  );
}
