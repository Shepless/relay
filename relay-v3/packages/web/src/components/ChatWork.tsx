import {
  ArrowRightLeft,
  Brain,
  ChevronRight,
  CircleDot,
  FilePen,
  FileText,
  Globe,
  Loader2,
  Search,
  SquareTerminal,
  Trash2,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import { TerminalOutput } from './ansi';
import { activityOf, toolSummary, workSummary, type ActivityItem, type WorkItem } from './chat-exchanges';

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
export function WorkGroup({ items, live }: { readonly items: readonly WorkItem[]; readonly live: boolean }) {
  const [pinned, setPinned] = useState<boolean | null>(null);
  const open = pinned ?? live;
  return (
    <Expandable
      open={open}
      onToggle={setPinned}
      icon={live ? <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" /> : <CircleDot className="size-3.5 shrink-0" />}
      title={<span className="truncate">{live ? 'Working…' : workSummary(items)}</span>}
    >
      <div className="flex flex-col gap-0.5">
        {items.map((item) => (
          <WorkRow key={item.id} item={item} />
        ))}
      </div>
    </Expandable>
  );
}

function WorkRow({ item }: { readonly item: WorkItem }) {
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
        {typeof item.output === 'string' && <TerminalOutput text={item.output} className={DETAIL} streaming={isRunning(item.state)} />}
      </div>
    </Expandable>
  );
}

/** Whether a tool call is still going, so its output is still arriving. */
const isRunning = (state: string): boolean => state === 'pending' || state === 'running' || state === 'in_progress';

function ToolState({ state }: { readonly state: string }) {
  if (isRunning(state)) return <Loader2 aria-label="Running" className="size-3 shrink-0 animate-spin" />;
  if (state === 'failed' || state === 'error') return <X aria-label="Failed" className="size-3 shrink-0 text-destructive" />;
  return null;
}

/**
 * A quiet activity divider: a hairline with one plain line of what happened (a notice, a message Relay sent) and, when
 * it says more than that, its Details one click away. Never a raw command in a capsule.
 */
export function ActivityDivider({ item }: { readonly item: ActivityItem }) {
  const { summary, details } = activityOf(item);
  const [open, setOpen] = useState(false);
  return (
    <div data-activity className="flex flex-col gap-1 py-1 text-xs text-muted-foreground">
      <div className="flex items-center gap-3">
        <span className="h-px flex-1 bg-border" />
        <span className="max-w-[75%] min-w-0 truncate">{summary}</span>
        {details !== null && (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="shrink-0 rounded px-1 hover:text-foreground">
            Details
          </button>
        )}
        <span className="h-px flex-1 bg-border" />
      </div>
      {open && details !== null && <TerminalOutput text={details} className={cn(DETAIL, 'mx-auto w-full max-w-2xl')} />}
    </div>
  );
}
