import { useEffect, useState } from 'react';
import type { Item } from '../../../src/shared/contracts/journal';
import { LINKS_SHOWN, linksOf } from '../../../src/shared/touched';
import { IconButton } from '../kit';
import type { ExchangeActions } from './Exchange';
import { replyText, type Exchange } from './model';

export const Chevron = () => (
  <svg className="k-chev" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);
export const text = (item: Item) => (typeof item.payload.text === 'string' ? item.payload.text : '');

const NOTICES: Record<string, string> = {
  turn_limited: 'This reply ended early',
  runner_exited: "The agent's AI tool stopped",
  runner_start_failed: "The agent's AI tool could not be started",
  resume_busy: 'This chat could not be continued yet',
  context_not_restored: 'The AI tool started afresh: it does not remember the conversation above',
};
const REASONS: Record<string, string> = {
  max_tokens: 'it reached the output limit',
  max_turn_requests: 'it reached the limit of steps for one reply',
  refusal: 'the model refused',
  runner_exited: 'its AI tool closed',
};
/** A notice in words: Relay's own, with its reason; one Relay has no words for, as it was written. */
export function noticeSaid(item: Item): string {
  const kind = String(item.payload.noticeKind ?? '');
  const reason = typeof item.payload.reason === 'string' ? REASONS[item.payload.reason] : undefined;
  const detail = text(item);
  if (kind === 'setting_unavailable' || kind === 'setting_refused') {
    return `Its AI tool does not offer ${String(item.payload.setting)} "${String(item.payload.wanted)}" here, so it runs on the tool's own choice`;
  }
  // A start that failed while the owner's message waited for it: what Relay tried, why, and that the message is kept
  if (item.payload.unsent === true && (kind === 'runner_start_failed' || kind === 'resume_busy')) {
    const why = kind === 'resume_busy' ? 'its earlier conversation is still in use by its AI tool' : detail;
    return `Relay tried ${item.payload.tried === 2 ? 'twice' : 'once'} to start this chat's AI tool and it did not start${why ? `: ${why.replace(/\.$/, '')}` : ''}. Your message is kept: it is sent when the chat's agent is started again.`;
  }
  const known = NOTICES[kind];
  return known ? `${known}${reason ? `: ${reason}` : detail ? `: ${detail}` : ''}` : detail || kind;
}

/**
 * The foot of a reply, one line that never wraps (the owner, 2026-11-30, docs/design/mockups/question-cards.html, C):
 * the links Relay adds from what the reply's Relay calls touched (`linksOf`; never a slice whose card is above; at most three, then "+N"), "Nothing
 * changed" when it changed nothing, and at its end "Copy reply", which copies the whole reply as it was written.
 */
export function ReplyFoot({ exchange, actions, quiet, answer }: { exchange: Exchange; actions: ExchangeActions; quiet: boolean; answer: { current: HTMLDivElement | null } }) {
  // (a slice whose card the reply shows is not linked again: the card opens it)
  const links = actions.linkOf ? linksOf(exchange.touched, (link) => !!actions.linkOf?.(link), actions.sliceCard ? exchange.built : []).flatMap((link) => ((shown) => (shown ? [shown] : []))(actions.linkOf?.(link))) : [];
  // (a report or Relay's own request ends without one: it is not the owner's own question)
  const nothing = !exchange.edits.length && !quiet && !exchange.failure && !exchange.limit && exchange.turn?.state !== 'stopped';
  const words = replyText(exchange);
  if (!links.length && !nothing && !words) {
    return null;
  }
  const shown = links.slice(0, LINKS_SHOWN);
  return (
    <div className="c-foot">
      {links.length ? (
        <div className="c-links" aria-label="Where this is in Relay">
          {shown.map((link) => (
            <a key={link.label} href="#" className={`k-ev c-chip ${link.word ? `c-${link.tone ?? 'quiet'}` : 'c-go'}`} onClick={(event) => (event.preventDefault(), link.open())}>
              {link.word ? <i aria-hidden="true" /> : null}
              <span>{link.label}</span>
              {link.word ? <span className="c-st">{link.word}</span> : <span className="c-arrow" aria-hidden="true">→</span>}
            </a>
          ))}
          {links.length > shown.length ? <span className="k-ev c-chip c-more">+{links.length - shown.length}</span> : null}
        </div>
      ) : null}
      {nothing ? <span className="k-foot">Nothing changed</span> : null}
      <span className="k-grow" />
      {words ? <CopyReply text={words} answer={answer} /> : null}
    </div>
  );
}

/** How long "Copied" shows after a reply was copied. */
export const COPIED_MS = 2000;

/** Copies a reply's whole text; where writing to the clipboard is refused, its text is selected instead, to copy by hand. */
function CopyReply({ text, answer }: { text: string; answer: { current: HTMLDivElement | null } }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) {
      return;
    }
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const select = () => {
    const box = answer.current;
    const selection = typeof window === 'undefined' ? null : window.getSelection();
    if (box && selection) {
      selection.selectAllChildren(box);
    }
  };
  const copy = () => {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (!clipboard?.writeText) {
      return select();
    }
    void clipboard.writeText(text).then(() => setCopied(true), select);
  };
  return <IconButton icon={copied ? 'check' : 'copy'} label="Copy reply" title={copied ? 'Copied' : 'Copy reply'} size="sm" className="c-copy" onClick={copy} />;
}

/** What the reply changed, one line opened to its files. */
export function Files({ exchange, actions }: { exchange: Exchange; actions: ExchangeActions }) {
  const { edits } = exchange;
  if (!edits.length) {
    return null;
  }
  const added = edits.reduce((sum, file) => sum + (file.added ?? 0), 0);
  return (
    <details className="k-edited">
      <summary>
        <Chevron />
        <span>
          Changed {edits.length} file{edits.length === 1 ? '' : 's'}
          {added ? ` · +${added}` : ''}
        </span>
      </summary>
      <ul>
        {edits.map((file) => (
          <li key={file.path}>
            <a href="#" title="Open the change" onClick={(event) => (event.preventDefault(), file.status === 'deleted' ? actions.openDiff(file.path) : actions.openFile(file.path))}>
              {file.path}
            </a>
            <span>{file.added === null || file.removed === null ? 'binary' : `+${file.added}${file.removed ? ` −${file.removed}` : ''}`}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/**
 * A picture the owner sent, full size over the window (the owner, 2026-11-27): Escape, a click outside it or ✕
 * closes it; ← and → move between the pictures of the same message.
 */
export function Lightbox({ images, at, onAt }: { images: { mimeType: string; data: string }[]; at: number; onAt(index: number | null): void }) {
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onAt(null);
      } else if (event.key === 'ArrowRight' && at < images.length - 1) {
        onAt(at + 1);
      } else if (event.key === 'ArrowLeft' && at > 0) {
        onAt(at - 1);
      }
    };
    // (before anything else hears Escape: a panel under it stays open)
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [at, images.length]);
  const image = images[at];
  return (
    <div className="k-lightbox" role="dialog" aria-label={`Picture ${at + 1} of ${images.length}`} onClick={(event) => (event.target === event.currentTarget ? onAt(null) : undefined)}>
      <img alt={`Picture ${at + 1}`} src={`data:${image.mimeType};base64,${image.data}`} />
      <button type="button" className="k-lightbox-close" aria-label="Close" onClick={() => onAt(null)}>
        ✕
      </button>
      {images.length > 1 ? (
        <span className="k-lightbox-n">
          {at + 1} / {images.length}
        </span>
      ) : null}
    </div>
  );
}
