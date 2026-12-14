// global.db 025: the surface tint widens to six (`original`, `graphite`, `carbon`, `midnight`, `forest`, `espresso`; the
// column has no CHECK, the contract enforces it) and the highlight `accent` returns as one preset per host. Additive, so
// every stored row keeps its theme and starts on `violet`. Forward-only: once shipped, never edited.
export default `
ALTER TABLE settings ADD COLUMN accent TEXT NOT NULL DEFAULT 'violet' CHECK (accent IN ('violet', 'amber', 'sky', 'emerald', 'rose', 'silver'));
`;
