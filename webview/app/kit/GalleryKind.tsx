import { KIND_MARKS, KindMark, Stack, type MarkKind } from './index';

/** The kind mark, for each of the six kinds. */
export function GalleryKind() {
  return (
    <section className="kg-piece" id="kind-mark">
      <div className="kg-say">
        <h2>Kind mark</h2>
        <p>A faint glyph and a word at the end of a row or a card: what kind of work it is. Under 560px only the glyph shows, and the word is read out. Never an effort or a size.</p>
      </div>
      <div className="kg-show">
        <div className="kg-case">
          <span className="kg-cap">The six kinds</span>
          <Stack>
            {(Object.keys(KIND_MARKS) as MarkKind[]).map((kind) => (
              <KindMark key={kind} kind={kind} />
            ))}
          </Stack>
        </div>
      </div>
    </section>
  );
}
