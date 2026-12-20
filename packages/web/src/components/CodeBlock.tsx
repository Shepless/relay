import { memo, useMemo, useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import { FOLD_LINES, Fold, hasAnsi, stripAnsi, TerminalOutput } from './ansi';
import { Button, IconButton } from './relay/Button';

/**
 * One token class per match, in order: comments, strings, numbers, keywords. Deliberately small: it colours what most
 * languages share instead of parsing any one of them, so a code block never waits on a grammar.
 */
const TOKEN = /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|(\b(?:const|let|var|function|return|if|else|for|while|import|export|from|class|interface|type|new|async|await|true|false|null|undefined|def|fn|pub|use|struct|impl|SELECT|FROM|WHERE|INSERT|UPDATE|CREATE)\b)/g;
const TOKEN_CLASS = ['text-muted-foreground italic', 'text-success', 'text-warning', 'text-info'] as const;

function highlight(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(TOKEN)) {
    const at = match.index;
    if (at > last) parts.push(text.slice(last, at));
    const group = match.slice(1).findIndex((value) => value !== undefined);
    parts.push(
      <span key={at} className={TOKEN_CLASS[group]}>
        {match[0]}
      </span>,
    );
    last = at + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** How each diff row looks, keyed by its kind: GitHub's added, removed, hunk, file-header and context rows. */
const DIFF_ROW = {
  added: { row: 'bg-success/10', marker: 'text-success', glyph: '+' },
  removed: { row: 'bg-destructive/10', marker: 'text-destructive', glyph: '\u2212' },
  hunk: { row: 'bg-info/10 text-info', marker: '', glyph: '' },
  file: { row: 'font-bold text-muted-foreground', marker: '', glyph: '' },
  context: { row: '', marker: '', glyph: '' },
} as const;
type DiffRowKind = keyof typeof DIFF_ROW;

function diffRowKind(line: string): DiffRowKind {
  if (/^(?:\+\+\+|---)(?:\s|$)/.test(line)) return 'file';
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+')) return 'added';
  if (line.startsWith('-')) return 'removed';
  return 'context';
}

/** A block's lines, without the newline that ends its last. */
const splitLines = (text: string): string[] => text.replace(/\r?\n$/, '').split(/\r?\n/);

/**
 * A patch drawn row by row, never through `highlight`: a quoted string on a removed line must stay red, not turn green.
 * Rows are full-width blocks inside one `min-w-full w-max` column, so their tint spans the block while it scrolls sideways.
 */
function DiffLines({ lines }: { readonly lines: readonly string[] }) {
  return (
    <code className="inline-block min-w-full">
      {lines.map((line, index) => {
        const kind = diffRowKind(line);
        const look = DIFF_ROW[kind];
        const body = look.glyph === '' ? line : line.slice(1);
        return (
          <span key={index} data-diff={kind} className={cn('block px-3', look.row)}>
            {look.glyph !== '' && <span className={cn('inline-block w-[1ch] select-none', look.marker)}>{look.glyph}</span>}
            {body === '' && look.glyph === '' ? ' ' : body}
          </span>
        );
      })}
    </code>
  );
}

/**
 * Copies `text` to the clipboard and says so. The clipboard is missing outside a secure context (plain http on a host
 * other than localhost): Copy then says it failed. Shared by code blocks and quotes, so copying is written once.
 */
export function CopyButton({ text, label, iconOnly }: { readonly text: string; readonly label: string; readonly iconOnly?: boolean }) {
  const [copied, setCopied] = useState<boolean | 'failed'>(false);
  const copy = () => {
    const clipboard = navigator.clipboard as Clipboard | undefined;
    if (clipboard === undefined) {
      setCopied('failed');
      return;
    }
    clipboard.writeText(text).then(
      () => setCopied(true),
      () => setCopied('failed'),
    );
  };
  const said = copied === 'failed' ? 'Copy failed' : copied ? 'Copied' : 'Copy';
  const ariaLabel = copied === false ? label : said;
  const icon = copied === true ? 'check' : 'copy';
  if (iconOnly) {
    return (
      <>
        <IconButton variant="ghost" size="sm" icon={icon} label={ariaLabel} onClick={copy} onBlur={() => setCopied(false)} />
        <span aria-live="polite" className="sr-only">{copied === false ? '' : said}</span>
      </>
    );
  }
  return (
    <Button variant="ghost" size="sm" icon={icon} aria-label={ariaLabel} onClick={copy} onBlur={() => setCopied(false)}>
      <span aria-live="polite">{said}</span>
    </Button>
  );
}

/** A framed box with a header bar (a title on the left, the caller's actions on the right): the one frame blocks share. */
export function BlockFrame({ title, actions, className, children }: { readonly title: ReactNode; readonly actions: ReactNode; readonly className?: string | undefined; readonly children: ReactNode }) {
  return (
    <div className={cn('min-w-0 overflow-hidden rounded-lg border border-hairline bg-card', className)}>
      <div className="caption flex min-h-9 items-center justify-between border-b border-hairline py-0.5 pr-1 pl-3 text-muted-foreground">
        {title}
        {actions}
      </div>
      {children}
    </div>
  );
}

/** A `BlockFrame` whose action is Copy: what code blocks and quotes share. */
export function CopyFrame({ title, text, label, className, children }: { readonly title: ReactNode; readonly text: string; readonly label: string; readonly className?: string | undefined; readonly children: ReactNode }) {
  return (
    <BlockFrame title={title} actions={<CopyButton text={text} label={label} />} className={className}>
      {children}
    </BlockFrame>
  );
}

/** Fence languages that hold a terminal's output rather than source: drawn as `TerminalOutput`, folded when long. */
const TERMINAL_LANGS = new Set(['ansi', 'console', 'terminal', 'output', 'shell-session', 'log']);

/**
 * A fenced code block: its language, syntax colours (or diff rows for `diff`/`patch`) and a Copy button that copies the
 * whole raw text. Past `FOLD_LINES` lines source keeps its head and terminal output its tail, unless still `streaming`.
 * Memoised, so a reply streaming below it never redraws it.
 */
export const CodeBlock = memo(function CodeBlock({ lang, text, className, streaming }: { readonly lang: string; readonly text: string; readonly className?: string; readonly streaming?: boolean }) {
  const diff = lang === 'diff' || lang === 'patch';
  const terminal = TERMINAL_LANGS.has(lang) || hasAnsi(text);
  // Only a fence its writer labelled `ansi` reads `[1;32m` as colour: anywhere else it is text the reader should see.
  const bareSgr = lang === 'ansi';
  const pre = 'code overflow-x-auto py-2.5';
  // Inside the frame (which has no padding of its own) the fold toggle lines up with the text and keeps off the border.
  const toggleClassName = 'mx-1.5 mb-1.5';
  return (
    <CopyFrame title={<span className="code min-w-0 truncate">{lang || 'text'}</span>} text={terminal ? stripAnsi(text, bareSgr) : text} label="Copy code" className={className}>
      {terminal ? (
        <TerminalOutput text={text} className={cn(pre, 'px-3')} streaming={streaming} toggleClassName={toggleClassName} bareSgr={bareSgr} />
      ) : (
        <SourceLines text={text} diff={diff} className={cn(pre, !diff && 'px-3')} streaming={streaming} toggleClassName={toggleClassName} />
      )}
    </CopyFrame>
  );
});

/** Source, JSON or a patch, folded to its first `FOLD_LINES` lines. */
function SourceLines({ text, diff, className, streaming, toggleClassName }: { readonly text: string; readonly diff: boolean; readonly className: string; readonly streaming: boolean | undefined; readonly toggleClassName: string }) {
  const lines = useMemo(() => splitLines(text), [text]);
  return (
    <Fold lines={lines.length} keep="head" streaming={streaming} toggleClassName={toggleClassName}>
      {(folded) => {
        const shown = folded ? lines.slice(0, FOLD_LINES) : lines;
        return <pre className={className}>{diff ? <DiffLines lines={shown} /> : <code>{highlight(folded ? shown.join('\n') : text)}</code>}</pre>;
      }}
    </Fold>
  );
}
