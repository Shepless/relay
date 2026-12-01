import { createContext, memo, useContext, useState } from 'react';
import { marked, type Token, type Tokens } from 'marked';
import type { ReactNode } from 'react';
import { fileLink } from './links';

/**
 * Markdown drawn as React elements from marked's tokens. No HTML string is ever injected: raw HTML
 * in an agent's answer is shown as the text it is. Links are handed to `onLink`; nothing navigates.
 */
export const Markdown = memo(function Markdown({ text, onLink, imagesFrom, fileLinks = false, plainLinks, streaming = false }: { text: string; onLink?: (href: string) => void; /** The address of the file's own folder: its pictures beside it are shown (the Viewer). Never remote ones. */ imagesFrom?: string; /** A link to a file in the project is shown as its name and lines ("siray.service.ts:347–350"), not its whole path (a chat). */ fileLinks?: boolean; /** Links that go nowhere, by their address: shown as their words, not as a link; one whose file is `missing` with a small mark saying so (a knowledge file). */ plainLinks?: ReadonlyMap<string, 'missing' | 'text'>; /** Active streaming reply: bypasses inserting intermediate prefixes into the shared LRU cache so completed messages are not evicted. */ streaming?: boolean }) {
  return (
    <ImagesFrom.Provider value={imagesFrom}>
      <FileLinks.Provider value={fileLinks}>
        <PlainLinks.Provider value={plainLinks}>
          <div className="md">{blocks(tokensOf(text, !streaming), onLink)}</div>
        </PlainLinks.Provider>
      </FileLinks.Provider>
    </ImagesFrom.Provider>
  );
});

/** Every address a text links to, each once, in the order they are met. */
export function linksIn(text: string): string[] {
  const found = new Set<string>();
  const walk = (tokens: Token[] | undefined) => {
    for (const token of tokens ?? []) {
      if (token.type === 'link') {
        found.add((token as Tokens.Link).href);
      }
      walk((token as { tokens?: Token[] }).tokens);
      (token as Tokens.List).items?.forEach((item) => walk(item.tokens));
      const table = token as Tokens.Table;
      if (token.type === 'table') {
        [table.header, ...table.rows].forEach((row) => row.forEach((cell) => walk(cell.tokens)));
      }
    }
  };
  walk(tokensOf(text));
  return [...found];
}

/**
 * A text's tokens, read once: the same text drawn again (a chat redrawn while another reply streams, a reply
 * folded and opened) is not read again. The last few texts are kept; the oldest goes when another comes.
 */
const KEPT = 200;
const read = new Map<string, Token[]>();
/** How many texts have been read into tokens (for the tests: one reading per text). */
export const lexing = { count: 0 };
export function tokensOf(text: string, cache = true): Token[] {
  const kept = read.get(text);
  if (kept) {
    // (used again: the last to go)
    read.delete(text);
    read.set(text, kept);
    return kept;
  }
  lexing.count++;
  const tokens = marked.lexer(text);
  if (cache) {
    read.set(text, tokens);
    if (read.size > KEPT) {
      read.delete(read.keys().next().value as string);
    }
  }
  return tokens;
}

const FileLinks = createContext(false);
const PlainLinks = createContext<ReadonlyMap<string, 'missing' | 'text'> | undefined>(undefined);

/** A file that can be looked at, named with its folder ("design/dashboard-layout/mockup.html"). */
const VIEWABLE = /(?<![\w/.-])((?:~?\/)?(?:[\w.@+-]+\/)+[\w.@+-]+\.(?:html?|pdf|png|jpe?g|gif|webp|svg|mp4|webm|mov|md|markdown))(?![\w/-])/gi;

/**
 * Text, where files are links (a chat, signed off 2026-11-27): a file it names that can be looked at becomes a link
 * by its name, as the agent's own links are. Elsewhere, and in code that is more than a path, it is as written.
 */
