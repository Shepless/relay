import { createContext, memo, useContext, useMemo, useState, type ReactNode } from 'react';
import Markdown, { type Components, type ExtraProps } from 'react-markdown';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { Modal } from '../ui/modal';
import { ExitPresence } from '../ui/presence';
import { ChartBlock } from './ChartBlock';
import { ChatCompare } from './ChatCompare';
import { ChatTable } from './ChatTable';
import { BlockFrame, CodeBlock, CopyFrame } from './CodeBlock';
import { ThinkingRow, ToolDetailRow } from './ChatWork';
import { parseTurn, type ChatBlock, type ChatCard } from './chat-text';
import { InlineHtmlPreview } from './InlineHtmlPreview';
import { MermaidBlock } from './MermaidBlock';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Spinner } from './relay/Icon';
import { useZoomPan, ZoomPanControls, ZoomPanSurface } from './relay/ZoomPanSurface';

interface ChatMarkdownProps {
  readonly text: string;
  /** Still being written: a caret follows the text. */
  readonly streaming: boolean;
  /** Draws an inline card; `index` is its block's place in the text, stable as the text grows. */
  readonly renderCard: (card: ChatCard, index: number) => ReactNode;
  /** The project's files, for inline code naming one to open it; without it, inline code is only code. */
  readonly files?: FileLinks;
}

/** How a reply reaches the project's files: the paths known to exist (checked by the feed), and opening one at a line. */
export interface FileLinks {
  readonly existing: ReadonlySet<string>;
  readonly openFile: (path: string, line: number | null) => void;
}

/**
 * Lead's answer as Markdown: prose, code blocks, live HTML previews, diagrams, charts, thinking and tool fences, and inline cards. Each
 * block is memoised on its own text, so as a reply streams in only its last block is redrawn.
 */
export function ChatMarkdown({ text, streaming, renderCard, files }: ChatMarkdownProps) {
  const blocks = useMemo(() => parseTurn(text), [text]);
  return (
    <FileRefs.Provider value={files ?? null}>
      <div className="flex min-w-0 flex-col gap-3 text-sm leading-relaxed break-words">
        {blocks.map((block, index) => {
          // Only the last block can still be growing.
          const growing = streaming && index === blocks.length - 1;
          if ('closed' in block) return <Visual key={index} block={block} streaming={growing} />;
          switch (block.kind) {
            case 'text':
              return <Prose key={index} text={block.text} streaming={growing} />;
            case 'code':
              return <CodeBlock key={index} lang={block.lang} text={block.text} streaming={growing} />;
            case 'thinking':
              return <ThinkingRow key={index} text={block.text} />;
            case 'tool':
              return <ToolDetailRow key={index} name={block.name} summary={block.summary} detail={block.detail} streaming={growing} />;
            case 'card': {
              // a card the screen draws elsewhere returns null: no empty wrapper to add a gap
              const card = renderCard(block.card, index);
              return card === null ? null : <div key={index}>{card}</div>;
            }
          }
        })}
        {streaming && <span aria-label="Writing" className="-mt-2 inline-block h-4 w-1.5 animate-pulse rounded-sm bg-primary/70" />}
      </div>
    </FileRefs.Provider>
  );
}

type VisualBlock = Extract<ChatBlock, { closed: boolean }>;

function Visual({ block, streaming }: { readonly block: VisualBlock; readonly streaming: boolean }) {
  if (!block.closed) {
    return streaming ? <StreamingVisualCard {...block} /> : <CodeBlock lang={block.kind} text={block.text} />;
  }
  switch (block.kind) {
    case 'html':
      return <InlineHtmlPreview html={block.text} />;
    case 'mermaid':
      return <MermaidBlock text={block.text} />;
    case 'compare':
      return <ChatCompare text={block.text} />;
    case 'table':
      return <ChatTable text={block.text} />;
    case 'chart':
      return <ChartBlock text={block.text} />;
  }
}

const GENERATING_LABEL = {
  html: 'Generating preview…',
  compare: 'Generating comparison…',
  table: 'Generating table…',
  chart: 'Generating chart…',
  mermaid: 'Drawing diagram…',
};

