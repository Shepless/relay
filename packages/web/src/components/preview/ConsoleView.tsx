import { OwnerSurface } from '../relay/OwnerSurface';
import { ANNOTATE_LIMITS, type SessionId, type RpcInput, type RenderedSurface } from '@relay-v3/contract';
import { useLayoutEffect, useRef, useState, type Dispatch, type FormEvent, type MouseEvent, type SetStateAction } from 'react';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { cn } from '../../ui/cn';
import { parseAnsi, stripAnsi } from '../ansi';
import { Badge } from '../relay/Badge';
import { Button, IconButton } from '../relay/Button';
import { Input } from '../relay/Form';
import { usePreviewLog } from './usePreviewLog';

/** Matches the engine's `ConsoleAdapter` buffer, so every line the engine still holds can be shown and numbered. */
const KEEP_LINES = 2000;
/** The contract allows 4096 characters per write; one is the newline this adds. */
const STDIN_MAX_CHARS = 4095;

type Annotate = Extract<RpcInput<'preview.annotate'>, { kind: 'console' }>;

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
  readonly sessionId?: SessionId | undefined;
  readonly onSent?: (() => void) | undefined;
  readonly projectId: string;
  readonly phone: boolean;
  /** Whether the running process takes standard input. */
  readonly canWrite: boolean;
  readonly context: ConsoleContext;
}

/** The console's output as numbered, ANSI-coloured lines the owner can select and send to Lead, with a standard input bar. */
export function ConsoleView({ projectId, sessionId, onSent, phone, canWrite, context }: ConsoleViewProps) {
  const log = usePreviewLog(projectId, KEEP_LINES, undefined, sessionId);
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
      {canWrite && !docked ? <StdinBar sessionId={sessionId} projectId={projectId} /> : null}
      {selection !== null && (
        <SendBar sessionId={sessionId} onSent={onSent} projectId={projectId} phone={phone} selection={selection} log={log} context={context} bottom={canWrite ? 'bottom-16' : 'bottom-4'} onSelect={setSelection} />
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

interface SendBarProps extends Omit<ConsoleViewProps, 'canWrite'> {
  readonly selection: Selection;
  readonly log: { readonly lines: readonly string[]; readonly offset: number };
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

function selectionProblem(count: number, lines: readonly string[] | null): string | null {
  if (count > ANNOTATE_LIMITS.consoleLines) return `Select at most ${ANNOTATE_LIMITS.consoleLines} lines`;
  return lines === null ? 'Part of the selection has scrolled out of the log' : null;
}

/** The selected range and note sent to Lead as `preview.annotate` (tag-free bar, always sent as `tag: 'bug'`). */
function SendBar({ projectId, sessionId, onSent, phone, selection, log, context, bottom, onSelect }: SendBarProps) {
  const socket = useTransport();
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const count = selection.to - selection.from + 1;
  const lines = linesOf(log, selection);
  const problem = selectionProblem(count, lines);
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (sending || problem !== null) return;
    setSending(true);
    setError(null);
    const input: Annotate = { ...(sessionId && { sessionId }), kind: 'console', fromLine: selection.from, toLine: selection.to, lines: lines ?? [], tag: 'bug', note: note.trim(), command: context.command, target: context.target, exitCode: context.exitCode };
    socket
      .call('preview.annotate', input, projectId)
      // a slow answer must not clear a selection made since, even if the bar unmounted in between
      .then(() => {
        if (sessionId) onSent?.();
        onSelect((now) => (now === selection ? null : now));
      })
      .catch((failure: unknown) => setError(describeSurface(failure)))
      .finally(() => setSending(false));
  };
  const recipient = sessionId ? 'workspace' : 'Lead';
  const range = <Badge variant="outline" className="shrink-0 rounded-full border-raised-edge tabular-nums">{count === 1 ? `Line ${selection.from}` : `Lines ${selection.from}–${selection.to}`}</Badge>;
  const clear = <IconButton icon="x" label="Clear selection" size="sm" onClick={() => onSelect(null)} />;
  const noteInput = (
    <Input
      variant="ghost"
      aria-label={`Note for ${recipient}`}
      placeholder="Add feedback…"
      value={note}
      onChange={(event) => setNote(event.target.value)}
      className={cn('flex-1', phone ? 'h-10' : 'h-[30px]')}
    />
  );
  const submit = <Button type="submit" variant="primary" size={phone ? 'md' : 'sm'} icon="send" disabled={sending || problem !== null} title={problem ?? undefined}>Send to {recipient}</Button>;
  return (
    <form
      onSubmit={send}
      aria-label={`Send selection to ${recipient}`}
      className={cn(
        phone
          ? 'shrink-0 border-t border-hairline bg-composer px-2 pt-1.5 pb-2'
          : cn('absolute left-1/2 w-[min(720px,calc(100%-32px))] -translate-x-1/2 rounded-[12px] border border-raised-edge bg-composer/95 py-1.5 pr-1.5 pl-2.5 shadow-glass backdrop-blur-md', bottom),
      )}
    >
      {phone ? (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2 pl-1">
            {range}
            {clear}
          </div>
          <div className="flex items-center gap-2">
            {noteInput}
            {submit}
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2">{range}{noteInput}{submit}{clear}</div>
      )}
      {error !== null ? <OwnerSurface variant="inline" className="mt-1.5" surface={error} />
        : problem !== null && <p role="alert" className="caption mt-1.5 px-1 text-destructive">{problem}</p>}
    </form>
  );
}

/** Writes a line to the running process's standard input. */
function StdinBar({ projectId, sessionId }: Pick<ConsoleViewProps, 'projectId' | 'sessionId'>) {
  const socket = useTransport();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (sending || text === '') return;
    setSending(true);
    setError(null);
    socket
      .call('preview.control', { action: 'stdin', ...(sessionId && { sessionId }), data: `${text}\n` }, projectId)
      .then(() => setText(''))
      .catch((failure: unknown) => setError(describeSurface(failure)))
      .finally(() => setSending(false));
  };
  return (
    <form onSubmit={submit} aria-label="Standard input" className="shrink-0 border-t border-border bg-card p-2">
      <div className="flex items-center gap-2">
        <Input code aria-label="Standard input" size="md" className="min-w-0 flex-1" placeholder="Write to stdin…" maxLength={STDIN_MAX_CHARS} value={text} onChange={(event) => setText(event.target.value)} />
        <Button type="submit" size="md" icon="corner-down-left" disabled={sending || text === ''}>Send</Button>
      </div>
      {error !== null && <OwnerSurface variant="inline" className="mt-1.5" surface={error} />}
    </form>
  );
}