function Named({ text, onLink, code = false }: { text: string; onLink: LinkHandler; code?: boolean }) {
  const linking = useContext(FileLinks);
  if (!linking || !onLink) {
    return code ? <code>{text}</code> : <>{text}</>;
  }
  if (code) {
    // (a path in code: a link only when the code is just that path)
    const whole = new RegExp(`^${VIEWABLE.source}$`, 'i').exec(text.trim());
    return whole ? <MdLink href={whole[1]} onLink={onLink}>{whole[1]}</MdLink> : <code>{text}</code>;
  }
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(VIEWABLE)) {
    const at = match.index ?? 0;
    parts.push(text.slice(last, at));
    parts.push(
      <MdLink key={at} href={match[1]} onLink={onLink}>
        {match[1]}
      </MdLink>,
    );
    last = at + match[0].length;
  }
  if (!parts.length) {
    return <>{text}</>;
  }
  parts.push(text.slice(last));
  return <>{parts}</>;
}

/** A link: opened by Relay, never by the page. A file's link, where asked for, is its name and lines. */
function MdLink({ href, onLink, children }: { href: string; onLink: LinkHandler; children: ReactNode }) {
  const short = useContext(FileLinks);
  const plain = useContext(PlainLinks)?.get(href);
  const file = short ? fileLink(href) : undefined;
  const lines = /#L(\d+)(?:-L?(\d+))?$/.exec(href);
  // (only where the link's own words are a path or a file name: words chosen for it are kept)
  const named = file && /^[\w./~-]+$/.test(typeof children === 'string' ? children : '') || (file && Array.isArray(children) && children.length === 1 && typeof children[0] === 'string' && /^[\w./~-]+$/.test(children[0]));
  // (a link that goes nowhere is its words; one whose file is not there says so, and is never a dead link)
  if (plain) {
    return plain === 'missing' ? (
      <span className="md-nolink" title={`${href} is not there`}>
        {children}
        <span className="k-missing">missing</span>
      </span>
    ) : (
      <span title={href}>{children}</span>
    );
  }
  return (
    <a
      href="#"
      title={href}
      className={file ? 'k-fl' : undefined}
      onClick={(event) => {
        event.preventDefault();
        onLink?.(href);
      }}
    >
      {file && named ? `${file.path.split('/').pop()}${lines ? `:${lines[1]}${lines[2] ? `–${lines[2]}` : ''}` : ''}` : children}
    </a>
  );
}

type LinkHandler = ((href: string) => void) | undefined;

/** Puts text on the clipboard; where the page may not, by selecting it and copying as a person would. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const done = document.execCommand('copy');
    area.remove();
    return done;
  }
}

/** A block of code or a command, as written, with a Copy button that shows when the pointer is over it. */
function CodeBlock({ text, lang }: { text: string; lang?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="md-code">
      <pre data-lang={lang || undefined}>
        <code>{text}</code>
      </pre>
      <button
        type="button"
        className="k-btn k-btn-quiet k-btn-icon md-copy"
        aria-label="Copy"
        title={copied ? 'Copied' : 'Copy'}
        onClick={() =>
          void copyText(text).then((done) => {
            setCopied(done);
            setTimeout(() => setCopied(false), 1500);
          })
        }
      >
        <span className={`codicon codicon-${copied ? 'check' : 'copy'}`} aria-hidden="true" />
      </button>
    </div>
  );
}

function blocks(tokens: Token[], onLink: LinkHandler): ReactNode[] {
  return tokens.map((token, index) => block(token, index, onLink));
}