function StreamingVisualCard({ kind, text }: VisualBlock) {
  const [peek, setPeek] = useState(false);
  // Count started lines without allocating another array of the streaming source.
  let lines = 0;
  for (let start = 0; start < text.length; ) {
    lines++;
    const end = text.indexOf('\n', start);
    if (end === -1) break;
    start = end + 1;
  }
  return (
    <BlockFrame
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span role="status" className="flex min-w-0 items-center gap-2 font-medium text-foreground"><Spinner size={14} />{GENERATING_LABEL[kind]}</span>
          <span className="shrink-0 tabular-nums">{lines} {lines === 1 ? 'line' : 'lines'}</span>
        </span>
      }
      actions={
        <Button variant="ghost" size="sm" aria-pressed={peek} onClick={() => setPeek(!peek)}>
          Code
        </Button>
      }
    >
      {peek ? (
        <CodeBlock lang={kind} text={text} streaming className="rounded-none border-0" />
      ) : (
        <div className="space-y-2 p-4">
          <Skeleton className="h-2 w-2/3" />
          <Skeleton className="h-2 w-5/6" />
          <Skeleton className="h-2 w-1/2" />
        </div>
      )}
    </BlockFrame>
  );
}

/**
 * Inline code naming a project file: a path from the root, optionally `:line`. Segments may start with a dot
 * (`.github/…`, `.gitignore`) but are never `.` or `..`. Only a name that looks like a file is a reference (one with an
 * extension, a well-known extensionless file, or any with a `:line`), so a folder such as `src/components` never is.
 */
const FILE_REF = /^(?:\.\/)?((?:(?!\.\.?(?:\/|:|$))[\w.@+-]+\/)*(?!\.\.?(?::|$))[\w.@+-]+)(?::(\d+))?$/;
const FILE_NAME = /[^.]\.[A-Za-z0-9]+$|^(?:Dockerfile|Makefile|LICENSE|README|Procfile|Gemfile|Jenkinsfile|CODEOWNERS|\.(?:gitignore|gitattributes|dockerignore|npmrc|nvmrc|editorconfig|prettierrc|eslintrc|env))$/;

function fileRef(code: string): { readonly path: string; readonly line: number | null } | null {
  const match = FILE_REF.exec(code.trim());
  const path = match?.[1];
  const line = match?.[2];
  if (path === undefined || (line === undefined && !FILE_NAME.test(path.split('/').at(-1) ?? ''))) return null;
  return { path, line: line === undefined ? null : Number(line) };
}

/**
 * Every distinct path a reply's answers name in their prose's inline code (never inside a fenced block), sorted, so
 * the same reply always asks the same one question.
 */
