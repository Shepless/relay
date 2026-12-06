import { useMemo, useRef } from 'react';
import { Markdown } from '../Markdown';
import type { TopicLink } from '../../../src/shared/contracts/knowledge';

/** Where one of the file's links goes, as the page acts on it. */
export interface TopicLinkActions {
  /** Shows another file of the topic in this one's place. */
  show(rel: string): void;
  /** Opens a file of the project in Relay's viewer, to read. */
  openPath(path: string): void;
  /** Opens an address in the browser. */
  openWeb(url: string): void;
}

/** What a click on a link does, and which links are only words, from where the host says each goes (`resolveTopicLinks`). */
export function linkActions(links: readonly TopicLink[], act: TopicLinkActions): { plain: Map<string, 'missing' | 'text'>; follow(href: string): void } {
  const byHref = new Map(links.map((link) => [link.href, link]));
  return {
    plain: new Map(links.filter((link) => link.to === 'missing' || link.to === 'none').map((link) => [link.href, link.to === 'missing' ? ('missing' as const) : ('text' as const)])),
    // (a link not looked up yet does nothing: the page never goes anywhere by itself)
    follow: (href) => {
      const link = byHref.get(href);
      if (link?.to === 'topic' && link.rel) {
        act.show(link.rel);
      } else if (link?.to === 'file' && link.path) {
        act.openPath(link.path);
      } else if (link?.to === 'web') {
        act.openWeb(href);
      }
    },
  };
}

/** A topic's file as it reads: its text, without its front matter, as a page. Its links work (see `linkActions`). */
export function TopicText({ text, links, act }: { text: string; links: readonly TopicLink[]; act: TopicLinkActions }) {
  const acts = useRef(act);
  acts.current = act;
  // (the same map and the same function until the links are looked up again: the text is not drawn again for nothing)
  const { plain, follow } = useMemo(() => linkActions(links, { show: (rel) => acts.current.show(rel), openPath: (path) => acts.current.openPath(path), openWeb: (url) => acts.current.openWeb(url) }), [links]);
  return (
    <div className="topic-text" style={{ minWidth: 0, maxWidth: '100%', overflowX: 'hidden', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
      <Markdown text={text} onLink={follow} plainLinks={plain} />
    </div>
  );
}
