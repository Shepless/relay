import { createContext, memo, useContext, useMemo, type ReactNode } from 'react';
import Markdown, { type Components, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CodeBlock, CopyFrame } from './CodeBlock';
import { ThinkingRow, ToolDetailRow } from './ChatWork';
import { parseTurn, type ChatCard } from './chat-text';
import { InlineHtmlPreview } from './InlineHtmlPreview';

interface ChatMarkdownProps {
  readonly text: string;
  /** Still being written: a caret follows the text. */
  readonly streaming: boolean;
  /** Draws an inline card; `index` is its block's place in the text, stable as the text grows. */
  readonly renderCard: (card: ChatCard, index: number) => ReactNode;
}

/**
 * Lead's answer as Markdown: prose, code blocks, live HTML previews, thinking and tool fences, and inline cards. Each
 * block is memoised on its own text, so as a reply streams in only its last block is redrawn.
 */
export function ChatMarkdown({ text, streaming, renderCard }: ChatMarkdownProps) {
  const blocks = useMemo(() => parseTurn(text), [text]);
  return (
    <div className="flex min-w-0 flex-col gap-3 text-sm leading-relaxed break-words">
      {blocks.map((block, index) => {
        switch (block.kind) {
          case 'text':
            return <Prose key={index} text={block.text} />;
          case 'code':
            return <CodeBlock key={index} lang={block.lang} text={block.text} />;
          case 'html':
            return <InlineHtmlPreview key={index} html={block.text} />;
          case 'thinking':
            return <ThinkingRow key={index} text={block.text} />;
          case 'tool':
            return <ToolDetailRow key={index} name={block.name} summary={block.summary} detail={block.detail} />;
          case 'card':
            return <div key={index}>{renderCard(block.card, index)}</div>;
        }
      })}
      {streaming && <span aria-label="Writing" className="-mt-2 inline-block h-4 w-1.5 animate-pulse rounded-sm bg-primary/70" />}
    </div>
  );
}

const PLUGINS = [remarkGfm];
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
 * are read only, and a link is a link only when it is http(s), opening in a new tab. Raw HTML is shown as its text,
 * never drawn. Defined once, so a streaming block keeps its elements and only their contents change.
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
  a: ({ href, children }) =>
    href !== undefined && SAFE_LINK.test(href) ? (
      <a href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline-offset-4 hover:underline">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  code: ({ children }) => <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.85em]">{children}</code>,
  pre: ({ children }) => (
    <pre className="overflow-x-auto rounded-lg border bg-muted/60 px-3 py-2.5 font-mono text-xs [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-[inherit]">{children}</pre>
  ),
  table: ({ children }) => (
    <div className="max-w-full overflow-x-auto rounded-lg border">
      <table className="w-full border-collapse text-left text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-muted/60">{children}</thead>,
  th: ({ children, style }) => <th style={style} className="border-b px-3 py-1.5 font-medium whitespace-nowrap">{children}</th>,
  td: ({ children, style }) => <td style={style} className="border-t px-3 py-1.5 align-top">{children}</td>,
  blockquote: Quote,
};

/** Prose between fences as GitHub-flavoured Markdown. Memoised on its text, so a block above a streaming one never redraws. */
const Prose = memo(function Prose({ text }: { readonly text: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <SourceText.Provider value={text}>
        <Markdown remarkPlugins={PLUGINS} components={COMPONENTS}>
          {text}
        </Markdown>
      </SourceText.Provider>
    </div>
  );
});
