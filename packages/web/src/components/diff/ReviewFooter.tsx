import { useState } from 'react';
import { ConfirmModal } from '../../ui/modal';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';

/** The two holds a review answers: an owner gate, or a failure needing a decision. */
type ReviewKind = 'gate' | 'needs_decision';
/** What a diff's comments are for: answering a hold, or (`lead`, nothing held: a finished slice, a release) handing them to Lead Chat. */
export type ReviewMode = ReviewKind | 'lead';

interface ReviewFooterProps {
  readonly review: ReviewMode;
  /** Drafts written, none yet sent. */
  readonly count: number;
  /** A comment is open: it has to be added or discarded before the owner answers. */
  readonly composing: boolean;
  readonly busy: boolean;
  /** Changed files not opened yet, noted beside Approve. */
  readonly unviewed?: number;
  /** Sits in a bar of its own (the full-screen modal) instead of sticking to the foot of a scrolling sheet. */
  readonly flush?: boolean;
  /** Answer a hold; unused without one. */
  readonly onRequest?: () => void;
  readonly onApprove?: () => void;
  /** Drops every draft. */
  readonly onDiscard: () => void;
  /** Hands the drafts to Lead Chat's composer, unsent. */
  readonly onSendToLead: () => void;
}

const WORDS = { gate: { request: 'Request changes', approve: 'Approve' }, needs_decision: { request: 'Fix and retry', approve: 'Accept as is' } } as const;

function hint(count: number, composing: boolean, lead: boolean): string {
  if (composing) return 'Add or discard your open comment first.';
  if (count === 0) return 'Hover a line and press + to comment on it.';
  if (lead) return `${count} line ${count === 1 ? 'comment' : 'comments'} will wait in Lead Chat's message box until you send.`;
  return `${count} line ${count === 1 ? 'comment goes' : 'comments go'} back to the builder with your request.`;
}

const Unviewed = ({ count }: { readonly count: number }) =>
  count === 0 ? null : <span className="text-xs text-warning">{`${count} ${count === 1 ? 'file' : 'files'} not yet viewed`}</span>;

/** The sticky bar of a review: send the drafts back (straight to the repair step), or approve (asking first if drafts would be dropped). Without a hold, the drafts go to Lead Chat. */
export function ReviewFooter({ review, count, composing, busy, unviewed = 0, flush = false, onRequest, onApprove, onDiscard, onSendToLead }: ReviewFooterProps) {
  const [confirming, setConfirming] = useState(false);
  return (
    <div role="toolbar" aria-label="Review" className={cn('flex flex-wrap items-center gap-2 bg-card px-4 py-3', flush ? 'md:px-6' : 'sticky bottom-0 z-10 -mx-4 -mb-4 border-t border-border md:-mx-6 md:-mb-4 md:px-6')}>
      <span className="min-w-0 flex-1 text-xs text-muted-foreground">{hint(count, composing, review === 'lead')}</span>
      {review === 'lead' ? (
        <>
          {count > 0 && <Button variant="ghost" disabled={composing} onClick={onDiscard}>Discard drafts</Button>}
          <Button variant="primary" disabled={composing || count === 0} onClick={onSendToLead}>{`Send to Lead (${count})`}</Button>
        </>
      ) : (
        <>
          <Unviewed count={unviewed} />
          <Button disabled={composing || busy || count === 0} onClick={onRequest}>{`${WORDS[review].request} (${count})`}</Button>
          <Button variant="primary" disabled={composing || busy} onClick={() => (count > 0 ? setConfirming(true) : onApprove?.())}>{WORDS[review].approve}</Button>
          <ConfirmModal open={confirming} title="Discard your comments?" action={`${WORDS[review].approve} anyway`}
            message={`${count} draft ${count === 1 ? 'comment has' : 'comments have'} not been sent and will be dropped.`}
            onCancel={() => setConfirming(false)} onConfirm={() => { setConfirming(false); onApprove?.(); }} />
        </>
      )}
    </div>
  );
}