export function replyFilePaths(texts: readonly string[]): string[] {
  const paths = new Set<string>();
  for (const text of texts) {
    for (const block of parseTurn(text)) {
      if (block.kind !== 'text') continue;
      for (const match of block.text.matchAll(/`([^`\n]+)`/g)) {
        const ref = fileRef(match[1] ?? '');
        if (ref !== null) paths.add(ref.path);
      }
    }
  }
  return [...paths].sort();
}

/** The files the feed knows exist, read by inline `code`; null where a reply has no way to reach the project's files. */
const FileRefs = createContext<FileLinks | null>(null);

/** `code`'s mono face, sized in em so it follows the prose around it. */
const INLINE_CODE = 'rounded-sm bg-secondary px-1.5 py-0.5 font-mono text-[0.85em]';

/** Inline code; one naming a file the reply's check found is a link that opens it in the viewer, at its line. */
function InlineCode({ children }: { readonly children?: ReactNode }) {
  const refs = useContext(FileRefs);
  const ref = refs !== null && typeof children === 'string' ? fileRef(children) : null;
  if (refs === null || ref === null || !refs.existing.has(ref.path)) return <code className={INLINE_CODE}>{children}</code>;
  return (
    <button type="button" title={`Open ${ref.path}`} onClick={() => refs.openFile(ref.path, ref.line)} className={`${INLINE_CODE} inline text-left break-all text-primary underline-offset-4 hover:underline`}>
      {children}
    </button>
  );
}

const PLUGINS = [remarkGfm];
/** The only HTML a reply's prose may hold; everything else written as HTML is dropped, keeping its text. */
const PROSE_HTML = ['details', 'summary', 'kbd', 'sub', 'sup', 'br', 'mark'];
/** What Markdown (with GFM's tables, task lists and footnotes) draws itself, so it survives sanitizing. */
const MARKDOWN_TAGS = ['a', 'blockquote', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'img', 'input', 'li', 'ol', 'p', 'pre', 'section', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul'];
/**
 * Raw HTML is parsed (`rehype-raw`), then everything but Markdown's own elements and `PROSE_HTML` is removed with
 * GitHub's attribute rules (`rehype-sanitize`): no `<script>` (nor its text), no `on*` handlers, no `javascript:` URLs.
 */
const SCHEMA = { ...defaultSchema, tagNames: [...MARKDOWN_TAGS, ...PROSE_HTML] };
const REHYPE = [rehypeRaw, [rehypeSanitize, SCHEMA]] satisfies Parameters<typeof Markdown>[0]['rehypePlugins'];
/** Prose with no `<` holds no HTML: the HTML5 parse (`rehype-raw`) is skipped, sanitizing kept for its URLs. */
const REHYPE_PLAIN = [[rehypeSanitize, SCHEMA]] satisfies Parameters<typeof Markdown>[0]['rehypePlugins'];
const HEADING_CLASS = {
  h1: 'text-lg font-semibold tracking-tight',
  h2: 'text-base font-semibold tracking-tight',
  h3: 'text-sm font-semibold',
  h4: 'text-sm font-medium',
  h5: 'text-sm font-medium text-muted-foreground',
  h6: 'text-xs font-medium uppercase tracking-wide text-muted-foreground',
} as const;
const LIST = 'ml-5 space-y-1 marker:text-muted-foreground [&_ol]:mt-1 [&_ul]:mt-1';
const SAFE_LINK = /^https?:\/\//i;

/** One heading level, as a real `h1`–`h6` (role spelt out for readers that look for it by role). */
function heading(level: keyof typeof HEADING_CLASS) {
  const Tag = level;
  return function Heading({ children }: { readonly children?: ReactNode }) {
    return (
      <Tag role="heading" className={HEADING_CLASS[level]}>
        {children}
      </Tag>
    );
  };
}

/** What a quote's source lines say without their `>` markers: what its Copy button copies. */
const unquoted = (source: string) => source.replace(/^[ \t]*>[ \t]?/gm, '');

/** The prose block's own source text, so a quote can copy what it says. Read by `blockquote`, set by `Prose`. */
const SourceText = createContext('');

/** A list's class: GFM marks a task list (tight or loose) with `contains-task-list`, which drops markers and indent. */
const listClass = (marker: string, className: string | undefined) =>
  className?.includes('contains-task-list') === true ? 'list-none space-y-1 [&_ol]:mt-1 [&_ul]:mt-1' : `${marker} ${LIST}`;

/** An image URL on Relay's own origin (an upload or a project file): the only kind drawn, so a reply never fetches elsewhere. */
function sameOrigin(src: string): boolean {
  if (src.trim() === '' || src.startsWith('#')) return false;
  try {
    const url = new URL(src, window.location.href);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === window.location.origin;
  } catch {
    return false;
  }
}

/** Relay's own image, kept to a max height in the reply; a click opens it whole in the full-screen modal. */
function ZoomImage({ src, alt }: { readonly src: string; readonly alt: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" aria-label={`Open ${alt || 'image'}`} onClick={() => setOpen(true)} className="block max-w-full cursor-zoom-in rounded-lg focus-visible:outline-2 focus-visible:outline-primary">
        <img src={src} alt={alt} className="max-h-80 max-w-full rounded-lg border object-contain" />
      </button>
      <ExitPresence value={open ? src : null}>{(url) => <ImageModal src={url} alt={alt} onOpenChange={setOpen} />}</ExitPresence>
    </>
  );
}

function ImageModal({ src, alt, onOpenChange }: { readonly src: string; readonly alt: string; readonly onOpenChange: (open: boolean) => void }) {
  const controller = useZoomPan();
  return (
    <Modal open onOpenChange={onOpenChange} title={alt || 'Image'} description="An image from this chat" actions={<ZoomPanControls controller={controller} />}>
      <ZoomPanSurface controller={controller}>
        <div className="flex size-full items-center justify-center p-3">
          <img src={src} alt={alt} className="max-h-full max-w-full object-contain" />
        </div>
      </ZoomPanSurface>
    </Modal>
  );
}

/** Same-origin images are drawn; any other is a plain link (its alt text) that is fetched only if the owner follows it. */
function ProseImage({ src, alt }: { readonly src: string | undefined; readonly alt: string | undefined }) {
  const label = alt ?? '';
  if (src !== undefined && sameOrigin(src)) return <ZoomImage src={src} alt={label} />;
  if (src !== undefined && SAFE_LINK.test(src)) return <ProseLink href={src}>{label || src}</ProseLink>;
  return <span>{label}</span>;
}

function ProseLink({ href, children }: { readonly href: string; readonly children?: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline-offset-4 hover:underline">
      {children}
    </a>
  );
}

/** Whether the prose block is still being written, so a code block inside it may still grow. Set by `Prose`. */
const ProseStreaming = createContext(false);

/** A code block written inside prose (indented, or fenced inside a list item): drawn as a `CodeBlock` like any other. */
function ProseCode({ node }: ExtraProps) {
  const streaming = useContext(ProseStreaming);
  const code = node?.children.find((child) => child.type === 'element' && child.tagName === 'code');
  if (code?.type !== 'element') return null;
  const className = code.properties.className;
  const language = Array.isArray(className) ? className.map(String).find((name) => name.startsWith('language-')) : undefined;
  const text = code.children.map((child) => (child.type === 'text' ? child.value : '')).join('');
  return <CodeBlock lang={language?.slice('language-'.length) ?? ''} text={text.replace(/\n$/, '')} streaming={streaming} />;
}

/** A quote framed with a Copy button that copies its source lines without their `>` markers. */
function Quote({ node, children }: ExtraProps & { readonly children?: ReactNode }) {
  const source = useContext(SourceText);
  const start = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  const quoted = start === undefined || end === undefined ? '' : unquoted(source.slice(start, end));
  return (
    <CopyFrame title={<span>Quote</span>} text={quoted} label="Copy quote">
      <blockquote className="flex flex-col gap-2 px-3 py-2.5 font-sans text-sm text-foreground/90">{children}</blockquote>
    </CopyFrame>
  );
}

/**
 * How each Markdown element is drawn: dark theme tokens only, tables scroll sideways inside their own box, task boxes
 * are read only, and a link is a link only when it is http(s), opening in a new tab. Only `PROSE_HTML` is drawn from
 * raw HTML: `<details>` as a quiet collapsible, `<kbd>` as a key cap. Defined once, so a streaming block keeps its elements and only their contents change.
 */
const COMPONENTS: Components = {
  h1: heading('h1'),
  h2: heading('h2'),
  h3: heading('h3'),
  h4: heading('h4'),
  h5: heading('h5'),
  h6: heading('h6'),
  p: ({ children }) => <p className="whitespace-pre-wrap">{children}</p>,
  ul: ({ className, children }) => <ul className={listClass('list-disc', className)}>{children}</ul>,
  ol: ({ className, start, children }) => (
    <ol start={start} className={listClass('list-decimal', className)}>
      {children}
    </ol>
  ),
  input: ({ checked }) => <input type="checkbox" checked={checked === true} disabled readOnly className="mr-1.5 translate-y-px accent-primary" />,
  hr: () => <hr className="border-border" />,
  del: ({ children }) => <del className="text-muted-foreground">{children}</del>,
  a: ({ href, children }) => (href !== undefined && SAFE_LINK.test(href) ? <ProseLink href={href}>{children}</ProseLink> : <span>{children}</span>),
  img: ({ src, alt }) => <ProseImage src={typeof src === 'string' ? src : undefined} alt={alt} />,
  code: InlineCode,
  pre: ProseCode,
  details: ({ open, children }) => (
    <details open={open} className="rounded-md border border-border px-3 py-1.5 [&[open]>summary]:mb-1.5">
      {children}
    </details>
  ),
  summary: ({ children }) => <summary className="cursor-pointer text-muted-foreground select-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">{children}</summary>,
  kbd: ({ children }) => (
    <kbd className="rounded-sm border border-b-2 bg-secondary px-1.5 py-px font-mono text-[0.8em] text-foreground">{children}</kbd>
  ),
  mark: ({ children }) => <mark className="rounded-sm bg-primary/20 px-0.5 text-foreground">{children}</mark>,
  table: ({ children }) => (
    <div className="max-w-full overflow-x-auto rounded-lg border">
      <table className="caption w-full border-collapse text-left">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-secondary">{children}</thead>,
  th: ({ children, style }) => <th style={style} className="border-b px-3 py-1.5 font-medium whitespace-nowrap">{children}</th>,
  td: ({ children, style }) => <td style={style} className="border-t px-3 py-1.5 align-top">{children}</td>,
  blockquote: Quote,
};

/** A reference or footnote definition: what it defines may be used in any paragraph, so its prose is never split. */
const DEFINITION = /^ {0,3}\[[^\]\n]+\]:/m;
/** A line that may carry on the block above a blank line: indented, a list item, a table row, or not yet written enough to tell. */
const CONTINUES = /^(?:[ \t]|[-*+|\d]|$)/;
const FENCE = /^ *(`{3,}|~{3,})(.*)$/;

/**
 * The fence open after `line`: one opens on a marker (never a backtick one whose rest holds a backtick, which is inline
 * code), and closes only on a bare marker of its kind at least as long (one with an info string is code inside it).
 */
function fenceAfter(fence: string | null, line: string): string | null {
  const [, marker, rest = ''] = FENCE.exec(line) ?? [];
  if (marker === undefined) return fence;
  if (fence === null) return marker.startsWith('`') && rest.includes('`') ? null : marker;
  return marker.startsWith(fence) && rest.trim() === '' ? null : fence;
}

/**
 * Prose split at the blank lines Markdown already ends a block on (outside fences, never before a list item, table row
 * or indented line), so a finished paragraph is parsed once and only the one being written re-parses. Prose with HTML
 * or definitions is one piece, as either may span blank lines.
 */
function proseChunks(text: string): readonly string[] {
  if (text.includes('<') || DEFINITION.test(text)) return [text];
  const chunks: string[] = [];
  let start = 0;
  let fence: string | null = null;
  let blank = false;
  let offset = 0;
  for (const line of text.split('\n')) {
    if (blank && offset > start && !CONTINUES.test(line)) {
      // without the blank line ending it, so a finished piece reads the same as when it was the last, still growing
      chunks.push(text.slice(start, offset).trimEnd());
      start = offset;
    }
    fence = fenceAfter(fence, line);
    blank = fence === null && line.trim() === '';
    offset += line.length + 1;
  }
  chunks.push(text.slice(start));
  return chunks;
}

/**
 * Prose between fences as GitHub-flavoured Markdown, in the pieces `proseChunks` cuts. Memoised on its text and
 * `streaming`, so a block above a streaming one never redraws; inside it, only the last piece is still being written.
 */
const Prose = memo(function Prose({ text, streaming }: { readonly text: string; readonly streaming: boolean }) {
  const chunks = useMemo(() => proseChunks(text), [text]);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {chunks.map((chunk, index) => (
        // a context, not a prop: a piece that stops growing redraws only its code blocks, never re-parses
        <ProseStreaming.Provider key={index} value={streaming && index === chunks.length - 1}>
          <ProseChunk text={chunk} />
        </ProseStreaming.Provider>
      ))}
    </div>
  );
});

/** One piece of prose, memoised on its text alone, so a finished paragraph is never parsed again. */
const ProseChunk = memo(function ProseChunk({ text }: { readonly text: string }) {
  return (
    <SourceText.Provider value={text}>
      <Markdown remarkPlugins={PLUGINS} rehypePlugins={text.includes('<') ? REHYPE : REHYPE_PLAIN} components={COMPONENTS}>
        {text}
      </Markdown>
    </SourceText.Provider>
  );
});
