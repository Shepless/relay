import { useState } from 'react';
import { ConfirmModal } from '../../ui/modal';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';

/** The two holds a review answers: an owner gate, or a failure needing a decision. */
export type ReviewKind = 'gate' | 'needs_decision';

interface ReviewFooterProps {
  readonly review: ReviewKind;
  /** Drafts written, none yet sent. */
  readonly count: number;
  /** A comment is open: it has to be added or discarded before the owner answers. */
  readonly composing: boolean;
  readonly busy: boolean;
  /** Sits in a bar of its own (the full-screen modal) instead of sticking to the foot of a scrolling sheet. */
  readonly flush?: boolean;
  readonly onRequest: () => void;
  readonly onApprove: () => void;
}

const WORDS = { gate: { request: 'Request changes', approve: 'Approve' }, needs_decision: { request: 'Fix and retry', approve: 'Accept as is' } } as const;

function hint(count: number, composing: boolean): string {
  if (composing) return 'Add or discard your open comment first.';
  if (count === 0) return 'Hover a line and press + to comment on it.';
  return `${count} line ${count === 1 ? 'comment goes' : 'comments go'} back to the builder with your request.`;
}

/** The sticky bar of a review: send the drafts back (straight to the repair step), or approve (asking first if drafts would be dropped). */
export function ReviewFooter({ review, count, composing, busy, flush = false, onRequest, onApprove }: ReviewFooterProps) {
  const [confirming, setConfirming] = useState(false);
  const words = WORDS[review];
  return (
    <div role="toolbar" aria-label="Review" className={cn('flex flex-wrap items-center gap-2 bg-card px-4 py-3', flush ? 'md:px-6' : 'sticky bottom-0 z-10 -mx-4 -mb-4 border-t border-border md:-mx-6 md:-mb-4 md:px-6')}>
      <span className="min-w-0 flex-1 text-xs text-muted-foreground">{hint(count, composing)}</span>
      <Button disabled={composing || busy || count === 0} onClick={onRequest}>{`${words.request} (${count})`}</Button>
      <Button variant="primary" disabled={composing || busy} onClick={() => (count > 0 ? setConfirming(true) : onApprove())}>{words.approve}</Button>
      <ConfirmModal open={confirming} title="Discard your comments?" action={`${words.approve} anyway`}
        message={`${count} draft ${count === 1 ? 'comment has' : 'comments have'} not been sent and will be dropped.`}
        onCancel={() => setConfirming(false)} onConfirm={() => { setConfirming(false); onApprove(); }} />
    </div>
  );
}
