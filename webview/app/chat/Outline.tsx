import type { LoopStory } from '../../../src/shared/contracts/dashboard';
import { Icon } from '../ui';
import { Mark as NextMark, statusOfLoop, type Status } from '../next/status';
import type { TurnBlock } from './model';

/** A place in a long chat worth jumping to: what you asked, each job, each problem, each summary. */
export interface OutlineEntry {
  turnId: string;
  status: Status;
  text: string;
}

/** The places in a chat worth jumping to, in order. */
export function outlineOf(blocks: TurnBlock[], loops: Map<string, LoopStory>): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  for (const block of blocks) {
    const turnId = block.turn?.id;
    if (!turnId) {
      continue;
    }
    if (block.opening && (block.opening.payload.source ?? 'user') === 'user') {
      entries.push({ turnId, status: 'idle', text: `You: ${String(block.opening.payload.text ?? '').split('\n')[0].slice(0, 60)}` });
    }
    for (const item of block.entries.filter((entry) => entry.kind === 'notice' && entry.payload.noticeKind === 'loop')) {
      const story = loops.get(String(item.payload.loopId));
      if (story) {
        entries.push({ turnId, status: statusOfLoop(story), text: story.title });
      }
    }
    if (block.turn?.state === 'failed') {
      entries.push({ turnId, status: 'prob', text: 'A reply that did not finish' });
    }
    if (block.summary) {
      entries.push({ turnId, status: 'done', text: 'Requested → Done' });
    }
  }
  return entries;
}

/** The outline of a long chat: a button that lists its places, and jumps to one. */
export function Outline({ entries, onJump }: { entries: OutlineEntry[]; onJump(turnId: string): void }) {
  if (entries.length < 4) {
    return null;
  }
  return (
    <details className="chat-outline">
      <summary title="Jump to a part of this chat">
        <Icon name="list-tree" /> Outline
      </summary>
      <div className="k-pop outline-pop">
        {entries.map((entry, index) => (
          <button type="button" key={`${entry.turnId}:${index}`} onClick={(event) => (onJump(entry.turnId), (event.currentTarget.closest('details') as HTMLDetailsElement | null)?.removeAttribute('open'))}>
            <NextMark of={entry.status} />
            <span>{entry.text}</span>
          </button>
        ))}
      </div>
    </details>
  );
}
