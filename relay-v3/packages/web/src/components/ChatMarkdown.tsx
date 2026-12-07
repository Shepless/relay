import { memo, useMemo, type ReactNode } from 'react';
import { CodeBlock } from './CodeBlock';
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

type ProseBlock =
  | { readonly kind: 'heading'; readonly level: number; readonly text: string }
  | { readonly kind: 'list'; readonly ordered: boolean; readonly items: readonly string[] }
  | { readonly kind: 'quote'; readonly text: string }
  | { readonly kind: 'paragraph'; readonly text: string };

const HEADING = /^(#{1,4})\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;

/** What one line of prose is on its own; a blank line is an empty paragraph, which ends the one before it. */
function lineBlock(line: string): ProseBlock {
  const heading = HEADING.exec(line);
  if (heading !== null) return { kind: 'heading', level: heading[1]?.length ?? 1, text: heading[2] ?? '' };
  const numbered = NUMBERED.exec(line);
  const bullet = numbered ?? BULLET.exec(line);
  if (bullet !== null) return { kind: 'list', ordered: numbered !== null, items: [bullet[1] ?? ''] };
  if (line.startsWith('>')) return { kind: 'quote', text: line.replace(/^>\s?/, '') };
  return { kind: 'paragraph', text: line.trim() === '' ? '' : line };
}

/** A line's block joined onto the block before it, when they continue one another; null when it starts a new one. */
function joined(last: ProseBlock | undefined, next: ProseBlock): ProseBlock | null {
  if (last === undefined || last.kind !== next.kind) return null;
  if (last.kind === 'list' && next.kind === 'list') return last.ordered === next.ordered ? { ...last, items: [...last.items, ...next.items] } : null;
  if (last.kind === 'quote' && next.kind === 'quote') return { kind: 'quote', text: `${last.text}\n${next.text}` };
  const paragraphs = last.kind === 'paragraph' && next.kind === 'paragraph' && last.text !== '' && next.text !== '';
  return paragraphs ? { kind: 'paragraph', text: `${last.text}\n${next.text}` } : null;
}

/** Splits prose into headings, lists, quotes and paragraphs, line by line. */
function proseBlocks(text: string): ProseBlock[] {
  const blocks: ProseBlock[] = [];
  for (const line of text.split('\n')) {
    const next = lineBlock(line);
    const merged = joined(blocks.at(-1), next);
    if (merged === null) blocks.push(next);
    else blocks[blocks.length - 1] = merged;
  }
  return blocks.filter((block) => block.kind !== 'paragraph' || block.text !== '');
}

const HEADING_CLASS = ['', 'text-lg font-semibold tracking-tight', 'text-base font-semibold tracking-tight', 'text-sm font-semibold', 'text-sm font-medium'];

const Prose = memo(function Prose({ text }: { readonly text: string }) {
  const blocks = useMemo(() => proseBlocks(text), [text]);
  return (
    <>
      {blocks.map((block, index) => {
        switch (block.kind) {
          case 'heading':
            return (
              <p key={index} role="heading" aria-level={block.level + 1} className={HEADING_CLASS[block.level]}>
                <Inline text={block.text} />
              </p>
            );
          case 'list': {
            const List = block.ordered ? 'ol' : 'ul';
            return (
              <List key={index} className={block.ordered ? 'ml-5 list-decimal space-y-1' : 'ml-5 list-disc space-y-1 marker:text-muted-foreground'}>
                {block.items.map((item, at) => (
                  <li key={at}>
                    <Inline text={item} />
                  </li>
                ))}
              </List>
            );
          }
          case 'quote':
            return (
              <blockquote key={index} className="border-l-2 pl-3 whitespace-pre-wrap text-muted-foreground">
                <Inline text={block.text} />
              </blockquote>
            );
          case 'paragraph':
            return (
              <p key={index} className="whitespace-pre-wrap">
                <Inline text={block.text} />
              </p>
            );
        }
      })}
    </>
  );
});

/** Inline Markdown: `code`, **bold**, *italic* and [links](https://…); a link opens in a new tab, and only http(s) links are links. */
const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(\[[^\]\n]+\]\(https?:\/\/[^)\s]+\))/g;

function Inline({ text }: { readonly text: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const at = match.index;
    if (at > last) parts.push(text.slice(last, at));
    parts.push(inlinePart(match, at));
    last = at + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

function inlinePart(match: RegExpMatchArray, key: number): ReactNode {
  const [whole, code, bold, italic] = match;
  if (code !== undefined) {
    return (
      <code key={key} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.85em]">
        {whole.slice(1, -1)}
      </code>
    );
  }
  if (bold !== undefined) return <strong key={key}>{whole.slice(2, -2)}</strong>;
  if (italic !== undefined) return <em key={key}>{whole.slice(1, -1)}</em>;
  const split = whole.indexOf('](');
  return (
    <a key={key} href={whole.slice(split + 2, -1)} target="_blank" rel="noreferrer noopener" className="text-primary underline-offset-4 hover:underline">
      {whole.slice(1, split)}
    </a>
  );
}
