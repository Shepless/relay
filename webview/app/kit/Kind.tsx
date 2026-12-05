import type { SliceKind } from '../../../src/shared/sliceKinds';

/** Every kind a mark is drawn for: a slice's four, and an investigation's question or spike. */
export type MarkKind = SliceKind | 'question' | 'spike';

/** Each kind's word and glyph (a 24-unit stroke path), told apart by shape, never by colour alone. */
export const KIND_MARKS: Record<MarkKind, { word: string; path: string }> = {
  feature: { word: 'feature', path: 'M12 5v14M5 12h14' },
  bug: { word: 'bug', path: 'M9 7a3 3 0 0 1 6 0M7 10h10v4a5 5 0 0 1-10 0zM4 13h3M17 13h3M5 19l2.5-2M19 19l-2.5-2' },
  tidy: { word: 'tidy-up', path: 'M5 7h14M7 12h10M9 17h6' },
  chore: { word: 'chore', path: 'M14.5 6.5a4 4 0 0 0-5.3 5.3L4 17l3 3 5.2-5.2a4 4 0 0 0 5.3-5.3l-2.5 2.5-2.5-.5-.5-2.5z' },
  question: { word: 'question', path: 'M12 5l7 7-7 7-7-7z' },
  spike: { word: 'spike', path: 'M13 3L6 13h5l-1 8 7-10h-5z' },
};

/**
 * The small mark for a kind of work (kind.css): a faint 12px glyph and its word, at the end of a row or a card.
 * Under 560px only the glyph shows; the word is always in `aria-label`. Nothing for no kind. Never an effort or a size.
 */
export function KindMark({ kind }: { kind?: MarkKind | null }) {
  const mark = kind ? KIND_MARKS[kind] : undefined;
  if (!mark) {
    return null;
  }
  return (
    <span className={`k-kd k-kd-${kind}`} role="img" aria-label={mark.word} title={mark.word}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d={mark.path} />
      </svg>
      <span className="k-kd-w" aria-hidden="true">
        {mark.word}
      </span>
    </span>
  );
}
