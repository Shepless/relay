import { ANNOTATE_LIMITS, type RpcInput } from '@relay-v3/contract';
import { useLayoutEffect, useRef, useState, type Dispatch, type FormEvent, type MouseEvent, type SetStateAction } from 'react';
import { messageOf } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { cn } from '../../ui/cn';
import { parseAnsi, stripAnsi } from '../ansi';
import { Badge } from '../relay/Badge';
import { Button, IconButton } from '../relay/Button';
import { Input, Select } from '../relay/Form';
import { usePreviewLog } from './usePreviewLog';

/** Matches the engine's `ConsoleAdapter` buffer, so every line the engine still holds can be shown and numbered. */
const KEEP_LINES = 2000;
/** The contract allows 4096 characters per write; one is the newline this adds. */
const STDIN_MAX_CHARS = 4095;

type Annotate = Extract<RpcInput<'preview.annotate'>, { kind: 'console' }>;
type Tag = Annotate['tag'];
const TAGS: readonly { readonly value: Tag; readonly label: string }[] = [
  { value: 'bug', label: 'Bug' },
  { value: 'performance', label: 'Performance' },
  { value: 'question', label: 'Question' },
  { value: 'note', label: 'Note' },
];
const isTag = (value: string): value is Tag => TAGS.some((tag) => tag.value === value);

/** An inclusive range of absolute line numbers; `anchor` is the line the range grew from. */
interface Selection {
  readonly anchor: number;
  readonly from: number;
  readonly to: number;
}

/**
 * The selection after `line` is picked. A range grows from its anchor on Shift-click, or on a phone (which has no Shift)
 * on a plain tap while only one line is selected; picking the one selected line again clears it.
 */
function pick(selection: Selection | null, line: number, shift: boolean, phone: boolean): Selection | null {
  if (selection !== null && (shift || (phone && selection.from === selection.to)) && selection.anchor !== line) {
    return { anchor: selection.anchor, from: Math.min(selection.anchor, line), to: Math.max(selection.anchor, line) };
  }
  if (selection !== null && selection.from === line && selection.to === line) return null;
  return { anchor: line, from: line, to: line };
}

/** What the engine needs to put a selection in context. */
interface ConsoleContext {
  readonly command: string;
  readonly target: string | null;
  readonly exitCode: number | null;
}

interface ConsoleViewProps {
  readonly projectId: string;
  readonly phone: boolean;
  /** Whether the running process takes standard input. */
  readonly canWrite: boolean;
  readonly context: ConsoleContext;
}

/** The console's output as numbered, ANSI-coloured lines the owner can select and send to Lead, with a standard input bar. */
export function ConsoleView({ projectId, phone, canWrite, context }: ConsoleViewProps) {
  const log = usePreviewLog(projectId, KEEP_LINES);
  const [selection, setSelection] = useState<Selection | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  // follows the tail while the reader is at it and nothing is selected
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element !== null && stuck.current && selection === null) element.scrollTop = element.scrollHeight;
  }, [log.lines, selection]);
  const onScroll = () => {
    const element = scroller.current;
    if (element !== null) stuck.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
  };
  const choose = (line: number, event: MouseEvent) => setSelection((now) => pick(now, line, event.shiftKey, phone));
  const docked = phone && selection !== null;
  // a reconnect reads the log from its start again, so the old line numbers would point at other lines
  const reconnect = () => {
    setSelection(null);
    log.retry();
  };
  return (
    <div className="relative flex h-full min-h-0 flex-col bg-background">
      <div ref={scroller} onScroll={onScroll} role="log" aria-live="polite" aria-label="Console output" className={cn('code min-h-0 flex-1 overflow-auto py-2', !phone && selection !== null && 'pb-20')}>
        {log.lines.length === 0 ? <p className="small px-4 py-2 text-muted-foreground">No output yet.</p> : null}
        {log.lines.map((text, index) => {
          const line = log.offset + index + 1;
          return <Line key={line} line={line} text={text} selected={selection !== null && line >= selection.from && line <= selection.to} onPick={choose} />;
        })}
      </div>
      {log.ended !== null && (
        <div role="alert" className="small flex shrink-0 items-center justify-between gap-2 border-t border-border px-4 py-2 text-destructive">
          <span className="min-w-0">{log.ended}</span>
          <Button size="sm" icon="rotate-cw" onClick={reconnect}>Reconnect</Button>
        </div>
      )}
      {canWrite && !docked ? <StdinBar projectId={projectId} phone={phone} /> : null}
      {selection !== null && (
        <SendBar projectId={projectId} phone={phone} selection={selection} log={log} context={context} bottom={canWrite ? 'bottom-16' : 'bottom-4'} onSelect={setSelection} />
      )}
    </div>
  );
}

interface LineProps {
  readonly line: number;
  readonly text: string;
  readonly selected: boolean;
  readonly onPick: (line: number, event: MouseEvent) => void;
}

