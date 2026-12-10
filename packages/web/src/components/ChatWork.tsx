import {
  ArrowRightLeft,
  Brain,
  ChevronRight,
  CircleDot,
  FilePen,
  FileText,
  Globe,
  Inbox,
  Loader2,
  Search,
  SquareTerminal,
  Trash2,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Badge } from '../ui/badge';
import { Card } from '../ui/card';
import { cn } from '../ui/cn';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';
import { RelayLoader } from '../ui/relay-logo';
import { StatusDot, type StatusTone } from '../ui/status-dot';
import { TerminalOutput } from './ansi';
import { activityOf, toolSummary, wakeOf, workSummary, type ActivityItem, type WakeMessage, type WakeTone, type WorkItem } from './chat-exchanges';

/** Reads the full output of a tool call whose output the transcript cut short (`chat.itemBlob`), by its item id. */
export type LoadOutput = (itemId: number) => Promise<string>;
type ToolCallItem = Extract<WorkItem, { kind: 'tool_call' }>;

/** Each ACP tool kind's icon; a kind not listed is a wrench. */
const TOOL_ICONS: Readonly<Record<string, LucideIcon>> = {
  read: FileText,
  edit: FilePen,
  delete: Trash2,
  move: ArrowRightLeft,
  search: Search,
  execute: SquareTerminal,
  think: Brain,
  fetch: Globe,
};

const toolIcon = (toolKind: string | null): LucideIcon => (toolKind !== null && Object.hasOwn(TOOL_ICONS, toolKind) ? (TOOL_ICONS[toolKind] ?? Wrench) : Wrench);

const ROW = 'flex max-w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50';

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
    <div className="min-w-0 text-xs">
      <button type="button" aria-expanded={open} onClick={toggle} className={ROW}>
        <ChevronRight className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-90')} />
        {icon}
        {title}
      </button>
      {open && <div className="mt-1 ml-[1.4rem] border-l pl-3">{children}</div>}
    </div>
  );
}

const DETAIL = 'overflow-x-auto rounded-md border bg-muted px-3 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-muted-foreground';

export function ThinkingRow({ text }: { readonly text: string }) {
  return (
    <Expandable icon={<Brain className="size-3.5 shrink-0" />} title="Thinking">
      <p className="text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">{text}</p>
    </Expandable>
  );
}

/** A tool call written into a reply as a fence: its name and summary, opening to what it returned. */
export function ToolDetailRow({ name, summary, detail, streaming }: { readonly name: string; readonly summary: string; readonly detail: string; readonly streaming?: boolean | undefined }) {
  return (
    <Expandable
      icon={<Wrench className="size-3.5 shrink-0" />}
      title={
        <>
          <span className="font-mono">{name}</span>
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
      icon={live ? <RelayLoader className="size-3.5" /> : <CircleDot className="size-3.5 shrink-0" />}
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
      <Expandable icon={<FilePen className="size-3.5 shrink-0" />} title={`Edited ${item.files.length} ${item.files.length === 1 ? 'file' : 'files'}`}>
        <ul className="flex flex-col gap-0.5 font-mono text-[11px]">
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
  const Icon = toolIcon(item.toolKind);
  return (
    <Expandable
      icon={<Icon className="size-3.5 shrink-0" />}
      title={
        <>
          <span className="truncate">{toolSummary(item)}</span>
          <ToolState state={item.state} />
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-1">
        <p className="font-mono text-[11px] break-all text-muted-foreground">{item.title}</p>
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
        <p role="status" className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <Loader2 className="size-3 animate-spin" />
          Loading the full output
        </p>
      )}
      {loaded !== null && 'failed' in loaded && <p className="text-[11px] text-destructive">The full output could not be loaded.</p>}
    </>
  );
}

/** Whether a tool call is still going, so its output is still arriving. */
const isRunning = (state: string): boolean => state === 'pending' || state === 'running' || state === 'in_progress';

function ToolState({ state }: { readonly state: string }) {
  if (isRunning(state)) return <Loader2 aria-label="Running" className="size-3 shrink-0 animate-spin" />;
  if (state === 'failed' || state === 'error') return <X aria-label="Failed" className="size-3 shrink-0 text-destructive" />;
  return null;
}

/** Something that happened in the chat: mail that woke Lead reads as an envelope strip, anything else as a quiet divider. */
export function ActivityDivider({ item }: { readonly item: ActivityItem }) {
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
    <Collapsible data-activity className="flex flex-col gap-1 py-1 text-xs text-muted-foreground">
      <div className="flex items-center gap-3">
        <span className="h-px flex-1 bg-border" />
        <span className="max-w-[75%] min-w-0 truncate">{summary}</span>
        {details !== null && <CollapsibleTrigger className="shrink-0 rounded px-1 hover:text-foreground">Details</CollapsibleTrigger>}
        <span className="h-px flex-1 bg-border" />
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

/**
 * Mail that woke Lead, as a slim envelope strip: the worst news's dot, who sent it (or how many), one line of what it
 * says and when; the whole strip opens to one card per note.
 */
function WakeStrip({ messages, at }: { readonly messages: readonly WakeMessage[]; readonly at: number }) {
  const [first] = messages;
  if (first === undefined) return null;
  const many = messages.length > 1;
  const worst = BY_SEVERITY.find((tone) => messages.some((message) => message.tone === tone)) ?? 'info';
  return (
    <Collapsible data-activity data-wake className="flex min-w-0 flex-col gap-1.5 py-1 text-xs">
      <CollapsibleTrigger className="group flex h-8 w-full min-w-0 items-center gap-2 rounded-lg border border-border/60 bg-muted/70 px-2.5 text-left text-muted-foreground hover:bg-accent hover:text-foreground">
        <Inbox className="size-3.5 shrink-0" />
        <Badge variant="outline" shape="pill" size="xs" className="max-w-32 gap-1.5">
          <StatusDot tone={WAKE_TONE[worst]} size="xs" />
          <span className="truncate">{many ? `${messages.length} new` : first.sender}</span>
        </Badge>
        <span className="min-w-0 flex-1 truncate">{many ? batchSummary(messages) : first.headline}</span>
        <time dateTime={new Date(at).toISOString()} className="shrink-0 font-mono text-[11px]">
          {clock(at)}
        </time>
        <ChevronRight className="size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none" />
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-1.5">
        {messages.map((message, index) => (
          <WakeCard key={index} message={message} />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

function WakeCard({ message }: { readonly message: WakeMessage }) {
  return (
    <Card className="gap-1.5 p-3 shadow-none">
      <p className="flex min-w-0 items-center gap-2">
        <StatusDot tone={WAKE_TONE[message.tone]} size="xs" />
        <span className="shrink-0 font-medium">{message.sender}</span>
        <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{message.headline}</span>
      </p>
      {message.body !== '' && <p className="leading-relaxed whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{message.body}</p>}
    </Card>
  );
}