function block(token: Token, key: number, onLink: LinkHandler): ReactNode {
  switch (token.type) {
    case 'space':
      return null;
    case 'heading': {
      const Tag = `h${Math.min(6, Math.max(1, (token as Tokens.Heading).depth))}` as 'h1';
      return <Tag key={key}>{inline((token as Tokens.Heading).tokens, onLink)}</Tag>;
    }
    case 'paragraph':
      return <p key={key}>{inline((token as Tokens.Paragraph).tokens, onLink)}</p>;
    case 'code': {
      const code = token as Tokens.Code;
      return <CodeBlock key={key} text={code.text} lang={code.lang} />;
    }
    case 'blockquote':
      return <blockquote key={key}>{blocks((token as Tokens.Blockquote).tokens, onLink)}</blockquote>;
    case 'hr':
      return <hr key={key} />;
    case 'list': {
      const list = token as Tokens.List;
      const items = list.items.map((item, index) => (
        <li key={index}>
          {/* (a sign, not a control: nobody ticks it by hand here) */}
          {item.task ? <span className={`md-tick${item.checked ? ' md-ticked' : ''}`} role="img" aria-label={item.checked ? 'Done' : 'Not done'} /> : null}
          {blocks(item.tokens, onLink)}
        </li>
      ));
      return list.ordered ? (
        <ol key={key} start={typeof list.start === 'number' ? list.start : undefined}>
          {items}
        </ol>
      ) : (
        <ul key={key}>{items}</ul>
      );
    }
    case 'table': {
      const table = token as Tokens.Table;
      return (
        <div className="md-table" key={key}>
          <table>
            <thead>
              <tr>
                {table.header.map((cell, index) => (
                  <th key={index}>{inline(cell.tokens, onLink)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c}>{inline(cell.tokens, onLink)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    case 'text': {
      // A block-level text token (inside a tight list item) may carry inline tokens
      const text = token as Tokens.Text;
      return <span key={key}>{text.tokens ? inline(text.tokens, onLink) : text.text}</span>;
    }
    default:
      // html and anything unknown: the source, as text
      return <span key={key}>{token.raw}</span>;
  }
}

function inline(tokens: Token[] | undefined, onLink: LinkHandler): ReactNode[] {
  return (tokens ?? []).map((token, key) => {
    switch (token.type) {
      case 'text': {
        const text = token as Tokens.Text;
        return text.tokens ? <span key={key}>{inline(text.tokens, onLink)}</span> : <Named key={key} text={unescape(text.text)} onLink={onLink} />;
      }
      case 'escape':
        return (token as Tokens.Escape).text;
      case 'strong':
        return <strong key={key}>{inline((token as Tokens.Strong).tokens, onLink)}</strong>;
      case 'em':
        return <em key={key}>{inline((token as Tokens.Em).tokens, onLink)}</em>;
      case 'del':
        return <del key={key}>{inline((token as Tokens.Del).tokens, onLink)}</del>;
      case 'codespan':
        return <Named key={key} text={unescape((token as Tokens.Codespan).text)} onLink={onLink} code />;
      case 'br':
        return <br key={key} />;
      case 'link': {
        const link = token as Tokens.Link;
        return (
          <MdLink key={key} href={link.href} onLink={onLink}>
            {/* (its own words as written: a file named in them is not a link inside a link) */}
            {link.tokens?.every((part) => part.type === 'text' || part.type === 'codespan' || part.type === 'escape') ? unescape(link.text) : inline(link.tokens, undefined)}
          </MdLink>
        );
      }
      case 'image':
        return <MarkdownImage key={key} image={token as Tokens.Image} />;
      default:
        return token.raw;
    }
  });
}

/** marked escapes a few characters in text tokens for HTML output; React escapes by itself. */
function unescape(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#39);/g, (_, name: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[name] as string);
}

/** Where a markdown file's own pictures are, when they may be shown (the Viewer). */
const ImagesFrom = createContext<string | undefined>(undefined);

/**
 * A picture in markdown. Remote content is never loaded: a picture on the web is its description.
 * In the Viewer, a picture the file keeps beside it (a relative path) is shown.
 */
function MarkdownImage({ image }: { image: Tokens.Image }) {
  const base = useContext(ImagesFrom);
  const relative = !/^[a-z][\w+.-]*:/i.test(image.href) && !image.href.startsWith('//') && !image.href.startsWith('/');
  if (base && relative && image.href) {
    return <img className="md-image" alt={image.text} src={`${base.replace(/\/+$/, '')}/${image.href.replace(/^\.\//, '').split('/').map(encodeURIComponent).join('/')}`} />;
  }
  return <span>[{image.text || 'image'}]</span>;
}