function Line({ line, text, selected, onPick }: LineProps) {
  return (
    <div
      onClick={(event) => onPick(line, event)}
      aria-selected={selected}
      className={cn('grid cursor-pointer grid-cols-[34px_minmax(0,1fr)] gap-2 border-l-2 pr-4 pl-1 md:grid-cols-[44px_minmax(0,1fr)]', selected ? 'border-l-primary bg-primary/14' : 'border-l-transparent hover:bg-secondary')}
    >
      <span className="text-right text-muted-foreground tabular-nums select-none">{line}</span>
      <span className="whitespace-pre-wrap break-words">
        {parseAnsi(text).map((segment, at) => (
          <span key={at} className={cn(segment.colour, segment.bold && 'font-bold')}>{segment.text}</span>
        ))}
      </span>
    </div>
  );
}

interface SendBarProps {
  readonly projectId: string;
  readonly phone: boolean;
  readonly selection: Selection;
  readonly log: { readonly lines: readonly string[]; readonly offset: number };
  readonly context: ConsoleContext;
  /** Where the desktop pill floats: above the stdin bar when there is one. */
  readonly bottom: 'bottom-4' | 'bottom-16';
  readonly onSelect: Dispatch<SetStateAction<Selection | null>>;
}

/** The selected lines without colour codes, or null once any of them has slid out of the kept window. */
function linesOf(log: SendBarProps['log'], selection: Selection): string[] | null {
  const start = selection.from - log.offset - 1;
  const end = selection.to - log.offset;
  // a negative bound would slice from the tail and send unrelated lines under this range
  if (start < 0 || end > log.lines.length) return null;
  return log.lines.slice(start, end).map((text) => stripAnsi(text));
}

/** The selected range, tagged and noted, sent to Lead as a `preview.annotate`: a floating pill on a desktop, docked on a phone. */
function SendBar({ projectId, phone, selection, log, context, bottom, onSelect }: SendBarProps) {
  const socket = useTransport();
  const [tag, setTag] = useState<Tag>('bug');
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const count = selection.to - selection.from + 1;
  const lines = linesOf(log, selection);
  const problem = count > ANNOTATE_LIMITS.consoleLines ? `Select at most ${ANNOTATE_LIMITS.consoleLines} lines` : lines === null ? 'Part of the selection has scrolled out of the log' : null;
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (sending || problem !== null) return;
    setSending(true);
    setError(null);
    const input: Annotate = { kind: 'console', fromLine: selection.from, toLine: selection.to, lines: lines ?? [], tag, note: note.trim(), command: context.command, target: context.target, exitCode: context.exitCode };
    socket
      .call('preview.annotate', input, projectId)
      // a slow answer must not clear a selection made since, even if the bar unmounted in between
      .then(() => onSelect((now) => (now === selection ? null : now)))
      .catch((failure: unknown) => setError(messageOf(failure)))
      .finally(() => setSending(false));
  };
  const size = phone ? 'touch' : 'sm';
  const range = <Badge variant="outline">{count === 1 ? `Line ${selection.from}` : `Lines ${selection.from}–${selection.to}`}</Badge>;
  const tagSelect = <Select aria-label="Tag" size={size} value={tag} options={TAGS} onValueChange={(value) => isTag(value) && setTag(value)} />;
  const clear = <IconButton icon="x" label="Clear selection" size={size} onClick={() => onSelect(null)} />;
  const noteInput = <Input aria-label="Note for Lead" size={size} className="min-w-0 flex-1" placeholder="Add a note (optional)" value={note} onChange={(event) => setNote(event.target.value)} />;
  const submit = <Button type="submit" variant="primary" size={size} icon="send" disabled={sending || problem !== null} title={problem ?? undefined}>Send to Lead</Button>;
  return (
    <form onSubmit={send} aria-label="Send selection to Lead" className={cn(phone ? 'shrink-0 border-t border-border bg-card p-3' : cn('absolute left-1/2 w-[min(720px,calc(100%-32px))] -translate-x-1/2 rounded-lg border border-primary/45 bg-card p-2 shadow-lg', bottom))}>
      {phone ? (
        <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2">
          {range}
          {tagSelect}
          {clear}
          <span className="col-span-2 flex min-w-0">{noteInput}</span>
          {submit}
        </div>
      ) : (
        <div className="flex items-center gap-2">{range}{tagSelect}{noteInput}{clear}{submit}</div>
      )}
      {(error ?? problem) !== null && <p role="alert" className="caption mt-1.5 text-destructive">{error ?? problem}</p>}
    </form>
  );
}

/** Writes a line to the running process's standard input. */
function StdinBar({ projectId, phone }: { readonly projectId: string; readonly phone: boolean }) {
  const socket = useTransport();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (sending || text === '') return;
    setSending(true);
    setError(null);
    socket
      .call('preview.control', { action: 'stdin', data: `${text}\n` }, projectId)
      .then(() => setText(''))
      .catch((failure: unknown) => setError(messageOf(failure)))
      .finally(() => setSending(false));
  };
  return (
    <form onSubmit={submit} aria-label="Standard input" className="shrink-0 border-t border-border bg-card p-2">
      <div className="flex items-center gap-2">
        <Input code aria-label="Standard input" size={phone ? 'touch' : 'md'} className="min-w-0 flex-1" placeholder="Write to stdin…" maxLength={STDIN_MAX_CHARS} value={text} onChange={(event) => setText(event.target.value)} />
        <Button type="submit" size={phone ? 'touch' : 'md'} icon="corner-down-left" disabled={sending || text === ''}>Send</Button>
      </div>
      {error !== null && <p role="alert" className="caption mt-1.5 text-destructive">{error}</p>}
    </form>
  );
}
