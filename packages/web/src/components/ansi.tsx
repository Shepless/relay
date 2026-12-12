import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';

/**
 * Every code, diff, JSON, terminal and tool-output block past this many lines folds: source to its first lines (where a
 * reader starts), terminal output to its last (what a reader of a command looks at).
 */
export const FOLD_LINES = 24;

/** The 8 ANSI colours (normal and bright alike) as dark theme tokens: never a raw terminal palette. */
const COLOURS = ['text-muted-foreground', 'text-destructive', 'text-success', 'text-warning', 'text-info', 'text-primary', 'text-info', 'text-foreground'] as const;

/**
 * Any ECMA-48 escape sequence: CSI (`ESC [ … final`), OSC (`ESC ] … BEL|ST`), nF (`ESC (B`: intermediates then a
 * final), a two-byte `ESC x` (`ESC =`, `ESC 7`, `ESC c`), or a lone ESC. Only CSI `m` (SGR) is read.
 */
const ESCAPE = /\x1b(?:\[([0-?]*)[ -/]*([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[ -/]*[0-~]?)/g;

interface Segment {
  readonly text: string;
  readonly colour: string | null;
  readonly bold: boolean;
}

interface Style {
  colour: string | null;
  bold: boolean;
}

/**
 * Applies one SGR's parameters to `style`: reset, bold, foreground colours; any other is skipped. Extended colours
 * (`38` fore, `48` back, `58` underline) are skipped with their arguments: colon-separated ones (`38:2::r:g:b`) sit in
 * their own `;` token, semicolon-separated ones (`38;5;n`, `38;2;r;g;b`) are the tokens after it.
 */
function applySgr(params: string, style: Style): void {
  const tokens = params.split(';');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] ?? '';
    const code = Number(token.split(':')[0]) || 0;
    if (!EXTENDED.has(code)) applyCode(code, style);
    else if (!token.includes(':')) i += EXTENDED_ARGS[Number(tokens[i + 1])] ?? 1;
  }
}

/** The SGR codes that set an extended colour, and how many `;` arguments follow one by its mode (`5` palette, `2` RGB). */
const EXTENDED: ReadonlySet<number> = new Set([38, 48, 58]);
const EXTENDED_ARGS: Readonly<Record<number, number>> = { 5: 2, 2: 4 };

/** The foreground colour token an SGR code sets (normal 30–37, bright 90–97), or undefined for any other code. */
const colourOf = (code: number): string | undefined => (code >= 90 ? COLOURS[code - 90] : code >= 30 ? COLOURS[code - 30] : undefined);

function applyCode(code: number, style: Style): void {
  if (code === 0) Object.assign(style, { colour: null, bold: false });
  else if (code === 1 || code === 22) style.bold = code === 1;
  else if (code === 39) style.colour = null;
  else style.colour = colourOf(code) ?? style.colour;
}

/** An SGR whose ESC was lost on the way (`[1;32m`, `[0m`): read as one only where asked, in an `ansi` fence. */
const BARE_SGR = /(?<!\x1b)\[([0-9;]*)m/g;

/**
 * Terminal text as styled runs: SGR colour and bold kept, every other escape sequence dropped. With `bareSgr`, an SGR
 * missing its ESC is read as one too.
 */
export function parseAnsi(text: string, bareSgr = false): Segment[] {
  const crlf = text.replace(/\r\n/g, '\n');
  const source = bareSgr ? crlf.replace(BARE_SGR, '\x1b[$1m') : crlf;
  const segments: Segment[] = [];
  const style: Style = { colour: null, bold: false };
  let last = 0;
  const push = (part: string) => {
    if (part !== '') segments.push({ text: part, colour: style.colour, bold: style.bold });
  };
  for (const match of source.matchAll(ESCAPE)) {
    push(source.slice(last, match.index));
    if (match[2] === 'm') applySgr(match[1] ?? '', style);
    last = match.index + match[0].length;
  }
  push(source.slice(last));
  return segments;
}

/** Terminal text with every escape sequence (and, with `bareSgr`, every bare SGR) removed: what Copy copies. */
export const stripAnsi = (text: string, bareSgr = false): string => parseAnsi(text, bareSgr).map((segment) => segment.text).join('');

/** Whether `text` holds any escape sequence. */
export const hasAnsi = (text: string): boolean => text.includes('\x1b');

/** `segments` without their first `count` lines. */
function dropLines(segments: readonly Segment[], count: number): Segment[] {
  let left = count;
  const kept: Segment[] = [];
  for (const segment of segments) {
    if (left === 0) {
      kept.push(segment);
      continue;
    }
    let from = 0;
    while (left > 0) {
      const newline = segment.text.indexOf('\n', from);
      if (newline < 0) break;
      from = newline + 1;
      left--;
    }
    if (left === 0 && from < segment.text.length) kept.push({ ...segment, text: segment.text.slice(from) });
  }
  return kept;
}

const lineCount = (segments: readonly Segment[]): number => {
  const text = segments.map((segment) => segment.text).join('').replace(/\n$/, '');
  return text === '' ? 0 : text.split('\n').length;
};

/**
 * A block folded past `FOLD_LINES` of its `lines`, keeping its `head` or tail: `children(folded)` draws it, with a short
 * fade at the cut edge and a Show all / Show less toggle below it. Show less brings the block's top back into view. A
 * block still `streaming` never folds, so text being written is never hidden.
 */
export function Fold({
  lines,
  keep,
  streaming = false,
  toggleClassName,
  children,
}: {
  readonly lines: number;
  readonly keep: 'head' | 'tail';
  readonly streaming?: boolean | undefined;
  /** Extra classes for the toggle, e.g. an inset inside a padding-free frame. */
  readonly toggleClassName?: string | undefined;
  readonly children: (folded: boolean) => ReactNode;
}) {
  const [all, setAll] = useState(false);
  const top = useRef<HTMLDivElement>(null);
  const scrollBack = useRef(false);
  useLayoutEffect(() => {
    if (all || !scrollBack.current) return;
    scrollBack.current = false;
    top.current?.scrollIntoView({ block: 'nearest' });
  }, [all]);
  const foldable = !streaming && lines > FOLD_LINES;
  const folded = foldable && !all;
  const toggle = () => {
    scrollBack.current = all;
    setAll(!all);
  };
  return (
    <div ref={top} className="flex min-w-0 flex-col">
      <div className="relative min-w-0">
        {children(folded)}
        {folded && (
          <div aria-hidden data-fade={keep === 'head' ? 'bottom' : 'top'} className={cn('pointer-events-none absolute inset-x-0 h-8 from-muted to-transparent', keep === 'head' ? 'bottom-0 bg-linear-to-t' : 'top-0 bg-linear-to-b')} />
        )}
      </div>
      {foldable && (
        <button
          type="button"
          aria-expanded={all}
          onClick={toggle}
          className={cn('mt-1 self-start rounded px-1.5 py-0.5 text-[11px] text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50', toggleClassName)}
        >
          {all ? 'Show less' : `Show all ${lines} lines`}
        </button>
      )}
    </div>
  );
}

/**
 * Terminal or tool output: ANSI colours as theme tokens, no raw escape codes, and past `FOLD_LINES` lines folded to its
 * tail. `className` styles the `pre`, `toggleClassName` the fold toggle; `bareSgr` reads SGRs missing their ESC too.
 */
export function TerminalOutput({
  text,
  className,
  streaming,
  toggleClassName,
  bareSgr = false,
}: {
  readonly text: string;
  readonly className?: string;
  readonly streaming?: boolean | undefined;
  readonly toggleClassName?: string | undefined;
  readonly bareSgr?: boolean;
}) {
  const segments = useMemo(() => parseAnsi(text, bareSgr), [text, bareSgr]);
  const lines = useMemo(() => lineCount(segments), [segments]);
  return (
    <Fold lines={lines} keep="tail" streaming={streaming} toggleClassName={toggleClassName}>
      {(folded) => (
        <pre className={className}>
          {(folded ? dropLines(segments, lines - FOLD_LINES) : segments).map((segment, index) =>
            segment.colour === null && !segment.bold ? (
              segment.text
            ) : (
              <span key={index} className={cn(segment.colour, segment.bold && 'font-bold')}>
                {segment.text}
              </span>
            ),
          )}
        </pre>
      )}
    </Fold>
  );
}
